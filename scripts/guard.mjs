import { createHash } from 'node:crypto';
import {
  appendFileSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync,
  realpathSync, statSync, writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { feedbackArchived, feedbackRoot, parseSheetLinks, targetResolver } from './link-contract.mjs';

const home = homedir();
const archiveRoot = feedbackRoot(home, process.env.AGENT_FEEDBACK_DIR);
const hostCwd = process.cwd();
const agyPluginPath = /\/\.gemini\/config\/plugins\/agent-easy-guard(?:\/|$)/i;
const cacheRoot = join(home, '.agents', '.cache');
const cacheDir = join(cacheRoot, 'agent-easy');
const sessionsDir = join(cacheDir, 'sessions');
const maxInputBytes = 32 * 1024 * 1024;
const inputTimeoutMs = 3000;
const promptNames = new Set(['gemini.md', 'claude.md', 'agents.md']);
const codeExtensions = new Set('.ps1,.sh,.bash,.cmd,.bat,.py,.js,.mjs,.cjs,.ts,.tsx,.jsx,.go,.rs,.java,.c,.cpp,.h,.cs,.exe,.dll,.wasm,.png,.jpg,.svg,.lock'.split(','));
const configNames = new Set('settings.json,hooks.json,plugins.json,skills.json,package.json,tsconfig.json,workflow.json'.split(','));
const docExtensions = new Set(['.md', '.mdc', '.txt', '.yaml', '.yml', '.json']);
const exemptPath = /\/(?:\.work\/(?:changes|reports|tmp)|clean|\.git|node_modules|\.agents\/(?:\.cache|backups))\//;
const codeDirectory = /\/(?:scripts|tools|src|dist|build|bin|test|tests)\//;
const heading = /^\s*(?:#{1,6}\s+|[-+*]\s+|\d+[.)]\s+)?(?:\*\*)?(改前|改后|改动原因|痛点、阻塞|期望结果)(?=[\s*：:]|$)/gm;
const sheetMetadata = /^[^\S\r\n]*(?:关联反馈|归属会话)[：:][^\r\n]*/gm;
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

function readText(path) {
  try {
    return readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return '';
  }
}

function sessionHash(sessionId) {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 32);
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
  const identities = [];
  for (const variant of new Set([path, physical])) {
    const name = basename(variant).toLowerCase();
    const skillRoot = findSkillRoot(variant);
    const rel = skillRoot && slash(relative(skillRoot, variant));
    if (rel && codeDirectory.test('/' + rel.toLowerCase())) continue;
    if (skillRoot) {
      identities.push({ rel, skillRoot });
      continue;
    }
    if (promptNames.has(name)) {
      identities.push({ rel: basename(variant), prompt: true });
      continue;
    }
    const agentsPath = /\/\.agents\/agents\/(.+)/.exec(pathKey(variant));
    if (agentsPath) identities.push({ rel: agentsPath[0].slice(1) });
  }
  if (identities.length) return { path, physical, identities };
}

function getGitCommonDir(repoRoot) {
  const git = join(repoRoot, '.git');
  const marker = statSync(git, { throwIfNoEntry: false });
  if (marker?.isDirectory()) return realpathSync.native(git);
  if (!marker?.isFile()) return;
  const pointer = /^gitdir:[ \t]*(.+)/i.exec(readText(git));
  if (!pointer) return;
  const gitDir = resolve(repoRoot, pointer[1].trim());
  const commonDir = resolve(gitDir, readText(join(gitDir, 'commondir')).trim());
  if (statSync(commonDir, { throwIfNoEntry: false })?.isDirectory()) return realpathSync.native(commonDir);
}

function findRepoRoot(start) {
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir;
    if (dirname(dir) === dir) return;
  }
}

function workspaceRelative(root, path) {
  const rel = relative(root, path);
  if (!isAbsolute(rel) && !/^\.\.(?:\/|$)/.test(slash(rel))) return rel;
}

function* workspaceRoots(start) {
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.work', 'changes'))) yield dir;
    if (statSync(join(dir, '.git'), { throwIfNoEntry: false })?.isFile()) {
      const commonDir = getGitCommonDir(dir);
      if (commonDir && fileKey(basename(commonDir)) === '.git') {
        const main = dirname(commonDir);
        if (existsSync(join(main, '.work', 'changes'))) yield main;
      }
    }
    if (dirname(dir) === dir) return;
  }
}

function changeSheets(target, cwd, lastWorkspace) {
  const roots = new Map();
  const starts = new Set([dirname(target.path), dirname(target.physical), cwd, canonical(cwd)]);
  if (lastWorkspace) starts.add(lastWorkspace);
  for (const start of starts) {
    for (const root of workspaceRoots(start)) roots.set(pathKey(canonical(root)), root);
  }
  const sheets = [];
  for (const root of roots.values()) {
    const dir = join(root, '.work', 'changes');
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && extname(entry.name).toLowerCase() === '.md') sheets.push({ root, path: join(dir, entry.name) });
    }
  }
  return sheets;
}

