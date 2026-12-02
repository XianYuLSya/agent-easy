import {
  closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync,
  realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';

const home = homedir();
const fallbackWorkspace = 'D:/Work/xiayuls_workflow';
const cacheFile = join(home, '.agents', '.cache', 'agent-easy-turns.json');
const promptNames = new Set(['gemini.md', 'claude.md', 'agents.md']);
const codeExtensions = new Set('.ps1,.sh,.bash,.cmd,.bat,.py,.js,.mjs,.cjs,.ts,.tsx,.jsx,.go,.rs,.java,.c,.cpp,.h,.cs,.exe,.dll,.wasm,.png,.jpg,.svg,.lock'.split(','));
const configNames = new Set('settings.json,hooks.json,plugins.json,skills.json,package.json,tsconfig.json,workflow.json'.split(','));
const docExtensions = new Set(['.md', '.mdc', '.txt', '.yaml', '.yml', '.json']);
const exemptPath = /\/(?:\.work\/(?:changes|reports|tmp)|clean|\.git|node_modules|\.agents\/(?:\.cache|backups))\//;
const codeDirectory = /\/(?:scripts|tools|src|dist|build|bin|test|tests)\//;
const heading = /^\s*(?:#{1,6}\s+|[-+*]\s+|\d+[.)]\s+)?(?:\*\*)?(改前|改后|改动原因|痛点|期望结果)(?=[\s*：:、]|$)/gm;
const canonicalPaths = new Map();

const slash = (path) => path.replaceAll('\\', '/');
const pathKey = (path) => slash(path).toLowerCase();

function readText(path) {
  try {
    return readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return '';
  }
}

function cacheEntries() {
  const raw = readText(cacheFile);
  return Object.assign(Object.create(null), raw ? JSON.parse(raw) : {});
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
    if (pathKey(dir) === pathKey(home) || pathKey(dir) === 'd:/work') break;
    if (existsSync(join(dir, 'SKILL.md'))) return dir;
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
    const rel = skillRoot && pathKey(relative(skillRoot, variant));
    if (rel && codeDirectory.test('/' + rel)) continue;
    if (promptNames.has(name)) {
      identities.push({ rel: name });
      continue;
    }
    if (skillRoot) {
      const names = [basename(skillRoot).toLowerCase()];
      if (!rel.includes('/')) {
        const frontmatter = /^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(readText(join(skillRoot, 'SKILL.md')));
        const declared = /^name:[ \t]*['"]?([^'"\r\n#]+)['"]?/m.exec(frontmatter?.[1] ?? '');
        if (declared) names.push(declared[1].trim().toLowerCase());
      }
      identities.push({ rel, names });
      continue;
    }
    const agentsPath = /\/\.agents\/agents\/(.+)/.exec(pathKey(variant));
    if (agentsPath) identities.push({ rel: agentsPath[0].slice(1) });
  }
  if (identities.length) return { path, physical, identities };
}

function* workspaceRoots(start) {
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.work', 'changes'))) yield dir;
    const git = join(dir, '.git');
    if (statSync(git, { throwIfNoEntry: false })?.isFile()) {
      const pointer = /^gitdir:\s*(.+)/im.exec(readText(git));
      if (pointer) {
        const main = /^(.*)\/\.git\/worktrees\/[^/]+\/?$/i.exec(slash(resolve(dir, pointer[1].trim())));
        if (main && existsSync(join(main[1], '.work', 'changes'))) yield main[1];
      }
    }
    if (dirname(dir) === dir) return;
  }
}

