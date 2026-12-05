import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { feedbackTempPrefix, linkContractUrl, packageRoot, sequenceDirectory } from './layout.mjs';
import { changeRegistry, ensureDir, isTarget, pidAlive, readJson, readRegistry, stat, withLock, writeJson } from './registry.mjs';
import { git, openRouter, pinnedRoute, repository, samePath, sameRepo, titleMatches } from './router.mjs';

const { feedbackRoot, feedbackArchived, parseSheetLinks } = await import(linkContractUrl);

export const PACKAGE_VERSION = '1.0.0';
const LEGACY_CATEGORIES = ['skill', 'skills', 'mcp', 'plugin', 'plugins', 'tool', 'tools'];
const TARGET_PREFIX = /^(?:(?:skill|mcp|plugin|tool):|(?:skills?|mcp|plugins?|tools?)\/)\s*/i;
const RANDOM_TAIL = /-([a-f0-9]{4})(?:-\d+)?$/i;
const META_COMMENT = /^<!--((?:(?!-->)[^\r\n])*)-->[ \t]*(?:\r?\n|$)/;
const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m;
const NO_TICKETS = '无待办反馈';
export const MAX_ADD_LENGTH = 600;

function stripTargetPrefix(raw) {
  let name = typeof raw === 'string' ? raw.trim() : '';
  while (TARGET_PREFIX.test(name)) name = name.replace(TARGET_PREFIX, '');
  return name;
}