function expandPath(token) {
  const group = /\{([^{}]+,[^{}]+)\}/.exec(token);
  if (!group) return [token];
  const before = token.slice(0, group.index);
  const after = token.slice(group.index + group[0].length);
  return group[1].split(',').flatMap((part) => expandPath(before + part + after));
}

function isArchived(link) {
  try {
    return feedbackArchived(archiveRoot, link);
  } catch {
    // An unreadable archive cannot establish that a ticket is closed.
    return false;
  }
}

function readTargetMap(file) {
  const config = lstatSync(file, { throwIfNoEntry: false });
  if (!config) return {};
  if (config.isFile()) return JSON.parse(readText(file));
}

let resolveTarget;
function canonicalTarget(name) {
  if (!resolveTarget) {
    try {
      const installed = join(home, '.agents', 'agent-easy');
      const source = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
      const aliasRoot = /^version-[a-f0-9-]+$/.test(basename(source)) &&
        fileKey(dirname(source)) === fileKey(canonical(installed)) ? source : installed;
      resolveTarget = targetResolver(
        readTargetMap(join(archiveRoot, 'targets.json')),
        readTargetMap(join(aliasRoot, 'private-target-aliases.json')),
      );
    } catch {
      // An unreadable map cannot establish a canonical name for a link.
      resolveTarget = () => undefined;
    }
  }
  return resolveTarget(name);
}

function parseSheet(raw) {
  if (new Set([...raw.matchAll(heading)].map((item) => item[1])).size !== 5) return;
  const { links, invalid } = parseSheetLinks(raw, canonicalTarget);
  if (invalid) return { invalid };
  if (links.length && links.every(isArchived)) return;

  const body = raw.replace(sheetMetadata, '');
  const entries = new Set();
  for (const [, code, quoted, token] of body.matchAll(/`([^`\r\n]+)`|"([^"\r\n]+)"|([^\s`"'<>|\[\]()，。；：、]+)/g)) {
    const path = slash(code ?? quoted ?? token.replace(/^\*+|[*,.;!?]+$/g, ''));
    for (const entry of expandPath(path)) {
      if (entry.includes('/') || docExtensions.has(extname(entry).toLowerCase())) entries.add(entry);
    }
  }
  return { text: pathKey(body), entries };
}

function namesSkill(text, value) {
  const boundary = /[^\p{L}\p{N}_-]|\p{Script=Han}/u;
  for (let index = text.indexOf(value); index !== -1; index = text.indexOf(value, index + value.length)) {
    const before = text[index - 1];
    const after = text[index + value.length];
    if ((!before || boundary.test(before)) && (!after || boundary.test(after))) return true;
  }
  return false;
}

function pointsTo(path, physical) {
  try {
    return fileKey(canonical(path)) === fileKey(physical);
  } catch {
    return false;
  }
}

function* workspaceSkills(root) {
  const pending = [root];
  while (pending.length) {
    const dir = pending.pop();
    if (statSync(join(dir, 'SKILL.md'), { throwIfNoEntry: false })?.isFile()) yield dir;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (['.git', '.work', 'clean', 'node_modules'].includes(entry.name)) continue;
      const child = join(dir, entry.name);
      if (entry.isDirectory()) pending.push(child);
      if (entry.isSymbolicLink() && statSync(join(child, 'SKILL.md'), { throwIfNoEntry: false })?.isFile()) yield child;
    }
  }
}

function skillNames(root) {
  const manifest = join(root, 'SKILL.md');
  const text = statSync(manifest, { throwIfNoEntry: false })?.isFile() ? readText(manifest) : '';
  const frontmatter = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  const name = /^name:[ \t]*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^#\r\n]*))/m.exec(frontmatter?.[1] ?? '');
  return [basename(root), name?.[1] ?? name?.[2] ?? name?.[3]].map((value) => value?.trim()).filter(Boolean);
}

function canonicalSkillKey(skillRoot) {
  const physical = canonical(skillRoot);
  const repoRoot = findRepoRoot(physical);
  const commonDir = repoRoot && getGitCommonDir(repoRoot);
  return commonDir ? `${fileKey(commonDir)}:${fileKey(relative(repoRoot, physical))}` : pathKey(physical);
}

