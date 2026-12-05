import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync,
  rmSync, rmdirSync, statSync, writeFileSync, writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const home = homedir();
const skillDirectory = dirname(dirname(fileURLToPath(import.meta.url)));
const runtime = process.env.AGENT_EASY_RUNTIME ?? skillDirectory;
const cacheRoot = join(home, '.agents', '.cache');
const cache = join(cacheRoot, 'agent-easy');
const mappingDir = join(cache, 'workspaces');
const receiptDir = join(cache, 'rule-reads');
const ticketDir = join(cache, 'rule-requests');
const lockDir = join(cache, 'locks');
const files = ['SKILL.md', '通用规范.md', 'skill与提示词.md', '工具.md', '反馈与闭环.md'];
const ticketLifetimeMs = 10 * 60 * 1000;
const maxInputBytes = 32 * 1024 * 1024;
const promptNames = new Set(['gemini.md', 'claude.md', 'agents.md']);
const codeExtensions = new Set('.ps1,.sh,.bash,.cmd,.bat,.py,.js,.mjs,.cjs,.ts,.tsx,.jsx,.go,.rs,.java,.c,.cpp,.h,.cs,.exe,.dll,.wasm,.png,.jpg,.svg,.lock'.split(','));
const configNames = new Set('settings.json,hooks.json,plugins.json,skills.json,package.json,tsconfig.json,workflow.json'.split(','));
const docExtensions = new Set(['.md', '.mdc', '.txt', '.yaml', '.yml', '.json']);
const exemptPath = /\/(?:\.work\/(?:changes|reports|tmp)|clean|\.git|node_modules|\.agents\/(?:\.cache|backups))\//;
const codeDirectory = /\/(?:scripts|tools|src|dist|build|bin|test|tests)\//;
const agyMount = /\/\.gemini\/config\/plugins\/agent-easy-guard(?:\/|$)/i;
const canonicalPaths = new Map();

const slash = path => path.replaceAll('\\', '/');
const pathKey = path => slash(path).toLowerCase();
const fileKey = process.platform === 'win32' ? pathKey : slash;
const skillMounts = new Set(['.agents', '.claude'].map(host => fileKey(join(home, host, 'skills'))));
const hash = value => createHash('sha256').update(value).digest('hex');
const validId = id => typeof id === 'string' && id !== '' && id.trim() === id &&
  id.toLowerCase() !== 'default' && !id.includes('\0');
const absolutePath = path => typeof path === 'string' && !path.includes('\0') && isAbsolute(path) &&
  (process.platform !== 'win32' || /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(path));
const allow = host => host === 'agy' ? { decision: 'allow' } : {};
const deny = (host, reason) => host === 'agy' ? { decision: 'deny', reason }
  : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
const readFailure = '无法读取或登记当前规范，请检查守卫安装后重试原写入。';
const sessionFailure = '无法确认写入的会话或工作区，请恢复原会话与工作区后重试写入。';

function canonical(path) {
  if (!canonicalPaths.has(path)) {
    let physical;
    try {
      physical = realpathSync.native(path);
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
      const parent = dirname(path);
      physical = parent === path ? path : join(canonical(parent), basename(path));
    }
    canonicalPaths.set(path, physical);
  }
  return canonicalPaths.get(path);
}

function exemptFileName(path) {
  const name = basename(path).toLowerCase();
  return codeExtensions.has(extname(name)) || configNames.has(name);
}

const exempt = path => exemptPath.test(pathKey(path)) || exemptFileName(path);

function findSkillRoot(path) {
  if (basename(path).toLowerCase() === 'skill.md') return dirname(path);
  if (!docExtensions.has(extname(path).toLowerCase())) return undefined;
  for (let dir = dirname(path); dirname(dir) !== dir; dir = dirname(dir)) {
    if (fileKey(dir) === fileKey(home)) break;
    if (statSync(join(dir, 'SKILL.md'), { throwIfNoEntry: false })?.isFile() ||
      (skillMounts.has(fileKey(dirname(dir))) && statSync(dir, { throwIfNoEntry: false })?.isDirectory())) return dir;
  }
}

