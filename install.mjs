#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import { packageRoot, skillRoot, linkContractUrl, guardEventFlag, guardEvents } from './src/layout.mjs';
import { withLock } from './src/registry.mjs';
import { prepareCodexConfig } from './hooks/codex-config.mjs';
import { agyHooks, guard, hookCommands, nativeHooks, ownsHook, refreshLs, service, updateHooks, updateMcp, wrappers } from './hooks/client-config.mjs';
import { acquire, atomic, checkParents, compareFeedback, feedbackInventory, feedbackSnapshot, inventory, json, readObject, remove, replaceMount, restore, stat, verifiedCopy, verifiedFeedbackCopy, within } from './hooks/install-files.mjs';

const args = { '--home': 'home', '--hook-root': 'hookRoot', '--codex': 'codex' };
const flags = { '--uninstall': 'uninstall', '--rollback': 'rollback', '--retire-legacy': 'retire', '--no-sync': 'noSync', '--help': 'help', '-h': 'help' };
const hookEvents = ['UserPromptSubmit', 'PreToolUse'];
const versionName = /^version-[a-f0-9-]+$/;
const skillFiles = ['SKILL.md', '通用规范.md', 'skill与提示词.md', '工具.md', '反馈与闭环.md', 'README.md', 'LICENSE', 'scripts/guard.mjs', 'scripts/link-contract.mjs'];
const runtimeFiles = ['package.json', 'install.mjs', 'bin/agent-easy.mjs', 'src/layout.mjs', 'src/core.mjs', 'src/registry.mjs',
  'src/router.mjs', 'src/cli.mjs', 'src/mcp-server.mjs', 'hooks/guard-runner.mjs', 'hooks/client-config.mjs', 'hooks/codex-config.mjs', 'hooks/install-files.mjs'];

function parseArgs(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i++) {
    const [name, value] = argv[i].split(/=(.*)/s, 2);
    if (Object.hasOwn(args, name)) {
      const input = value ?? argv[++i];
      if (!input?.trim() || input.startsWith('--')) throw new Error(`${name} 缺少路径`);
      result[args[name]] = input;
    } else if (Object.hasOwn(flags, name) && value === undefined) result[flags[name]] = true;
    else throw new Error(`安装参数无效：${name}；请查看 --help`);
  }
  if ([result.uninstall, result.rollback, result.retire].filter(Boolean).length > 1) throw new Error('每次只执行一种安装操作');
  return result;
}

function run(exe, argv, options) {
  const result = spawnSync(exe, argv, { encoding: 'utf8', timeout: 5000, windowsHide: true, ...options });
  if (result.status !== 0 || result.error) throw new Error(`${options.label}执行失败；请核对运行路径和客户端配置`);
  return result.stdout;
}

function findCodex(home, env) {
  if (process.platform !== 'win32') return 'codex';
  const searchPath = Object.entries(env).find(([name]) => name.toUpperCase() === 'PATH')?.[1] ?? '';
  // Preserve semicolons inside either quote style accepted by Windows Node.
  const entries = searchPath.matchAll(/(?:^|;)\s*(?:"([^"]*)"(?=\s*(?:;|$))|'([^']*)'(?=\s*(?:;|$))|([^;]+))/g);
  for (const [, doubleQuoted, singleQuoted, bare] of entries) {
    const dir = (doubleQuoted ?? singleQuoted ?? bare).trim();
    // Do not search the installation working directory or drive-relative entries.
    if (!/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(dir)) continue;
    const file = path.join(dir, 'codex.exe');
    if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
  }
  const codexHome = path.join(home, '.codex');
  for (const directory of ['.sandbox-bin', 'plugins/.plugin-appserver']) {
    const file = path.join(codexHome, directory, 'codex.exe');
    try {
      checkParents(file);
      if (stat(file)?.isFile()) return file;
    } catch { /* An inaccessible or linked profile location is not a fallback. */ }
  }
  throw new Error('找不到可用的 Codex 可执行文件；请通过 PATH 或 --codex 指定 codex.exe');
}

function testEnvironment(home, created, env) {
  const allowed = ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'SYSTEMDRIVE', 'HOMEDRIVE'];
  return { ...Object.fromEntries(allowed.filter(key => env[key]).map(key => [key, env[key]])), HOME: home, USERPROFILE: home,
    LOCALAPPDATA: created, APPDATA: created, XDG_CONFIG_HOME: created, XDG_CACHE_HOME: created, XDG_DATA_HOME: created,
    TEMP: created, TMP: created, TMPDIR: created };
}

function copyVerifiedFile(source, dest) {
  if (!stat(source)?.isFile()) throw new Error(`缺少套件文件或源文件是链接：${source}`);
  const data = fs.readFileSync(source);
  atomic(dest, data, stat(source).mode);
  if (!fs.readFileSync(dest).equals(data)) throw new Error(`套件文件校验失败：${source}`);
}