function changeSheets(target, cwd, lastWorkspace) {
  const roots = new Map();
  for (const start of new Set([dirname(target.path), dirname(target.physical), cwd, canonical(cwd)])) {
    for (const root of workspaceRoots(start)) roots.set(pathKey(canonical(root)), root);
  }
  if (lastWorkspace) roots.set(pathKey(lastWorkspace), lastWorkspace);
  if (process.platform === 'win32') roots.set(pathKey(fallbackWorkspace), fallbackWorkspace);
  const sheets = [];
  for (const root of roots.values()) {
    const dir = join(root, '.work', 'changes');
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && extname(entry.name).toLowerCase() === '.md') sheets.push(join(dir, entry.name));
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

function sheetText(raw) {
  if (new Set([...raw.matchAll(heading)].map((item) => item[1])).size !== 5) return '';
  const text = pathKey(raw);
  const expanded = [];
  for (const token of text.matchAll(/[^\s`"'<>|\[\]()]+/g)) {
    if (token[0].includes('{')) expanded.push(...expandPath(token[0]));
  }
  return [text, ...expanded].join('\n');
}

function includesPath(text, value) {
  const word = /[a-z0-9_.-]/;
  for (let index = text.indexOf(value); index !== -1; index = text.indexOf(value, index + value.length)) {
    if (!word.test(text[index - 1] ?? '') && !word.test(text[index + value.length] ?? '')) return true;
  }
  return false;
}

function matchesTarget(text, { rel, names }) {
  if (!names || rel.includes('/')) return includesPath(text, rel);
  return names.some((name) => includesPath(text, name + '/' + rel) ||
    (includesPath(text, name) && includesPath(text, rel)));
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
        ? [...patch.matchAll(/^\*\*\* (?:Update|Add) File:[ \t]*(.+)$/gm)].map((match) => match[1].trim())
        : [];
      break;
    }
    default:
      return [];
  }
  return [...new Set(paths.filter((path) => typeof path === 'string' && path).map((path) => resolve(cwd, path)))];
}

function latestAgyUserInput(transcriptPath) {
  if (!transcriptPath) return undefined;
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
  mkdirSync(dirname(cacheFile), { recursive: true });
  const lock = cacheFile + '.lock';
  const temporary = join(lock, 'state.json');
  const deadline = Date.now() + 80;
  while (true) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST' || Date.now() >= deadline) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    }
  }
  try {
    const entries = cacheEntries();
    const previous = entries[sessionId];
    if (previous?.turnStartMs > turnStartMs) return;
    if (isAgy && previous && (agyTurn ? previous.agyTurn === agyTurn : payload.invocationNum > 0)) return;
    const lastWorkspace = workspaceRoots(canonical(cwd)).next().value ?? previous?.lastWorkspace;
    entries[sessionId] = { turnStartMs, lastWorkspace, agyTurn };
    const recent = Object.entries(entries).sort((a, b) => b[1].turnStartMs - a[1].turnStartMs).slice(0, 200);
    writeFileSync(temporary, JSON.stringify(Object.fromEntries(recent)));
    renameSync(temporary, cacheFile);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
    rmdirSync(lock);
  }
}

function guard(payload, now) {
  const flag = process.argv.indexOf('--event');
  const hookEvent = payload.hookEventName ?? payload.hook_event_name;
  const event = flag === -1 ? hookEvent : process.argv[flag + 1];
  const sessionId = payload.conversationId ?? payload.conversation_id ?? payload.session_id ?? payload.sessionId ?? 'default';
  const cwd = resolve(payload.cwd || process.cwd());
  if (event === 'turn' || event === 'UserPromptSubmit' || event === 'PreInvocation') {
    markTurn(payload, sessionId, cwd, now, hookEvent === 'PreInvocation');
    return {};
  }
  if (event !== 'pre-tool' && event !== 'PreToolUse') return {};
  const targets = writeTargets(payload, cwd).map(controlledTarget).filter(Boolean);
  if (!targets.length) return {};
  const session = cacheEntries()[sessionId];
  const turnStartMs = session?.turnStartMs ?? now - 15000;
  const evaluated = new Map();
  for (const target of targets) {
    const sheets = changeSheets(target, cwd, session?.lastWorkspace);
    let matched = false;
    let approved = false;
    for (const sheet of sheets) {
      if (!evaluated.has(sheet)) {
        const text = sheetText(readText(sheet));
        const mtimeMs = statSync(sheet, { throwIfNoEntry: false })?.mtimeMs;
        evaluated.set(sheet, { text, mtimeMs });
      }
      const { text, mtimeMs } = evaluated.get(sheet);
      if (!target.identities.some((identity) => matchesTarget(text, identity))) continue;
      matched = true;
      if (mtimeMs < turnStartMs) {
        approved = true;
        break;
      }
    }
    if (approved) continue;
    const rel = target.identities[0].rel;
    const shown = rel.length <= 16 ? rel : '…' + rel.slice(-15);
    const cause = !sheets.length ? '无变更单' : matched ? '变更单本轮刚改未经用户跨轮确认' : '变更单未列目标文件 ' + shown;
    const reason = 'DENY [agent-easy]: ' + cause + '。读 ~/.agents/skills/agent-easy/SKILL.md。更新 .work/changes/ 五栏单列全文件，确认后下轮再改。';
    if (payload.toolCall) return { decision: 'deny', reason };
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
  }
  return {};
}

const now = Date.now();
let payload;
try {
  payload = JSON.parse(readText(0) || '{}');
} catch {
  payload = {};
}
writeSync(1, JSON.stringify(guard(payload ?? {}, now)) + '\n');