function controlledTarget(path) {
  if (exempt(path)) return;
  const physical = canonical(path);
  if (exempt(physical)) return;
  for (const variant of new Set([path, physical])) {
    const skill = findSkillRoot(variant);
    if (skill && codeDirectory.test('/' + pathKey(relative(skill, variant)))) continue;
    if (skill || promptNames.has(basename(variant).toLowerCase()) || /\/\.agents\/agents\/.+/.test(pathKey(variant))) {
      return { physical, skill: skill && canonical(skill) };
    }
  }
}

function findRepoRoot(start) {
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir;
    if (dirname(dir) === dir) return;
  }
}

function contains(root, path) {
  const rel = slash(relative(root, path));
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('../');
}

function uniquePaths(paths) {
  return [...new Map(paths.map(path => [fileKey(path), path])).values()];
}

function existingDirectory(path) {
  if (absolutePath(path) && statSync(path, { throwIfNoEntry: false })?.isDirectory()) return canonical(path);
}

function physicalRoot(path) {
  return findRepoRoot(path) ?? path;
}

function eventWorkspace(payload, host) {
  const listed = host === 'agy' && Array.isArray(payload.workspacePaths)
    ? uniquePaths(payload.workspacePaths.map(existingDirectory).filter(path => path && !agyMount.test(slash(path)))) : [];
  const candidate = existingDirectory(payload.cwd) ?? (host === 'agy' ? existingDirectory(payload.workspace) : undefined);
  const explicit = candidate && !agyMount.test(slash(candidate)) ? candidate : undefined;
  if (explicit && !listed.some(root => contains(root, explicit))) listed.push(explicit);
  const single = listed.length === 1 ? listed[0] : undefined;
  const cwd = explicit ?? single;
  return { cwd, directories: listed, roots: uniquePaths(listed.map(physicalRoot)), source: single ? cwd : undefined };
}

function withCachedWorkspace(context, session) {
  if (context.cwd || context.roots.length || !session) return context;
  const cwd = cachedWorkspace(session);
  return cwd ? { ...context, cwd, roots: [physicalRoot(cwd)] } : context;
}

