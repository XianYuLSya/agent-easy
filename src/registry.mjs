import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { feedbackLockDirectory, linkContractUrl, packageRoot } from './layout.mjs';

const { isTarget, targetResolver } = await import(linkContractUrl);
export { isTarget };

export function stat(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
}

export function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (!stat(dir)?.isDirectory()) throw new Error('反馈路径异常；请移开同名文件或链接');
}

export function readJson(file, fallback) {
  const info = stat(file);
  if (!info) return fallback;
  if (!info.isFile()) throw new Error('反馈配置路径异常；请改用普通文件');
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error('反馈配置 JSON 无效；请修复后重试');
  }
}

export function writeJson(file, data, exclusive = false) {
  const temp = path.join(path.dirname(file), '.' + randomUUID() + '.tmp');
  try {
    fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', flush: true });
    if (exclusive) fs.linkSync(temp, file);
    else fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

function removeEmpty(dir) {
  try { fs.rmdirSync(dir); }
  catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'EPERM'].includes(error.code)) throw error;
  }
}

export async function withLock(root, name, operation) {
  ensureDir(root);
  const parent = path.join(root, feedbackLockDirectory);
  ensureDir(parent);
  const lock = path.join(parent, name);
  const token = process.pid + '-' + randomUUID();
  const staging = path.join(parent, token);
  fs.mkdirSync(staging);
  try {
    fs.writeFileSync(path.join(staging, token), '');
    const expires = Date.now() + 4500;
    for (;;) {
      try {
        // A live owner always publishes a nonempty directory by rename.
        fs.renameSync(staging, lock);
        break;
      } catch (error) {
        if (!['EACCES', 'EPERM', 'EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
        if (stat(lock)?.isDirectory()) {
          let owner;
          try { [owner] = fs.readdirSync(lock); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
          const pid = /^([0-9]+)-[0-9a-f-]{36}$/.exec(owner)?.[1];
          const abandoned = pid && !pidAlive(Number(pid));
          if (abandoned) fs.rmSync(path.join(lock, owner), { force: true });
          if (!owner || abandoned) removeEmpty(lock);
        }
        if (Date.now() >= expires) throw new Error('反馈箱正在处理其他请求；请稍后重试');
        await delay(25);
      }
    }
    try { return operation(); }
    finally {
      fs.rmSync(path.join(lock, token), { force: true });
      removeEmpty(lock);
    }
  } finally {
    if (stat(staging)) {
      fs.rmSync(path.join(staging, token), { force: true });
      removeEmpty(staging);
    }
  }
}

function validEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const { aliases, repoPath, sessionId, titleKeywords, lastDigest } = entry;
  const strings = value => Array.isArray(value) && value.every(item => typeof item === 'string' && item.trim());
  return (aliases === undefined || (Array.isArray(aliases) && aliases.every(isTarget))) &&
    (repoPath === undefined || (typeof repoPath === 'string' && path.isAbsolute(repoPath))) &&
    (sessionId === undefined || (typeof sessionId === 'string' && sessionId.trim())) &&
    (titleKeywords === undefined || (strings(titleKeywords) && titleKeywords.length > 0)) &&
    (lastDigest === undefined || (lastDigest && typeof lastDigest.sentAt === 'string' &&
      Number.isFinite(Date.parse(lastDigest.sentAt)) && strings(lastDigest.ticketIds)));
}

export function readRegistry(root, runtimeRoot = packageRoot) {
  const file = path.join(root, 'targets.json');
  const entries = readJson(file, {});
  const privateAliases = readJson(path.join(runtimeRoot, 'private-target-aliases.json'), {});
  const canonical = targetResolver(entries, privateAliases);
  for (const entry of Object.values(entries)) {
    if (!validEntry(entry)) throw new Error('目标名册字段无效；请修正该条目');
  }
  return {
    canonical,
    entry: name => Object.hasOwn(entries, name) ? entries[name] : {},
    set(name, entry) {
      Object.defineProperty(entries, name, { value: entry, enumerable: true, writable: true, configurable: true });
      writeJson(file, entries);
    },
  };
}

export function changeRegistry(root, runtimeRoot, operation) {
  return withLock(root, 'registry', () => operation(readRegistry(root, runtimeRoot)));
}
