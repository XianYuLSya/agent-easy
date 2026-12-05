import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { feedbackLockDirectory, feedbackTempPrefix, sequenceDirectory } from '../src/layout.mjs';

export const stat = target => fs.lstatSync(target, { throwIfNoEntry: false });
export const json = data => Buffer.from(JSON.stringify(data, null, 2) + '\n');
export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function readObject(file) {
  if (!stat(file)) return {};
  try {
    if (!stat(file).isFile()) throw new Error();
    const result = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!isObject(result)) throw new Error();
    return result;
  } catch {
    throw new Error(`配置无法读取为 JSON 对象：${file}；请恢复配置后重试`);
  }
}

export function within(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

export function checkParents(target) {
  let current = path.dirname(target);
  while (true) {
    const info = stat(current);
    if (info && !info.isDirectory()) throw new Error(`安装路径的父目录不是实体目录：${current}`);
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

export function remove(target) {
  const info = stat(target);
  if (!info) return;
  if (info.isDirectory()) {
    for (const name of fs.readdirSync(target)) remove(path.join(target, name));
    fs.rmdirSync(target);
  } else fs.unlinkSync(target);
}

export function atomic(target, contents, mode) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, contents, { flag: 'wx', mode: mode ?? stat(target)?.mode });
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function fileIdentity(file) {
  const info = fs.lstatSync(file, { bigint: true });
  if (!info.isFile() || info.ino === 0n) throw new Error(`无法核对反馈文件的链接身份：${file}`);
  return `${info.dev}:${info.ino}`;
}

export function copy(source, target, links, include = () => true, key = '.') {
  const info = fs.lstatSync(source);
  if (!include(key, info)) return;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (info.isSymbolicLink()) {
    const link = fs.readlinkSync(source);
    let type;
    if (process.platform === 'win32' && path.isAbsolute(link)) {
      const resolved = path.resolve(path.dirname(source), link);
      const directory = fs.statSync(resolved, { throwIfNoEntry: false })?.isDirectory();
      type = directory ? 'junction' : 'file';
    }
    try { fs.symlinkSync(link, target, type); }
    catch (error) {
      if (process.platform !== 'win32' || type === 'junction' || error.syscall !== 'symlink' ||
          !['EPERM', 'EACCES'].includes(error.code)) throw error;
      throw new Error(`无法备份或恢复符号链接：${source} → ${target}（${error.code}）；请确认目标目录可写，且当前账户有权创建符号链接`, { cause: error });
    }
  } else if (info.isDirectory()) {
    fs.mkdirSync(target, { mode: info.mode });
    for (const name of fs.readdirSync(source)) {
      copy(path.join(source, name), path.join(target, name), links, include, key === '.' ? name : `${key}/${name}`);
    }
  } else if (info.isFile()) {
    const identity = links && fileIdentity(source);
    const peer = links?.get(identity);
    if (peer) {
      try { fs.linkSync(peer, target); }
      catch (error) { throw new Error(`无法在快照内保留反馈文件的硬链接：${target}（${error.code ?? error.message}）`, { cause: error }); }
      return;
    }
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(target, info.mode);
    links?.set(identity, target);
  } else throw new Error(`无法备份特殊文件：${source}`);
}

export function inventory(root, include = () => true) {
  const items = [];
  function visit(file, key) {
    const info = stat(file);
    if (!info || !include(key, info)) return;
    if (info.isSymbolicLink()) items.push([key, ['link', fs.readlinkSync(file)]]);
    else if (info.isFile()) items.push([key, ['file', createHash('sha256').update(fs.readFileSync(file)).digest('hex'), info.mode & 0o777]]);
    else if (info.isDirectory()) {
      items.push([key, ['directory']]);
      for (const name of fs.readdirSync(file).sort()) visit(path.join(file, name), key === '.' ? name : `${key}/${name}`);
    } else throw new Error(`无法备份特殊文件：${file}`);
  }
  visit(root, '.');
  return Object.fromEntries(items);
}

export function verifiedCopy(source, target) {
  const manifest = inventory(source);
  if (manifest['.']) copy(source, target);
  if (!isDeepStrictEqual(manifest, inventory(target))) throw new Error(`备份或快照校验失败：${source}`);
  return manifest;
}

function feedbackIdentities(root, manifest) {
  return Object.fromEntries(Object.keys(manifest).sort().filter(key => manifest[key][0] === 'file')
    .map(key => [key, fileIdentity(path.join(root, key))]));
}

function linkGroups(identities) {
  const first = new Map();
  return Object.entries(identities).map(([file, identity]) => {
    if (!first.has(identity)) first.set(identity, file);
    return [file, first.get(identity)];
  });
}

const sequenceFile = key => key.startsWith(sequenceDirectory + '/');
function persistentFeedback(key, info) {
  if (key === feedbackLockDirectory || path.posix.basename(key).startsWith(feedbackTempPrefix)) return false;
  if (key === sequenceDirectory) return info.isDirectory();
  return !sequenceFile(key) || (info.isFile() && /^[^./][^/]*\.json$/.test(path.posix.basename(key)));
}

export const feedbackInventory = root => inventory(root, persistentFeedback);

export function verifiedFeedbackCopy(source, target) {
  const manifest = feedbackInventory(source);
  const originals = feedbackIdentities(source, manifest);
  if (manifest['.']) copy(source, target, new Map(), persistentFeedback);
  const copied = feedbackInventory(target);
  const copies = feedbackIdentities(target, copied);
  const sourceIds = new Set(Object.values(originals));
  if (!isDeepStrictEqual(manifest, copied) || !isDeepStrictEqual(manifest, feedbackInventory(source)) ||
      !isDeepStrictEqual(originals, feedbackIdentities(source, manifest)) ||
      !isDeepStrictEqual(linkGroups(originals), linkGroups(copies)) || Object.values(copies).some(id => sourceIds.has(id))) {
    throw new Error(`反馈快照的字节或链接拓扑不一致：${source}`);
  }
  return manifest;
}

export function replaceMount(target, prepared, displaced, expected) {
  if (!isDeepStrictEqual(expected, inventory(target))) throw new Error(`技能挂载在切换期间被修改：${target}`);
  try {
    fs.renameSync(prepared, target);
    return;
  } catch (error) {
    // Windows cannot rename a junction over an existing junction.
    if (!['EPERM', 'EACCES', 'EEXIST', 'ENOTEMPTY', 'EISDIR', 'ENOTDIR'].includes(error.code) ||
        !expected['.'] || !isDeepStrictEqual(expected, inventory(target)) || !stat(prepared) || stat(displaced)) throw error;
  }
  fs.renameSync(target, displaced);
  try {
    if (stat(target)) throw new Error(`技能挂载在切换期间被修改：${target}`);
    fs.renameSync(prepared, target);
  } catch (error) {
    if (!stat(target)) {
      try { fs.renameSync(displaced, target); }
      catch { /* The displaced mount remains in the journal for rollback. */ }
    }
    throw error;
  }
}

export function feedbackSnapshot(root, files, tickets) {
  const sequences = Object.fromEntries(Object.keys(files).filter(sequenceFile).map(key => [key, readObject(path.join(root, key))]));
  return { files, tickets: Array.from(tickets), sequences, identities: feedbackIdentities(root, files) };
}

function sequenceAdvanced(before, after) {
  return Number.isSafeInteger(before.next) && Number.isSafeInteger(after?.next) && after.next >= before.next &&
    isObject(before.map) && isObject(after.map) && Object.entries(before.map).every(([key, id]) => after.map[key] === id) &&
    Object.keys(after.map).every(key => Object.hasOwn(before.map, key) ||
      (/^[1-9]\d*$/.test(key) && Number(key) >= before.next && Number(key) < after.next));
}

export function compareFeedback(before, after) {
  const archived = Object.keys(after.files).filter(key => key.startsWith('.done/') && key.endsWith('.md') && after.identities[key]);
  const archivedByInode = new Map(archived.map(key => [after.identities[key], after.files[key]]));
  const resurrected = archived.some(key => after.identities[key.slice(6)] &&
    after.identities[key] !== after.identities[key.slice(6)] && !(before.files[key] && before.files[key.slice(6)]));
  const changed = Object.entries(before.files).some(([key, value]) => {
    if (sequenceFile(key)) return !after.files[key] ||
      (!isDeepStrictEqual(value, after.files[key]) && !sequenceAdvanced(before.sequences[key], after.sequences[key]));
    if (isDeepStrictEqual(value, after.files[key])) return false;
    return after.files[key] || !key.endsWith('.md') || key.startsWith('.done/') ||
      !isDeepStrictEqual(value, archivedByInode.get(before.identities[key]));
  });
  const retained = new Set(after.tickets);
  if (resurrected || changed || before.tickets.some(ticket => !retained.has(ticket))) {
    throw new Error('反馈目录在切换期间出现变更或重复；配置已回退后请核对反馈清单');
  }
  const existing = new Set(before.tickets);
  return after.tickets.filter(ticket => !existing.has(ticket)).length;
}

export function acquire(directory) {
  checkParents(directory);
  if (stat(directory) && !stat(directory).isDirectory()) throw new Error(`安装状态目录无效：${directory}`);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lock = path.join(directory, 'lock');
  const open = () => fs.openSync(lock, 'wx', 0o600);
  let fd;
  try { fd = open(); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const pid = Number(fs.readFileSync(lock, 'utf8'));
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('安装锁正在初始化；请稍后重试');
    try { process.kill(pid, 0); }
    catch (check) { if (check.code === 'ESRCH') { fs.unlinkSync(lock); fd = open(); } else throw check; }
    if (fd === undefined) throw new Error('另一个安装操作正在运行；请等待完成');
  }
  fs.writeFileSync(fd, String(process.pid));
  fs.closeSync(fd);
  return () => fs.unlinkSync(lock);
}

const missing = Symbol('missing');

function reverseJson(before, installed, current, key) {
  if (isDeepStrictEqual(before, installed) || isDeepStrictEqual(before, current)) return current;
  if (isDeepStrictEqual(installed, current)) return before;
  if (key === 'agent-feedback' && before === missing &&
      (typeof installed?.command === 'string' || typeof installed?.url === 'string')) {
    throw new Error('新增反馈服务已有并发修改');
  }
  if (!isObject(current) || (before !== missing && !isObject(before)) ||
      (installed !== missing && !isObject(installed))) throw new Error('配置项同时被修改');
  const value = (object, key) => object !== missing && Object.hasOwn(object, key) ? object[key] : missing;
  const fields = new Set([...Object.keys(before), ...Object.keys(installed), ...Object.keys(current)]);
  return Object.fromEntries([...fields].map(key => [key, reverseJson(value(before, key), value(installed, key), value(current, key), key)])
    .filter(([, next]) => next !== missing));
}

export function restore(backup, items, keepDispatcher = false) {
  const conflicts = [];
  const changes = [];
  for (const item of items) {
    checkParents(item.target);
    const source = path.join(backup, String(item.slot));
    if (!isDeepStrictEqual(item.before, inventory(source))) throw new Error(`安装备份损坏：${source}`);
    const current = inventory(item.target);
    if (keepDispatcher && item.keepDispatcher) {
      if (!isDeepStrictEqual(current, item.after)) conflicts.push(item.target);
      continue;
    }
    if (isDeepStrictEqual(current, item.before)) continue;
    const mount = item.mount ? path.join(backup, 'mounts', String(item.slot)) : undefined;
    const previous = mount && path.join(mount, 'previous');
    const rollback = mount && path.join(mount, 'rollback');
    const displaced = mount && path.join(mount, 'rollback-displaced');
    const held = mount && item.before['.'] && [previous, rollback].find(candidate => isDeepStrictEqual(item.before, inventory(candidate)));
    const interrupted = !current['.'] && held && ((held === previous && stat(path.join(mount, 'prepared'))) ||
      isDeepStrictEqual(item.after, inventory(displaced)));
    if (interrupted || isDeepStrictEqual(current, item.after)) {
      changes.push({ item, source, current, held, rollback, displaced });
      continue;
    }
    const written = path.join(backup, 'after', String(item.slot));
    if (item.json && current['.']?.[0] === 'file' && item.after?.['.']?.[0] === 'file' &&
        isDeepStrictEqual(item.after, inventory(written))) {
      try {
        const before = item.before['.'] ? readObject(source) : missing;
        const reversed = reverseJson(before, readObject(written), readObject(item.target));
        changes.push({ item, source, current, bytes: reversed === missing ? undefined : json(reversed) });
        continue;
      } catch { /* Preserve a file with overlapping edits or unreadable JSON. */ }
    }
    conflicts.push(item.target);
  }
  for (const { item, source, current, bytes, held, rollback, displaced } of changes.reverse()) {
    if (conflicts.length && item.dependency) continue;
    if (!isDeepStrictEqual(current, inventory(item.target))) {
      conflicts.push(item.target);
      continue;
    }
    if (item.mount && item.before['.']) {
      if (!held) verifiedCopy(source, rollback);
      replaceMount(item.target, held ?? rollback, displaced, current);
    } else if (bytes) atomic(item.target, bytes);
    else if (item.before['.']?.[0] === 'file' && current['.']?.[0] === 'file') {
      atomic(item.target, fs.readFileSync(source), item.before['.'][2]);
    } else {
      remove(item.target);
      if (item.before['.']) verifiedCopy(source, item.target);
    }
  }
  return conflicts;
}
