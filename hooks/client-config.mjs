import { spawnSync } from 'node:child_process';
import { isIP } from 'node:net';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { isObject, readObject } from './install-files.mjs';
import { guardEventFlag, guardEvents, guardHostFlag } from '../src/layout.mjs';

export const service = 'agent-feedback';
export const guard = 'agent-easy-guard';
const posix = value => value.replaceAll('\\', '/');
const key = value => process.platform === 'win32' ? posix(value).toLowerCase() : posix(value);
const safeToken = value => /^[\p{L}\p{N}_.:/\\~@-]+$/u.test(value);

export function section(value, label) {
  if (value === undefined) return {};
  if (!isObject(value)) throw new Error(`${label} 必须是 JSON 对象；请修正配置`);
  return value;
}

export function updateMcp(file, server, agyLegacy) {
  const config = readObject(file);
  const servers = section(config.mcpServers, 'mcpServers');
  const flat = config.mcpServers === undefined && (Object.hasOwn(config, service) || Object.values(config).some(value =>
    isObject(value) && (typeof value.command === 'string' || typeof value.url === 'string')));
  if (server && agyLegacy !== undefined) {
    const previous = section((config.mcpServers ?? config)[service], service);
    const legacy = section((agyLegacy.mcpServers ?? agyLegacy)[service], service);
    const previousTools = section(previous.tools, 'tools');
    const legacyTools = section(legacy.tools, 'tools');
    const feedback = { ...section(legacyTools.feedback, 'tools.feedback'), ...section(previousTools.feedback, 'tools.feedback') };
    server = { ...legacy, ...previous, ...server,
      env: { ...section(legacy.env, 'env'), ...section(previous.env, 'env'), ...server.env },
      tools: { ...legacyTools, ...previousTools, feedback: { ...feedback, eager: feedback.eager ?? true } } };
  }
  if (flat && server) config[service] = server;
  else {
    delete config[service];
    if (server) config.mcpServers = { ...servers, [service]: server };
    else delete servers[service];
  }
  return config;
}

