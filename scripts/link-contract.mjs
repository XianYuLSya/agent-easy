import { lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const feedbackRoot = (home, override) => override?.trim() ? resolve(override.trim()) : join(home, '.agents', 'feedback');
export const isTarget = name => typeof name === 'string' && /^[\p{L}\p{N}._@-]{1,80}$/u.test(name) &&
  !name.startsWith('.') && !name.endsWith('.') && !name.includes('..') &&
  !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name);

export function targetResolver(entries, privateAliases) {
  const isMap = data => data && typeof data === 'object' && !Array.isArray(data);
  if (!isMap(entries) || !isMap(privateAliases)) throw new Error('目标名册无效；请修正目标与别名映射');
  const names = new Map();
  const claim = (name, canonical, allowSame) => {
    if (!isTarget(name)) throw new Error('名册目标或别名无效；请修正该项');
    const key = name.toLowerCase();
    if (names.has(key) && (!allowSame || names.get(key) !== canonical)) {
      throw new Error('目标名或别名冲突；请保留唯一归属');
    }
    names.set(key, canonical);
  };
  for (const [name, entry] of Object.entries(entries)) {
    if (!isMap(entry) || (entry.aliases !== undefined && !Array.isArray(entry.aliases))) {
      throw new Error('目标名册字段无效；请修正该条目');
    }
    claim(name, name, false);
  }
  for (const [name, entry] of Object.entries(entries)) {
    for (const alias of entry.aliases ?? []) claim(alias, name, false);
  }
  for (const [name, aliases] of Object.entries(privateAliases)) {
    claim(name, name, true);
    if (!Array.isArray(aliases)) throw new Error('目标别名无效；请使用别名列表');
    for (const alias of aliases) claim(alias, name, true);
  }
  return name => names.get(name.toLowerCase()) ?? name;
}

const ticketRef = /^([^/]+)\/(\d{8}-\d{6}-[a-f\d]{4}(?:-\d+)?)$/iu;

function ticketParts(link) {
  const parts = ticketRef.exec(link);
  return parts && isTarget(parts[1]) ? parts : undefined;
}

function isCanonicalLink(link, canonicalTarget) {
  const parts = ticketParts(link);
  if (!parts) return false;
  try {
    return canonicalTarget === undefined || canonicalTarget(parts[1]) === parts[1];
  } catch {
    return false;
  }
}

export function parseSheetLinks(raw, canonicalTarget) {
  const associations = [...raw.matchAll(/^\s*关联反馈[：:]([^\r\n]*)/gm)];
  const owners = [...raw.matchAll(/^\s*归属会话[：:]([^\r\n]*)/gm)];
  const links = associations[0]?.[1].split(/[,，]/).map(item => item.trim()) ?? [];
  return { links, owner: owners.length === 1 ? owners[0][1].trim() : undefined,
    invalid: associations.length > 1 || links.some(link => !isCanonicalLink(link, canonicalTarget)) };
}

export function feedbackArchived(root, link) {
  const parts = ticketParts(link);
  if (!parts) return false;
  const [, target, id] = parts;
  const archive = join(root, '.done');
  const directory = join(archive, target);
  const stat = file => lstatSync(file, { throwIfNoEntry: false });
  return Boolean(stat(root)?.isDirectory() && stat(archive)?.isDirectory() &&
    stat(directory)?.isDirectory() && stat(join(directory, id + '.md'))?.isFile());
}
