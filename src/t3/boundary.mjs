// SPDX-License-Identifier: AGPL-3.0-only
// Supported MCP boundary only. No provider, shell, network or host-setting API.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { loadConfiguration } from '../config.mjs';
import { enrollLesson, addLessonMaterial } from '../enrollment.mjs';
import { executeLearningCommand } from '../commands.mjs';
import { readNativeView } from '../inline/host/native-session.mjs';
import { FileSessionStore, requireState } from '../store.mjs';
import {publishVisualAssets} from '../visuals.mjs';
import {nativePresentation} from './native-presentation.mjs';
import { lessonDraftKey, MAX_LESSON_DRAFT_BYTES, validateLessonView } from '../inline/lesson-identity.mjs';
import { readLearnerDrawing } from '../drawing-image.mjs';
import { renderNotation } from '../notation.mjs';
import { executeFlashcards } from '../flashcards.mjs';
import { recordCodingRun } from '../coding.mjs';
import { danglingQuestionOf } from '../vendor/runtime/native-scans.ts';
import { activeProblemOf } from '../vendor/runtime/practice-pure.ts';
import { readPracticeHistory } from '../practice-history.mjs';

const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const canonical=v=>typeof v==='string'&&v.length>0&&v.length<=300&&v===v.trim()&&v!=='new';
const digest=v=>createHash('sha256').update(v).digest('hex');
function fields(value,allowed) {
  requireState(object(value)&&Object.keys(value).every(k=>allowed.includes(k)), 'invalid_input','Unknown or malformed tool argument.');
}
const keyOf=lessonDraftKey;
function cleanView(binding) {
  const view=readNativeView(binding,{includeAnswerHistory:true}).view;
  return validateLessonView(view,{chatId:binding.chatId,kind:binding.kind});
}
function draftStore(binding,key) {
  requireState(canonical(binding.draftOwnerId),'app_context_unavailable','This draft operation needs native app correlation context.');
  const root=path.join(binding.root,'.t3-drafts');
  if(fs.existsSync(root))requireState(fs.realpathSync(root)===root&&fs.statSync(root).isDirectory(),
    'invalid_draft_root','Private draft root cannot be redirected.');
  return {store:new FileSessionStore(root),id:'draft_'+digest(JSON.stringify([binding.draftOwnerId,binding.chatId,key])).slice(0,48)};
}
function readDraft(binding,key) {
  const {store,id}=draftStore(binding,key);
  if(!fs.existsSync(store.file(id)))return {version:-1,payload:null};
  const r=store.read(id);
  requireState(r.owner===binding.draftOwnerId&&r.chatId===binding.chatId&&r.key===key,'wrong_draft','Draft identity differs.');
  return {version:r.adapter.revision,payload:r.payload??null,baseRevision:r.baseRevision};
}
function readAsset(binding,file) {
  requireState(typeof file==='string'&&/^asset-(demo|visual)-[a-f0-9]{64}\.(html|svg)$/.test(file),'invalid_asset','Use a saved artifact identity.');
  const view=cleanView(binding);
  const descriptor=[...(view.visuals??[]),...(view.jobs?.jobs??[]).map(j=>j.artifact)].find(a=>a?.file===file);
  requireState(descriptor&&Number.isSafeInteger(descriptor.size)&&descriptor.size>0&&descriptor.size<=1048576,
    'unknown_asset','Artifact is not in the current owning lesson.');
  const target=path.join(binding.output,file);
  requireState(fs.realpathSync(target)===target&&fs.statSync(target).isFile(),'invalid_asset','Artifact path cannot be redirected.');
  const fd=fs.openSync(target,'r');
  try {
    const before=fs.fstatSync(fd);
    requireState(before.size===descriptor.size,'asset_changed','Artifact size changed.');
    const bytes=Buffer.alloc(descriptor.size+1);let count=0;
    while(count<bytes.length){const n=fs.readSync(fd,bytes,count,bytes.length-count,null);if(!n)break;count+=n;}
    const after=fs.fstatSync(fd);
    requireState(count===descriptor.size&&after.size===before.size&&after.mtimeMs===before.mtimeMs&&
      after.ino===before.ino&&digest(bytes.subarray(0,count))===descriptor.sha256,'asset_changed','Artifact bytes changed.');
    return {text:new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,count)),size:count,kind:descriptor.kind};
  } finally {fs.closeSync(fd);}
}

