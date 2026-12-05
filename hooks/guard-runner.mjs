import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, relative, resolve } from 'node:path';
import { existsSync, readFileSync, realpathSync, writeSync } from 'node:fs';

const here = dirname(realpathSync.native(fileURLToPath(import.meta.url)));
const versionIndex = process.argv.indexOf('--version');
const guardScript = 'skills/agent-easy/scripts/guard.mjs';
const agyHome = resolve(here, '../../../../..');
const agyRoot = join(agyHome, '.agents', 'agent-easy');
const agyMount = join(agyHome, '.gemini', 'config', 'plugins', 'agent-easy-guard', 'hooks');
const localRuntime = dirname(here);
const readMount = join(dirname(dirname(localRuntime)), '.agents', 'agent-easy', 'hooks');
const mountedRead = relative(readMount, here) === '';
const readRules = process.argv[2] === '--read-rules';

function checkedVersion(version) {
  if (typeof version !== 'string' || !/^version-[a-f0-9-]+$/.test(version)) throw new Error('无效的守卫运行体版本');
  return version;
}

function managedPath(file) {
  if (relative(file, realpathSync.native(file))) throw new Error('守卫运行体或版本指针不得经过链接');
  return file;
}

function currentVersion() {
  try {
    const pointer = managedPath(join(here, 'current-version.json'));
    return checkedVersion(JSON.parse(readFileSync(pointer, 'utf8'))?.version);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function loadGuard(runtime, check = file => file) {
  runtime = realpathSync.native(runtime);
  const script = check(join(runtime, guardScript));
  const feedback = join(runtime, 'install-feedback.json');
  const configured = existsSync(feedback);
  const settings = configured ? JSON.parse(readFileSync(check(feedback), 'utf8')) : {};
  if (readRules && !settings.readCommand) throw new Error('当前守卫不支持读规票据');
  const home = settings.home ?? resolve(runtime, '../..');
  process.env.HOME = process.env.USERPROFILE = home;
  if (settings.directory) process.env.AGENT_FEEDBACK_DIR = settings.directory;
  else if (configured) delete process.env.AGENT_FEEDBACK_DIR;
  process.env.AGENT_EASY_RUNTIME = runtime;
  process.env.AGENT_EASY_READ_COMMAND = settings.readCommand ?? '';
  await import(pathToFileURL(script).href);
}

function activeRuntime() {
  const active = managedPath(join(dirname(localRuntime), 'agent-easy-install', 'active.json'));
  const state = JSON.parse(readFileSync(active, 'utf8').replace(/^\uFEFF/, ''));
  if (state?.installed !== true) throw new Error('守卫运行体未启用');
  return managedPath(join(localRuntime, checkedVersion(state.version)));
}

function unavailable() {
  if (readRules) {
    writeSync(2, '当前守卫运行体不可用，请重试原写入获取读规命令。\n');
    process.exitCode = 1;
    return;
  }
  const eventIndex = process.argv.indexOf('--event');
  const turn = eventIndex !== -1 && process.argv[eventIndex + 1] === 'turn';
  const refusal = { decision: 'deny', reason: '守卫运行体不可用，请重试原写入。' };
  writeSync(1, JSON.stringify(turn ? {} : refusal) + '\n');
}

async function loadCachedGuard() {
  let version = currentVersion();
  for (let attempt = 0; version && attempt < 2; attempt++) {
    const runtime = join(agyRoot, version);
    try {
      await loadGuard(managedPath(runtime), managedPath);
      return;
    } catch (error) {
      if (!['ENOENT', 'ERR_MODULE_NOT_FOUND'].includes(error.code)) throw error;
      const next = currentVersion();
      if (!next || next === version || attempt === 1) {
        if (existsSync(join(runtime, guardScript))) throw error;
        break;
      }
      version = next;
    }
  }
  throw new Error('守卫运行体不可用');
}

const mountedAgy = relative(agyMount, here) === '';
if (mountedAgy || readRules) {
  try {
    if (mountedAgy) await loadCachedGuard();
    else if (mountedRead) await loadGuard(activeRuntime(), managedPath);
    else await loadGuard(localRuntime);
  } catch {
    unavailable();
  }
} else {
  if (process.argv.includes('--antigravity') && versionIndex !== -1) {
    await loadGuard(managedPath(join(agyRoot, checkedVersion(process.argv[versionIndex + 1]))), managedPath);
  } else {
    await loadGuard(localRuntime);
  }
}