function mcpSmoke(runtime, env) {
  const messages = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', clientInfo: { name: 'agent-easy-install', version: '2' }, capabilities: {} } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
  ].map(message => JSON.stringify(message));
  for (const framed of [false, true]) {
    const input = messages.map(body => framed ? `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}` : body + '\n').join('');
    const output = run(process.execPath, [path.join(runtime, 'src/mcp-server.mjs')], { input, env, label: '反馈 MCP 冒烟' });
    const replies = framed
      ? output.split(/Content-Length: \d+\r\n\r\n/i).slice(1).filter(Boolean)
      : output.trim().split(/\r?\n/);
    if (!replies.map(reply => JSON.parse(reply)).some(reply => reply.id === 2 && reply.result?.tools?.some(tool => tool.name === 'feedback'))) {
      throw new Error('反馈 MCP 未返回 feedback 工具');
    }
  }
}

function guardSmoke(exe, runner, env, cwd, commands, clients = ['claude', 'agy']) {
  for (const [index, event] of guardEvents.entries()) {
    for (const client of clients) {
      const agy = client === 'agy';
      const input = JSON.stringify(agy ? { trajectoryId: 'fixture', toolCall: {} } : {});
      const launch = { input, cwd: commands && !agy ? env.HOME : cwd, env, label: '守卫冒烟' };
      const output = commands ? run(commands[client][index], [], { ...launch, shell: true })
        : run(exe, [runner, guardEventFlag, event], launch);
      const expected = agy && event === 'pre-tool' ? { decision: 'allow' } : {};
      if (!isDeepStrictEqual(JSON.parse(output), expected)) throw new Error(`守卫 ${event} 回包不符`);
    }
  }
}

function internalRoot() {
  const repo = path.resolve(packageRoot, '../..');
  return stat(path.join(repo, '.git')) && path.relative(packageRoot, path.join(repo, 'plugins', 'agent-easy')) === '' &&
    path.relative(skillRoot, path.join(repo, 'skills', '工程', 'agent-easy')) === '' ? repo : undefined;
}

function prepareRuntime(runtime, scratch, env, previous, settings) {
  for (const rel of runtimeFiles) copyVerifiedFile(path.join(packageRoot, rel), path.join(runtime, rel));
  const skill = path.join(runtime, 'skills', 'agent-easy');
  for (const rel of skillFiles) copyVerifiedFile(path.join(skillRoot, rel), path.join(skill, rel));
  const localAlias = path.join(previous, 'private-target-aliases.json');
  const repo = internalRoot();
  const seed = repo && path.join(repo, 'projects/agent-easy/tools/long-term/feedback-target-aliases.json');
  if (stat(localAlias)) copyVerifiedFile(localAlias, path.join(runtime, 'private-target-aliases.json'));
  else if (seed && stat(seed)) {
    checkParents(seed);
    copyVerifiedFile(seed, path.join(runtime, 'private-target-aliases.json'));
  }

  const mock = path.join(scratch, 'smoke-home');
  fs.mkdirSync(mock, { recursive: true });
  const isolated = { ...testEnvironment(mock, mock, env), AGENT_FEEDBACK_DIR: path.join(mock, 'feedback') };
  const cli = path.join(runtime, 'bin', 'agent-easy.mjs');
  const fixture = '隔离安装验证';
  const options = { env: isolated, label: '反馈 CLI 冒烟' };
  run(process.execPath, [cli, '--help'], options);
  run(process.execPath, [cli, 'install-smoke', '-'], { ...options, input: fixture });
  if (!run(process.execPath, [cli, 'install-smoke'], options).includes(fixture)) throw new Error('反馈 CLI 未读回冒烟反馈');
  mcpSmoke(runtime, isolated);
  guardSmoke(process.execPath, path.join(runtime, 'hooks/guard-runner.mjs'), isolated, mock);
  atomic(path.join(runtime, 'install-feedback.json'), json(settings));
}

function apply(item, backup, slot, before) {
  checkParents(item.target);
  if (item.bytes) {
    if (stat(item.target) && !stat(item.target).isFile()) throw new Error(`配置落点不是普通文件：${item.target}`);
    atomic(item.target, item.bytes, item.mode);
    return;
  }
  if (item.source) {
    fs.mkdirSync(path.dirname(item.target), { recursive: true });
    fs.renameSync(item.source, item.target);
    return;
  }
  if (item.mount) {
    const paths = path.join(backup, 'mounts', String(slot));
    const prepared = path.join(paths, 'prepared');
    fs.mkdirSync(paths, { recursive: true });
    fs.mkdirSync(path.dirname(item.target), { recursive: true });
    fs.symlinkSync(item.link, prepared, process.platform === 'win32' ? 'junction' : 'dir');
    if (fs.realpathSync(item.link) !== fs.realpathSync(prepared)) throw new Error(`技能挂载校验失败：${item.target}`);
    replaceMount(item.target, prepared, path.join(paths, 'previous'), before);
    return;
  }
  remove(item.target);
  if (item.link) {
    fs.mkdirSync(path.dirname(item.target), { recursive: true });
    fs.symlinkSync(item.link, item.target, process.platform === 'win32' ? 'junction' : 'dir');
    if (fs.realpathSync(item.link) !== fs.realpathSync(item.target)) throw new Error(`技能或启动链接校验失败：${item.target}`);
  }
}

