import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

// Use native parsing, discovery and TOML edits in a disposable Codex home.
async function withCodex(executable, home, cwd, env, run) {
  const child = spawn(executable, ['app-server', '--listen', 'stdio://'], {
    cwd, env: { ...env, CODEX_HOME: home }, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: child.stdout });
  const pending = new Map();
  const fail = error => { for (const { reject } of pending.values()) reject(error); };
  const closed = new Promise(resolve => child.once('close', () => resolve(true)));
  child.once('error', fail);
  child.stdin.on('error', fail);
  child.once('exit', () => fail(new Error('Codex app-server 提前退出；请检查 Codex 可执行文件')));
  lines.on('line', line => {
    let reply;
    try { reply = JSON.parse(line); } catch { return; }
    const request = pending.get(reply.id);
    if (reply.error) request?.reject(new Error(`Codex ${request.method} 失败；请检查配置与客户端版本`));
    else request?.resolve(reply.result);
  });
  let id = 0;
  async function request(method, params) {
    const key = ++id;
    const timer = setTimeout(() => pending.get(key)?.reject(new Error(`Codex ${method} 超时`)), 5000);
    try {
      return await new Promise((resolve, reject) => {
        pending.set(key, { resolve, reject, method });
        child.stdin.write(JSON.stringify({ id: key, method, params }) + '\n');
      });
    } finally {
      clearTimeout(timer);
      pending.delete(key);
    }
  }
  async function closedWithin(ms) {
    const deadline = new AbortController();
    try { return await Promise.race([closed, wait(ms, false, { signal: deadline.signal })]); }
    finally { deadline.abort(); }
  }

  let failed = false;
  try {
    await request('initialize', { clientInfo: { name: 'agent-easy', version: '2' }, capabilities: { experimentalApi: true } });
    child.stdin.write('{"method":"initialized"}\n');
    return await run(request);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    child.stdin.end();
    try {
      if (!await closedWithin(1000)) {
        child.kill();
        child.stdin.destroy();
        child.stdout.destroy();
        if (!await closedWithin(2000)) throw new Error('Codex app-server 退出超时；请检查客户端进程');
      }
    } catch (error) {
      if (!failed) throw error;
      console.warn(error.message);
    } finally { lines.close(); }
  }
}

const edit = (keyPath, value) => ({ keyPath, value, mergeStrategy: 'replace' });
const stateEdit = (key, value) => edit(`hooks.state.${JSON.stringify(key)}`, value);
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

export async function prepareCodexConfig({ executable, scratch, cwd, env, config, hooks, updated, owned, commands, server, keepMcp }) {
  mkdirSync(scratch, { recursive: true });
  const draftConfig = join(scratch, 'config.toml');
  const draftHooks = join(scratch, 'hooks.json');
  if (existsSync(config)) copyFileSync(config, draftConfig);
  if (existsSync(hooks)) copyFileSync(hooks, draftHooks);
  return withCodex(executable, scratch, cwd, env, async request => {
    const list = async () => {
      const result = (await request('hooks/list', { cwds: [cwd] })).data?.[0];
      if (!Array.isArray(result?.hooks) || result.errors?.length) throw new Error('Codex hooks/list 无法读取钩子配置');
      return result.hooks.filter(item => samePath(item.sourcePath, draftHooks));
    };
    const save = edits => request('config/batchWrite', { edits, reloadUserConfig: true });
    const { config: current } = await request('config/read', { cwd });
    const original = await list();
    writeFileSync(draftHooks, updated);
    const next = await list();
    const actualKey = item => {
      if (!samePath(item.key.slice(0, item.sourcePath.length), item.sourcePath) || item.key[item.sourcePath.length] !== ':') {
        throw new Error('Codex 钩子键格式无法识别；请核对 hooks/list');
      }
      return hooks + item.key.slice(item.sourcePath.length);
    };
    const edits = new Map();
    if (!keepMcp) edits.set('mcp_servers.agent-feedback', edit('mcp_servers.agent-feedback', server ?? null));
    const states = current?.hooks?.state ?? {};
    const others = original.filter(item => !owned(item.command));
    const remaining = next.filter(item => !commands.includes(item.command));
    const setState = (key, value) => edits.set(key, stateEdit(key, value));
    if (others.length !== remaining.length || others.some((item, i) => item.currentHash !== remaining[i].currentHash)) {
      throw new Error('Codex 第三方钩子发现结果发生变化；请核对 hooks.json');
    }
    for (const item of original) {
      if (owned(item.command) && Object.hasOwn(states, actualKey(item))) setState(actualKey(item), null);
    }
    for (const [i, item] of others.entries()) {
      const key = actualKey(item);
      if (key !== actualKey(remaining[i]) && Object.hasOwn(states, key)) setState(key, null);
    }
    for (const [i, item] of others.entries()) {
      const key = actualKey(item);
      const nextKey = actualKey(remaining[i]);
      if (key !== nextKey) setState(nextKey, states[key] ?? null);
    }
    const managed = next.filter(item => commands.includes(item.command));
    if (managed.length !== commands.length || new Set(managed.map(item => item.command)).size !== commands.length ||
        managed.some(item => !item.enabled || !/^sha256:[a-f0-9]{64}$/.test(item.currentHash))) {
      throw new Error('Codex 未识别两条守卫钩子；请核对 Codex 的 hooks 功能');
    }
    for (const item of managed) setState(actualKey(item), { trusted_hash: item.currentHash });
    if (edits.size) await save([...edits.values()]);
    if (!existsSync(draftConfig)) return;
    const staged = readFileSync(draftConfig);
    if (managed.length) {
      await save(managed.map(item => stateEdit(item.key, { trusted_hash: item.currentHash })));
      const trusted = (await list()).filter(item => commands.includes(item.command));
      if (trusted.length !== commands.length || trusted.some(item => !item.enabled || item.trustStatus !== 'trusted')) {
        throw new Error('Codex hooks/list 未确认两条钩子的信任状态');
      }
    }
    return staged;
  });
}
