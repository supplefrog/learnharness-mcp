// SPDX-License-Identifier: AGPL-3.0-only
// Contract tests for zero-friction connection-mode lesson enrollment and drop-in material ingestion.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { T3LearningBoundary } from '../src/t3/boundary.mjs';
import { FileSessionStore } from '../src/store.mjs';

function setupConnection(t, initialLessons = []) {
  const tmp = fs.realpathSync(os.tmpdir());
  const base = fs.mkdtempSync(path.join(tmp, 'lh-enroll-'));
  t.after(() => {
    assert.equal(path.dirname(base), tmp);
    fs.rmSync(base, { recursive: true, force: true });
  });
  const workspace = path.join(base, 'workspace');
  const dropbox = path.join(base, 'drops');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(dropbox, { recursive: true });
  const configFile = path.join(base, 'enrollment.json');
  fs.writeFileSync(configFile, JSON.stringify({
    version: 1,
    accessPolicy: 'connection',
    workspaceRoot: workspace,
    lessons: initialLessons,
  }, null, 2));
  const boundary = new T3LearningBoundary(configFile, { accessPolicy: 'connection', host: 'generic' });
  const cmd = command => boundary.command(undefined, { command });
  return { base, workspace, dropbox, configFile, boundary, cmd };
}

test('op:enroll enrolls teach and practice lessons without hand-editing JSON and supports optional flags', t => {
  const s = setupConnection(t);
  assert.deepEqual(s.boundary.catalogue(undefined, {}), []);

  const first = s.cmd({
    op: 'enroll',
    chatId: 'intro-stats',
    kind: 'teach',
    title: 'Intro Stats',
    goal: 'Master variance cleanly',
    enableKnowledge: true,
    enableJobs: true,
  });
  assert.equal(first.ok, true);
  assert.equal(first.enrolled.chatId, 'intro-stats');
  assert.equal(first.view.revision, 0);
  assert.equal(first.view.phase, 'probe');
  const firstView = s.boundary.view(undefined, { chatId: 'intro-stats' }).structuredContent.view;
  assert.equal(firstView.chatId, 'intro-stats');
  assert.equal(new FileSessionStore(path.join(s.workspace, 'state')).read('intro-stats').title, 'Intro Stats');

  const second = s.cmd({ op: 'enroll', chatId: 'stats-practice', kind: 'practice', scopeId: 'custom-scope' });
  assert.equal(second.ok, true);
  assert.equal(second.initialized, false);
  assert.equal(second.enrolled.scopeId, 'custom-scope');

  const lessons = s.boundary.catalogue(undefined, {});
  assert.deepEqual(lessons, [
    { chatId: 'intro-stats', kind: 'teach' },
    { chatId: 'stats-practice', kind: 'practice' },
  ]);

  // Init the uninitialized enrolled practice lesson cleanly
  const inited = s.cmd({ op: 'init', chatId: 'stats-practice', title: 'Practice Stats', goal: 'Apply variance' });
  assert.equal(inited.ok, true);
  assert.equal(inited.view.chatId, 'stats-practice');
  assert.equal(s.boundary.view(undefined, { chatId: 'stats-practice' }).structuredContent.view.kind, 'practice');

  // Duplicate enrollment and incomplete title/goal refuse cleanly
  assert.throws(() => s.cmd({ op: 'enroll', chatId: 'intro-stats' }), err => err.code === 'already_enrolled');
  assert.throws(() => s.cmd({ op: 'enroll', chatId: 'bad-partial', title: 'Only title' }), err => err.code === 'invalid_command');
  assert.throws(() => s.cmd({ op: 'enroll', chatId: 'bad/id' }), err => err.code === 'invalid_chat_id');

  const savedConfig = JSON.parse(fs.readFileSync(s.configFile, 'utf8'));
  assert.equal(savedConfig.lessons[0].knowledgeRoot, 'knowledge');
  assert.equal(savedConfig.lessons[0].jobRoot, 'jobs');
});

