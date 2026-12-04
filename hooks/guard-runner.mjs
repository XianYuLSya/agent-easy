import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, relative, resolve } from 'node:path';
import { existsSync, readFileSync, realpathSync } from 'node:fs';

const here = dirname(fileURLToPath(import.meta.url));
const agy = process.argv.includes('--antigravity');
const versionIndex = process.argv.indexOf('--version');
const guardScript = 'skills/agent-easy/scripts/guard.mjs';
const agyHome = resolve(here, '../../../../..');
const agyRoot = join(agyHome, '.agents', 'agent-easy');
const agyMount = join(agyHome, '.gemini', 'config', 'plugins', 'agent-easy-guard', 'hooks');
const localRuntime = dirname(here);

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
  const script = check(join(runtime, guardScript));
  const feedback = join(runtime, 'install-feedback.json');
  const settings = existsSync(feedback) ? JSON.parse(readFileSync(check(feedback), 'utf8')) : {};
  const home = settings.home ?? resolve(runtime, '../..');
  process.env.HOME = process.env.USERPROFILE = home;
  if (settings.directory) process.env.AGENT_FEEDBACK_DIR = settings.directory;
  await import(pathToFileURL(script).href);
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
  console.log(JSON.stringify({ decision: 'deny', reason: '守卫运行体在切换中不可用，请重试写入' }));
}

const mountedAgy = relative(agyMount, here) === '';
// Commands already cached by AGY can still carry the version from before a switch.
if (mountedAgy || (!agy && versionIndex === -1 && !existsSync(join(localRuntime, guardScript)))) {
  await loadCachedGuard();
} else {
  const version = versionIndex === -1 ? '' : checkedVersion(process.argv[versionIndex + 1]);
  await loadGuard(agy ? resolve(agyRoot, version) : localRuntime);
}