function collectSkills(workspace, targetRepo, targetSkills, sheetText) {
  const skillsByName = new Map();
  function add(root) {
    const key = canonicalSkillKey(root);
    for (const name of skillNames(root).map(pathKey)) {
      if (!skillsByName.has(name)) skillsByName.set(name, new Set());
      skillsByName.get(name).add(key);
    }
  }

  for (const root of workspaceSkills(workspace)) add(root);
  if (targetRepo && fileKey(targetRepo) !== fileKey(workspace)) {
    for (const root of workspaceSkills(targetRepo)) add(root);
  }
  for (const { skillRoot } of targetSkills) add(skillRoot);
  for (const mount of skillMounts) {
    if (!statSync(mount, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const entry of readdirSync(mount, { withFileTypes: true })) {
      const root = join(mount, entry.name);
      if (entry.isDirectory() || (entry.isSymbolicLink() && statSync(root, { throwIfNoEntry: false })?.isDirectory())) add(root);
    }
  }

  const mentionedSkills = new Set();
  for (const [name, keys] of skillsByName) {
    if (keys.size === 1 && namesSkill(sheetText, name)) mentionedSkills.add(keys.values().next().value);
  }
  return { skillsByName, mentionedSkills };
}

function matchesTarget(sheet, root, target) {
  const targetSkills = target.identities.filter((identity) => identity.skillRoot);
  const workspace = canonical(root);
  const targetRepo = findRepoRoot(dirname(target.physical));
  const commonDir = targetRepo && getGitCommonDir(targetRepo);
  const sheetCommonDir = commonDir && getGitCommonDir(workspace);
  const sameRepo = sheetCommonDir && fileKey(commonDir) === fileKey(sheetCommonDir);
  const targetRepoRel = sameRepo ? workspaceRelative(targetRepo, target.physical) : undefined;
  let skills;
  for (const entry of sheet.entries) {
    const candidate = entry.startsWith('~/') ? resolve(home, entry.slice(2)) : resolve(root, entry);
    if (pointsTo(candidate, target.physical)) return true;
    if (targetRepoRel !== undefined && !isAbsolute(entry) && !entry.startsWith('~/')) {
      const sheetRel = workspaceRelative(workspace, canonical(candidate));
      if (sheetRel !== undefined && fileKey(sheetRel) === fileKey(targetRepoRel)) return true;
    }
    if (isAbsolute(entry) || /^(?:~|\.|\.\.)\//.test(entry)) continue;
    const entryKey = fileKey(entry);
    if (!targetSkills.length && target.identities.some(({ prompt, rel }) => prompt && entryKey === fileKey(rel))) return true;

    const [first, ...tail] = entry.split('/');
    const suffix = fileKey(tail.join('/'));
    for (const { rel, skillRoot } of targetSkills) {
      const relKey = fileKey(rel);
      if (entryKey !== relKey && suffix !== relKey) continue;
      try {
        skills ??= collectSkills(workspace, targetRepo, targetSkills, sheet.text);
      } catch {
        // An incomplete skill inventory cannot authorize a shorthand path.
        continue;
      }
      const key = canonicalSkillKey(skillRoot);
      const prefixedSkills = skills.skillsByName.get(pathKey(first));
      if (prefixedSkills) {
        if (suffix === relKey && prefixedSkills.size === 1 && prefixedSkills.has(key)) return true;
        continue;
      }
      if (entryKey !== relKey || existsSync(candidate)) continue;
      const candidateSkill = findSkillRoot(candidate);
      if (candidateSkill && existsSync(join(candidateSkill, 'SKILL.md'))) continue;
      if (skills.mentionedSkills.has(key)) return true;
    }
  }
  return false;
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
      return [];
  }
  return [...new Set(paths.filter((path) => typeof path === 'string' && path).map((path) => resolve(cwd, path)))];
}

function latestAgyUserInput(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return undefined;
  let fd;
  try {
    fd = openSync(transcriptPath, 'r');
    let end = fstatSync(fd).size;
    let suffix = Buffer.alloc(0);
    while (end > 0) {
      const chunk = Buffer.allocUnsafe(Math.min(end, 4096));
      end -= chunk.length;
      readSync(fd, chunk, 0, chunk.length, end);
      const data = Buffer.concat([chunk, suffix]);
      const lines = data.toString('utf8').split('\n');
      const firstComplete = end === 0 ? 0 : 1;
      for (let i = lines.length - 1; i >= firstComplete; i--) {
        if (!lines[i].includes('USER_EXPLICIT') || !lines[i].includes('USER_INPUT')) continue;
        const row = JSON.parse(lines[i]);
        if (row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT') return row;
      }
      const firstNewline = data.indexOf(10);
      suffix = firstNewline < 0 ? data : data.subarray(0, firstNewline);
    }
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR' && !(error instanceof SyntaxError)) throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function markTurn(payload, sessionId, cwd, now, isAgy) {
  // PreInvocation also runs after tool calls. Only a new explicit user entry
  // can advance an Antigravity turn after the first invocation.
  const agyInput = isAgy && latestAgyUserInput(payload.transcriptPath);
  const agyTurn = agyInput ? `${agyInput.created_at}/${agyInput.step_index}` : undefined;
  const arrivedAt = Date.parse(agyInput?.created_at);
  const turnStartMs = Number.isFinite(arrivedAt) ? Math.min(arrivedAt, now) : now;
  const previous = readSession(sessionId);
  if (previous.turnStartMs > turnStartMs) return;
  if (isAgy && previous.turnStartMs !== undefined &&
    (agyTurn ? previous.agyTurn === agyTurn : payload.invocationNum > 0)) return;
  const workspace = cwd ? workspaceRoots(canonical(cwd)).next().value : undefined;
  writeSession(sessionId, {
    turnStartMs,
    updatedAt: Date.now(),
    lastWorkspace: workspace ?? cwd ?? previous.lastWorkspace ?? null,
    agyTurn: agyTurn ?? previous.agyTurn ?? null,
  });
}

function workingDirectory(payload) {
  if (typeof payload.cwd === 'string' && payload.cwd) return resolve(payload.cwd);
  if (typeof payload.workspace === 'string' && payload.workspace) return resolve(payload.workspace);
  return isAgyPluginCwd ? undefined : hostCwd;
}

function guard(payload, now, event, isAgy) {
  const sessionId = [payload.conversationId, payload.conversation_id, payload.session_id,
    payload.sessionId, payload.trajectoryId].find((id) => typeof id === 'string' && id) ?? 'default';
  const eventCwd = workingDirectory(payload);
  if (event === 'turn' || event === 'UserPromptSubmit' || event === 'PreInvocation') {
    markTurn(payload, sessionId, eventCwd, now, isAgy);
    return {};
  }
  if (!isPreTool(event)) return {};
  let session = eventCwd ? undefined : readSession(sessionId);
  const cwd = eventCwd ?? session?.lastWorkspace ?? hostCwd;
  const targets = writeTargets(payload, cwd).map(controlledTarget).filter(Boolean);
  if (!targets.length) return allow(isAgy);
  session ??= readSession(sessionId);
  const evaluated = new Map();
  for (const target of targets) {
    let hasCompliantSheet = false;
    let hasInvalidLinks = false;
    let matched = false;
    for (const { root, path } of changeSheets(target, cwd, session.lastWorkspace)) {
      if (!evaluated.has(path)) evaluated.set(path, parseSheet(readText(path)));
      const sheet = evaluated.get(path);
      if (!sheet) continue;
      if (sheet.invalid) {
        hasInvalidLinks = true;
        continue;
      }
      hasCompliantSheet = true;
      matched = matchesTarget(sheet, root, target);
      if (matched) break;
    }
    if (matched) continue;
    const cause = hasCompliantSheet ? '现有五栏变更单未覆盖目标路径 ' + target.identities[0].rel : '无五栏合规变更单';
    const repair = hasInvalidLinks
      ? '五栏变更单的关联反馈格式无效。请在 .work/changes/ 修正为规范目标/完整单号，多条用逗号分隔。'
      : cause + '。读 agent-easy/SKILL.md，先在 .work/changes/ 立齐覆盖所有目标路径的五栏单再改。';
    const reason = 'DENY [agent-easy]: ' + repair;
    if (isAgy) return { decision: 'deny', reason };
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
  }
  return allow(isAgy);
}

function readInput() {
  let timeout;
  const input = new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    timeout = setTimeout(() => reject(new Error('Hook input timed out')), inputTimeoutMs);
    process.stdin.on('data', (chunk) => {
      if (size + chunk.length > maxInputBytes) {
        process.stdin.pause();
        reject(new Error('Hook input exceeded size limit'));
        return;
      }
      size += chunk.length;
      chunks.push(chunk);
    });
    process.stdin.once('error', reject);
    process.stdin.once('end', () => resolve(Buffer.concat(chunks, size).toString('utf8')));
  });
  return input.finally(() => clearTimeout(timeout));
}

async function main() {
  let raw = '';
  let event = cliEvent;
  let isAgy = isAgyContext;
  try {
    const now = Date.now();
    raw = (await readInput()).replace(/^\uFEFF/, '');
    const payload = JSON.parse(raw || '{}') ?? {};
    const hookEvent = payload.hookEventName ?? payload.hook_event_name;
    event ??= hookEvent;
    isAgy ||= hookEvent === 'PreInvocation' || Object.hasOwn(payload, 'toolCall') || Object.hasOwn(payload, 'trajectoryId');
    writeSync(1, JSON.stringify(guard(payload, now, event, isAgy)) + '\n');
  } catch {
    try {
      const agyPayload = /"(?:toolCall|trajectoryId)"/.test(raw);
      writeSync(1, JSON.stringify(allow(isPreTool(event) && (isAgy || agyPayload))) + '\n');
    } finally {
      process.exit(0);
    }
  }
}

await main();