test('op:material add supports inline notes, sourcePath notes, PDF, links, and local/URL media', t => {
  const s = setupConnection(t);
  s.cmd({ op: 'enroll', chatId: 'fop-lesson', kind: 'teach', title: 'FoP Lesson', goal: 'Understand prospect theory' });

  // 1. Inline notes
  const inlineAdd = s.cmd({
    op: 'material',
    chatId: 'fop-lesson',
    action: 'add',
    id: 'm-inline',
    label: 'Lecture notes',
    kind: 'notes',
    content: 'Loss aversion means losses loom larger than gains.',
    expectedRevision: 0,
    authorship: 'host-agent',
  });
  assert.equal(inlineAdd.ok, true);
  assert.equal(inlineAdd.enrolled, true);
  assert.equal(inlineAdd.material.kind, 'notes');
  assert.equal(inlineAdd.revision, 1);

  const inlineRead = s.cmd({ op: 'material', chatId: 'fop-lesson', action: 'read', materialId: 'm-inline' });
  assert.equal(inlineRead.text, 'Loss aversion means losses loom larger than gains.');

  // 2. Drop-in PDF from local path
  const pdfSrc = path.join(s.dropbox, 'session-02.pdf');
  fs.writeFileSync(pdfSrc, '%PDF-1.7\n1 0 obj<<>>endobj\n');
  const pdfAdd = s.cmd({
    op: 'material',
    chatId: 'fop-lesson',
    action: 'add',
    id: 'm-pdf',
    label: 'Session 02 Slides',
    kind: 'pdf',
    sourcePath: pdfSrc,
    expectedRevision: 1,
    authorship: 'host-agent',
  });
  assert.equal(pdfAdd.material.kind, 'pdf');
  assert.equal(pdfAdd.revision, 2);
  assert.throws(() => s.cmd({ op: 'material', chatId: 'fop-lesson', action: 'read', materialId: 'm-pdf' }),
    err => err.code === 'wrong_material_kind');

  // 3. Dropped URL link + notes
  const linkAdd = s.cmd({
    op: 'material',
    chatId: 'fop-lesson',
    action: 'add',
    id: 'm-link',
    label: 'Kahneman Paper Reference',
    kind: 'link',
    url: 'https://example.com/prospect-theory?section=2',
    notes: 'Focus on the value function curvature.',
    expectedRevision: 2,
    authorship: 'host-agent',
  });
  assert.equal(linkAdd.material.kind, 'link');
  assert.equal(linkAdd.revision, 3);
  const linkRead = s.cmd({ op: 'material', chatId: 'fop-lesson', action: 'read', materialId: 'm-link' });
  assert.match(linkRead.text, /URL: https:\/\/example\.com\/prospect-theory\?section=2/);
  assert.match(linkRead.text, /Focus on the value function curvature\./);

  // 4. Dropped local media + URL (records metadata without copying media bytes)
  const mediaSrc = path.join(s.dropbox, 'DAY-2-clip.ts');
  fs.writeFileSync(mediaSrc, 'synthetic-video-payload-12345');
  const mediaAdd = s.cmd({
    op: 'material',
    chatId: 'fop-lesson',
    action: 'add',
    id: 'm-media',
    label: 'Prospect Theory Clip',
    kind: 'media',
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    sourcePath: mediaSrc,
    notes: '02:29:24-02:34:20',
    expectedRevision: 3,
    authorship: 'host-agent',
  });
  assert.equal(mediaAdd.material.kind, 'media');
  assert.equal(mediaAdd.revision, 4);
  const mediaRead = s.cmd({ op: 'material', chatId: 'fop-lesson', action: 'read', materialId: 'm-media' });
  assert.match(mediaRead.text, /Source size: 29 bytes/);
  assert.match(mediaRead.text, /02:29:24-02:34:20/);

  // 5. All four appear in learning_view attached materials
  const view = s.boundary.view(undefined, { chatId: 'fop-lesson' }).structuredContent.view;
  assert.deepEqual(view.materials.map(m => [m.id, m.kind]), [
    ['m-inline', 'notes'],
    ['m-pdf', 'pdf'],
    ['m-link', 'link'],
    ['m-media', 'media'],
  ]);
});

