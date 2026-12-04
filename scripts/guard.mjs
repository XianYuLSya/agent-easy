import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync,
  realpathSync, rmdirSync, statSync, writeFileSync, writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const home = homedir();
const scriptsDir = dirname(fileURLToPath(import.meta.url));
const runtimeRoot = resolve(scriptsDir, '../../..');
const hostCwd = process.cwd();
const agyPluginPath = /\/\.gemini\/config\/plugins\/agent-easy-guard(?:\/|$)/i;
const cacheRoot = join(home, '.agents', '.cache');
const cacheDir = join(cacheRoot, 'agent-easy');
const sessionsDir = join(cacheDir, 'sessions');
const requestsDir = join(cacheDir, 'rule-requests');
const receiptsDir = join(cacheDir, 'rule-reads');
const requestLifetimeMs = 10 * 60 * 1000;
const maxInputBytes = 32 * 1024 * 1024;
const inputTimeoutMs = 3000;
const promptNames = new Set(['gemini.md', 'claude.md', 'agents.md']);
const codeExtensions = new Set('.ps1,.sh,.bash,.cmd,.bat,.py,.js,.mjs,.cjs,.ts,.tsx,.jsx,.go,.rs,.java,.c,.cpp,.h,.cs,.exe,.dll,.wasm,.png,.jpg,.svg,.lock'.split(','));
const configNames = new Set('settings.json,hooks.json,plugins.json,skills.json,package.json,tsconfig.json,workflow.json'.split(','));
const docExtensions = new Set(['.md', '.mdc', '.txt', '.yaml', '.yml', '.json']);
const exemptPath = /\/(?:\.work\/(?:changes|reports|tmp)|clean|\.git|node_modules|\.agents\/(?:\.cache|backups))\//;
const codeDirectory = /\/(?:scripts|tools|src|dist|build|bin|test|tests)\//;
const canonicalPaths = new Map();

const slash = (path) => path.replaceAll('\\', '/');
const pathKey = (path) => slash(path).toLowerCase();
const fileKey = process.platform === 'win32' ? pathKey : slash;
const skillMounts = new Set([home, process.env.USERPROFILE, process.env.HOME].filter(Boolean)
  .flatMap((dir) => ['.agents', '.claude'].map((host) => resolve(dir, host, 'skills'))));
const skillMountKeys = new Set([...skillMounts].map(fileKey));
const isAgyPluginCwd = agyPluginPath.test(slash(hostCwd));
const isAgyContext = isAgyPluginCwd || agyPluginPath.test(slash(process.argv[1] ?? ''));
const eventFlag = process.argv.indexOf('--event');
const cliEvent = eventFlag === -1 ? undefined : process.argv[eventFlag + 1];
const isPreTool = (event) => event === 'pre-tool' || event === 'PreToolUse';
const allow = (isAgy) => isAgy ? { decision: 'allow' } : {};
const deny = (isAgy, reason) => isAgy ? { decision: 'deny', reason }
  : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
const readFailure = '无法确认当前会话已读规则，请重试受管写入。';
const incompleteWrite = '写入工具的输入未接收完整，请重新发起写入。';
const ruleFile = join(dirname(scriptsDir), 'SKILL.md');
const ruleKey = /^[a-f0-9]{64}$/;

function readText(path) {
  try {
    return readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return '';
  }
}

const hash = (value) => createHash('sha256').update(value).digest('hex');
const sessionHash = (sessionId) => hash(sessionId).slice(0, 32);

function currentRules() {
  const bytes = readFileSync(ruleFile);
  const frontmatter = /^\uFEFF?---[ \t]*\r?\n(?:[^\n]*\n)*?---[ \t]*(?:\r?\n|$)/.exec(bytes.toString('utf8'));
  const body = frontmatter ? bytes.subarray(Buffer.byteLength(frontmatter[0])) : bytes;
  if (!body.length) throw new Error('规则内容为空');
  return { bytes: body, version: hash(body) };
}

function safeCommand(command) {
  if (typeof command !== 'string') return undefined;
  const tokens = command.split(' ');
  if (tokens.length !== 2 || tokens.some(token =>
    !isAbsolute(token) || /[^\p{L}\p{N}_.:/\\~@-]/u.test(token))) return undefined;
  return command;
}

