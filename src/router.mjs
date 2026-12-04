import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { execFile, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { readJson, stat } from './registry.mjs';

export function git(cwd, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const output = spawnSync('git', ['--no-replace-objects', '-C', cwd, ...args], {
    env, encoding: 'utf8', timeout: 4000, windowsHide: true,
  });
  return output.status === 0 ? output.stdout.trimEnd() : undefined;
}

const real = file => fs.realpathSync.native(file);
export const samePath = (a, b) => path.relative(a, b) === '';
export const sameRepo = (a, b) => Boolean(a && b && samePath(a.common, b.common));

export function repository(cwd, requireRoot = false) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return;
  try {
    const paths = git(real(cwd), ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir']);
    if (!paths) return;
    const [top, common] = paths.split(/\r?\n/);
    const root = real(top);
    if (requireRoot && !samePath(root, real(cwd))) return;
    return { root, common: real(common) };
  } catch { /* Missing or unusable working directory. */ }
}

export function titleMatches(title, keywords) {
  return Boolean(title && keywords?.length && keywords.every(word => title.toLowerCase().includes(word.toLowerCase())));
}

export async function directSnapshot(bridge, env) {
  const rows = [];
  const tokens = new Set();
  let token = '';
  const deadline = Date.now() + 8000;
  for (let page = 1; page <= 20; page += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    const reply = await bridge.postConversationService('ListConversations', {
      pageSize: 100, includeArchived: false, parentConversationId: '', ...(token ? { pageToken: token } : {}),
    }, env, remaining);
    if (reply?.ok === false || !Array.isArray(reply?.conversations)) return;
    rows.push(...reply.conversations);
    if (page === 20) return { rows, allowDiscovery: false };
    if (reply.nextPageToken === undefined || reply.nextPageToken === '') return { rows, allowDiscovery: true };
    if (typeof reply.nextPageToken !== 'string' || !reply.nextPageToken.trim()) return;
    if (tokens.has(reply.nextPageToken)) return { rows, allowDiscovery: false };
    token = reply.nextPageToken;
    tokens.add(token);
  }
}

function mainSessions({ rows, allowDiscovery }, bridge, env) {
  const projects = bridge.loadProjectsMap(env);
  const sessions = new Map();
  for (const row of rows) {
    const item = row?.conversation ?? row;
    const { id, annotations, metadata, state } = item ?? {};
    const repeated = sessions.has(id);
    if (!bridge.isSafeConversationId(id) || (allowDiscovery && repeated)) return;
    const excluded = annotations?.archived === true || metadata?.parentConversationId ||
      (metadata?.rootConversationId && metadata.rootConversationId !== id) || state?.runState === 'RUN_STATE_KILLED';
    let session;
    if (!excluded) {
      const title = annotations?.title || state?.summary;
      const mapped = projects.get(metadata?.projectId)?.folderPath;
      session = { id, title: typeof title === 'string' ? title.trim() : '',
        pinned: annotations?.pinned === true, cwd: path.isAbsolute(mapped ?? '') ? mapped : undefined };
    }
    if (repeated) {
      const previous = sessions.get(id);
      // Titles only matter for discovery, which is already disabled for repeated records here.
      if (!previous || !session || previous.pinned !== session.pinned || previous.cwd !== session.cwd) session = undefined;
      else if (previous.title !== session.title) session.title = '';
    }
    sessions.set(id, session);
  }
  return [...sessions.values()].filter(Boolean);
}

function liveIpcDir(bridge, env) {
  const ipc = bridge.resolveIpcDir(env);
  if (bridge.isBridgeHostAlive(env) && stat(ipc)?.isDirectory()) return ipc;
}

async function requestIpc(bridge, ipc, action, params, timeoutMs) {
  const requestId = randomUUID();
  const request = path.join(ipc, requestId + '.req.json');
  const response = path.join(ipc, requestId + '.res.json');
  const createdAtMs = Date.now();
  const expiresAtMs = createdAtMs + timeoutMs;
  try {
    bridge.writeJsonAtomic(request, {
      id: requestId, action, params, createdAtMs, expiresAtMs,
    });
    while (Date.now() < expiresAtMs) {
      const reply = readJson(response);
      if (reply !== undefined) return reply;
      await delay(35);
    }
  } finally {
    fs.rmSync(request, { force: true });
    fs.rmSync(response, { force: true });
  }
}

async function sidecarSnapshot(bridge, env) {
  const ipc = liveIpcDir(bridge, env);
  if (!ipc) return;
  const reply = await requestIpc(bridge, ipc, 'list_conversations', {}, 8000);
  if (reply?.ok === true && Array.isArray(reply.conversations)) {
    const rows = reply.conversations;
    return { rows, allowDiscovery: rows.length < 1900 };
  }
}

async function sendViaIpc(bridge, env, id, text) {
  const ipc = liveIpcDir(bridge, env);
  if (!ipc) return 'rejected';
  try {
    const reply = await requestIpc(bridge, ipc, 'send_app_message', { targetId: id, text }, 15000);
    return reply?.ok === true ? 'sent' : 'unknown';
  } catch {
    // The atomic writer could have published the request before failing.
    return 'unknown';
  }
}

function sendDirect(executable, env, id, text) {
  return new Promise(resolve => {
    const javascript = /\.[cm]?js$/i.test(executable);
    const args = ['agentapi', 'send-message', id, text];
    const child = execFile(javascript ? process.execPath : executable, javascript ? [executable, ...args] : args,
      { env, windowsHide: true, timeout: 15000, maxBuffer: 262144 }, (error, stdout) => {
        if (error) return resolve(child.pid ? 'unknown' : 'rejected');
        const output = stdout.trim();
        if (output.startsWith('{')) {
          try {
            const reply = JSON.parse(output);
            if (reply.ok === false || reply.error) return resolve('unknown');
          } catch { return resolve('unknown'); }
        }
        resolve('sent');
      });
  });
}

export async function openRouter({ homeDir = homedir(), env = process.env } = {}) {
  const bridgeEnv = { ...env, HOME: homeDir, USERPROFILE: homeDir };
  for (const location of [['.gemini', 'config', 'plugins'], ['.agents']]) {
    const file = path.join(homeDir, ...location, 'agy-bridge', 'src', 'core.mjs');
    if (!stat(file)?.isFile()) continue;
    try {
      const bridge = await import(pathToFileURL(file).href);
      const direct = bridge.hasLsEnv(bridgeEnv);
      const viaIpc = bridge.isBridgeHostAlive(bridgeEnv);
      if (!direct && !viaIpc) return;
      const executable = !viaIpc && bridgeEnv.ANTIGRAVITY_AGENTAPI_EXE?.trim();
      const viaDirect = executable && path.isAbsolute(executable) && bridge.isRegularFile(executable);
      return {
        snapshot: async () => {
          try {
            const listed = await (direct ? directSnapshot : sidecarSnapshot)(bridge, bridgeEnv);
            if (!listed) return;
            const sessions = mainSessions(listed, bridge, bridgeEnv);
            if (sessions) return { sessions, allowDiscovery: listed.allowDiscovery };
          } catch { return undefined; }
        },
        send: viaIpc ? (id, message) => sendViaIpc(bridge, bridgeEnv, id, message)
          : viaDirect ? (id, message) => sendDirect(executable, bridgeEnv, id, message) : undefined,
      };
    } catch { return undefined; }
  }
}

export function pinnedRoute(snapshot, entry, repo) {
  if (!snapshot) return;
  const { sessions, allowDiscovery } = snapshot;
  const pinned = sessions.filter(session => session.pinned);
  const bound = pinned.find(session => session.id === entry.sessionId);
  if (bound) {
    const boundRepo = repository(bound.cwd);
    if (!boundRepo) return;
    if (sameRepo(boundRepo, repo)) return bound;
  }
  if (!allowDiscovery || !entry.titleKeywords?.length) return;
  const candidates = [];
  for (const session of pinned) {
    if (session.title && !titleMatches(session.title, entry.titleKeywords)) continue;
    const sessionRepo = repository(session.cwd);
    if (sessionRepo && !sameRepo(sessionRepo, repo)) continue;
    if (!sessionRepo || !session.title) return;
    candidates.push(session);
  }
  if (candidates.length === 1) return candidates[0];
}