export class T3LearningBoundary {
  // An unbound MCP server must expose host-written identity before an operator
  // can enroll it. All lesson operations still require an exact owner binding.
  constructor(configFile,{accessPolicy='native',host='codex'}={}) {
    requireState(['native','connection'].includes(accessPolicy)&&['codex','hermes','generic'].includes(host),
      'invalid_config','Use an explicitly selected MCP access policy and presentation.');
    this.accessPolicy=accessPolicy;this.host=host;
    this.configFile=fs.realpathSync(configFile);
    this.configuration();
  }
  // Reload the same operator-owned config per operation: enrollment/revocation
  // takes effect without a second provider startup. Invalid reads fail closed.
  configuration() { return loadConfiguration(this.configFile,{allowEmptyLessons:true,accessPolicy:this.accessPolicy}); }
  owner(meta) {
    // Codex writes this OUTSIDE model-visible arguments, including on T3 app calls.
    // Never accept an argument, environment alias, initialize.clientInfo or a UI ID as fallback.
    requireState(object(meta)&&canonical(meta.threadId),'caller_unqualified','Host-written MCP _meta.threadId is required.');
    return meta.threadId;
  }
  binding(meta,chatId) {
    const owner=this.accessPolicy==='native'?this.owner(meta):undefined;
    const matches=this.configuration().lessons.filter(b=>b.chatId===chatId&&(this.accessPolicy==='connection'||b.ownerSessionId===owner));
    requireState(matches.length===1,this.accessPolicy==='native'?'wrong_native_owner':'unknown_enrollment','No unique lesson is enrolled for this access grant.');
    // Native metadata remains useful for app draft/continuation correlation;it
    // is NOT an access requirement or fabricated identity in connection mode.
    const draftOwnerId=this.host==='codex'?(this.accessPolicy==='native'?owner:(canonical(meta?.threadId)?meta.threadId:undefined)):undefined;
    return Object.freeze({...matches[0],draftOwnerId,runtimeHost:this.host==='codex'?'t3-codex':`mcp-${this.host}`});
  }
  catalogue(meta,args) {
    fields(args,[]);const owner=this.accessPolicy==='native'?this.owner(meta):undefined;
    return this.configuration().lessons.filter(b=>this.accessPolicy==='connection'||b.ownerSessionId===owner).map(b=>({chatId:b.chatId,kind:b.kind}));
  }
  view(meta,args) {
    fields(args,['chatId']);const b=this.binding(meta,args.chatId),view=cleanView(b),key=keyOf(view);
    const result={structuredContent:{view},_meta:canonical(b.draftOwnerId)?
      {ownerThreadId:b.draftOwnerId,draft:readDraft(b,key),draftKey:key}:{draftAvailable:false}};
    requireState(Buffer.byteLength(JSON.stringify(result))<=240*1024,'view_too_large','This card exceeds the host bridge limit; no truncation.');
    if(this.host==='codex')try{publishVisualAssets(b,new FileSessionStore(b.root).read(b.chatId));
      result.nativePresentation=nativePresentation(b,view,file=>readAsset(b,file));
      requireState(cleanView(b).revision===view.revision,'concurrent_state_change','Lesson changed during native presentation.');}
    catch(error){result.nativePresentation={available:false,code:error.code??'native_presentation_failed',
      instruction:'The saved lesson is unchanged. Native presentation failed; inspect before retrying a mutation.'};}
    return result;
  }
  nativeView(meta,args) {
    fields(args,['chatId']);return executeLearningCommand(this.binding(meta,args.chatId),{op:'view',chatId:args.chatId});
  }
  command(meta,args) {
    fields(args,['command']);requireState(object(args.command),'invalid_command','Use an explicit learning command.');
    const command=args.command;
    if(command.op==='enroll') {
      const res=enrollLesson(this.configFile,command,{accessPolicy:this.accessPolicy});
      if(res.shouldInit) {
        const initRes=executeLearningCommand(this.binding(meta,command.chatId),{op:'init',chatId:command.chatId,title:command.title,goal:command.goal});
        return {...initRes,enrolled:res.enrolled};
      }
      return {ok:true,enrolled:res.enrolled,initialized:false};
    }
    const b=this.binding(meta,command.chatId);
    if(command.op==='material'&&command.action==='add') {
      return addLessonMaterial(this.configFile,b,command);
    }
    requireState(!['learner','list'].includes(command.op),'invalid_command','Use the bound input/catalogue tool.');
    return executeLearningCommand(b,command);
  }
  input(meta,args) {
    fields(args,['chatId','kind','expectedRevision','action']);const b=this.binding(meta,args.chatId);
    requireState(args.kind===b.kind,'wrong_session_kind','Input kind differs from enrollment.');
    requireState(Buffer.byteLength(JSON.stringify(args))<=65536,'input_too_large','Input exceeds64KiB; nothing was truncated.');
    // The host supplies ownership; user/model content never does.
    return executeLearningCommand(b,{op:'learner',chatId:b.chatId,envelope:{v:1,...(this.accessPolicy==='native'?{ownerSessionId:b.ownerSessionId}:{}),
      chatId:b.chatId,kind:b.kind,expectedRevision:args.expectedRevision,action:args.action}});
  }
  draft(meta,args) {
    fields(args,['chatId','key','expectedVersion','baseRevision','payload']);const b=this.binding(meta,args.chatId),view=cleanView(b);
    requireState(args.key===keyOf(view)&&args.baseRevision===view.revision&&Number.isSafeInteger(args.expectedVersion),
      'stale_draft','Reload the current question before saving its draft.');
    requireState(args.payload===null||object(args.payload),'invalid_draft','Draft must be an object or explicit tombstone.');
    requireState(Buffer.byteLength(JSON.stringify(args.payload))<=MAX_LESSON_DRAFT_BYTES,'draft_too_large','Draft exceeds 64 KiB.');
    const current=readDraft(b,args.key);
    requireState(current.version===args.expectedVersion,'stale_draft','Another card owns a newer draft; do not overwrite it.');
    requireState(current.baseRevision===undefined||current.baseRevision<=args.baseRevision,'stale_draft','An older lesson revision cannot replace a newer draft.');
    const {store,id}=draftStore(b,args.key);
    const saved=store.change(id,r=>{
      requireState((r?.adapter.revision??-1)===args.expectedVersion,'stale_draft','Draft changed during save.');
      const record=r??{id,version:1,messages:[],adapter:{version:1,revision:-1},owner:b.draftOwnerId,chatId:b.chatId,key:args.key};
      record.payload=args.payload;record.baseRevision=args.baseRevision;
      return {record,result:{saved:true,version:(r?.adapter.revision??-1)+1}};
    },{create:current.version===-1,activity:false});
    return saved;
  }
  asset(meta,args) {fields(args,['chatId','file']);return readAsset(this.binding(meta,args.chatId),args.file);}
  drawing(meta,args) {
    fields(args,['chatId','messageId']);
    return readLearnerDrawing(this.binding(meta,args.chatId),args.messageId);
  }
  practiceHistory(meta,args) {
    fields(args,['chatId','problemId','before','expectedRevision']);
    return readPracticeHistory(this.binding(meta,args.chatId),args);
  }
  notation(meta,args) {
    fields(args,['chatId','family','source']);
    this.binding(meta,args.chatId);
    return renderNotation({family:args.family,source:args.source});
  }
  flashcards(meta,args,write) {
    fields(args,['chatId','request']);requireState(object(args.request),'invalid_flashcards','Use a flashcard request.');
    const accepted=write?['create-deck','add','rate']:['decks','next','reveal'];
    requireState(accepted.includes(args.request.action),'invalid_flashcards','Flashcard action does not match this tool.');
    const binding=this.binding(meta,args.chatId);
    return executeFlashcards(binding,{...args.request,op:'flashcards',chatId:binding.chatId},{origin:'app'});
  }
  async codingTest(meta,args) {
    fields(args,['chatId','expectedRevision','promptId','code']);
    const binding=this.binding(meta,args.chatId);
    const current=()=>new FileSessionStore(binding.root).read(binding.chatId);
    const record=current();
    const active=binding.kind==='practice'?activeProblemOf(record.messages):danglingQuestionOf(record.messages);
    requireState(record.adapter.revision===args.expectedRevision&&active?.toolCallId===args.promptId&&active?.input.coding,
      'stale_coding_question','Refresh the lesson before running tests for the current coding question.');
    const result=await recordCodingRun(binding,{revision:args.expectedRevision,promptId:args.promptId,spec:active.input.coding,code:args.code});
    requireState(current().adapter.revision===args.expectedRevision,'stale_coding_question','The coding question changed during the test run.');
    return result;
  }
}