function readCommand() {
  const config = join(runtimeRoot, 'install-feedback.json');
  if (existsSync(config)) return safeCommand(JSON.parse(readText(config)).readCommand);
  // Only source tests can use the invoking executable and runner as a substitute.
  if (!/^version-[a-f0-9-]+$/.test(basename(runtimeRoot))) {
    return safeCommand(`${process.execPath} ${process.argv[1] ?? ''}`);
  }
}

function scopePath(session, workspace, version) {
  return join(receiptsDir, hash(JSON.stringify([session, fileKey(workspace), version])));
}

function hasRead(scope) {
  return statSync(join(scope, 'read'), { throwIfNoEntry: false })?.isDirectory() === true;
}

function record(scope, name) {
  mkdirSync(scope, { recursive: true, mode: 0o700 });
  const path = join(scope, name);
  try {
    mkdirSync(path, { mode: 0o700 });
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST' || !statSync(path).isDirectory()) throw error;
    return false;
  }
}

function requestRead(session, workspaces, version, now) {
  const command = readCommand();
  if (!command) return readFailure;
  const request = { session, workspaces, version, runtime: fileKey(canonical(runtimeRoot)), expiresAt: now + requestLifetimeMs };
  const body = JSON.stringify(request);
  const nonce = randomBytes(16).toString('hex');
  const key = nonce + hash(nonce + body).slice(0, 32);
  mkdirSync(requestsDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(requestsDir, key), body, { flag: 'wx', mode: 0o600 });
  return '本会话须先读取当前规则。请运行 ' + command + ' --read-rules ' + key;
}

function validSession(id) {
  return typeof id === 'string' && id.trim() === id && id.length > 0 && id.toLowerCase() !== 'default' && !id.includes('\0');
}

function readRequestedRules(args) {
  const [flag, key] = args;
  if (args.length !== 2 || flag !== '--read-rules' || key?.length !== 64 || !ruleKey.test(key)) return false;
  const body = readCache(join(requestsDir, key));
  if (!body || key.slice(32) !== hash(key.slice(0, 32) + body).slice(0, 32)) return false;
  const request = parseCacheRecord(body);
  if (!request || !['agy', 'native'].includes(request.session?.[0]) || !validSession(request.session[1]) ||
    !Array.isArray(request.workspaces) || !request.workspaces.length ||
    request.workspaces.some(workspace => typeof workspace !== 'string' || !isAbsolute(workspace) ||
      !statSync(workspace, { throwIfNoEntry: false })?.isDirectory() ||
      fileKey(canonical(workspace)) !== fileKey(workspace)) ||
    request.runtime !== fileKey(canonical(runtimeRoot)) ||
    !Number.isSafeInteger(request.expiresAt) || request.expiresAt <= Date.now()) return false;
  const rules = currentRules();
  if (request.version !== rules.version) return false;
  writeFileSync(1, rules.bytes);
  for (const workspace of request.workspaces) record(scopePath(request.session, workspace, rules.version), 'read');
  return true;
}

function readCache(path) {
  try {
    return readText(path);
  } catch {
    return '';
  }
}

function parseCacheRecord(text) {
  if (!text.trim()) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    // An incomplete or malformed line does not affect other records.
  }
}

const rankNumber = (value) => Number.isFinite(value) ? value : -Infinity;

function laterRank([time, order, value], [previousTime, previousOrder, previousValue]) {
  return time > previousTime || (time === previousTime &&
    (order > previousOrder || (order === previousOrder && value > previousValue)));
}

function readSession(sessionId) {
  const session = {};
  let workspaceRank = [-Infinity, -Infinity, ''];
  let agyRank = [-Infinity, -Infinity, ''];

  function merge(record) {
    if (!record || typeof record !== 'object') return;
    const { turnStartMs, updatedAt, lastWorkspace, agyTurn } = record;
    if (Number.isFinite(turnStartMs)) session.turnStartMs = Math.max(rankNumber(session.turnStartMs), turnStartMs);
    if (Number.isFinite(updatedAt)) session.updatedAt = Math.max(rankNumber(session.updatedAt), updatedAt);
    if (typeof lastWorkspace === 'string' && lastWorkspace.trim() && !lastWorkspace.includes('\0')) {
      const rank = [rankNumber(turnStartMs), rankNumber(updatedAt), lastWorkspace];
      if (laterRank(rank, workspaceRank)) {
        workspaceRank = rank;
        session.lastWorkspace = lastWorkspace;
      }
    }
    if (typeof agyTurn === 'string' && agyTurn) {
      const [createdAt, stepIndex] = agyTurn.split('/');
      const rank = [rankNumber(Date.parse(createdAt)), rankNumber(Number(stepIndex)), agyTurn];
      if (laterRank(rank, agyRank)) {
        agyRank = rank;
        session.agyTurn = agyTurn;
      }
    }
  }

  const legacy = parseCacheRecord(readCache(join(cacheRoot, 'agent-easy-turns.json')));
  if (legacy && Object.hasOwn(legacy, sessionId)) merge(legacy[sessionId]);
  const path = join(sessionsDir, sessionHash(sessionId));
  merge(parseCacheRecord(readCache(path + '.json')));
  for (const line of readCache(path + '.jsonl').split('\n')) merge(parseCacheRecord(line));
  return session;
}