function workspaceFor({ physical, skill }, roots) {
  const parent = dirname(physical);
  const workspace = findRepoRoot(parent) ??
    roots.filter(root => contains(root, physical)).sort((a, b) => b.length - a.length)[0];
  if (workspace) return workspace;
  for (let dir = skill ?? parent; ; dir = dirname(dir)) {
    if (statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return dir;
    if (dirname(dir) === dir) throw new Error('工作区不可用');
  }
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if (!(error instanceof SyntaxError) && !['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
  }
}

function writeJson(path, data, exclusive = false) {
  const temporary = join(dirname(path), '.' + randomUUID() + '.tmp');
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(temporary, JSON.stringify(data), { flag: 'wx', mode: 0o600, flush: true });
    if (exclusive) linkSync(temporary, path);
    else renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function abandonedOwner(owner) {
  const pid = /^([1-9]\d*)-[\da-f-]{36}$/.exec(owner)?.[1];
  if (!pid) return false;
  try {
    process.kill(Number(pid), 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

async function withLocks(keys, operation) {
  mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const token = process.pid + '-' + randomUUID();
  const acquired = [];
  const staging = join(lockDir, token);
  const deadline = Date.now() + 2000;
  try {
    for (const key of [...new Set(keys)].sort()) {
      const path = join(lockDir, key);
      mkdirSync(staging, { mode: 0o700 });
      writeFileSync(join(staging, token), '', { flag: 'wx', mode: 0o600 });
      for (;;) {
        try {
          // The owner and directory become visible together.
          renameSync(staging, path);
          acquired.push(path);
          break;
        } catch (error) {
          if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
          try {
            const [owner] = readdirSync(path);
            const abandoned = owner && abandonedOwner(owner);
            if (abandoned) rmSync(join(path, owner), { force: true });
            if (!owner || abandoned) rmdirSync(path);
          } catch (error) {
            if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES'].includes(error.code)) throw error;
          }
          if (Date.now() >= deadline) throw new Error('守卫缓存锁超时');
          await delay(20);
        }
      }
    }
    return operation();
  } finally {
    for (const path of [...acquired.reverse(), staging]) {
      rmSync(join(path, token), { force: true });
      try { rmdirSync(path); }
      catch (error) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
      }
    }
  }
}

const optionalId = value => validId(value) ? value : undefined;

function eventSession(payload, host) {
  const sessionId = host === 'agy' ? [payload.conversationId, payload.trajectoryId].find(validId)
    : optionalId(payload.session_id);
  if (!sessionId) return;
  return {
    host, sessionId,
    agentId: host === 'agy' || payload.agent_id === sessionId ? undefined : optionalId(payload.agent_id),
    turnId: host === 'agy' ? undefined : optionalId(payload.turn_id),
  };
}

const mappingKey = (host, identity) => hash(host + '\0' + identity);

async function rememberWorkspace(session, cwd) {
  const { host, sessionId, agentId, turnId } = session;
  const identities = new Set([sessionId, agentId, turnId].filter(Boolean));
  await withLocks([...identities].map(id => mappingKey(host, id)), () => {
    for (const id of identities) {
      const key = mappingKey(host, id);
      const path = join(mappingDir, key + '.json');
      const codexParent = host === 'codex' && id === sessionId;
      if (codexParent && !agentId && !cwd) continue;
      const next = codexParent ? { cwd: cwd ?? null, sessionId } : { cwd: cwd ?? null, sessionId, agentId, turnId };
      const old = readJson(path);
      const exactTurn = !codexParent && id === turnId;
      const distinctDirectories = old?.cwd && cwd && fileKey(old.cwd) !== fileKey(cwd);
      const differentParentRoot = codexParent && distinctDirectories &&
        fileKey(physicalRoot(old.cwd)) !== fileKey(physicalRoot(cwd));
      const collision = old && (old.sessionId !== sessionId || old.agentId !== agentId ||
        (exactTurn && (old.turnId !== turnId || distinctDirectories)));
      // A child or a conflicting root cannot provide provenance through the parent alias.
      const ambiguous = host !== 'agy' && old?.cwd === null && !old.agentId && !old.turnId;
      if (ambiguous) continue;
      if ((codexParent && agentId) || differentParentRoot || collision) writeJson(path, { cwd: null, sessionId });
      else if (JSON.stringify(old) !== JSON.stringify(next)) writeJson(path, next);
    }
  });
}

function legacyAgyWorkspace(sessionId) {
  // Older installations cached only the working directory, keyed by the exact session.
  const key = join(cache, 'sessions', hash(sessionId).slice(0, 32));
  const legacy = readJson(join(cacheRoot, 'agent-easy-turns.json'));
  const entries = [Object.hasOwn(legacy ?? {}, sessionId) ? legacy[sessionId] : undefined, readJson(key + '.json')];
  if (existsSync(key + '.jsonl')) {
    for (const line of readFileSync(key + '.jsonl', 'utf8').split('\n')) {
      try { entries.push(JSON.parse(line)); } catch { /* Ignore malformed legacy rows. */ }
    }
  }
  let best;
  const order = row => [row.turnStartMs, row.updatedAt].map(value => Number.isFinite(value) ? value : -Infinity);
  for (const row of entries) {
    if (!absolutePath(row?.lastWorkspace)) continue;
    const [time, updated] = order(row);
    const [previous, previousUpdate] = best ? order(best) : [-Infinity, -Infinity];
    if (!best || time > previous || (time === previous && (updated > previousUpdate ||
      (updated === previousUpdate && row.lastWorkspace > best.lastWorkspace)))) best = row;
  }
  return existingDirectory(best?.lastWorkspace);
}

function cachedWorkspace(session) {
  const { host, sessionId, agentId, turnId } = session;
  for (const id of new Set([turnId, agentId, sessionId].filter(Boolean))) {
    const record = readJson(join(mappingDir, mappingKey(host, id) + '.json'));
    if (record?.sessionId === sessionId && record.agentId === agentId && (!turnId || turnId === record.turnId)) {
      return existingDirectory(record.cwd);
    }
  }
  if (host === 'agy') return legacyAgyWorkspace(sessionId);
}

function currentRules() {
  const version = createHash('sha256');
  const length = Buffer.alloc(8);
  const parts = [];
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (const name of files) {
    const path = join(skillDirectory, name);
    if (!lstatSync(path).isFile()) throw new Error('规范文件不可用');
    const body = readFileSync(path);
    if (!decoder.decode(body).trim()) throw new Error('规范文件为空');
    for (const bytes of [Buffer.from(name), body]) {
      length.writeBigUInt64BE(BigInt(bytes.length));
      version.update(length).update(bytes);
    }
    if (parts.length) parts.push(Buffer.from('\n'));
    parts.push(Buffer.from('【' + name + '】\n'), body);
  }
  return { version: version.digest('hex'), bytes: Buffer.concat(parts) };
}

const scopeKey = ({ host, sessionId, agentId }, root, version) =>
  hash(JSON.stringify([host, sessionId, agentId ?? null, fileKey(root), version]));
const scopesFor = (session, roots, version) => roots.map(root => [scopeKey(session, root, version), root]);
const received = key => lstatSync(join(receiptDir, key), { throwIfNoEntry: false })?.isDirectory() === true;

function markReceived(scopes) {
  mkdirSync(receiptDir, { recursive: true, mode: 0o700 });
  for (const [key] of scopes) mkdirSync(join(receiptDir, key), { recursive: true, mode: 0o700 });
}

const readRulesFlag = '--read-rules';
let outputStarted = false;

function writeOutput(bytes) {
  outputStarted = true;
  for (let offset = 0; offset < bytes.length;) {
    const count = writeSync(1, bytes, offset, bytes.length - offset);
    if (count <= 0) throw new Error('标准输出短写');
    offset += count;
  }
}

const respond = data => writeOutput(Buffer.from(JSON.stringify(data) + '\n'));

function requestRead({ host, sessionId, agentId }, scopes, version) {
  const command = process.env.AGENT_EASY_READ_COMMAND;
  const tokens = command?.split(' ') ?? [];
  if (tokens.length !== 2 || tokens.some(token =>
    !absolutePath(token) || !/^[\p{L}\p{N}_.:/\\~@-]+$/u.test(token))) return readFailure;
  const ticket = randomBytes(16).toString('hex');
  writeJson(join(ticketDir, ticket), {
    host, sessionId, agentId, roots: scopes.map(([, root]) => root), version,
    runtime: fileKey(canonical(runtime)), expiresAt: Date.now() + ticketLifetimeMs,
  }, true);
  return '请先运行下面的命令读取规范，再重试写入。\n' + command + ' ' + readRulesFlag + ' ' + ticket;
}

function validTicket(ticket, version) {
  if (!ticket || !['agy', 'claude', 'codex'].includes(ticket.host) ||
    !validId(ticket.sessionId) || (ticket.agentId !== undefined && !validId(ticket.agentId)) ||
    !Array.isArray(ticket.roots) || !ticket.roots.length ||
    ticket.roots.some(root => !existingDirectory(root) || fileKey(canonical(root)) !== fileKey(root)) ||
    ticket.runtime !== fileKey(canonical(runtime)) || ticket.version !== version ||
    !Number.isSafeInteger(ticket.expiresAt) || ticket.expiresAt <= Date.now()) return false;
  const claude = process.env.CLAUDE_CODE_SESSION_ID;
  const codex = process.env.CODEX_THREAD_ID;
  if (claude && (ticket.host !== 'claude' || claude !== ticket.sessionId)) return false;
  return !codex || (ticket.host === 'codex' && codex === (ticket.agentId ?? ticket.sessionId));
}

function isActiveRuntime() {
  const active = readJson(join(runtime, '..', '..', 'agent-easy-install', 'active.json'));
  return active?.installed === true && active.version === basename(runtime);
}

async function readRequestedRules(args) {
  if (args.length !== 2 || !/^[\da-f]{32}$/.test(args[1]) || !isActiveRuntime()) throw new Error('无效票据');
  const path = join(ticketDir, args[1]);
  const rules = currentRules();
  const ticket = readJson(path);
  if (!validTicket(ticket, rules.version)) throw new Error('无效票据');
  const scopes = scopesFor(ticket, ticket.roots, rules.version);
  await withLocks(scopes.map(([key]) => key), () => {
    const current = readJson(path);
    if (!isActiveRuntime() || !validTicket(current, rules.version)) throw new Error('无效票据');
    writeOutput(rules.bytes);
    if (!current.consumed) {
      if (!isActiveRuntime()) throw new Error('守卫运行体已更新');
      markReceived(scopes);
      writeJson(path, { ...current, consumed: true });
    }
  });
}

const loadSkill = /^(?:(?:please|请)\s*)?(?:(?:use|load|invoke)\s+|(?:使用|调用|加载|用)\s*|(?=\$))[$"'\x60]?agent-easy(?=$|[\s，。,.!?；;!?、的"'\x60]|\p{Script=Han})["'\x60]?\s*(?:插件|技能)?\s*/iu;
const requestPrefix = /^(?:(?:请|帮我|给我|麻烦|现在|我们来|开始|继续|直接)\s*|(?:please|can you|could you|let's|start to|continue to)\s+)*/iu;
const managedAction = /做|改|换|写|加|增|建|新建|新增|开发|创建|实现|更新|调整|优化|修|审|评审|重构|重写|检查|核对|编写|设计|制作|补全|移除|删除|\b(?:review|audit|edit|modify|update|implement|develop|write|create|add|fix|revise|refactor|change|remove|delete)\b/iu;
const managedCategory = /(?:^|[^\p{L}\p{N}_-]|\p{Script=Han})(?:skills?|mcp|plugins?|prompts?|agent(?:\s+instruction|\s+config)s?)(?=$|[^\p{L}\p{N}_-]|\p{Script=Han})|技能|插件|提示词|守卫|全局指令|工具\s*(?:说明|描述|回包|schema|参数)/iu;
const directiveExclusion = /^(?:(?:检查|审(?:查|阅)?|review|audit|check)\s*(?:(?:一下|这些|这份|the|this)\s*)?(?:日志|帮助|工具回显|示例|logs?\b|(?:tool\s+)?help\b|examples?\b)|(?:把|将)\s*.*(?:当作|作为)(?:例子|示例))/iu;
const referenceLookup = /^(?:检查.*(?:里|中).*(?:引用|用法)|(?:check|review)\s+(?:the\s+)?(?:references?|usage)\b)/iu;
const mcpSchema = /\bmcp\b.{0,48}(?:\bschema\b|参数结构)|(?:\bschema\b|参数结构).{0,48}\bmcp\b/iu;

function managedClause(action) {
  const unquoted = action.replace(/\x60[^\x60]*\x60|"[^"]*"|'[^']*'|“[^”]*”|「[^」]*」/gu,
    quoted => ' '.repeat(quoted.length));
  const [operative] = unquoted.split(/[,，：]|:(?!\/)/u, 1);
  const head = action.slice(0, operative.length);
  if (directiveExclusion.test(head) || referenceLookup.test(head) || /谁\s*[？?]?\s*$/u.test(operative)) return;
  const verb = managedAction.exec(operative);
  if (verb && (verb.index === 0 || /^[把将给]/u.test(operative))) return head;
}

function namedPaths(body) {
  const entries = new Set();
  const names = /(\p{Script=Han}*@)?(?:\x60([^\x60\r\n]+)\x60|"([^"\r\n]+)"|'([^'\r\n]+)')|([^\s\x60"'<>|\[\]()<>{}，。；：、！？]+)/gu;
  for (const [, reference, code, quoted, single, token] of body.matchAll(names)) {
    const path = ((reference ?? '') + (code ?? quoted ?? single ?? token))
      .replace(/^\*+|[*,.;!?]+$/g, '').replace(/^@/, '').replace(/#L\d+(?:-L\d+)?$/i, '')
      .replace(/(\.(?:mdc?|txt|ya?ml|json))(?=改|删|移|写|补|里的|中的).*$/iu, '$1');
    if (path.includes('/') || docExtensions.has(extname(path).toLowerCase()) || code || quoted || single) entries.add(path);
  }
  // Unquoted paths can contain spaces when the path starts with a directory and ends in a document name.
  for (const [path] of body.matchAll(/(?:[^\s\x60"'<>|\[\]()<>{}，。；：、！？]+\/)[^\x60"'<>|\[\]()<>{}，。；：、！？\r\n]*?\.(?:mdc?|txt|ya?ml|json)(?=$|[\s,.;!?]|改|删|移|写|补|里的|中的)/giu)) {
    entries.add(path.replace(/^@/, ''));
  }
  return [...entries].filter(entry => !/^(?:\p{Script=Han}+@?)?[a-z][a-z\d+.-]+:\/\//iu.test(entry));
}

function* adjoiningPaths(entry, candidatesFor) {
  const reference = /^\p{Script=Han}+@(.+)$/u.exec(entry)?.[1];
  if (reference) {
    yield reference;
    return;
  }
  const prefix = /^\p{Script=Han}+/u.exec(entry)?.[0] ?? '';
  for (let offset = 1; offset <= prefix.length; offset++) {
    const suffix = entry.slice(offset);
    if (!suffix) break;
    if (isAbsolute(suffix) || suffix.startsWith('~/')) {
      yield suffix;
      continue;
    }
    const separator = suffix.indexOf('/');
    if (separator < 0 || candidatesFor(suffix.slice(0, separator))
      .some(path => statSync(path, { throwIfNoEntry: false })?.isDirectory())) yield suffix;
  }
}

function pathCandidates(context, entry) {
  if (entry.startsWith('~/')) return [resolve(home, entry.slice(2))];
  if (absolutePath(entry) || context.cwd) return [resolve(context.cwd ?? home, entry)];
  const matches = new Map();
  const parents = new Map();
  for (const base of context.directories) {
    const path = resolve(base, entry);
    if (!contains(base, path)) continue;
    if (existsSync(path)) matches.set(fileKey(canonical(path)), path);
    else {
      const parent = existingDirectory(dirname(path));
      if (parent) parents.set(fileKey(parent), path);
    }
  }
  return [...(matches.size ? matches : parents).values()];
}

function namedWorkspace(path, roots, schema) {
  if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
    const physical = canonical(path);
    if (/(?:^|\/)(?:skills|plugins)\/[^/]+\/?$/i.test(slash(path)) ||
      skillMounts.has(fileKey(path)) || /\/\.agents\/agents$/.test(pathKey(path))) {
      if (!exempt(join(path, 'scope.md')) && !exempt(join(physical, 'scope.md'))) {
        return workspaceFor({ physical, skill: physical }, roots);
      }
      return;
    }
    path = join(path, 'scope.md');
  }
  if (schema && codeExtensions.has(extname(path).toLowerCase()) &&
      !exemptPath.test(pathKey(path)) && existingDirectory(dirname(path))) {
    const physical = canonical(path);
    if (!exemptPath.test(pathKey(physical))) return workspaceFor({ physical }, roots);
  }
  const target = controlledTarget(path);
  if (target) return workspaceFor(target, roots);
}

function earlyWorkspaces(prompt, context) {
  if (typeof prompt !== 'string' || !context.roots.length) return [];
  const wrapped = /^\s*<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>(?:\s*<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>)?\s*$/.exec(prompt);
  const prose = slash(wrapped?.[1] ?? prompt).replace(/^[ \t]*(?:\x60{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?(?:^[ \t]*(?:\x60{3,}|~{3,})[^\r\n]*|(?![\s\S]))/gm, '')
    .replace(/<tool_(result|output)\b[^>]*>[\s\S]*?<\/tool_\1>/gi, '').replace(/^[ \t]*>.*$/gm, '');
  const roots = [];
  for (const line of prose.split(/[\r\n；;。]+/)) {
    const body = line.trim().replace(/^[-*]\s+/, '');
    const invocation = loadSkill.exec(body);
    const afterInvocation = invocation ? body.slice(invocation[0].length).replace(/^(?:to\s+|来\s*)/iu, '') : body;
    const action = afterInvocation.replace(requestPrefix, '');
    const clause = invocation && !action ? '' : managedClause(action);
    if (clause === undefined) continue;
    const schema = mcpSchema.test(clause);
    const entries = namedPaths(body);
    const named = [];
    const candidatesFor = entry => pathCandidates(context, entry);
    for (const entry of entries) {
      const candidates = candidatesFor(entry);
      if (candidates.length > 1) continue;
      const [path] = candidates;
      let root = path && namedWorkspace(path, context.roots, schema);
      if (!root && (!path || !existsSync(path))) {
        for (const suffix of adjoiningPaths(entry, candidatesFor)) {
          const matches = candidatesFor(suffix);
          if (matches.length > 1) break;
          const [resolved] = matches;
          root = resolved && namedWorkspace(resolved, context.roots, schema);
          if (root) break;
        }
      }
      if (root) named.push(root);
    }
    roots.push(...named);
    const explicitPath = entries.some(entry => entry.includes('/') || docExtensions.has(extname(entry).toLowerCase()));
    if (!named.length && context.cwd && context.roots.length === 1 &&
      (invocation || schema || (!explicitPath && managedCategory.test(clause)))) {
      roots.push(context.roots[0]);
    }
  }
  return uniquePaths(roots);
}

function writeTargets(payload, host) {
  const call = host === 'agy' ? payload.toolCall : undefined;
  const input = call?.args ?? payload.tool_input;
  let paths;
  switch (call?.name ?? payload.tool_name) {
    case 'edit_file':
    case 'write_file':
    case 'replace_file_content':
    case 'multi_replace_file_content':
      if (host === 'agy') paths = [input?.Path, input?.TargetFile];
      break;
    case 'Edit':
    case 'Write':
    case 'MultiEdit':
      if (host === 'claude') paths = [input?.file_path];
      break;
    case 'apply_patch': {
      if (host !== 'codex') break;
      const patch = typeof input === 'string' ? input : input?.command ?? input?.patch;
      if (typeof patch === 'string') {
        paths = [...patch.matchAll(/^\*\*\* (?:(?:Update|Add|Delete) File|Move to):[ \t]*(.+)$/gm)]
          .map(match => match[1].trim());
      }
      break;
    }
  }
  return paths?.filter(path => typeof path === 'string' && path && !path.includes('\0')) ?? [];
}

async function handleTurn(payload, session, context) {
  if (!session) return respond({});
  const resolved = withCachedWorkspace(context, session);
  if (context.roots.length || session.host !== 'agy' || Array.isArray(payload.workspacePaths)) {
    await rememberWorkspace(session, context.source);
  }
  const roots = earlyWorkspaces(session.host === 'agy' ? payload.lastUserInput : payload.prompt, resolved);
  if (!roots.length) return respond({});
  const rules = currentRules();
  const scopes = scopesFor(session, roots, rules.version);
  await withLocks(scopes.map(([key]) => key), () => {
    const unread = scopes.filter(([key]) => !received(key));
    if (!unread.length) return respond({});
    const text = rules.bytes.toString('utf8');
    respond(session.host === 'agy' ? { injectSteps: [{ systemMessage: { systemMessage: text } }] }
      : { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } });
    markReceived(unread);
  });
}

async function handleWrite(payload, host) {
  const paths = writeTargets(payload, host);
  if (!paths.length) return respond(allow(host));
  const session = eventSession(payload, host);
  const context = eventWorkspace(payload, host);
  const { cwd, roots: workspaces } = withCachedWorkspace(context, session);
  const actionable = cwd ? paths : paths.filter(path => !exemptFileName(path));
  if (!cwd && actionable.some(path => !absolutePath(path))) return respond(deny(host, sessionFailure));
  if (session && context.roots.length) {
    await rememberWorkspace(session, context.source);
  }
  const targets = actionable.map(path => controlledTarget(resolve(cwd ?? home, path))).filter(Boolean);
  if (!targets.length) return respond(allow(host));
  if (!session) return respond(deny(host, sessionFailure));
  const roots = uniquePaths(targets.map(target => workspaceFor(target, workspaces)));
  const rules = currentRules();
  const scopes = scopesFor(session, roots, rules.version);
  await withLocks(scopes.map(([key]) => key), () => {
    const unread = scopes.filter(([key]) => !received(key));
    respond(unread.length ? deny(host, requestRead(session, unread, rules.version)) : allow(host));
  });
}

function readInput() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    function finish(error) {
      clearTimeout(timer);
      process.stdin.pause();
      process.stdin.off('data', receive);
      if (error) reject(error);
      else resolve(Buffer.concat(chunks, size).toString('utf8').replace(/^\uFEFF/, ''));
    }
    function receive(chunk) {
      size += chunk.length;
      if (size > maxInputBytes) finish(new Error('守卫输入超过大小上限'));
      else chunks.push(chunk);
    }
    const timer = setTimeout(() => finish(new Error('守卫输入超时')), 3000);
    process.stdin.on('data', receive);
    process.stdin.once('error', finish);
    process.stdin.once('end', () => finish());
  });
}

const args = process.argv.slice(2);
const argument = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
const configuredHost = args.includes('--antigravity') || agyMount.test(slash(process.argv[1] ?? ''))
  ? 'agy' : argument('--host');

async function main() {
  if (args[0] === readRulesFlag) {
    try {
      await readRequestedRules(args);
    } catch {
      writeSync(2, '读规命令无效或输出未完成，请重试原写入获取读规命令。\n');
      process.exitCode = 1;
    }
    return;
  }

  let host = configuredHost;
  let event = argument('--event');
  try {
    const payload = JSON.parse((await readInput()) || '{}') ?? {};
    const hookEvent = payload.hookEventName ?? payload.hook_event_name;
    host ??= hookEvent === 'PreInvocation' || payload.toolCall || payload.conversationId || payload.trajectoryId
      ? 'agy' : payload.tool_name === 'apply_patch' || payload.turn_id ? 'codex' : 'claude';
    event ??= hookEvent === 'PreToolUse' ? 'pre-tool' : ['PreInvocation', 'UserPromptSubmit'].includes(hookEvent) ? 'turn' : undefined;
    if (event === 'turn') await handleTurn(payload, eventSession(payload, host), eventWorkspace(payload, host));
    else if (event === 'pre-tool') await handleWrite(payload, host);
    else respond({});
  } catch {
    if (outputStarted) process.exitCode = 1;
    else {
      try { respond(event === 'pre-tool' ? deny(host, readFailure) : {}); }
      catch { process.exitCode = 1; }
    }
  }
}

await main();