test('op:material add validates inputs, rejects stale revisions without writing orphan files, and rejects fake PDFs/URLs', t => {
  const s = setupConnection(t);
  s.cmd({ op: 'enroll', chatId: 'strict-lesson', kind: 'teach', title: 'Strict', goal: 'Test guards' });

  // Stale revision leaves zero stray files and unmodified enrollment.json
  const beforeConfig = fs.readFileSync(s.configFile, 'utf8');
  assert.throws(() => s.cmd({
    op: 'material',
    chatId: 'strict-lesson',
    action: 'add',
    id: 'stale-note',
    label: 'Should fail',
    kind: 'notes',
    content: 'Nope',
    expectedRevision: 99,
    authorship: 'host-agent',
  }), err => err.code === 'stale_native_revision');
  assert.equal(fs.readFileSync(s.configFile, 'utf8'), beforeConfig);
  assert.equal(fs.existsSync(path.join(s.workspace, 'materials', 'strict-lesson', 'stale-note.md')), false);

  // Fake PDF rejected
  const fakePdf = path.join(s.dropbox, 'fake.pdf');
  fs.writeFileSync(fakePdf, 'not actually a pdf');
  assert.throws(() => s.cmd({
    op: 'material',
    chatId: 'strict-lesson',
    action: 'add',
    id: 'bad-pdf',
    label: 'Fake PDF',
    kind: 'pdf',
    sourcePath: fakePdf,
    expectedRevision: 0,
    authorship: 'host-agent',
  }), err => err.code === 'invalid_pdf');

  // Bad URL scheme or embedded credentials rejected
  assert.throws(() => s.cmd({
    op: 'material',
    chatId: 'strict-lesson',
    action: 'add',
    id: 'bad-url',
    label: 'Bad URL',
    kind: 'link',
    url: 'file:///C:/secret.txt',
    expectedRevision: 0,
    authorship: 'host-agent',
  }), err => err.code === 'invalid_url');

  assert.throws(() => s.cmd({
    op: 'material',
    chatId: 'strict-lesson',
    action: 'add',
    id: 'cred-url',
    label: 'Cred URL',
    kind: 'link',
    url: 'https://user:pass@example.com/',
    expectedRevision: 0,
    authorship: 'host-agent',
  }), err => err.code === 'invalid_url');

  assert.equal(fs.existsSync(path.join(s.workspace, 'materials', 'strict-lesson')), false);
});

test('native accessPolicy keeps dynamic enroll and material add locked', t => {
  const tmp = fs.realpathSync(os.tmpdir());
  const base = fs.mkdtempSync(path.join(tmp, 'lh-native-lock-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const configFile = path.join(base, 'bindings.local.json');
  fs.writeFileSync(configFile, JSON.stringify({
    version: 1,
    lessons: [{ ownerSessionId: 'native-owner', chatId: 'native-chat', kind: 'teach', stateRoot: 'state', exportRoot: 'exports' }],
  }));
  const boundary = new T3LearningBoundary(configFile, { accessPolicy: 'native', host: 'codex' });
  const meta = { threadId: 'native-owner' };
  boundary.command(meta, { command: { op: 'init', chatId: 'native-chat', title: 'Locked', goal: 'Stay locked' } });

  assert.throws(() => boundary.command(meta, {
    command: { op: 'enroll', chatId: 'new-native-lesson', kind: 'teach' },
  }), err => err.code === 'enrollment_locked');

  assert.throws(() => boundary.command(meta, {
    command: {
      op: 'material',
      chatId: 'native-chat',
      action: 'add',
      id: 'x',
      label: 'Blocked',
      kind: 'notes',
      content: 'Should not write',
      expectedRevision: 0,
      authorship: 'host-agent',
    },
  }), err => err.code === 'enrollment_locked');
});