function writeSession(sessionId, record) {
  try {
    mkdirSync(sessionsDir, { recursive: true });
    const path = join(sessionsDir, `${sessionHash(sessionId)}.jsonl`);
    appendFileSync(path, '\n' + JSON.stringify(record) + '\n', { encoding: 'utf8', flag: 'a' });
  } catch {
    // Cache failures must not interrupt the hook.
  }
}

function canonical(path) {
  if (!canonicalPaths.has(path)) {
    let physical;
    try {
      physical = realpathSync.native(path);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      const parent = dirname(path);
      physical = parent === path ? path : join(canonical(parent), basename(path));
    }
    canonicalPaths.set(path, physical);
  }
  return canonicalPaths.get(path);
}

function exempt(path) {
  const name = basename(path).toLowerCase();
  return exemptPath.test(pathKey(path)) || codeExtensions.has(extname(name)) || configNames.has(name);
}

function findSkillRoot(path) {
  if (basename(path).toLowerCase() === 'skill.md') return dirname(path);
  if (!docExtensions.has(extname(path).toLowerCase())) return undefined;
  for (let dir = dirname(path); dirname(dir) !== dir; dir = dirname(dir)) {
    if (pathKey(dir) === pathKey(home)) break;
    if (statSync(join(dir, 'SKILL.md'), { throwIfNoEntry: false })?.isFile() ||
      (skillMountKeys.has(fileKey(dirname(dir))) && statSync(dir, { throwIfNoEntry: false })?.isDirectory())) return dir;
  }
}

function controlledTarget(path) {
  if (exempt(path)) return undefined;
  const physical = canonical(path);
  if (exempt(physical)) return undefined;
  for (const variant of new Set([path, physical])) {
    const name = basename(variant).toLowerCase();
    const skillRoot = findSkillRoot(variant);
    const rel = skillRoot && slash(relative(skillRoot, variant));
    if (rel && codeDirectory.test('/' + rel.toLowerCase())) continue;
    if (skillRoot || promptNames.has(name) || /\/\.agents\/agents\/.+/.test(pathKey(variant))) return physical;
  }
}

function findRepoRoot(start) {
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir;
    if (dirname(dir) === dir) return;
  }
}

function physicalWorkspace(cwd) {
  const physical = canonical(cwd);
  return findRepoRoot(physical) ?? physical;
}

function expandPath(token) {
  const group = /\{([^{}]+,[^{}]+)\}/.exec(token);
  if (!group) return [token];
  const before = token.slice(0, group.index);
  const after = token.slice(group.index + group[0].length);
  return group[1].split(',').flatMap((part) => expandPath(before + part + after));
}