function installedRuntime(runtime, active) {
  if (active.version === undefined) return runtime;
  if (!versionName.test(active.version)) throw new Error('安装版本记录无效');
  return path.join(runtime, active.version);
}

function backupPath(backup, index, phase) {
  return path.join(backup, index ? `feedback-previous-${phase}` : `feedback-${phase}`);
}

function sampleBox(root, sample) {
  // Absence is an empty snapshot. A box created afterward belongs to the next sample.
  return stat(root) ? withLock(root, 'archive', () => sample(true)) : sample(false);
}

async function feedbackManifests(roots, ticketIds, backup) {
  const boxes = [];
  for (const [index, root] of roots.entries()) {
    const before = await sampleBox(root, present => present ? feedbackSnapshot(root, backup
      ? verifiedFeedbackCopy(root, backupPath(backup, index, 'before')) : feedbackInventory(root), ticketIds(root))
      : feedbackSnapshot(root, {}, []));
    boxes.push({ root, before });
  }
  return boxes;
}

async function feedbackAfter(boxes, ticketIds, backup) {
  const checked = [];
  for (const [index, { root, before }] of boxes.entries()) {
    checked.push(await sampleBox(root, present => {
      const after = present ? feedbackSnapshot(root, feedbackInventory(root), ticketIds(root)) : feedbackSnapshot(root, {}, []);
      const added = compareFeedback(before, after);
      if (backup && !isDeepStrictEqual(before.files, after.files)) verifiedFeedbackCopy(root, backupPath(backup, index, 'after'));
      return { root, before: before.files, after: after.files, added };
    }));
  }
  return checked;
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function mountBytes(file) {
  const info = stat(file);
  if (!info) return;
  if (!info.isFile()) throw new Error(`守卫入口不是普通文件：${file}`);
  return { bytes: fs.readFileSync(file).toString('base64'), mode: info.mode & 0o777 };
}

function rollbackConflict(conflicts) {
  return `回滚冲突，保留并发修改与所需运行体：${conflicts.join('、')}`;
}

function installedInventory(backup, item, slot, before) {
  if (item.bytes) {
    const file = path.join(backup, 'after', String(slot));
    atomic(file, item.bytes, item.mode ?? before['.']?.[2]);
    item.mode ??= stat(file).mode;
    return inventory(file);
  }
  if (item.link) return { '.': ['link', item.link] };
  return item.source ? inventory(item.source) : {};
}

function checkMount(target, name) {
  if (!stat(target)) return;
  const doc = path.join(target, 'SKILL.md');
  if (!fs.existsSync(doc) || !new RegExp(`^name: +["']?${name}["']?\s*$`, 'm').test(fs.readFileSync(doc, 'utf8'))) {
    throw new Error(`技能挂载归属不明：${target}；请核对后重试`);
  }
}

function linkHops(target, link) {
  const hops = [];
  const key = file => process.platform === 'win32' ? file.toLowerCase() : file;
  const visited = new Set([key(target)]);
  let hop = path.resolve(path.dirname(target), link);
  for (let depth = 1; depth <= 16; depth++) {
    hops.push(hop);
    const identity = key(hop);
    if (depth === 16 || visited.has(identity) || !stat(hop)?.isSymbolicLink()) break;
    visited.add(identity);
    hop = path.resolve(path.dirname(hop), fs.readlinkSync(hop));
  }
  return hops;
}

function manageSkills(file, home, enabled, legacy = false) {
  const config = readObject(file);
  if (config.entries !== undefined && !Array.isArray(config.entries)) throw new Error('Antigravity skills.json entries 必须是数组');
  const scheme = value => path.resolve(home, value.replace(/^~(?=[/\\])/, '.'));
  const narrow = path.join(home, '.agents', 'skills', legacy ? service : 'agent-easy');
  const shared = path.dirname(narrow);
  const entries = config.entries ?? [];
  const result = entries.filter(item => typeof item?.path !== 'string' || path.relative(narrow, scheme(item.path)) !== '');
  if (enabled && !entries.some(item => typeof item?.path === 'string' && path.relative(shared, scheme(item.path)) === '' &&
      item.include_only === undefined && item.exclude === undefined)) result.push({ path: '~/.agents/skills/agent-easy' });
  if (config.entries !== undefined || result.length) config.entries = result;
  return config;
}

function noLegacyProcess(home, env) {
  const roots = [path.join(home, '.agents', service), path.join(home, '.gemini', 'config', 'plugins', service)];
  const executable = process.platform === 'win32' ? 'powershell.exe' : 'ps';
  const script = "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process -Filter \"Name = 'node.exe'\" | ForEach-Object { $_.CommandLine }";
  const argv = process.platform === 'win32' ? ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]
    : ['-eo', 'comm=,args='];
  const output = run(executable, argv, { label: '旧反馈进程检查', env });
  const scripts = roots.flatMap(root => ['src/mcp-server.mjs', 'src/stop-hook.mjs', 'bin/agent-feedback.mjs']
    .map(rel => path.join(root, rel).replaceAll('\\', '/').toLowerCase()));
  if (output.replaceAll('\\', '/').toLowerCase().split(/\r?\n/).some(line => scripts.some(entry => line.includes(entry)))) {
    throw new Error('旧反馈进程仍在运行；请关闭使用旧服务的客户端或等待其重连后再退役');
  }
}

