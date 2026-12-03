// SPDX-License-Identifier: AGPL-3.0-only
// Zero-friction lesson enrollment and drop-in material ingestion for connection mode.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadConfiguration } from './config.mjs';
import { materialCommand } from './materials.mjs';
import { FileSessionStore, StateError, chatId, requireState } from './store.mjs';

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const MAX_NOTES_BYTES = 4 * 1024 * 1024;
const MAX_PDF_BYTES = 100 * 1024 * 1024;
const MAX_CONFIG_BYTES = 64 * 1024;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function inside(base, target) {
  const rel = path.relative(base, target);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

function samePhysicalPath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function requireAllowedFields(obj, allowed, code = 'invalid_command') {
  requireState(isPlainObject(obj) && Object.keys(obj).every(k => allowed.includes(k)), code, 'Unknown command field.');
}

function writeAtomicFile(target, bytes, { exclusive = false } = {}) {
  const tmp = `${target}.${randomUUID()}.tmp`;
  if (exclusive && fs.existsSync(target)) {
    throw new StateError('material_file_exists', 'Target material file already exists in workspace.');
  }
  const fd = fs.openSync(tmp, 'wx');
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    if (exclusive && fs.existsSync(target)) {
      throw new StateError('material_file_exists', 'Target material file already exists in workspace.');
    }
    fs.renameSync(tmp, target);
  } catch (err) {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    throw err;
  }
}

function withConfigLock(configFile, fn) {
  const lockPath = `${configFile}.lock`;
  let lockFd;
  try {
    lockFd = fs.openSync(lockPath, 'wx');
  } catch (err) {
    if (err.code === 'EEXIST') throw new StateError('busy', 'Enrollment configuration is locked; retry shortly.');
    throw err;
  }
  try {
    return fn();
  } finally {
    fs.closeSync(lockFd);
    if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
  }
}