function namedPaths(body) {
  const entries = new Map();
  for (const [, reference, code, quoted, token] of body.matchAll(/(\p{Script=Han}*@)?(?:`([^`\r\n]+)`|"([^"\r\n]+)")|([^\s`"'<>|\[\]()，。；：、]+)/gu)) {
    const text = (reference ?? '') + (code ?? quoted ?? token);
    const path = text.replace(/^\*+|[*,.;!?]+$/g, '').replace(/^@/, '').replace(/#L\d+(?:-L\d+)?$/i, '');
    for (const entry of expandPath(path)) {
      const directoryOnly = !entry.includes('/') && !docExtensions.has(extname(entry).toLowerCase());
      if (!directoryOnly || code) entries.set(entry, directoryOnly);
    }
  }
  return entries;
}

function targetWorkspace(physical, cwd) {
  return findRepoRoot(dirname(physical)) ?? (cwd && physicalWorkspace(cwd));
}

function writeTargets(payload, cwd) {
  const agy = payload.toolCall;
  const input = agy?.args ?? payload.tool_input;
  let paths;
  switch (agy?.name ?? payload.tool_name) {
    case 'edit_file':
    case 'write_file':
    case 'replace_file_content':
    case 'multi_replace_file_content':
      paths = [input?.Path, input?.TargetFile];
      break;
    case 'Edit':
    case 'Write':
    case 'MultiEdit':
      paths = [input?.file_path];
      break;
    case 'apply_patch': {
      const patch = typeof input === 'string' ? input : input?.command ?? input?.patch;
      paths = typeof patch === 'string'
        ? [...patch.matchAll(/^\*\*\* (?:(?:Update|Add|Delete) File|Move to):[ \t]*(.+)$/gm)].map((match) => match[1].trim())
        : [];
      break;
    }
    default:
      return undefined;
  }
  return [...new Set(paths.filter((path) => typeof path === 'string' && path).map((path) => resolve(cwd, path)))];
}

function latestAgyUserInput(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return undefined;
  let fd;
  try {
    if (!statSync(transcriptPath, { throwIfNoEntry: false })?.isFile()) return;
    fd = openSync(transcriptPath, 'r');
    let end = fstatSync(fd).size;
    let suffix = Buffer.alloc(0);
    const deadline = performance.now() + 1000;
    while (end > 0 && performance.now() < deadline) {
      const chunk = Buffer.allocUnsafe(Math.min(end, 4096));
      end -= chunk.length;
      readSync(fd, chunk, 0, chunk.length, end);
      const data = Buffer.concat([chunk, suffix]);
      const lines = data.toString('utf8').split('\n');
      const firstComplete = end === 0 ? 0 : 1;
      for (let i = lines.length - 1; i >= firstComplete; i--) {
        if (!lines[i].includes('USER_EXPLICIT') || !lines[i].includes('USER_INPUT')) continue;
        const row = parseCacheRecord(lines[i]);
        if (row?.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT') return row;
      }
      const firstNewline = data.indexOf(10);
      suffix = firstNewline < 0 ? data : data.subarray(0, firstNewline);
    }
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function markAgyWorkspace(sessionId, cwd, agyInput, now) {
  if (!cwd) return;
  const agyTurn = agyInput ? `${agyInput.created_at}/${agyInput.step_index}` : undefined;
  const arrivedAt = Date.parse(agyInput?.created_at);
  const turnStartMs = Number.isFinite(arrivedAt) ? Math.min(arrivedAt, now) : now;
  const previous = readSession(sessionId);
  const workspace = physicalWorkspace(cwd);
  if (previous.turnStartMs > turnStartMs ||
    (previous.lastWorkspace === workspace && previous.agyTurn === agyTurn)) return;
  writeSession(sessionId, {
    turnStartMs,
    updatedAt: Date.now(),
    lastWorkspace: workspace,
    agyTurn: agyTurn ?? null,
  });
}

function workingDirectory(payload) {
  if (typeof payload.cwd === 'string' && payload.cwd) return resolve(payload.cwd);
  if (typeof payload.workspace === 'string' && payload.workspace) return resolve(payload.workspace);
  return isAgyPluginCwd ? undefined : hostCwd;
}

function agyPrompt(content) {
  if (typeof content !== 'string') return undefined;
  const wrapped = /^\s*<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>(?:\s*<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>)?\s*$/.exec(content);
  return wrapped?.[1] ?? content;
}

function managedPromptWorkspace(entry, path, cwd, directoryOnly) {
  let targetPath = path;
  if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
    if (/(?:^|\/)plugins\/agent-easy\/?$/i.test(entry)) return targetWorkspace(canonical(path), cwd);
    if (skillMountKeys.has(fileKey(path)) || /\/\.agents\/agents$/.test(pathKey(path))) {
      const physical = canonical(path);
      if (!exempt(path) && !exempt(physical)) return targetWorkspace(physical, cwd);
      return undefined;
    }
    targetPath = join(path, 'scope.md');
  } else if (directoryOnly) return undefined;
  const physical = controlledTarget(targetPath);
  return physical && targetWorkspace(physical, cwd);
}

function* adjoiningPaths(entry, resolveEntry) {
  const reference = /^\p{Script=Han}+@(.+)$/u.exec(entry)?.[1];
  if (reference) {
    yield reference;
    return;
  }
  const prefix = /^\p{Script=Han}+/u.exec(entry)?.[0] ?? '';
  let offset = 0;
  for (const character of prefix) {
    offset += character.length;
    const suffix = entry.slice(offset);
    if (!suffix) break;
    if (isAbsolute(suffix) || suffix.startsWith('~/')) {
      yield suffix;
      continue;
    }
    const separator = suffix.indexOf('/');
    if (separator === -1) {
      if (docExtensions.has(extname(suffix).toLowerCase()) || existsSync(resolveEntry(suffix))) yield suffix;
    } else if (statSync(resolveEntry(suffix.slice(0, separator)), { throwIfNoEntry: false })?.isDirectory()) {
      yield suffix;
    }
  }
}

function earlyWorkspaces(prompt, cwd) {
  const workspaces = new Map();
  if (typeof prompt !== 'string') return [];
  const normalizedPrompt = slash(prompt);
  const add = workspace => workspaces.set(fileKey(workspace), workspace);
  if (/(?:^|[^\p{L}\p{N}_.\/-]|\p{Script=Han})agent-easy(?=$|[^\p{L}\p{N}_.\/-]|\.(?![\p{L}\p{N}_-])|\p{Script=Han})/iu.test(normalizedPrompt)) {
    add(physicalWorkspace(cwd));
  }
  const url = /^(?:\p{Script=Han}+@?)?[a-z][a-z\d+.-]+:\/\//iu;
  const resolveEntry = entry => entry.startsWith('~/') ? resolve(home, entry.slice(2)) : resolve(cwd, entry);
  for (const [entry, directoryOnly] of namedPaths(normalizedPrompt)) {
    if (url.test(entry)) continue;
    const path = resolveEntry(entry);
    const literal = managedPromptWorkspace(entry, path, cwd, directoryOnly);
    if (literal) {
      add(literal);
      continue;
    }
    if (existsSync(path)) continue;
    for (const suffix of adjoiningPaths(entry, resolveEntry)) {
      const workspace = managedPromptWorkspace(suffix, resolveEntry(suffix), cwd, directoryOnly);
      if (workspace) {
        add(workspace);
        break;
      }
    }
  }
  return [...workspaces.values()];
}

function guard(payload, now, event, isAgy, complete, readsAfterOutput) {
  const sessionId = isAgy ? [payload.trajectoryId, payload.conversationId].find(validSession) : payload.session_id;
  const session = [isAgy ? 'agy' : 'native', sessionId];
  const eventCwd = workingDirectory(payload);
  if (event === 'turn' || event === 'UserPromptSubmit' || event === 'PreInvocation') {
    if (!complete || !eventCwd || !validSession(sessionId)) return {};
    const agyInput = isAgy ? latestAgyUserInput(payload.transcriptPath) : undefined;
    if (isAgy) markAgyWorkspace(sessionId, eventCwd, agyInput, now);
    const workspaces = earlyWorkspaces(isAgy ? agyPrompt(agyInput?.content) : payload.prompt, eventCwd);
    if (!workspaces.length) return {};
    const rules = currentRules();
    const scopes = workspaces.map(workspace => scopePath(session, workspace, rules.version)).sort();
    for (const scope of scopes) {
      if (!hasRead(scope) && record(scope, 'early')) readsAfterOutput.push(scope);
    }
    if (!readsAfterOutput.length) return {};
    const text = rules.bytes.toString('utf8');
    return isAgy ? { injectSteps: [{ systemMessage: { systemMessage: text } }] }
      : { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } };
  }
  if (!isPreTool(event)) return {};
  const previous = !eventCwd && isAgy && validSession(sessionId) ? readSession(sessionId) : undefined;
  const cwd = eventCwd ?? previous?.lastWorkspace;
  const paths = writeTargets(payload, cwd ?? hostCwd);
  if (!paths) return allow(isAgy);
  try {
    const targets = paths.map(controlledTarget).filter(Boolean);
    if (!targets.length) return complete ? allow(isAgy) : deny(isAgy, incompleteWrite);
    if (!validSession(sessionId)) return deny(isAgy, readFailure);
    const rules = currentRules();
    const unread = new Map();
    for (const target of targets) {
      const workspace = targetWorkspace(target, cwd);
      if (!workspace) return deny(isAgy, readFailure);
      if (!complete || !hasRead(scopePath(session, workspace, rules.version))) unread.set(fileKey(workspace), workspace);
    }
    if (unread.size) {
      const reason = requestRead(session, [...unread.values()], rules.version, now);
      return deny(isAgy, complete ? reason : incompleteWrite + ' ' + reason);
    }
  } catch {
    return deny(isAgy, readFailure);
  }
  return allow(isAgy);
}

function readInput() {
  return new Promise(resolve => {
    const chunks = [];
    let size = 0;
    const finish = (complete) => {
      clearTimeout(timeout);
      process.stdin.pause();
      process.stdin.off('data', receive);
      resolve({ raw: Buffer.concat(chunks, size).toString('utf8').replace(/^\uFEFF/, ''), complete });
    };
    const receive = (chunk) => {
      if (size + chunk.length > maxInputBytes) {
        finish(false);
        return;
      }
      size += chunk.length;
      chunks.push(chunk);
    };
    const timeout = setTimeout(() => finish(false), inputTimeoutMs);
    process.stdin.on('data', receive);
    process.stdin.once('error', () => finish(false));
    process.stdin.once('end', () => finish(true));
  });
}

function partialPayload(raw) {
  if (!raw.trimStart().startsWith('{')) return {};
  const closing = [];
  let inString = false;
  let boundary;
  let lineEnd;
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i];
    if (inString) {
      if (char === '\\') {
        if (raw[++i] === 'n') lineEnd = i + 1;
      } else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      lineEnd = undefined;
    } else if (char === '{' || char === '[') closing.push(char === '{' ? '}' : ']');
    else if (char === '}' || char === ']') {
      if (closing.pop() !== char) return {};
    } else if (char === ',' && closing.length) {
      boundary = { offset: i, suffix: closing.slice().reverse().join('') };
    }
  }
  if (closing.length) {
    const suffix = closing.reverse().join('');
    if (!inString) {
      const payload = parseCacheRecord(raw.trimEnd().replace(/,$/, '') + suffix);
      if (payload) return payload;
    } else if (lineEnd) {
      // Only complete patch lines can establish targets within an unfinished command string.
      const payload = parseCacheRecord(raw.slice(0, lineEnd) + '"' + suffix);
      if (payload?.tool_name === 'apply_patch') return payload;
    }
  }
  return boundary ? parseCacheRecord(raw.slice(0, boundary.offset) + boundary.suffix) ?? {} : {};
}