function ifPresent(operation) {
  try {
    return operation();
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

function legacyFrontmatter(raw) {
  const match = raw.match(FRONTMATTER);
  if (!match || match.index !== 0) return null;
  const meta = new Map();
  for (const line of match[1].split(/\r?\n/)) {
    const field = line.match(/^(\w+):[ \t]*(.*)$/);
    if (!field) continue;
    const [, key, rawValue] = field;
    const value = rawValue.trim();
    let decoded = value;
    if (value.startsWith('"') && value.endsWith('"')) {
      try {
        decoded = JSON.parse(value);
      } catch {
        decoded = value.slice(1, -1);
      }
    } else if (value.startsWith("'") && value.endsWith("'")) {
      decoded = value.slice(1, -1).replace(/''/g, "'");
    }
    meta.set(key, decoded);
  }
  if (!['kind', 'name', 'urgency', 'createdAt', 'project', 'from'].some(key => meta.has(key))) return null;
  return { meta, body: raw.slice(match[0].length) };
}

function readBody(raw) {
  const text = raw.replace(/^\uFEFF/, '');
  const comment = text.match(META_COMMENT);
  const body = comment ? text.slice(comment[0].length) : text;
  const fields = comment?.[1].split(' | ');
  const modern = fields?.length === 3;
  const legacy = modern ? null : legacyFrontmatter(body);
  const commentTime = Date.parse(comment?.[1].split('|', 1)[0].trim());
  return {
    body: (legacy?.body ?? body).replace(/\r\n/g, '\n').trim(),
    timestamp: Number.isFinite(commentTime) ? commentTime : Date.parse(legacy?.meta.get('createdAt')),
    number: modern ? / #([1-9]\d*)$/.exec(fields[2].trimEnd())?.[1] : undefined,
  };
}

function hostName(env) {
  if (env.AGENT_FEEDBACK_HOST) return env.AGENT_FEEDBACK_HOST;
  if (env.ANTIGRAVITY_CONVERSATION_ID || env.ANTIGRAVITY_APP_DATA_DIR || env.ANTIGRAVITY_AGENT) return 'antigravity';
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return 'claude';
  if (env.CODEX_THREAD_ID || env.CODEX_SANDBOX || env.CODEX_CI) return 'codex';
  if (env.GEMINI_CLI) return 'gemini';
  return 'cli';
}

function metadataLine(timestamp, project, host) {
  const safeMeta = value => value.replace(/[\r\n|]/g, ' ').replace(/-->/g, '-- >').trim();
  return '<!-- ' + [timestamp, project, host].map(safeMeta).join(' | ') + ' -->';
}

function gitProjectRoot(dir) {
  const marker = path.join(dir, '.git');
  const stat = fs.statSync(marker);
  let gitDir = marker;
  if (stat.isFile()) {
    const pointer = fs.readFileSync(marker, 'utf8').trimEnd().match(/^gitdir: (.+)$/)?.[1];
    if (!pointer) return;
    gitDir = path.resolve(dir, pointer);
  } else if (!stat.isDirectory()) {
    return;
  }

  const head = path.join(gitDir, 'HEAD');
  const headStat = fs.lstatSync(head);
  const validHead = headStat.isSymbolicLink()
    ? fs.readlinkSync(head).startsWith('refs/')
    : headStat.isFile() && /^(?:ref:[ \t]*refs\/\S+|[\da-fA-F]{40}(?:[\da-fA-F]{24})?)$/.test(fs.readFileSync(head, 'utf8').trimEnd());
  if (!validHead) return;

  const commonMarker = path.join(gitDir, 'commondir');
  const commonStat = ifPresent(() => fs.statSync(commonMarker));
  let common = gitDir;
  if (commonStat) {
    if (!commonStat.isFile()) return;
    const pointer = fs.readFileSync(commonMarker, 'utf8').trim();
    if (!pointer) return;
    common = path.resolve(gitDir, pointer);
  }
  if (!fs.statSync(path.join(common, 'objects')).isDirectory() ||
      !fs.statSync(path.join(common, 'refs')).isDirectory()) return;

  const repo = path.dirname(common);
  return commonStat && path.relative(common, path.join(repo, '.git')) === '' ? fs.realpathSync.native(repo) : dir;
}

function projectName(cwd) {
  if (!cwd) return '来源未提供';
  let workingDir;
  try {
    workingDir = fs.realpathSync.native(cwd);
    if (!fs.statSync(workingDir).isDirectory()) return '来源未提供';
  }
  catch { return '来源未提供'; }
  const leaf = path.basename(workingDir);
  for (let dir = workingDir; ; dir = path.dirname(dir)) {
    let repoRoot;
    try {
      repoRoot = gitProjectRoot(dir);
    } catch (err) {
      // A broken or unreadable Git marker does not prevent looking for a parent repository.
      if (!err.code) throw err;
    }
    if (repoRoot) {
      const repo = path.basename(repoRoot);
      const sameName = path.relative(workingDir, path.join(path.dirname(workingDir), repo)) === '';
      return dir === workingDir || sameName ? repo : repo + '/' + leaf;
    }
    if (dir === path.dirname(dir)) return leaf;
  }
}

export function resolveHomeDir(explicitHome, env = process.env) {
  return path.resolve(explicitHome?.trim() || env.USERPROFILE?.trim() || env.HOME?.trim() || os.homedir());
}

export function resolveFeedbackRoot({ feedbackDir, homeDir, env = process.env } = {}) {
  return feedbackRoot(resolveHomeDir(homeDir, env), feedbackDir?.trim() || env.AGENT_FEEDBACK_DIR);
}

export function normalizeTarget(raw, canonical = name => name) {
  const name = stripTargetPrefix(raw);
  if (!isTarget(name)) throw new Error('目标名无效；请使用字母、数字或 ._@- 组成的目标名，避开点开头和系统保留名');
  return canonical(name);
}

function entries(dir) {
  return stat(dir)?.isDirectory() ? ifPresent(() => fs.readdirSync(dir, { withFileTypes: true })) ?? [] : [];
}

const claimPrefix = '.agent-easy-claim-';
const claimPattern = /^\.agent-easy-claim-([a-f0-9]{64})\.pending$/;
const fileKey = name => process.platform === 'win32' ? name.toLowerCase() : name;

function claimKey(name, version, sha256) {
  return digest(sha256 === undefined ? name + '\0' + version : [name, version, sha256].join('\0'));
}

function readClaim(dir, entry) {
  const key = claimPattern.exec(entry)?.[1];
  if (!key) return;
  const stem = path.join(dir, claimPrefix + key);
  const marker = stem + '.json';
  try {
    const info = readJson(marker);
    if (typeof info?.name !== 'string' || /[\\/\0]/.test(info.name) || (process.platform === 'win32' && info.name.includes(':')) ||
        !info.name.endsWith('.md') ||
        typeof info.version !== 'string' ||
        (info.sha256 !== undefined && (typeof info.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(info.sha256))) ||
        key !== claimKey(info.name, info.version, info.sha256)) return;
    return { marker, name: info.name, version: info.version, sha256: info.sha256,
      identity: info.sha256 === undefined ? undefined : stem + '.identity', live: path.join(dir, info.name) };
  } catch { /* Only recognized, intact claim records participate in the inbox. */ }
}

function matchesClaim(file, info, claim) {
  if (!claim || !info?.isFile()) return false;
  if (!claim.identity) return fingerprint(info) === claim.version;
  if (!sameInode(info, stat(claim.identity))) return false;
  const bytes = ifPresent(() => fs.readFileSync(file));
  return bytes !== undefined && digest(bytes) === claim.sha256 && fingerprint(stat(file)) === fingerprint(info);
}

function ticketInventory(root, canonical) {
  const tickets = new Map();
  const collect = (dir, target, archived = false) => {
    if (!isTarget(target)) return;
    const name = canonical(target);
    for (const entry of entries(dir)) {
      if (!entry.isFile()) continue;
      const claim = archived ? undefined : readClaim(dir, entry.name);
      const filename = claim?.name ?? entry.name;
      if (!filename.endsWith('.md')) continue;
      const file = path.join(dir, entry.name);
      const info = stat(file);
      if (!info?.isFile()) continue;
      const id = path.basename(filename, '.md');
      const reference = name + '/' + fileKey(id);
      const key = info.ino === 0n ? file : reference + ':' + info.dev + ':' + info.ino;
      if (!tickets.has(key)) tickets.set(key, { target: name, id, reference, active: [], archives: [] });
      tickets.get(key)[archived ? 'archives' : 'active'].push({ file, info, claim, claimed: matchesClaim(file, info, claim) });
    }
  };
  for (const dir of entries(root)) {
    if (!dir.isDirectory()) continue;
    const location = path.join(root, dir.name);
    collect(location, dir.name);
    if (!LEGACY_CATEGORIES.includes(dir.name)) continue;
    for (const name of entries(location)) {
      if (!name.isDirectory()) continue;
      const target = name.name.replace(/^\./, '@');
      const folder = path.join(location, name.name);
      collect(folder, target);
      for (const level of entries(folder)) if (level.isDirectory()) collect(path.join(folder, level.name), target);
    }
  }
  const archive = path.join(root, '.done');
  if (stat(root)?.isDirectory()) {
    for (const dir of entries(archive)) {
      if (dir.isDirectory()) collect(path.join(archive, dir.name), dir.name, true);
    }
  }
  return [...tickets.values()];
}

function pendingTickets(root, canonical) {
  return ticketInventory(root, canonical).filter(ticket => !ticket.archives.length)
    .map(({ target, id, active: [source] }) => ({ target, id, file: source.file }));
}

export function feedbackCounts(root, runtimeRoot = packageRoot) {
  const { canonical } = readRegistry(root, runtimeRoot);
  const tickets = ticketInventory(root, canonical);
  const archived = tickets.filter(ticket => ticket.archives.length > 0).length;
  return { pending: tickets.length - archived, archived };
}

export function feedbackTicketIds(root, runtimeRoot = packageRoot) {
  const { canonical } = readRegistry(root, runtimeRoot);
  return new Set(ticketInventory(root, canonical).map(ref));
}

function ticketBody(ticket) {
  const info = stat(ticket.file);
  if (!info?.isFile()) return;
  const raw = ifPresent(() => fs.readFileSync(ticket.file, 'utf8'));
  if (raw === undefined) return;
  const { body, timestamp, number } = readBody(raw);
  return { ...ticket, body, number, time: Number.isFinite(timestamp) ? timestamp : Number(info.mtimeMs) };
}

function sequenceBooks(root, target, canonical) {
  const key = fileKey(target);
  const dir = path.join(root, sequenceDirectory);
  const books = new Map();
  if (!stat(dir)?.isDirectory()) return books;
  const readBook = (file, owner) => {
    const book = readJson(file);
    if (book === undefined) return;
    const { next, map } = book ?? {};
    if (!Number.isSafeInteger(next) || next < 1 || !map || typeof map !== 'object' || Array.isArray(map) ||
        Object.entries(map).some(([seq, id]) => !/^[1-9]\d*$/.test(seq) || Number(seq) >= next ||
          typeof id !== 'string' || !/^\d{8}-\d{6}-[a-f0-9]{4}(?:-\d+)?$/i.test(id))) {
      throw new Error('反馈号簿无效；请从备份恢复后重试');
    }
    books.set(fileKey(owner), { file, next, map });
  };
  const primary = path.join(dir, target + '.json');
  readBook(primary, target);
  for (const { name } of entries(dir)) {
    if (!name.endsWith('.json')) continue;
    const owner = path.basename(name, '.json');
    if (!isTarget(owner) || books.has(fileKey(owner)) || fileKey(canonical(owner)) !== key) continue;
    readBook(path.join(dir, name), owner);
  }
  return books;
}

function listTickets(tickets, target, books) {
  if (target === undefined) {
    const byTarget = new Map();
    for (const item of tickets) byTarget.set(item.target, (byTarget.get(item.target) ?? 0) + 1);
    return [...byTarget].sort(([a, na], [b, nb]) => nb - na || a.localeCompare(b))
      .map(([name, count]) => name + ':' + count).join(' ') || NO_TICKETS;
  }
  return tickets.filter(item => fileKey(item.target) === fileKey(target)).map(ticketBody).filter(Boolean)
    .sort((a, b) => b.time - a.time || b.id.localeCompare(a.id)).map(({ id, body, file, number }) => {
      const firstLine = body.split('\n', 1)[0].replace(/^# /, '').trim();
      const display = [...body].length <= 240 ? body : [...firstLine].slice(0, 80).join('') + ' (' + file + ')';
      const label = number && books?.some(({ map }) => fileKey(map[number] ?? '') === fileKey(id)) ? '#' + number : id;
      return '[' + label + '] ' + display;
    }).join('\n\n') || NO_TICKETS;
}

const normalizedBody = raw => raw.replace(/\r\n?/g, '\n').trim();

function newTicketId(root, target, canonical, books, stamp) {
  const key = fileKey(target);
  const occupied = new Set(books.flatMap(({ map }) => Object.values(map).map(fileKey)));
  for (const ticket of ticketInventory(root, canonical)) {
    if (fileKey(ticket.target) === key) occupied.add(fileKey(ticket.id));
  }
  const archive = path.join(root, '.done', target);
  const hasArchive = stat(path.dirname(archive))?.isDirectory() && stat(archive)?.isDirectory();
  for (let i = 0; i < 12; i += 1) {
    const id = stamp + '-' + crypto.randomBytes(2).toString('hex');
    if (!occupied.has(id) && (!hasArchive || !stat(path.join(archive, id + '.receipt.json')))) return id;
  }
  throw new Error('未生成唯一单号；请重试写入');
}

function writeTicket(root, target, canonical, body, env, cwd) {
  const key = fileKey(target);
  const dir = path.join(root, target);
  const seqDir = path.join(root, sequenceDirectory);
  ensureDir(seqDir);
  const books = sequenceBooks(root, target, canonical);
  const book = books.get(key) ?? { file: path.join(seqDir, target + '.json'), next: 1, map: {} };
  const number = Math.max(book.next, ...[...books.values()].map(value => value.next));
  if (number === Number.MAX_SAFE_INTEGER) throw new Error('反馈号簿已达上限；请核对号簿后重试');
  const iso = new Date().toISOString();
  const stamp = iso.slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  const id = newTicketId(root, target, canonical, [...books.values()], stamp);
  const project = env.AGENT_FEEDBACK_PROJECT || projectName(cwd);
  const bytes = Buffer.from(metadataLine(iso, project, hostName(env) + ' #' + number) + '\n' + body + '\n');
  const temp = path.join(dir, feedbackTempPrefix + crypto.randomUUID());
  ensureDir(dir);
  const fd = fs.openSync(temp, 'wx');
  try {
    try {
      for (let offset = 0; offset < bytes.length;) {
        const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
        if (written === 0) throw Object.assign(new Error('反馈票写入未完成'), { code: 'EIO' });
        offset += written;
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    writeJson(book.file, { next: number + 1, map: { ...book.map, [number]: id } });
    fs.linkSync(temp, path.join(dir, id + '.md'));
    return { id, number };
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

const properties = { target: 'string', add: 'string', done: 'object', urgent: 'boolean',
  bind: 'boolean', notify: 'boolean', proof: 'string', sheet: 'string' };
const archiveProofError = '归档缺少凭据；请附已验证的提交号或结案依据';

function validate(args, legacy) {
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      Object.entries(args).some(([key, value]) => !Object.hasOwn(properties, key) || typeof value !== properties[key])) {
    throw new Error('反馈参数无效；请按 feedback 说明填写参数');
  }
  const { target, add, done, urgent, bind, notify, proof, sheet } = args;
  const present = value => value !== undefined;
  if ([add, done, bind, notify].filter(present).length > 1) {
    throw new Error('反馈动作互斥；请每次只提交一种操作');
  }
  if (target === undefined && [add, bind, notify].some(present)) {
    throw new Error('反馈动作缺少目标名；请填写 target');
  }
  if ((urgent !== undefined && add === undefined) || ((proof !== undefined || sheet !== undefined) && done === undefined)) {
    throw new Error('反馈附加参数无效；请将 urgent 配合 add，proof 或 sheet 配合 done 使用');
  }
  if (done !== undefined && (!Array.isArray(done) || !done.length || done.some(id => typeof id !== 'string' || !id.trim()))) {
    throw new Error('待归档单号无效；请传入至少一个有效单号');
  }
  if (add !== undefined) {
    if (!normalizedBody(add)) throw new Error('反馈正文为空；请填写问题及改法');
    if (!legacy && [...add].length > MAX_ADD_LENGTH) {
      throw new Error('反馈正文超过 600 字；请缩短到 600 字以内');
    }
  }
}

const shortReference = raw => /^(?:(?<name>[^/]+)\/)?#(?<number>[1-9]\d*)$/.exec(raw.trim())?.groups;
const missingShortTarget = '短号缺少目标，请填写 target 或使用 目标/#1';

function chooseShortTicket(raw, short, target, inventory, canonical, booksFor) {
  const scope = short.name === undefined ? target : normalizeTarget(short.name, canonical);
  if (!scope) throw new Error(missingShortTarget);
  const key = fileKey(scope);
  const ids = new Set(booksFor(scope).map(({ map }) => map[short.number]).filter(Boolean).map(fileKey));
  const found = inventory.filter(ticket => fileKey(ticket.target) === key && ids.has(fileKey(ticket.id)) &&
    ticketBody((ticket.archives.length ? ticket.archives : ticket.active)[0])?.number === short.number);
  if (!found.length || (target && fileKey(target) !== key)) {
    throw new Error('找不到单号 ' + raw + '；请查询后重填单号');
  }
  if (found.length > 1) throw new Error('短号 ' + raw + ' 有歧义；请使用目标名/完整单号');
  return found[0];
}

function chooseTicket(raw, target, tickets, canonical) {
  const parts = raw.trim().split('/');
  const fileId = parts.pop();
  const id = fileId.replace(/\.md$/i, '');
  const name = parts.length === 1 ? normalizeTarget(parts[0], canonical) : undefined;
  const tail = parts.length === 0 && /^[a-f0-9]{4}$/i.test(id) ? id.toLowerCase() : null;
  const matches = ticket => (
    parts.length < 2 && (!target || fileKey(ticket.target) === fileKey(target)) &&
    (!name || fileKey(ticket.target) === fileKey(name)) &&
    (fileKey(ticket.id) === fileKey(id) || (tail && ticket.id.match(RANDOM_TAIL)?.[1].toLowerCase() === tail))
  );
  const found = tickets.filter(matches);
  if (!found.length) throw new Error('找不到单号 ' + raw + '；请查询后重填单号');
  if (!tail && found.length > 1) {
    const claimed = found.filter(ticket => ticket.active.some(item => item.claimed));
    if (claimed.length === 1) return claimed[0];
    const pending = found.filter(ticket => ticket.active.length && !ticket.archives.length);
    if (pending.length === 1) return pending[0];
  }
  if (found.length > 1) throw new Error('单号 ' + raw + ' 有重名；请使用目标名/完整单号');
  return found[0];
}

export const isCommitHash = value => typeof value === 'string' && /^[0-9a-f]{4,64}$/i.test(value);

function parseProof(raw) {
  if (!raw?.trim()) throw new Error(archiveProofError);
  const text = raw.trim();
  if (isCommitHash(text)) return { kind: 'commit', commit: text.toLowerCase() };
  if (text.startsWith('wontfix:') && text.slice(8).trim()) return { kind: 'wontfix', reason: text.slice(8).trim() };
  const duplicate = /^duplicate:\s*(\S+)\s+([\s\S]+)$/.exec(text);
  if (duplicate?.[2].trim()) return { kind: 'duplicate', reference: duplicate[1], reason: duplicate[2].trim() };
  throw new Error('归档凭据无效；请填写提交号、重复单号及依据或不采纳依据');
}

const ref = ticket => ticket.target + '/' + ticket.id;
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const fingerprint = info => info && [info.dev, info.ino, info.size, info.mtimeNs].join(':');
const sameInode = (a, b) => Boolean(a && b && a.isFile() && b.isFile() && a.ino !== 0n && a.dev === b.dev && a.ino === b.ino);

function verifyCommit(proof, repo, caller) {
  if (!repo) throw new Error('缺少可信仓库；请登记目标 Git 仓或从对应会话重试');
  const prefix = proof.commit;
  const candidates = git(repo.root, ['rev-parse', '--disambiguate=' + prefix])?.split(/\r?\n/).filter(Boolean);
  if (candidates?.length !== 1 || git(repo.root, ['cat-file', '-t', candidates[0]]) !== 'commit') {
    throw new Error('提交号无效或不唯一；请填写已验证的提交号');
  }
  const commit = candidates[0];
  const heads = [repo.root];
  if (sameRepo(repo, caller) && !samePath(repo.root, caller.root)) heads.push(caller.root);
  if (!heads.some(root => git(root, ['merge-base', '--is-ancestor', commit, 'HEAD']) !== undefined)) {
    throw new Error('提交不在目标仓当前分支历史；请从包含该提交的同源工作树重试');
  }
  return { kind: 'commit', commit };
}

function archivePlan(root, ticket, inventory) {
  const archive = path.join(root, '.done');
  const folder = path.join(archive, ticket.target);
  for (const directory of [archive, folder]) {
    const info = stat(directory);
    if (info && !info.isDirectory()) throw new Error('归档路径异常；请移开同名文件或链接');
  }
  const dest = path.join(folder, ticket.id + '.md');
  const archived = ticket.archives.find(item => samePath(item.file, dest)) ?? ticket.archives[0];
  const receiptPath = (archived?.file ?? dest).slice(0, -3) + '.receipt.json';
  const receipt = readJson(receiptPath);
  let source = ticket.active.find(item => item.claimed) ?? ticket.active[0];
  if (archived && !source?.claim && (!receipt || !samePath(archived.file, dest))) source = undefined;
  const conflict = () => new Error('归档冲突 ' + ref(ticket) + '；请核对同名归档或凭据后重试');
  if (!archived && (stat(dest) || inventory.some(other => other.reference === ticket.reference && other.archives.length))) {
    throw conflict();
  }
  const data = archived ?? source;
  const sha256 = digest(fs.readFileSync(data.file));
  if (fingerprint(stat(data.file)) !== fingerprint(data.info)) throw conflict();
  return { ticket, archived, source, folder, dest, receiptPath, receipt, sha256, conflict };
}

function checkReceipt(job, proof) {
  const { receipt, sha256, ticket, conflict } = job;
  if (receipt === undefined) return;
  if (typeof receipt?.ticket !== 'string' || fileKey(receipt.ticket) !== fileKey(ref(ticket)) ||
      receipt.sha256 !== sha256 || JSON.stringify(receipt.proof) !== JSON.stringify(proof)) {
    throw conflict();
  }
}

const changedTicket = () => new Error('待办单据已改动；请重新核对凭据后重试');

function removeClaimEvidence(claim) {
  if (claim.identity) fs.rmSync(claim.identity, { force: true });
  fs.rmSync(claim.marker, { force: true });
}

function removeClaim(file, claim) {
  fs.unlinkSync(file);
  removeClaimEvidence(claim);
}

function restoreClaim(file, claim, info) {
  try { fs.linkSync(file, claim.live); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (sameInode(stat(claim.live), info) && sameInode(stat(file), info)) removeClaim(file, claim);
}

function claimSource(source, sha256) {
  let { file, claim, info } = source;
  const version = fingerprint(info);
  if (!claim) {
    const name = path.basename(file);
    const stem = path.join(path.dirname(file), claimPrefix + claimKey(name, version, sha256));
    const marker = stem + '.json';
    const claimed = stem + '.pending';
    claim = { live: file, marker, version, sha256, identity: stem + '.identity' };
    if (stat(claimed) || fingerprint(stat(file)) !== version) throw changedTicket();
    if (!stat(marker)) writeJson(marker, { name, version, sha256 }, true);
    else if (!readClaim(path.dirname(file), path.basename(claimed))) throw changedTicket();
    // The witness pins the original inode through rename, interruption and topology-preserving restore.
    if (!stat(claim.identity)) fs.linkSync(file, claim.identity);
    if (fingerprint(stat(claim.identity)) !== version || fingerprint(stat(file)) !== version) {
      removeClaimEvidence(claim);
      throw changedTicket();
    }
    fs.renameSync(file, claimed);
    file = claimed;
  }
  const claimed = stat(file);
  if (fingerprint(claimed) !== version || !matchesClaim(file, claimed, claim)) {
    if (claimed?.isFile()) restoreClaim(file, claim, claimed);
    throw changedTicket();
  }
  return { file, claim, info };
}

function executeArchive(job, proof) {
  const { ticket, archived, source, folder, dest, receipt, receiptPath, sha256 } = job;
  if (!source) return;
  const claimed = claimSource(source, sha256);
  if (!archived) {
    if (digest(fs.readFileSync(claimed.file)) !== sha256) throw changedTicket();
    ensureDir(folder);
    if (!receipt) writeJson(receiptPath, { ticket: ref(ticket), proof, sha256 }, true);
    fs.linkSync(claimed.file, dest);
  }
  const published = archived?.file ?? dest;
  if (fingerprint(stat(published)) !== fingerprint(claimed.info) ||
      !sameInode(stat(claimed.file), stat(published))) {
    if (!archived && sameInode(stat(published), claimed.info)) fs.unlinkSync(published);
    throw changedTicket();
  }
  removeClaim(claimed.file, claimed.claim);
}

function safeRelative(file, base) {
  const relative = path.relative(base, file);
  return relative !== '' && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

function realFileAt(root, file) {
  if (!safeRelative(file, root)) return;
  for (let dir = path.dirname(file); !samePath(dir, root); dir = path.dirname(dir)) {
    if (!stat(dir)?.isDirectory()) return;
  }
  const info = stat(file);
  if (info?.isFile() && samePath(fs.realpathSync.native(file), file)) return info;
}

function authorizedSheet(root, sheet, caller, repo, conversationId, canonical) {
  if (!sheet || !conversationId || !sameRepo(repo, caller) || path.isAbsolute(sheet)) return;
  const folder = path.join(caller.root, '.work', 'changes');
  const file = path.resolve(caller.root, sheet);
  if (!safeRelative(file, folder) || !file.endsWith('.md')) return;
  try {
    const info = realFileAt(caller.root, file);
    if (!info) return;
    const raw = fs.readFileSync(file, 'utf8');
    const { links, owner, invalid } = parseSheetLinks(raw, canonical);
    if (!invalid && owner === conversationId && links.length) return { caller, file, raw, info, links, root };
  } catch { /* Unreadable or concurrently moved sheets cannot authorize cleanup. */ }
}

function cleanSheet(sheet, references) {
  if (!sheet?.links.some(link => references.has(link)) || !sheet.links.every(link => verifiedArchive(sheet.root, link))) return;
  const { caller, file, raw, info } = sheet;
  const clean = path.join(caller.root, 'clean');
  const dir = path.join(clean, 'agent-easy');
  const matching = candidate => fingerprint(realFileAt(caller.root, candidate)) === fingerprint(info) &&
    fs.readFileSync(candidate, 'utf8') === raw;
  try {
    if (!matching(file)) return;
    ensureDir(clean);
    ensureDir(dir);
    const dest = path.join(dir, crypto.randomUUID() + '-' + path.basename(file));
    if (!matching(file) || !samePath(fs.realpathSync.native(dir), dir)) return;
    fs.renameSync(file, dest);
    if (!matching(dest) && !stat(file)) {
      fs.linkSync(dest, file);
      fs.unlinkSync(dest);
    }
  } catch { /* The sheet is optional and any unverified version stays available. */ }
}

function verifiedArchive(root, link) {
  try { return feedbackArchived(root, link); }
  catch { return false; }
}

function archiveRepositories(selected, registry, caller) {
  const repos = new Map();
  for (const { target } of selected) {
    if (repos.has(target)) continue;
    const configured = registry.entry(target).repoPath;
    repos.set(target, { configured, repo: configured ? repository(configured, true) : caller });
  }
  const entries = [...repos.values()];
  const trusted = entries.find(entry => entry.repo)?.repo;
  if (entries.some(({ repo }) => repo && !sameRepo(repo, trusted))) {
    throw new Error('归档涉及多个仓库；请按仓库分别提交');
  }
  const offline = entries.find(({ configured, repo }) => configured && !repo);
  const paths = entries.map(({ configured, repo }) => configured ?? repo?.root).filter(Boolean);
  if (offline && paths.some(location => !samePath(offline.configured, location))) {
    throw new Error('无法核实登记仓是否同源；请按仓库分别提交');
  }
  return { repos, trusted };
}

function resolveArchiveCommit(proof, plans, repos, caller) {
  const commits = new Map();
  for (const plan of plans) {
    if (plan.archived && plan.receipt !== undefined) continue;
    const { repo } = repos.get(plan.ticket.target);
    if (!repo) throw new Error('缺少可信仓库；请登记目标 Git 仓或从对应会话重试');
    if (!commits.has(repo.root)) commits.set(repo.root, verifyCommit(proof, repo, caller).commit);
  }
  const resolved = new Set(commits.values());
  if (resolved.size > 1) throw new Error('提交号解析结果不一致；请填写完整提交号');
  if (resolved.size === 1) return { kind: 'commit', commit: resolved.values().next().value };

  // A completed receipt can be replayed without repository access.
  const commit = plans[0].receipt?.proof?.commit;
  if (typeof commit !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit) || !commit.startsWith(proof.commit)) {
    throw plans[0].conflict();
  }
  return { kind: 'commit', commit };
}

function archiveTickets(context, args, target, caller) {
  const { root, runtimeRoot } = context;
  const current = readRegistry(root, runtimeRoot);
  const canonical = current.canonical;
  const inventory = ticketInventory(root, canonical);
  const books = new Map();
  const booksFor = scope => {
    const key = fileKey(scope);
    if (!books.has(key)) books.set(key, [...sequenceBooks(root, scope, canonical).values()]);
    return books.get(key);
  };
  const choose = (id, scope, duplicate = false) => {
    const short = shortReference(id);
    if (!short) return chooseTicket(id, duplicate ? undefined : scope, inventory, canonical);
    return chooseShortTicket(id, short, duplicate && short.name ? undefined : scope, inventory, canonical, booksFor);
  };
  const scope = target && canonical(target);
  const selected = [...new Set(args.done.map(id => choose(id, scope)))];
  let proof = parseProof(args.proof);
  if (proof.kind === 'duplicate') {
    const targets = new Set(selected.map(ticket => ticket.target));
    const original = choose(proof.reference, targets.size === 1 ? selected[0].target : undefined, true);
    if (selected.some(ticket => ticket.reference === original.reference)) {
      throw new Error('归并目标同时位于本批待归档；请指定其他已存在单号');
    }
    proof = { kind: proof.kind, reference: ref(original), reason: proof.reason };
  }
  const { repos, trusted } = archiveRepositories(selected, current, caller);
  const plans = selected.map(ticket => archivePlan(root, ticket, inventory));
  const publish = plans.filter(plan => !plan.archived);
  if (publish.length && repos.size > 1 && ([...repos.values()].some(({ repo }) => !repo) ||
      plans.some(({ archived, ticket }) => archived && !repos.get(ticket.target).configured))) {
    throw new Error('缺少可核实的登记仓；请按目标分别提交或登记目标 Git 仓');
  }
  if (publish.some(plan => plans.some(other => other !== plan && samePath(other.dest, plan.dest)))) {
    throw new Error('待办单据存在归档重名；请核对旧单和单号后重试');
  }
  for (const { ticket } of publish) {
    const { configured, repo } = repos.get(ticket.target);
    if (configured && !repo) throw new Error('登记 Git 仓无效；请修正目标仓根路径');
  }
  if (proof.kind === 'commit') proof = resolveArchiveCommit(proof, plans, repos, caller);
  for (const plan of plans) checkReceipt(plan, proof);
  const sheetRepo = args.sheet && context.sheetOwner &&
    [...repos.values()].every(({ configured, repo }) => !configured || sameRepo(caller, repo))
    ? trusted ?? caller : undefined;
  const sheet = authorizedSheet(root, args.sheet, caller, sheetRepo, context.sheetOwner, canonical);
  let archivedCount = 0;
  try {
    for (const plan of plans) {
      executeArchive(plan, proof);
      archivedCount += 1;
    }
  } catch (error) {
    const published = plans.filter(plan => plan.archived || sameInode(plan.source?.info, stat(plan.dest))).length;
    if (published > 0) throw new Error('已归档: ' + published + '；请用相同凭据重试剩余单据', { cause: error });
    throw error;
  }
  cleanSheet(sheet, new Set(selected.map(ref)));
  return '已归档: ' + archivedCount;
}

const bindError = '无法确定维护会话；请在目标置顶会话内重试';

async function bindTarget(context, target, entry) {
  const snapshot = await (await openRouter(context))?.snapshot();
  const session = snapshot?.sessions.find(item => item.id === context.conversationId);
  const repo = entry.repoPath ? repository(entry.repoPath, true) : repository(session?.cwd) ?? context.cliRepo;
  const keywords = entry.titleKeywords ?? [target];
  const matched = context.conversationId ? session : context.mode === 'cli' && repo
    ? pinnedRoute(snapshot, { titleKeywords: keywords }, repo) : undefined;
  if (!matched?.pinned || !sameRepo(repo, repository(matched.cwd))) throw new Error(bindError);
  await changeRegistry(context.root, context.runtimeRoot, registry => {
    const latest = registry.entry(target);
    if (registry.canonical(target) !== target ||
        (latest.repoPath && !sameRepo(repo, repository(latest.repoPath, true)))) throw new Error(bindError);
    registry.set(target, {
      ...latest, repoPath: latest.repoPath ?? repo.root, sessionId: matched.id,
      titleKeywords: latest.titleKeywords ?? (matched.title && !titleMatches(matched.title, [target]) ? [matched.title] : [target]),
    });
  });
  return '已绑定：' + target;
}

const withinCooldown = timestamp => Date.now() - timestamp < 30 * 60 * 1000;
const deliveryFile = root => path.join(root, '.agent-easy-delivery.json');

function deliveryState(root, target) {
  const all = readJson(deliveryFile(root), {});
  const state = Object.hasOwn(all, target) ? all[target] : {};
  return { all, state };
}

function deferredDigest(tickets, entry, state) {
  const excluded = new Set([...(entry.lastDigest?.ticketIds ?? []), ...(state.unknown ?? []),
    ...(state.attempt?.ids ?? [])]);
  return tickets.filter(ticket => !excluded.has(ticket.id));
}

function finalizeAttempt(state, attempt, result) {
  if (attempt.kind === 'urgent' && result !== 'rejected') {
    state.lastUrgent = attempt.startedAt;
    state.urgent = { ...state.urgent, [attempt.id]: attempt.hash };
  }
  if (result === 'unknown') {
    state.unknown = [...new Set([...(state.unknown ?? []), ...attempt.ids])];
  }
  delete state.attempt;
}

function queueDelivery(context, target, urgency, allowedEntry) {
  const { root, runtimeRoot } = context;
  return changeRegistry(root, runtimeRoot, registry => {
    if (registry.canonical(target) !== target) return;
    const entry = registry.entry(target);
    if (!sameRouteEntry(entry, allowedEntry)) return;
    const { all, state } = deliveryState(root, target);
    if (state.attempt && pidAlive(state.attempt.pid)) return;
    if (state.attempt) finalizeAttempt(state, state.attempt, 'unknown');
    const pending = pendingTickets(root, registry.canonical).filter(ticket => ticket.target === target);
    const ids = new Set(pending.map(ticket => ticket.id));
    state.unknown = (state.unknown ?? []).filter(id => ids.has(id));
    state.urgent = Object.fromEntries(Object.entries(state.urgent ?? {}).filter(([id]) => ids.has(id)));
    const fresh = urgency ? pending.filter(ticket => ticket.id === urgency.id) : deferredDigest(pending, entry, state);
    if (!fresh.length || (urgency && (withinCooldown(state.lastUrgent) ||
        Object.values(state.urgent).includes(urgency.hash)))) return;
    const attempt = { token: crypto.randomUUID(), pid: process.pid, startedAt: Date.now(),
      kind: urgency ? 'urgent' : 'digest', ids: [...new Set(fresh.map(item => item.id))], ...urgency };
    state.attempt = attempt;
    writeJson(deliveryFile(root), { ...all, [target]: state });
    return { attempt, fresh, pendingCount: pending.length };
  });
}

function settleDelivery(context, target, attempt, result) {
  const { root, runtimeRoot } = context;
  return changeRegistry(root, runtimeRoot, registry => {
    const { all, state } = deliveryState(root, target);
    if (state.attempt?.token !== attempt.token) return;
    if (result === 'sent' && attempt.kind === 'digest') {
      const entry = registry.entry(target);
      const active = new Set(pendingTickets(root, registry.canonical).filter(ticket => ticket.target === target).map(ticket => ticket.id));
      registry.set(target, { ...entry, lastDigest: { sentAt: new Date().toISOString(),
        ticketIds: [...new Set([...(entry.lastDigest?.ticketIds ?? []), ...attempt.ids])].filter(id => active.has(id)) } });
    }
    finalizeAttempt(state, attempt, result);
    writeJson(deliveryFile(root), { ...all, [target]: state });
  });
}

function sameRouteEntry(a, b) {
  return a.repoPath === b.repoPath && a.sessionId === b.sessionId &&
    JSON.stringify(a.titleKeywords) === JSON.stringify(b.titleKeywords);
}

function messageText(target, pendingCount, fresh, sessions, conversationId, urgent) {
  const pathText = /[a-z]:[\\/]|[\\/]{2}|(?:^|[\s\p{P}`])(?:[\\/]|~[\\/]|[\p{L}\p{N}._@-]+[\\/])\S/iu;
  const protocolText = /\b(?:[a-z]+_)?(?:conversation|trajectory|session|workspace)[_-]?id\b|\b(?:jsonrpc|pageToken|_meta|content-length|csrf.token)\b/i;
  const identifier = /\b[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}\b|\b[a-f\d]{24,}\b|\b[A-Z][A-Z\d]+(?:_[A-Z\d]+)+\b/;
  const ids = [conversationId, ...sessions.map(session => session.id)].filter(Boolean).map(id => id.toLowerCase());
  const safe = value => !pathText.test(value) && !protocolText.test(value) &&
    !identifier.test(value) && !ids.some(id => value.toLowerCase().includes(id));
  const summaries = fresh.map(ticketBody).filter(Boolean).map(ticket => ticket.body.split('\n')
    .map(line => line.replace(/^#+\s*/, '').trim()).find(line => line && safe(line)))
    .filter(Boolean).slice(0, 4).map(line => [...line].slice(0, 75).join(''));
  const name = safe(target) ? target : '反馈目标';
  return name + (urgent ? ' 紧急反馈' : ' 反馈汇总') + '，待办 ' + pendingCount + ' 项。' +
    (summaries.length ? '\n' + summaries.map(line => '• ' + line).join('\n') : '') +
    '\n在本地用 feedback 拉取该目标的待办。';
}

async function deliver(context, target, entry, urgency) {
  const { root, runtimeRoot } = context;
  const pending = pendingTickets(root, readRegistry(root, runtimeRoot).canonical).filter(ticket => ticket.target === target);
  const fallback = '待办：' + pending.length;
  const { state } = deliveryState(root, target);
  if (!urgency && !deferredDigest(pending, entry, state).length) {
    return state.attempt && pidAlive(state.attempt.pid) ? fallback : '无新增待办';
  }
  if (urgency && (withinCooldown(state.lastUrgent) || Object.values(state.urgent ?? {}).includes(urgency.hash))) return fallback;
  const repo = repository(entry.repoPath, true);
  if (!repo || (!entry.sessionId && !entry.titleKeywords?.length)) return fallback;
  const router = await openRouter(context);
  if (!router?.send) return fallback;
  const chosen = pinnedRoute(await router.snapshot(), entry, repo);
  if (!chosen || chosen.id === context.conversationId) return fallback;
  const reservation = await queueDelivery(context, target, urgency, entry);
  if (!reservation) return fallback;
  const { attempt, fresh, pendingCount } = reservation;
  let result = 'rejected';
  try {
    const verified = await router.snapshot();
    if (pinnedRoute(verified, entry, repo)?.id === chosen.id) {
      const valid = await changeRegistry(root, runtimeRoot, registry => {
        const latest = registry.entry(target);
        if (registry.canonical(target) !== target || !sameRouteEntry(latest, entry)) return false;
        if (chosen.id !== latest.sessionId) registry.set(target, { ...latest, sessionId: chosen.id });
        if (urgency) {
          const { all, state } = deliveryState(root, target);
          attempt.startedAt = Date.now();
          state.attempt = attempt;
          writeJson(deliveryFile(root), { ...all, [target]: state });
        }
        return true;
      });
      if (valid) {
        const message = messageText(target, pendingCount, fresh, verified.sessions, context.conversationId, Boolean(urgency));
        result = 'unknown';
        const response = await router.send(chosen.id, message);
        if (response === 'sent' || response === 'rejected') result = response;
      }
    }
  } finally {
    await settleDelivery(context, target, attempt, result);
  }
  return result === 'sent' ? '已汇总：' + attempt.ids.length : fallback;
}

const validConversation = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{3,127}$/.test(value);

export async function feedback(args = {}, options = {}) {
  try {
    validate(args, options.legacy);
    const env = options.env ?? process.env;
    const root = resolveFeedbackRoot(options);
    const runtimeRoot = options.runtimeRoot ?? packageRoot;
    const mode = options.mode ?? 'mcp';
    const cwd = mode === 'cli' ? path.resolve(options.cwd ?? process.cwd()) : undefined;
    const requestedId = options.conversationId ?? (mode === 'cli' ? env.ANTIGRAVITY_CONVERSATION_ID || undefined : undefined);
    const conversationId = validConversation(requestedId) ? requestedId : undefined;
    const context = { env, root, runtimeRoot, mode, conversationId, homeDir: resolveHomeDir(options.homeDir, env) };
    const name = args.target === undefined ? undefined : stripTargetPrefix(args.target);
    const targetFor = canonical => name === undefined ? undefined :
      normalizeTarget(options.legacy ? name.replace(/^\./, '@') : name, canonical);
    if (args.add !== undefined) {
      const body = normalizedBody(args.add);
      targetFor();
      const { id, number, target, entry } = await withLock(root, 'archive', () => {
        const registry = readRegistry(root, runtimeRoot);
        const target = targetFor(registry.canonical);
        return { ...writeTicket(root, target, registry.canonical, body, env, cwd ?? options.sourceCwd),
          target, entry: registry.entry(target) };
      });
      if (args.urgent === true) {
        try { await deliver(context, target, entry, { id, hash: digest(body) }); }
        catch { /* The ticket is already in the local inbox. */ }
      }
      return options.legacy ? '已记录: ' + id : '#' + number;
    }
    const registry = readRegistry(root, runtimeRoot);
    const target = targetFor(registry.canonical);
    const entry = registry.entry(target);
    if (args.bind === true) {
      if (requestedId !== undefined && !conversationId) throw new Error(bindError);
      return await bindTarget({ ...context, cliRepo: cwd && repository(cwd) }, target, entry);
    }
    if (args.notify === true) {
      try { return await deliver(context, target, entry); }
      catch {
        const count = pendingTickets(root, registry.canonical).filter(ticket => ticket.target === target).length;
        return '待办：' + count;
      }
    }
    if (args.done !== undefined) {
      const proof = parseProof(args.proof);
      if (!target && args.done.some(id => {
        const short = shortReference(id);
        return short && short.name === undefined;
      })) {
        throw new Error(missingShortTarget);
      }
      let hostRepo;
      if (conversationId && (proof.kind === 'commit' || args.sheet)) {
        const snapshot = await (await openRouter(context))?.snapshot();
        hostRepo = repository(snapshot?.sessions.find(session => session.id === conversationId)?.cwd);
      }
      const caller = hostRepo ?? (cwd && repository(cwd));
      const archiveContext = { ...context, sheetOwner: mode === 'mcp' && hostRepo ? conversationId : undefined };
      if (!stat(root)?.isDirectory()) throw new Error('找不到待办单号；请查询待办后重试');
      return await withLock(root, 'archive', () => archiveTickets(archiveContext, args, target, caller));
    }
    const tickets = pendingTickets(root, registry.canonical);
    const books = !options.legacy && target !== undefined
      ? [...sequenceBooks(root, target, registry.canonical).values()] : undefined;
    return listTickets(tickets, target, books);
  } catch (error) {
    if (!error.code) throw error;
    throw new Error('反馈箱操作失败（' + error.code + '）；请检查反馈目录和权限后重试', { cause: error });
  }
}

export function submitLegacyFeedback({ name, title, content } = {}, options = {}) {
  const heading = typeof title === 'string' ? title.trim().replace(/[\r\n]+/g, ' ') : '';
  const body = typeof content === 'string' ? content.trim() : '';
  if (!body) throw new Error('反馈正文为空；请填写问题及改法');
  return feedback({ target: name, add: heading ? '# ' + heading + '\n\n' + body : body }, { ...options, legacy: true });
}

export function audit(cwd, days = 7, options = {}) {
  if (!Number.isSafeInteger(days) || days < 0) throw new Error('体检天数无效；请填写非负整数');
  const current = repository(path.resolve(cwd));
  if (!current) throw new Error('缺少 Git 工作区；请从仓内运行 audit 或指定 --cwd');
  const main = repository(path.dirname(current.common), true);
  const roots = [current.root];
  if (sameRepo(current, main) && !samePath(current.root, main.root)) roots.push(main.root);
  const root = resolveFeedbackRoot(options);
  const { canonical } = readRegistry(root, options.runtimeRoot);
  const rows = [];
  for (const [index, repo] of roots.entries()) {
    const dir = path.join(repo, '.work', 'changes');
    if (!stat(path.dirname(dir))?.isDirectory()) continue;
    for (const entry of entries(dir)) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const file = path.join(dir, entry.name);
      const info = realFileAt(repo, file);
      const raw = info && ifPresent(() => fs.readFileSync(file, 'utf8'));
      if (raw === undefined) continue;
      const { links, owner, invalid } = parseSheetLinks(raw, canonical);
      const archived = invalid ? 0 : links.filter(link => verifiedArchive(root, link)).length;
      const all = links.length > 0 && archived === links.length;
      const age = Math.max(0, (Date.now() - Number(info.mtimeMs)) / 86400000);
      if (!all && age <= days) continue;
      const status = invalid ? '关联格式无效' : links.length ? '已归档 ' + archived + '/' + links.length : '未关联';
      rows.push((index ? '主仓 ' : '') + '.work/changes/' + entry.name + ' | ' + Math.floor(age) + ' 天 | ' +
        status + ' | ' + (owner ? '归属 ' + owner : '需查责任人'));
    }
  }
  return rows.sort().join('\n') || '未发现需核对的变更单';
}
