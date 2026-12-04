import fs from 'node:fs';
import path from 'node:path';

export const hasLsEnv = env => env.FEEDBACK_TEST_DIRECT === 'yes';
export const resolveIpcDir = env => path.join(env.FEEDBACK_TEST_DIR, 'ipc');
export function isBridgeHostAlive(env) {
  const file = path.join(resolveIpcDir(env), 'host.json');
  if (!fs.existsSync(file)) return false;
  const { pid } = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch { return false; }
}
export const isSafeConversationId = id => typeof id === 'string' && /^[\w-]{4,128}$/.test(id);
export const isRegularFile = file => fs.existsSync(file) && fs.statSync(file).isFile();

const config = env => JSON.parse(fs.readFileSync(path.join(env.FEEDBACK_TEST_DIR, 'client.json'), 'utf8'));
export const loadProjectsMap = env => new Map(Object.entries(config(env).projects));

export function writeJsonAtomic(file, data) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(data));
  fs.renameSync(file + '.tmp', file);

  if (!file.endsWith('.req.json')) return;
  const dir = path.dirname(file);
  const { sidecar, items } = config({ FEEDBACK_TEST_DIR: path.dirname(dir) });
  if (!sidecar) return;
  const log = path.join(dir, 'requests.log');
  const previous = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [];
  fs.appendFileSync(log, JSON.stringify(data) + '\n');
  let reply;
  if (data.action === 'list_conversations') {
    const index = previous.filter(request => request.action === data.action).length;
    reply = sidecar.listReplies?.[index] ?? { ok: true, conversations: items };
  } else if (data.action === 'send_app_message') {
    reply = { ok: true };
  } else {
    throw new Error('Unexpected simulated IPC action');
  }
  writeJsonAtomic(path.join(dir, data.id + '.res.json'), reply);
}

export async function postConversationService(method, body, env) {
  if (method !== 'ListConversations') throw new Error('Unexpected simulated LS method');
  const log = path.join(env.FEEDBACK_TEST_DIR, 'list.log');
  fs.appendFileSync(log, (body.pageToken ?? '-') + '\n');
  const scenario = config(env);
  const round = fs.readFileSync(log, 'utf8').trim().split('\n').length;
  if (scenario.mode === 'repeat') {
    return { conversations: body.pageToken ? scenario.items : (scenario.firstPage ?? []), nextPageToken: 'repeat' };
  }
  if (scenario.mode === 'limit') {
    const page = 1 + Number(body.pageToken ?? 0);
    return page < 20 ? { conversations: [], nextPageToken: String(page) } : { conversations: scenario.items };
  }
  if (scenario.mode === 'unproved') return { ok: true };
  if (scenario.mode === 'failure') throw new Error('Simulated LS unavailable');
  if (scenario.mode === 'paged') return body.pageToken
    ? { conversations: scenario.items.slice(1), nextPageToken: '' }
    : { conversations: scenario.items.slice(0, 1), nextPageToken: 'next' };
  return { conversations: scenario.rounds?.[round - 1] ?? scenario.items };
}