function releaseEarly(scopes) {
  for (const scope of scopes.splice(0)) {
    try {
      rmdirSync(join(scope, 'early'));
    } catch {
      // The read command remains available if the cache cannot be updated.
    }
  }
}

async function main() {
  let raw = '';
  let event = cliEvent;
  let isAgy = isAgyContext;
  let inputComplete = false;
  let output;
  const readsAfterOutput = [];
  try {
    const input = await readInput();
    raw = input.raw;
    inputComplete = input.complete;
    const parsed = parseCacheRecord(raw || '{}');
    const complete = input.complete && parsed !== undefined;
    const payload = parsed ?? partialPayload(raw);
    const hookEvent = payload.hookEventName ?? payload.hook_event_name;
    event ??= hookEvent;
    isAgy ||= hookEvent === 'PreInvocation' || Object.hasOwn(payload, 'toolCall') || Object.hasOwn(payload, 'trajectoryId');
    output = guard(payload, Date.now(), event, isAgy, complete, readsAfterOutput);
  } catch {
    releaseEarly(readsAfterOutput);
    const agyPayload = /"(?:toolCall|trajectoryId)"/.test(raw);
    output = allow(isPreTool(event) && (isAgy || agyPayload));
  }
  try {
    writeFileSync(1, JSON.stringify(output) + '\n');
  } catch {
    releaseEarly(readsAfterOutput);
    process.exit(1);
  }
  try {
    for (const scope of readsAfterOutput) record(scope, 'read');
  } catch {
    // A later write can recover through the read command.
  }
  if (!inputComplete) process.exit(0);
}

const args = process.argv.slice(2);
if (args.includes('--read-rules')) {
  try {
    if (!readRequestedRules(args)) throw new Error('无效的规则读取请求');
  } catch {
    writeSync(2, '无法登记规则读取。请重新发起受管写入以获取读取命令。\n');
    process.exitCode = 1;
  }
} else {
  await main();
}