function originalDirs(items) {
  const dirs = new Set();
  for (const { target } of items) {
    for (let dir = path.dirname(target); !stat(dir); dir = path.dirname(dir)) dirs.add(dir);
  }
  return [...dirs].sort((a, b) => b.length - a.length);
}

function prune(dirs) {
  for (const dir of dirs) if (stat(dir)?.isDirectory() && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
}

async function removeStage(target) {
  for (let attempt = 0; ; attempt++) {
    try { remove(target); return; }
    catch (error) {
      if (process.platform !== 'win32' || !['EBUSY', 'EPERM'].includes(error.code) || attempt === 5) {
        console.warn(`安装临时目录未能清理（${error.code ?? error.message}）：${target}`);
        return;
      }
      await wait(200 * (attempt + 1));
    }
  }
}

export async function install(options = {}, env = process.env) {
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('agent-easy 需要 Node 22 或更新版本');
  if (!skillRoot || !linkContractUrl) throw new Error('缺少技能维护目录');
  const home = path.resolve(options.home ?? homedir());
  const { feedbackRoot } = await import(linkContractUrl);
  const { feedbackCounts, feedbackTicketIds } = await import('./src/core.mjs');
  if (typeof feedbackCounts !== 'function' || typeof feedbackTicketIds !== 'function') {
    throw new Error('反馈运行体缺少安装清单接口；请使用完整发行包重试');
  }
  const runtime = path.join(home, '.agents', 'agent-easy');
  const installation = path.join(home, '.agents', 'agent-easy-install');
  const pointer = path.join(installation, 'latest.json');
  const activeFile = path.join(installation, 'active.json');
  const gemini = path.join(home, '.gemini', 'config');
  const plugin = path.join(gemini, 'plugins', guard);
  const legacyPlugin = path.join(gemini, 'plugins', service);
  const codex = path.join(home, '.codex');
  const claude = path.join(home, '.claude');
  const claudeMcp = path.join(home, '.claude.json');
  const codexConfig = path.join(codex, 'config.toml');
  const codexHooks = path.join(codex, 'hooks.json');
  const claudeHooks = path.join(claude, 'settings.json');
  const agyHooksFile = path.join(plugin, 'hooks.json');
  const agyRunner = path.join(plugin, 'hooks', 'guard-runner.mjs');
  const agyVersion = path.join(plugin, 'hooks', 'current-version.json');
  const readRunner = path.join(runtime, 'hooks', 'guard-runner.mjs');
  const source = path.join(packageRoot, 'hooks', 'guard-runner.mjs');
  const dispatcher = fs.readFileSync(source);
  const dispatcherHash = sha256(dispatcher);
  const skillPaths = [path.join(home, '.agents', 'skills', 'agent-easy'), path.join(claude, 'skills', 'agent-easy')];
  const bin = path.join(home, '.local', 'bin');
  const paths = [installation, runtime, legacyPlugin, plugin, codex, claude, gemini,
    path.join(home, '.agents', 'mcp.json'), path.join(home, '.agents', service), claudeMcp, ...skillPaths, bin];
  const release = acquire(installation);
  let scratch;
  try {
    const latest = readObject(pointer);
    let previous;
    if (latest.name) {
      if (!/^snapshot-[\w-]+$/.test(latest.name)) throw new Error('安装快照索引损坏');
      previous = path.join(installation, latest.name);
      if (!stat(previous)?.isDirectory()) throw new Error('安装快照不是实体目录');
    }
    const last = previous ? readObject(path.join(previous, 'manifest.json')) : {};
    if (options.rollback && !last.items) throw new Error('没有可回滚的安装快照');
    const active = readObject(activeFile);
    const previousRuntime = installedRuntime(runtime, active);
    if (!options.rollback && active.installed && !stat(previousRuntime)?.isDirectory()) throw new Error('已登记的运行体版本不可用');
    const installing = !options.uninstall && !options.retire && !options.rollback;
    const recorded = options.rollback ? (last.feedbackBoxes ?? []).map(box => box.root) : [];
    const priorFeedback = active.installed || !recorded.length ? feedbackRoot(home, active.feedbackRoot ??
      (stat(previousRuntime)?.isDirectory() ? readObject(path.join(previousRuntime, 'install-feedback.json')).directory : undefined)) : recorded[0];
    const override = env.AGENT_FEEDBACK_DIR?.trim() ? feedbackRoot(home, env.AGENT_FEEDBACK_DIR) : undefined;
    if (!installing && override && ![priorFeedback, ...recorded].some(root => path.relative(root, override) === '')) {
      throw new Error('当前操作使用已登记反馈箱；调整反馈箱请执行安装升级');
    }
    const feedback = installing && override && path.relative(priorFeedback, override) ? override : priorFeedback;
    const feedbackRoots = [...new Set([feedback, priorFeedback, ...recorded])];
    for (const root of feedbackRoots) {
      if (paths.some(target => within(target, root) || within(root, target))) throw new Error('反馈箱与安装路径重叠；请使用独立反馈目录');
      checkParents(root);
      if (stat(root) && !stat(root).isDirectory()) throw new Error('反馈根必须是实体目录');
    }
    const refresh = () => options.noSync || (options.home && !env.AGENT_EASY_REFRESH_LS) ? 'reconnect' : refreshLs(env);
    if (options.rollback) {
      const items = (last.complete ? last.items : last.items.slice(0, last.applied)).map(item => {
        if (item.target !== agyRunner || active.agyMount || !active.installed ||
            readObject(agyVersion).version !== active.version) return item;
        // A prior successful rollback can leave the compatible runner over the older snapshot.
        const current = inventory(agyRunner);
        return current['.']?.[1] === dispatcherHash &&
          isDeepStrictEqual(item.after, inventory(path.join(previousRuntime, 'hooks/guard-runner.mjs')))
          ? { ...item, after: current } : item;
      });
      for (const item of items) {
        if (!within(home, item.target) && (!last.hookRoots?.includes(item.target) ||
            [item.before, item.after, inventory(item.target)].some(data => data && data['.'] &&
              (data['.'][0] !== 'link' || path.relative(runtime, data['.'][1]) !== '')))) {
          throw new Error(`安装快照包含越界启动路径：${item.target}`);
        }
      }
      const activeItem = items.find(item => item.target === activeFile);
      const prior = activeItem ? readObject(path.join(previous, String(activeItem.slot))) : active;
      const priorRuntime = prior.installed ? installedRuntime(runtime, prior) : packageRoot;
      const ticketIds = root => feedbackTicketIds(root, priorRuntime);
      const before = await feedbackManifests(feedbackRoots, ticketIds);
      atomic(path.join(previous, 'manifest.json'), json({ ...last, rollingBack: true }));
      const conflicts = restore(previous, items, last.complete);
      if (conflicts.length) throw new Error(rollbackConflict(conflicts));
      prune(last.dirs.filter(dir => within(home, dir) || last.hookRoots?.some(root => within(dir, root))));
      atomic(pointer, json(last.previous));
      const restored = readObject(activeFile);
      const restoredRuntime = installedRuntime(runtime, restored);
      const root = restored.installed ? feedbackRoot(home, restored.feedbackRoot ?? readObject(path.join(restoredRuntime, 'install-feedback.json')).directory) : feedback;
      const clear = await feedbackAfter(before, ticketIds);
      return { action: 'rollback', feedback: { ...feedbackCounts(root, restoredRuntime), added: clear.find(box => box.root === root)?.added ?? 0 }, ls: await refresh() };
    }
    if (last.items && (!last.complete || last.rollingBack)) throw new Error('上次安装或回滚未完成；请先运行 --rollback');
    const action = installing ? 'install' : options.retire ? 'retire-legacy' : 'uninstall';
    if (!installing && !active.installed) throw new Error('没有已安装的 agent-easy');
    const sync = !options.noSync && (installing || active.synced);
    scratch = fs.mkdtempSync(path.join(installation, 'stage-'));
    const stageHome = path.join(scratch, 'home');
    const staged = path.join(stageHome, '.agents', 'agent-easy');
    const isolated = testEnvironment(stageHome, scratch, env);
    const version = installing ? `version-${randomUUID()}` : active.version;
    const currentRuntime = installedRuntime(runtime, { version });
    const mounted = path.join(currentRuntime, 'skills', 'agent-easy');
    const hookRoot = options.hookRoot ? path.resolve(options.hookRoot) : active.hookRoot;
    const activeAliases = [...new Set([...(active.hookRoots ?? []), active.hookRoot].filter(Boolean))];
    const aliases = [...new Set([...activeAliases, hookRoot].filter(Boolean))];
    if (!installing && hookRoot !== active.hookRoot) throw new Error('--hook-root 与已安装的启动路径不同');
    if (hookRoot && (paths.some(target => within(hookRoot, target) || within(target, hookRoot)) ||
        feedbackRoots.some(root => within(root, hookRoot) || within(hookRoot, root)) || within(path.resolve(packageRoot), hookRoot))) {
      throw new Error('--hook-root 须为独立的启动路径');
    }
    for (const alias of aliases) {
      if (stat(alias) && (!stat(alias).isSymbolicLink() || path.relative(runtime, fs.readlinkSync(alias)) !== '')) {
        throw new Error('--hook-root 已被其他文件或链接占用');
      }
    }
    const agyInstalled = Boolean(stat(gemini));
    const claudeInstalled = Boolean(stat(claude) || stat(claudeMcp));
    const codexInstalled = Boolean(stat(codex));
    const commands = installing ? hookCommands(process.execPath, home, hookRoot, version, active) : undefined;
    const repo = internalRoot();
    const roots = [path.join(runtime, 'hooks/guard-runner.mjs'), path.join(previousRuntime, 'hooks/guard-runner.mjs')];
    if (repo) roots.push(path.join(repo, 'projects/agent-easy/tools/long-term/guard-runner.mjs'));
    const owns = host => command => ownsHook(command, { host, home,
      roots: host === 'agy' ? [path.join(plugin, 'hooks/guard-runner.mjs')] : roots,
      registered: active.hooks?.[host] ?? (host === 'agy' ? [] : active.commands) });
    const plan = [];
    const observed = new Map();
    const observe = target => { if (!observed.has(target)) observed.set(target, inventory(target)); };
    const config = target => { observe(target); return readObject(target); };
    const add = (target, operation) => { checkParents(target); observe(target); plan.push({ target, ...operation }); };
    const erase = (target, operation = {}) => { if (stat(target)) add(target, operation); };
    const setJson = (target, data) => {
      if (!isDeepStrictEqual(config(target), data) || (!stat(target) && Object.keys(data).length)) add(target, { bytes: json(data), json: true });
    };
    const setMcp = (target, spec, create = false, agyLegacy) => {
      if (create || stat(target)) { observe(target); setJson(target, updateMcp(target, spec, agyLegacy)); }
    };
    const setSkills = (target, enabled, legacy) => { observe(target); setJson(target, manageSkills(target, home, enabled, legacy)); };
    const legacyMcp = path.join(legacyPlugin, 'mcp_config.json');
    const legacyConfig = path.join(gemini, 'config.json');
    const cleanLegacyMcp = () => {
      const old = config(legacyMcp);
      setMcp(legacyMcp, undefined);
      const peers = Object.keys(old.mcpServers ?? old).some(name => name !== service);
      if (!peers) {
        const host = config(legacyConfig);
        if (host.plugins && Object.hasOwn(host.plugins, service)) {
          delete host.plugins[service];
          setJson(legacyConfig, host);
        }
      }
      return peers;
    };
    const server = host => installing ? { command: process.execPath, args: [path.join(currentRuntime, 'src', 'mcp-server.mjs')],
      env: { HOME: home, USERPROFILE: home, AGENT_FEEDBACK_DIR: feedback, ...(host && { AGENT_FEEDBACK_HOST: host }) } } : undefined;
    let agyMount = active.agyMount;
    let readMount = active.readMount;

    if (options.retire) {
      noLegacyProcess(home, testEnvironment(home, scratch, env));
      if (!cleanLegacyMcp() && stat(legacyPlugin)) {
        const alreadyPlanned = plan.findIndex(item => item.target === legacyMcp);
        if (alreadyPlanned !== -1) plan.splice(alreadyPlanned, 1);
        erase(legacyPlugin);
      }
      const legacySkills = [claude, codex, path.join(home, '.agents')].map(host => {
        const target = path.join(host, 'skills', service);
        checkMount(target, service);
        observe(target);
        const [type, link] = observed.get(target)['.'] ?? [];
        return { target, hops: type === 'link' ? linkHops(target, link) : [] };
      });
      // Rollback reverses this order, so retire each link before every managed path it traverses.
      while (legacySkills.length) {
        const index = legacySkills.findIndex(skill => !legacySkills.some(other =>
          other !== skill && other.hops.some(hop => within(skill.target, hop))));
        const [{ target }] = legacySkills.splice(index === -1 ? 0 : index, 1);
        erase(target);
      }
      setSkills(path.join(gemini, 'skills.json'), false, true);
      const oldStop = command => ownsHook(command, { host: 'claude', kind: 'stop', home });
      setJson(claudeHooks, updateHooks(config(claudeHooks), {}, oldStop, ['Stop']));
      erase(path.join(home, '.agents', service));
    } else {
      observe(readRunner);
      const readHash = observed.get(readRunner)['.']?.[1];
      if (readMount && readHash !== readMount.hash) throw new Error(rollbackConflict([readRunner]));
      if (installing) {
        if (stat(runtime) && (!stat(runtime).isDirectory() || within(runtime, path.resolve(packageRoot)))) throw new Error('运行体落点与安装源重叠或不是实体目录');
        prepareRuntime(staged, scratch, env, previousRuntime, { home, directory: feedback, readCommand: commands.readCommand });
        add(currentRuntime, { source: staged, dependency: true });
        const readAlias = activeAliases.includes(commands.readRoot) ? commands.readRoot : undefined;
        for (const alias of new Set([hookRoot, readAlias].filter(Boolean))) {
          if (!stat(alias)) add(alias, { link: runtime, dependency: true });
        }
        const original = readMount ? readMount.original :
          !active.installed || readHash !== dispatcherHash ? mountBytes(readRunner) : undefined;
        if (readHash !== dispatcherHash) {
          add(readRunner, { bytes: dispatcher, dependency: true, keepDispatcher: Boolean(active.installed && !readMount && !original) });
        }
        readMount = { hash: dispatcherHash, original };
      }
      for (const name of ['agent-easy', service]) {
        for (const [suffix, contents] of Object.entries(wrappers(process.execPath, path.join(currentRuntime, 'bin', 'agent-easy.mjs'), home, feedback))) {
          const file = path.join(bin, name + suffix);
          if (installing) add(file, { bytes: Buffer.from(contents), mode: suffix ? undefined : 0o755 });
          else erase(file);
        }
      }
      for (const target of skillPaths) {
        checkMount(target, 'agent-easy');
        if (target === skillPaths[1] && !claudeInstalled) continue;
        if (installing) add(target, { link: mounted, mount: true });
        else erase(target);
      }
      setMcp(path.join(home, '.agents', 'mcp.json'), server(), installing);
      if (agyInstalled) {
        if (sync) {
          setMcp(path.join(gemini, 'mcp_config.json'), server('agy'), installing, config(legacyMcp));
          cleanLegacyMcp();
        }
        setSkills(path.join(gemini, 'skills.json'), installing);
        const oldHooks = config(agyHooksFile);
        observe(agyRunner);
        observe(agyVersion);
        const runnerHash = observed.get(agyRunner)['.']?.[1];
        const legacyOwned = Object.values(oldHooks[guard] ?? {}).filter(Array.isArray).flat()
          .some(item => (Array.isArray(item?.hooks) ? item.hooks : [item])
            .some(handler => handler?.type === 'command' && owns('agy')(handler.command)));
        const registered = active.installed && active.version && (agyMount ||
          (active.hooks?.agy?.length && (observed.get(agyVersion)['.'] || legacyOwned)));
        const legacyHash = registered && !agyMount && inventory(path.join(previousRuntime, 'hooks/guard-runner.mjs'))['.']?.[1];
        if (registered && (typeof runnerHash !== 'string' || readObject(agyVersion).version !== active.version ||
            ![agyMount?.hash ?? legacyHash, ...(!agyMount ? [dispatcherHash] : [])].includes(runnerHash))) {
          throw new Error(rollbackConflict([agyRunner, agyVersion]));
        }
        if (installing) {
          const original = agyMount?.original ?? (registered || legacyOwned ? {} : {
            runner: mountBytes(agyRunner), pointer: mountBytes(agyVersion),
          });
          if (runnerHash !== dispatcherHash) {
            add(agyRunner, { bytes: dispatcher, dependency: true, keepDispatcher: Boolean(registered && !agyMount) });
          }
          add(agyVersion, { bytes: json({ version }), dependency: true });
          agyMount = { hash: dispatcherHash, original };
        } else if (registered) {
          for (const [key, target] of [['runner', agyRunner], ['pointer', agyVersion]]) {
            const prior = agyMount?.original?.[key];
            if (prior) add(target, { bytes: Buffer.from(prior.bytes, 'base64'), mode: prior.mode, late: true });
            else erase(target, { late: true });
          }
        }
        setJson(agyHooksFile, agyHooks(oldHooks, commands?.agy, owns('agy')));
      }
      if (claudeInstalled) setJson(claudeHooks, updateHooks(config(claudeHooks), nativeHooks('claude', commands?.claude), owns('claude'), hookEvents));
      if (sync && claudeInstalled) setMcp(claudeMcp, installing ? { type: 'stdio', ...server('claude') } : undefined, installing);
      if (!installing) {
        for (const alias of aliases) {
          if (stat(alias)?.isSymbolicLink() && path.relative(runtime, fs.readlinkSync(alias)) === '') erase(alias, { late: true });
        }
        const removeRuntime = sync || !active.synced;
        if (removeRuntime && !readMount?.original) erase(runtime, { late: true });
        else if (readMount?.original) {
          const { bytes, mode } = readMount.original;
          add(readRunner, { bytes: Buffer.from(bytes, 'base64'), mode, late: true });
          if (removeRuntime) {
            for (const entry of fs.readdirSync(runtime, { withFileTypes: true })) {
              if (entry.isDirectory() && versionName.test(entry.name)) erase(path.join(runtime, entry.name), { late: true });
            }
          }
        } else if (readMount || readHash === dispatcherHash) erase(readRunner, { late: true });
      }
    }

    if (codexInstalled) {
      const old = config(codexHooks);
      observe(codexConfig);
      const validate = options.retire ? command => ownsHook(command, { host: 'codex', kind: 'stop', home }) : owns('codex');
      const next = options.retire ? updateHooks(old, {}, validate, ['Stop']) : updateHooks(old, nativeHooks('codex', commands?.codex), validate, hookEvents);
      const contents = json(next);
      const executable = options.codex ?? env.AGENT_EASY_CODEX ?? findCodex(home, env);
      const prepared = await prepareCodexConfig({ executable, scratch: path.join(scratch, 'codex'), cwd: installation, env: isolated,
        config: codexConfig, hooks: codexHooks, updated: contents, owned: validate, commands: commands?.codex ?? [],
        server: server('codex'), keepMcp: !sync || options.retire });
      if (prepared && (!stat(codexConfig) || !fs.readFileSync(codexConfig).equals(prepared))) add(codexConfig, { bytes: prepared });
      if (!isDeepStrictEqual(config(codexHooks), next)) add(codexHooks, { bytes: contents, json: true });
    }

    if (installing) add(activeFile, { bytes: json({ installed: true, version, hookRoot, hookRoots: aliases, feedbackRoot: feedback, agyMount,
      readRoot: commands.readRoot, readMount,
      hooks: { agy: agyInstalled ? commands.agy : [], claude: claudeInstalled ? commands.claude : [], codex: codexInstalled ? commands.codex : [] },
      synced: sync || active.synced }), dependency: true });
    else if (options.uninstall) erase(activeFile);

    plan.sort((a, b) => Number(Boolean(a.late)) - Number(Boolean(b.late)));
    const backup = fs.mkdtempSync(path.join(installation, 'snapshot-'));
    const boxes = await feedbackManifests(feedbackRoots, root => feedbackTicketIds(root, installing ? staged : currentRuntime), backup);
    const before = boxes[0].before.files;
    const manifestFile = path.join(backup, 'manifest.json');
    const dirs = originalDirs(plan);
    const items = plan.map((item, slot) => {
      const { target, dependency } = item;
      const before = verifiedCopy(target, path.join(backup, String(slot)));
      if (!isDeepStrictEqual(before, observed.get(target))) throw new Error(`安装路径发生并发变更：${target}`);
      return { target, slot, before, after: installedInventory(backup, item, slot, before), json: item.json, mount: item.mount, dependency,
        keepDispatcher: item.keepDispatcher };
    });
    const feedbackBoxes = boxes.map(({ root, before }) => ({ root, before: before.files }));
    const manifest = { previous: latest, dirs, items, hookRoots: aliases, applied: 0, complete: false, feedback: before, feedbackBoxes };
    atomic(manifestFile, json(manifest));
    atomic(pointer, json({ name: path.basename(backup) }));
    const late = plan.findIndex(item => item.late);
    const switchFiles = (start, end) => {
      for (let index = start; index < end; index++) {
        const item = plan[index];
        if (!isDeepStrictEqual(items[index].before, inventory(item.target))) throw new Error(`安装路径发生并发变更：${item.target}`);
        manifest.applied = index + 1;
        atomic(manifestFile, json(manifest));
        apply(item, backup, index, items[index].before);
      }
    };
    let refreshAttempted = false;
    try {
      switchFiles(0, late === -1 ? plan.length : late);
      if (installing) {
        const clients = [...(agyInstalled ? ['agy'] : []), ...(claudeInstalled ? ['claude'] : []), ...(codexInstalled ? ['codex'] : [])];
        guardSmoke(process.execPath, agyRunner, isolated, plugin, commands, clients);
      }
      refreshAttempted = true;
      const ls = options.retire ? 'reconnect' : await refresh();
      const checked = await feedbackAfter(boxes, root => feedbackTicketIds(root, currentRuntime), backup);
      const counts = { ...feedbackCounts(feedback, currentRuntime), added: checked[0].added };
      if (late !== -1) switchFiles(late, plan.length);
      manifest.complete = true;
      manifest.feedbackAfter = checked[0].after;
      manifest.feedbackBoxes = checked;
      atomic(manifestFile, json(manifest));
      return { action, feedback: counts, ls };
    } catch (error) {
      manifest.rollingBack = true;
      manifest.complete = false;
      atomic(manifestFile, json(manifest));
      let conflicts;
      try { conflicts = restore(backup, items.slice(0, manifest.applied)); }
      catch (cause) { throw new Error(`${error.message}\n回滚未完成：${cause.message}`, { cause }); }
      prune(dirs);
      if (!conflicts.length) atomic(pointer, json(latest));
      if (refreshAttempted && !options.retire) { try { await refresh(); } catch { /* Files are back; clients can reconnect. */ } }
      if (conflicts.length) throw new Error(`${error.message}\n${rollbackConflict(conflicts)}`, { cause: error });
      throw error;
    }
  } finally {
    try { release(); }
    finally { if (scratch) await removeStage(scratch); }
  }
}

if (process.argv[1] && path.relative(process.argv[1], fileURLToPath(import.meta.url)) === '') {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) console.log('部署 agent-easy\nnode install.mjs [--home <目录>] [--hook-root <无空格路径>] [--codex <可执行文件>] [--no-sync] [--rollback | --uninstall | --retire-legacy]');
    else console.log(JSON.stringify(await install(options)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
