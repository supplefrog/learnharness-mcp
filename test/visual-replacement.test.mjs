// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {executeLearningCommand} from '../src/commands.mjs';
import {loadConfiguration} from '../src/config.mjs';
import {T3LearningBoundary} from '../src/t3/boundary.mjs';

function fixture(t) {
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'lh-visual-replace-'));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const file=path.join(base,'bindings.json');
  fs.writeFileSync(file,JSON.stringify({
    version:1,
    lessons:[{ownerSessionId:'owner',chatId:'trial',kind:'practice',stateRoot:'state',exportRoot:'exports'}],
  }));
  const binding=loadConfiguration(file).lessons[0];
  const run=cmd=>executeLearningCommand(binding,{chatId:'trial',...cmd});
  run({op:'init',title:'Trial',goal:'Visual replacement'});
  run({op:'tool',expectedRevision:1,authorship:'host-agent',name:'problem',toolCallId:'problem1',
    input:{statement:'Explain the grouping.',mode:'recall',modelSolution:'PRIVATE_COMMITTED_SOLUTION'}});
  return {binding,run,boundary:new T3LearningBoundary(file)};
}

const visual=(revision,reveal='now',extra={})=>({
  op:'visual',
  expectedRevision:revision,
  authorship:'host-agent',
  id:'groups',
  title:'Grouping explorer',
  format:'html-fragment',
  source:'<div id="group-explorer">Explore groups</div>',
  reveal,
  ...extra,
});

test('replacing a visible visual hides the superseded asset and serves the replacement',t=>{
  const s=fixture(t),meta={threadId:'owner'},args={chatId:'trial'};
  s.run(visual(2,'now'));
  const replacement={...visual(3,'now',{id:'corrected-groups',replaces:'groups',source:'<div>Corrected groups</div>'})};
  s.run(replacement);
  const {structuredContent:{view},nativePresentation}=s.boundary.view(meta,args);
  assert.deepEqual(view.visuals.map(item=>item.id),['corrected-groups']);
  assert.equal(s.boundary.asset(meta,{chatId:'trial',file:view.visuals[0].file}).text,replacement.source);
  const html=fs.readFileSync(nativePresentation.path,'utf8');
  assert.ok(html.includes('Corrected groups'));
  assert.ok(!html.includes('group-explorer'));
});

test('replacing a hidden deferred visual enforces matching reveal timing until conclusion',t=>{
  const s=fixture(t),meta={threadId:'owner'},args={chatId:'trial'};
  s.run(visual(2,'after-question'));
  const correction={...visual(3,'now',{id:'corrected-groups',replaces:'groups',source:'<div>Corrected groups</div>'})};
  assert.throws(()=>s.run(correction),error=>error.code==='invalid_visual_replacement');
  s.run({...correction,reveal:'after-question'});
  assert.deepEqual(s.boundary.view(meta,args).structuredContent.view.visuals,[]);
  s.run({op:'tool',expectedRevision:4,authorship:'host-agent',name:'conclude',toolCallId:'conclude1',
    input:{outcome:'movedOn',verdict:'Fixture conclusion',rung:null,missClass:null,retest:false}});
  const {structuredContent:{view},nativePresentation}=s.boundary.view(meta,args);
  assert.deepEqual(view.visuals.map(item=>item.id),['corrected-groups']);
  const html=fs.readFileSync(nativePresentation.path,'utf8');
  assert.ok(html.includes('Corrected groups'));
  assert.ok(!html.includes('group-explorer'));
});

test('visual replacement rejects unknown target, self-replacement, and already-replaced visuals',t=>{
  const s=fixture(t);
  s.run(visual(2,'now'));
  assert.throws(()=>s.run(visual(3,'now',{id:'other',replaces:'missing'})),error=>error.code==='invalid_visual_replacement');
  assert.throws(()=>s.run(visual(3,'now',{id:'groups',replaces:'groups'})),error=>error.code==='invalid_visual_replacement');
  s.run(visual(3,'now',{id:'corrected-groups',replaces:'groups',source:'<div>Corrected groups</div>'}));
  assert.throws(()=>s.run(visual(4,'now',{id:'third-groups',replaces:'groups',source:'<div>Third</div>'})),
    error=>error.code==='invalid_visual_replacement');
});