export function ownsHook(command, { host, kind = 'guard', home, roots = [], registered = [] }) {
  if (typeof command !== 'string') return false;
  if (registered.includes(command)) return true;
  const tokens = (command.match(/"[^"]*"|'[^']*'|[^\s"';&|]+|[;&|]+/g) ?? [])
    .map(token => token.replace(/^(['"])(.*)\1$/, '$2'));
  if (tokens[0] === '&') tokens.shift();
  const launcher = path.posix.basename(key(tokens[0] ?? ''));
  if (kind === 'guard') {
    if (!/^node(?:\.exe)?$/i.test(launcher)) return false;
    const event = tokens[2] === guardEventFlag && guardEvents.includes(tokens[3]);
    const script = tokens[1] ?? '';
    const entry = key(script);
    if (!event) return false;
    if (host !== 'agy') {
      const nativeArgs = tokens.length === 4 || (tokens.length === 6 && tokens[4] === guardHostFlag && tokens[5] === host);
      return nativeArgs && path.isAbsolute(script) && roots.some(file => entry === key(file));
    }
    const agyArgs = tokens.length === 4 || (tokens[4] === '--antigravity' &&
      (tokens.length === 5 || (tokens.length === 7 && tokens[5] === '--version' && /^version-[a-f0-9-]+$/.test(tokens[6]))));
    return agyArgs && (/^(?:\.\/)?hooks\/guard-runner\.mjs$/.test(entry) ||
      (path.isAbsolute(script) && roots.some(file => entry === key(file))));
  }
  if ((host === 'claude' || host === 'codex') && tokens.length === 2 && tokens[1] === 'hook' &&
      /^agent-feedback(?:\.cmd|\.ps1)?$/i.test(tokens[0])) return true;
  const node = /^(?:node|npx|sh|bash)(?:\.exe|\.cmd)?$/i.test(launcher);
  const shell = /^(?:powershell|pwsh)(?:\.exe)?$/i.test(launcher);
  const fileFlag = shell ? tokens.findIndex(token => /^-(?:file|command(?:withargs)?|encodedcommand)$/i.test(token)) : -1;
  if (shell && !/^-file$/i.test(tokens[fileFlag])) return false;
  const index = node ? (tokens[1] === '--' ? 2 : 1) : shell ? fileFlag + 1 : 0;
  const entry = key(tokens[index] ?? '');
  const action = tokens[index + 1];
  if ((action !== undefined && action !== 'hook') || tokens.length > index + 2) return false;
  if (!path.isAbsolute(entry)) return false;
  const parent = path.posix.dirname(entry);
  const filename = path.posix.basename(entry);
  if (filename === 'stop-hook.mjs') return parent === key(path.join(home, '.agents', service, 'src'));
  return /^agent-feedback(?:\.(?:cmd|ps1|mjs|js|sh|bat|exe))?$/i.test(filename) &&
    [path.join(home, '.local', 'bin'), path.join(home, '.agents', service, 'bin')].some(dir => key(dir) === parent);
}

export function updateHooks(config, wanted, owns, events) {
  const hooks = section(config.hooks, 'hooks');
  for (const event of events) {
    if (hooks[event] !== undefined && !Array.isArray(hooks[event])) throw new Error(`${event} 钩子配置必须是数组`);
    if (!hooks[event] && !wanted[event]) continue;
    const original = hooks[event] ?? [];
    const result = [];
    for (const group of original) {
      if (!Array.isArray(group?.hooks)) {
        if (!owns(group?.command)) result.push(group);
        continue;
      }
      const kept = group.hooks.filter(handler => handler.type !== 'command' || !owns(handler.command));
      if (kept.length || group.hooks.length === 0) result.push(kept.length === group.hooks.length ? group : { ...group, hooks: kept });
    }
    if (wanted[event]) result.push(wanted[event]);
    if (result.length) hooks[event] = result;
    else delete hooks[event];
  }
  if (Object.keys(hooks).length) config.hooks = hooks;
  else delete config.hooks;
  return config;
}

export function nativeHooks(host, commands) {
  if (!commands) return {};
  return {
    UserPromptSubmit: { hooks: [{ type: 'command', command: commands[0], ...(host === 'codex' && { additionalContextLimit: 0 }) }] },
    PreToolUse: { matcher: host === 'codex' ? '^apply_patch$' : '^(Edit|Write|MultiEdit)$',
      hooks: [{ type: 'command', command: commands[1] }] },
  };
}

export function agyHooks(config, commands, owns) {
  const group = section(config[guard], guard);
  for (const [index, event] of ['PreInvocation', 'PreToolUse'].entries()) {
    if (group[event] !== undefined && !Array.isArray(group[event])) throw new Error(`${event} 钩子配置必须是数组`);
    const previous = group[event] ?? [];
    const kept = [];
    for (const item of previous) {
      if (Array.isArray(item?.hooks)) {
        const hooks = item.hooks.filter(handler => handler?.type !== 'command' || !owns(handler.command));
        if (hooks.length === item.hooks.length) kept.push(item);
        else if (hooks.length) kept.push({ ...item, hooks });
      } else if (item?.type !== 'command' || !owns(item.command)) {
        kept.push(item);
      }
    }
    if (commands) {
      const command = { type: 'command', command: commands[index], timeout: 5 };
      kept.push(event === 'PreToolUse'
        ? { matcher: 'edit_file|write_file|replace_file_content|multi_replace_file_content', hooks: [command] }
        : command);
    }
    if (kept.length) group[event] = kept;
    else delete group[event];
  }
  if (Object.keys(group).length) config[guard] = group;
  else delete config[guard];
  return config;
}

function shortToken(file) {
  if (safeToken(file)) return file;
  if (process.platform === 'win32') {
    const proc = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/u', '/c',
      'for %I in ("%AGENT_EASY_SHORT_PATH%") do @echo %~sI'], {
      env: { ...process.env, AGENT_EASY_SHORT_PATH: file }, windowsVerbatimArguments: true,
      windowsHide: true, timeout: 3000,
    });
    const short = proc.stdout?.toString('utf16le').trim();
    if (proc.status === 0 && safeToken(short)) return short;
  }
}

export function hookCommands(node, home, hookRoot, version, previous) {
  const executable = shortToken(node);
  const shortHome = !hookRoot || (previous?.installed && !previous.hookRoot) ? shortToken(home) : undefined;
  const physical = shortHome && path.join(shortHome, '.agents', 'agent-easy');
  const runtime = hookRoot ?? physical;
  const readRoot = previous?.readRoot ?? previous?.hookRoot ?? (previous?.installed ? physical : undefined) ?? runtime;
  if (!executable || !runtime || !safeToken(runtime) || !readRoot || !safeToken(readRoot)) {
    throw new Error('守卫需要无空格的 Node 和启动路径；请提供无空格的 --hook-root 或使用可用短路径');
  }
  const command = root => `${posix(executable)} ${posix(path.join(root, 'hooks', 'guard-runner.mjs'))}`;
  const native = host => guardEvents.map(event =>
    `${command(path.join(runtime, version))} ${guardEventFlag} ${event} ${guardHostFlag} ${host}`);
  return { readRoot, readCommand: command(readRoot), claude: native('claude'), codex: native('codex'),
    agy: guardEvents.map(event => `${executable} hooks/guard-runner.mjs ${guardEventFlag} ${event}`) };
}

export function wrappers(node, entry, home, feedback) {
  const b64 = value => Buffer.from(value).toString('base64');
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  const env = { HOME: home, USERPROFILE: home, ...(feedback ? { AGENT_FEEDBACK_DIR: feedback } : {}) };
  const shell = `#!/usr/bin/env sh\n${Object.entries(env).map(([name, value]) => `export ${name}=${quote(posix(value))}\n`).join('')}exec ${quote(posix(node))} ${quote(posix(entry))} "$@"\n`;
  const bridge = "import{pathToFileURL}from'node:url';" +
    `const d=s=>Buffer.from(s,'base64').toString('utf8');const p=d('${b64(entry)}');` +
    `Object.assign(process.env,JSON.parse(d('${b64(JSON.stringify(env))}')));` +
    "const a=process.env.AGENT_EASY_PS_ARGS;delete process.env.AGENT_EASY_PS_ARGS;" +
    "process.argv=[process.execPath,p,...(a?JSON.parse(a):process.argv.slice(1))];await import(pathToFileURL(p).href)";
  const powerShell = [
    '$previous = $env:AGENT_EASY_PS_ARGS', '$previousEncoding = [Console]::OutputEncoding',
    'try {', '  [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    `  $node = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(node)}'))`,
    '  $env:AGENT_EASY_PS_ARGS = ConvertTo-Json -InputObject ([string[]]$args) -Compress',
    `  $bridge = "${bridge}"`, '  if ($MyInvocation.ExpectingInput) {',
    '    $OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '    $input | & $node --input-type=module -e $bridge',
    '  } else {', '    & $node --input-type=module -e $bridge', '  }', '  exit $LASTEXITCODE',
    '} finally {', '  $env:AGENT_EASY_PS_ARGS = $previous', '  [Console]::OutputEncoding = $previousEncoding', '}', '',
  ].join('\r\n');
  const cmdNode = shortToken(node);
  const cmd = cmdNode && /^[\x20-\x7e]+$/.test(cmdNode)
    ? `@echo off\r\n"${cmdNode}" --input-type=module -e "${bridge}" -- %*\r\n`
    : '@echo off\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dpn0.ps1" %*\r\n';
  return { '': shell, '.cmd': cmd, '.ps1': powerShell };
}

export async function refreshLs(env) {
  const address = env.ANTIGRAVITY_LS_ADDRESS;
  const token = env.ANTIGRAVITY_CSRF_TOKEN;
  if (!address || !token) return 'reconnect';
  const url = new URL(address.includes('://') ? address : `http://${address}`);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      !(['localhost', '::1'].includes(host) || (isIP(host) === 4 && host.startsWith('127.')))) {
    throw new Error('Antigravity LS 必须使用回环地址；请移除无效刷新上下文');
  }
  const endpoint = `${url.pathname.replace(/\/$/, '')}/exa.language_server_pb.LanguageServerService/RefreshMcpServers`;
  await new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).request({
      hostname: host === 'localhost' ? '127.0.0.1' : host, port: url.port || undefined,
      ...(host === 'localhost' && url.protocol === 'https:' ? { servername: 'localhost' } : {}),
      path: endpoint, method: 'POST', headers: { host: url.host, 'content-type': 'application/json',
        'connect-protocol-version': '1', 'x-codeium-csrf-token': token, 'x-antigravity-csrf-token': token },
    }, response => {
      response.once('error', reject);
      response.once('end', () => response.statusCode >= 200 && response.statusCode < 300 ? resolve() : reject(new Error(`Antigravity LS HTTP ${response.statusCode}`)));
      response.resume();
    });
    request.setTimeout(4000, () => request.destroy(new Error('Antigravity LS 刷新超时')));
    request.on('error', reject);
    request.end(JSON.stringify({ serverName: service }));
  });
  return 'refreshed';
}