function writeValidatedConfig(configFile, nextConfig, accessPolicy) {
  const serialized = JSON.stringify(nextConfig, null, 2) + '\n';
  requireState(Buffer.byteLength(serialized, 'utf8') <= MAX_CONFIG_BYTES, 'invalid_config', 'Configuration exceeds 64 KiB.');
  const tmp = `${configFile}.${randomUUID()}.tmp`;
  const fd = fs.openSync(tmp, 'wx');
  try {
    fs.writeFileSync(fd, serialized, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    loadConfiguration(tmp, { allowEmptyLessons: true, accessPolicy });
    fs.renameSync(tmp, configFile);
  } catch (err) {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    throw err;
  }
}

function strictHttpUrl(rawUrl) {
  requireState(typeof rawUrl === 'string' && rawUrl.trim().length > 0 && rawUrl.trim().length <= 2048 && !/[\r\n\0]/.test(rawUrl),
    'invalid_url', 'Provide a valid HTTP or HTTPS URL.');
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new StateError('invalid_url', 'Provide a valid HTTP or HTTPS URL.');
  }
  requireState((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.username === '' && parsed.password === '',
    'invalid_url', 'Only credential-free http(s) URLs are supported.');
  return parsed.href;
}

function readSourceRegularFile(sourcePath, maxBytes, { pdf = false, text = false } = {}) {
  requireState(typeof sourcePath === 'string' && sourcePath.trim().length > 0, 'invalid_material', 'Provide a valid local file path.');
  const resolved = path.resolve(sourcePath);
  requireState(fs.existsSync(resolved), 'invalid_material', 'Source file does not exist.');
  const before = fs.lstatSync(resolved, { bigint: true });
  requireState(before.isFile() && !before.isSymbolicLink() && samePhysicalPath(fs.realpathSync(resolved), resolved),
    'invalid_material', 'Source must be an existing regular non-symlink file.');
  requireState(before.size > 0n && before.size <= BigInt(maxBytes), 'material_too_large', 'Source file exceeds size bounds or is empty.');
  const fd = fs.openSync(resolved, 'r');
  const chunks = [];
  let total = 0;
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    requireState(stat.isFile() && stat.size === before.size && stat.mtimeNs === before.mtimeNs,
      'material_changed', 'Source file changed before reading.');
    const buf = Buffer.alloc(65536);
    let n;
    while ((n = fs.readSync(fd, buf, 0, Math.min(buf.length, maxBytes - total + 1), null)) > 0) {
      total += n;
      requireState(total <= maxBytes, 'material_too_large', 'Source grew beyond the reader limit.');
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
  } finally {
    fs.closeSync(fd);
  }
  const bytes = Buffer.concat(chunks);
  if (pdf) {
    requireState(bytes.subarray(0, 1024).includes(Buffer.from('%PDF-')), 'invalid_pdf', 'Source file does not have a valid PDF header.');
  }
  if (text) {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    requireState(!decoded.includes('\0'), 'invalid_notes', 'Binary/NUL input is not valid UTF-8 notes.');
  }
  return { bytes, resolved };
}

function resolveOptionalText(command) {
  requireState(!(command.notes !== undefined && command.content !== undefined),
    'invalid_material_command', 'Pass either notes or content, not both.');
  const raw = command.notes !== undefined ? command.notes : command.content;
  if (raw === undefined) return '';
  requireState(typeof raw === 'string' && !raw.includes('\0'), 'invalid_notes', 'Notes must be UTF-8 text without NUL bytes.');
  return raw;
}

function buildMarkdownManifest(label, metaLines, noteText) {
  const lines = [`# ${label}`, '', ...metaLines];
  if (noteText && noteText.trim()) {
    lines.push('', '## Notes', '', noteText.trimEnd());
  }
  const md = lines.join('\n') + '\n';
  const bytes = Buffer.from(md, 'utf8');
  requireState(bytes.byteLength <= MAX_NOTES_BYTES, 'material_too_large', 'Rendered material exceeds 4 MiB limit.');
  return bytes;
}

function ensureSafeMaterialDir(workspaceRoot, lessonChatId) {
  const baseReal = fs.realpathSync(workspaceRoot);
  const materialsRoot = path.join(baseReal, 'materials');
  const lessonDir = path.join(materialsRoot, lessonChatId);
  let probe = lessonDir;
  const missing = [];
  while (!fs.existsSync(probe)) {
    missing.unshift(path.basename(probe));
    probe = path.dirname(probe);
  }
  const probeReal = fs.realpathSync(probe);
  requireState(inside(baseReal, probeReal), 'invalid_config', 'Materials directory cannot escape workspaceRoot via symlinks.');
  fs.mkdirSync(lessonDir, { recursive: true });
  requireState(inside(baseReal, fs.realpathSync(lessonDir)), 'invalid_config', 'Materials directory escaped workspaceRoot.');
  return lessonDir;
}

/** Enroll a new teach or practice lesson in connection-mode config without hand-editing JSON. */
export function enrollLesson(configFile, command, { accessPolicy } = {}) {
  requireState(accessPolicy === 'connection', 'enrollment_locked', 'Dynamic lesson enrollment requires connection access policy.');
  requireAllowedFields(command, ['op', 'chatId', 'kind', 'scopeId', 'title', 'goal', 'enableKnowledge', 'enableJobs']);
  requireState(command.op === 'enroll', 'invalid_command', 'Expected enroll command.');
  const id = chatId(command.chatId);
  const kind = command.kind ?? 'teach';
  requireState(['teach', 'practice'].includes(kind), 'invalid_command', 'Lesson kind must be teach or practice.');
  const scopeId = command.scopeId ?? id;
  requireState(typeof scopeId === 'string' && ID_RE.test(scopeId), 'invalid_command', 'Use a valid scopeId (1–80 alphanumeric, _ or -).');

  const hasTitle = command.title !== undefined;
  const hasGoal = command.goal !== undefined;
  requireState(hasTitle === hasGoal, 'invalid_command', 'Provide both title and goal together when initializing a lesson.');
  if (hasTitle) {
    requireState(typeof command.title === 'string' && command.title.trim().length > 0 && command.title.trim().length <= 300,
      'invalid_title', 'Use a title of 1–300 characters.');
    requireState(typeof command.goal === 'string' && command.goal.trim().length > 0 && command.goal.trim().length <= 2000,
      'invalid_command', 'Use a learning goal of 1–2000 characters.');
  }

  const enableKnowledge = command.enableKnowledge ?? false;
  const enableJobs = command.enableJobs ?? false;
  requireState(typeof enableKnowledge === 'boolean' && typeof enableJobs === 'boolean',
    'invalid_command', 'enableKnowledge and enableJobs must be booleans.');

  const realConfig = fs.realpathSync(configFile);
  return withConfigLock(realConfig, () => {
    loadConfiguration(realConfig, { allowEmptyLessons: true, accessPolicy: 'connection' });
    const raw = JSON.parse(fs.readFileSync(realConfig, 'utf8'));
    requireState(!raw.lessons.some(item => item.chatId === id), 'already_enrolled', `Lesson '${id}' is already enrolled.`);
    const entry = {
      scopeId,
      chatId: id,
      kind,
      stateRoot: 'state',
      exportRoot: 'exports',
      ...(enableKnowledge ? { knowledgeRoot: 'knowledge' } : {}),
      ...(enableJobs ? { jobRoot: 'jobs' } : {}),
      materials: [],
    };
    raw.lessons.push(entry);
    writeValidatedConfig(realConfig, raw, 'connection');
    return {
      ok: true,
      enrolled: { chatId: id, scopeId, kind, stateRoot: 'state', exportRoot: 'exports' },
      shouldInit: hasTitle,
    };
  });
}

/** Add, stage, enroll, and attach a drop-in material (notes, pdf, link, or media) to an active lesson. */
export function addLessonMaterial(configFile, binding, command) {
  requireState(binding.accessPolicy === 'connection', 'enrollment_locked', 'Drop-in material enrollment requires connection access policy.');
  requireAllowedFields(command, [
    'op', 'chatId', 'action', 'id', 'label', 'kind', 'content', 'sourcePath', 'url', 'notes', 'expectedRevision', 'authorship',
  ]);
  requireState(command.op === 'material' && command.action === 'add', 'invalid_material_command', 'Expected material add command.');
  requireState(typeof command.id === 'string' && ID_RE.test(command.id), 'invalid_material_command', 'Use a valid material id.');
  requireState(typeof command.label === 'string' && command.label.trim().length > 0 && command.label.trim().length <= 300,
    'invalid_material_command', 'Use a material label of 1–300 characters.');
  requireState(['notes', 'pdf', 'link', 'media'].includes(command.kind),
    'invalid_material_command', 'Material kind must be notes, pdf, link, or media.');
  requireState(Number.isSafeInteger(command.expectedRevision) && command.expectedRevision >= 0 &&
    ['host-agent', 'synthetic-fixture'].includes(command.authorship),
    'invalid_material_command', 'Material add requires expectedRevision and declared authorship.');

  const store = new FileSessionStore(binding.root);
  const currentRecord = store.read(binding.chatId);
  requireState(currentRecord.adapter.revision === command.expectedRevision,
    'stale_native_revision', 'Reload before adding source material.');
  requireState(!(binding.materials ?? []).some(m => m.id === command.id),
    'material_already_enrolled', `Material '${command.id}' is already enrolled in this lesson.`);

  const cleanLabel = command.label.trim();
  const realConfig = fs.realpathSync(configFile);
  const { workspaceRoot } = loadConfiguration(realConfig, { allowEmptyLessons: true, accessPolicy: 'connection' });

  let bytes;
  let ext = '.md';
  if (command.kind === 'notes') {
    requireState(command.url === undefined && command.notes === undefined,
      'invalid_material_command', 'Notes accepts content or sourcePath, not url or notes.');
    const hasContent = command.content !== undefined;
    const hasSource = command.sourcePath !== undefined;
    requireState(hasContent !== hasSource, 'invalid_material_command', 'Notes requires exactly one of content or sourcePath.');
    if (hasSource) {
      bytes = readSourceRegularFile(command.sourcePath, MAX_NOTES_BYTES, { text: true }).bytes;
    } else {
      requireState(typeof command.content === 'string' && !command.content.includes('\0'),
        'invalid_notes', 'Notes content must be UTF-8 text without NUL bytes.');
      bytes = Buffer.from(command.content, 'utf8');
      requireState(bytes.byteLength > 0 && bytes.byteLength <= MAX_NOTES_BYTES,
        'material_too_large', 'Notes content must be non-empty and at most 4 MiB.');
    }
  } else if (command.kind === 'pdf') {
    requireState(command.content === undefined && command.url === undefined && command.notes === undefined,
      'invalid_material_command', 'PDF accepts sourcePath only.');
    bytes = readSourceRegularFile(command.sourcePath, MAX_PDF_BYTES, { pdf: true }).bytes;
    ext = '.pdf';
  } else if (command.kind === 'link') {
    requireState(command.sourcePath === undefined, 'invalid_material_command', 'Link material does not accept sourcePath.');
    const cleanUrl = strictHttpUrl(command.url);
    const noteText = resolveOptionalText(command);
    bytes = buildMarkdownManifest(cleanLabel, [
      '- Kind: link',
      `- URL: ${cleanUrl}`,
      `- Added: ${new Date().toISOString()}`,
    ], noteText);
  } else {
    requireState(command.url !== undefined || command.sourcePath !== undefined,
      'invalid_material_command', 'Media material requires url and/or sourcePath.');
    const metaLines = ['- Kind: media'];
    if (command.url !== undefined) {
      metaLines.push(`- URL: ${strictHttpUrl(command.url)}`);
    }
    if (command.sourcePath !== undefined) {
      const resolved = path.resolve(command.sourcePath);
      requireState(fs.existsSync(resolved), 'invalid_material', 'Media source file does not exist.');
      const st = fs.lstatSync(resolved);
      requireState(st.isFile() && !st.isSymbolicLink() && samePhysicalPath(fs.realpathSync(resolved), resolved),
        'invalid_material', 'Media source must be an existing regular non-symlink file.');
      metaLines.push(`- Source path: ${resolved}`);
      metaLines.push(`- Source size: ${st.size} bytes`);
      metaLines.push(`- Source modified: ${st.mtime.toISOString()}`);
    }
    metaLines.push(`- Added: ${new Date().toISOString()}`);
    const noteText = resolveOptionalText(command);
    bytes = buildMarkdownManifest(cleanLabel, metaLines, noteText);
  }

  const filename = `${command.id}${ext}`;
  const relFile = `materials/${binding.chatId}/${filename}`;
  withConfigLock(realConfig, () => {
    const raw = JSON.parse(fs.readFileSync(realConfig, 'utf8'));
    const entry = raw.lessons.find(item => item.chatId === binding.chatId);
    requireState(entry, 'unknown_enrollment', 'Lesson entry no longer exists in enrollment config.');
    const list = Array.isArray(entry.materials) ? entry.materials : [];
    requireState(!list.some(m => m.id === command.id),
      'material_already_enrolled', `Material '${command.id}' is already enrolled in this lesson.`);

    const lessonDir = ensureSafeMaterialDir(workspaceRoot, binding.chatId);
    const targetFile = path.join(lessonDir, filename);
    writeAtomicFile(targetFile, bytes, { exclusive: true });
    try {
      entry.materials = [...list, { id: command.id, label: cleanLabel, kind: command.kind, file: relFile }];
      writeValidatedConfig(realConfig, raw, 'connection');
    } catch (err) {
      if (fs.existsSync(targetFile)) fs.unlinkSync(targetFile);
      throw err;
    }
  });

  const refreshed = loadConfiguration(realConfig, { allowEmptyLessons: true, accessPolicy: 'connection' });
  const freshBinding = refreshed.lessons.find(item => item.chatId === binding.chatId);
  const attachResult = materialCommand(freshBinding, {
    op: 'material',
    chatId: binding.chatId,
    action: 'attach',
    materialId: command.id,
    expectedRevision: command.expectedRevision,
    authorship: command.authorship,
  });
  return {
    ok: true,
    enrolled: true,
    material: attachResult.material,
    revision: attachResult.revision,
  };
}
