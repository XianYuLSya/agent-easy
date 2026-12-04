import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { inventory, remove, verifiedFeedbackCopy } from '../hooks/install-files.mjs';
import { install as deploy } from '../install.mjs';
import { feedback, feedbackCounts } from '../src/core.mjs';

const packageDir = fileURLToPath(new URL('../', import.meta.url));
const base = path.resolve('.work/tmp/agent-easy');
const codex = process.env.AGENT_EASY_TEST_CODEX;
const install = path.join(packageDir, 'install.mjs');

function write(root, rel, data) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
  return file;
}

function sandbox(t) {
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'install-'));
  const home = path.join(root, '隔离 home');
  const hookRoot = path.join(root, '启动');
  const temp = path.join(root, 'temp');
  fs.mkdirSync(home);
  fs.mkdirSync(temp);
  t.after(() => {
    assert.ok(path.relative(base, root).startsWith('install-'));
    try { remove(root); }
    catch (error) {
      const stateDir = path.join(home, state);
      const stage = path.relative(stateDir, error.path ?? root).split(path.sep)[0];
      if (process.platform !== 'win32' || !['EBUSY', 'EPERM'].includes(error.code) || !/^stage-[\w-]+$/.test(stage) ||
          fs.existsSync(path.join(stateDir, 'lock'))) throw error;
      t.diagnostic(`Windows 仍占用隔离暂存目录 ${path.join(stateDir, stage)}`);
    }
  });
  const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_FEEDBACK_DIR: path.join(home, '反馈 箱'),
    APPDATA: temp, LOCALAPPDATA: temp, TEMP: temp, TMP: temp, TMPDIR: temp,
    CODEX_HOME: path.join(home, '.codex'), ANTIGRAVITY_LS_ADDRESS: '', ANTIGRAVITY_CSRF_TOKEN: '', AGENT_EASY_REFRESH_LS: '' };
  return { root, home, hookRoot, env };
}

async function run(command, args, { env, cwd, input, shell, windowsVerbatimArguments }) {
  const child = spawn(command, args, { env, cwd, shell, windowsVerbatimArguments, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const stdout = [];
  const stderr = [];
  child.stdout.on('data', part => stdout.push(part));
  child.stderr.on('data', part => stderr.push(part));
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  const timeout = setTimeout(() => child.kill(), 25000);
  try {
    const code = await new Promise((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
    return { code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') };
  } finally { clearTimeout(timeout); }
}

const read = (home, rel) => JSON.parse(fs.readFileSync(path.join(home, rel), 'utf8'));
const runtime = '.agents/agent-easy';
const state = '.agents/agent-easy-install';

function execute(box, args = []) {
  return run(process.execPath, [install, '--home', box.home, ...(codex ? ['--codex', codex] : []), ...args], box);
}

function success(result) {
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function readRulesCommand(reply, expectedPrefix) {
  const reason = reply.reason ?? reply.hookSpecificOutput?.permissionDecisionReason;
  const command = reason?.match(/([\p{L}\p{N}_.:/\\~@-]+ [\p{L}\p{N}_.:/\\~@-]+) --read-rules [\w-]+(?=$|[\s`。，；])/u);
  assert.ok(command, `missing zero-quote read-rules command in ${JSON.stringify(reply)}`);
  assert.equal(command[1], expectedPrefix);
  return command[0];
}

function nativeList(box) {
  return new Promise((resolve, reject) => {
    const child = spawn(codex, ['app-server', '--listen', 'stdio://'], {
      cwd: base, env: box.env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const timeout = setTimeout(() => child.kill(), 5000);
    const send = data => child.stdin.write(JSON.stringify(data) + '\n');
    let result;
    child.on('error', reject);
    child.on('close', () => {
      clearTimeout(timeout);
      if (result) resolve(result);
      else reject(new Error('native hooks/list produced no response'));
    });
    createInterface({ input: child.stdout }).on('line', line => {
      const datum = JSON.parse(line);
      if (datum.id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'hooks/list', params: { cwds: [box.home] } });
      }
      if (datum.id === 2) { result = datum.result.data[0]; child.stdin.end(); }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'fixture', version: '1' }, capabilities: { experimentalApi: true } } });
  });
}

test('three clients, both CLI names, repeat, native trust, retire, rollback and uninstall', { skip: !codex, timeout: 55000 }, async t => {
  const box = sandbox(t);
  const { home, hookRoot, env } = box;
  const other = { command: 'unrelated-command', args: ['keep'] };
  const otherGuard = path.join(box.root, 'third-party', 'agent-easy', 'hooks', 'guard-runner.mjs').replaceAll('\\', '/');
  const original = { hooks: [{ type: 'command', command: 'unrelated-hook' },
    { type: 'command', command: 'node hooks/guard-runner.mjs --event turn' },
    { type: 'command', command: `node ${otherGuard} --event turn` }] };
  const legacyStop = path.join(home, '.agents/agent-feedback/src/stop-hook.mjs');
  const unrelatedStop = [{ type: 'command', command: 'unrelated-stop' },
    { type: 'command', command: 'node third-party/agent-feedback.mjs hook' },
    { type: 'command', command: `node "${path.join(box.root, 'third-party', 'stop-hook.mjs')}"` }];
  const stop = { hooks: [...unrelatedStop, ...['agent-feedback hook', 'agent-feedback.cmd hook', '& agent-feedback.ps1 hook',
    `node "${legacyStop}"`].map(command => ({ type: 'command', command }))] };
  const configuration = { hooks: { UserPromptSubmit: [original], Stop: [stop] }, keep: true };
  const agyMcp = '.gemini/config/mcp_config.json';
  const agyTools = { feedback: { fixture: 'keep' }, other: { eager: true } };
  write(home, '.agents/mcp.json', { 'agent-feedback': { command: 'old' }, other });
  write(home, agyMcp, { mcpServers: { 'agent-feedback': { command: 'old', tools: agyTools }, other } });
  write(home, '.gemini/config/skills.json', { entries: [{ path: '~/other-skills' }], inherits: [{ path: '~/parent.json' }] });
  write(home, '.gemini/config/plugins/agent-easy-guard/hooks.json', { adjacent: { Stop: ['keep'] } });
  write(home, '.gemini/config/config.json', { plugins: { 'agent-feedback': true, other: true } });
  write(home, '.gemini/config/plugins/agent-feedback/mcp_config.json', { 'agent-feedback': { command: 'old' } });
  write(home, '.claude.json', { mcpServers: { other }, projects: { sample: { keep: true } } });
  write(home, '.claude/settings.json', configuration);
  const codexToml = write(home, '.codex/config.toml', '# keep this comment\n[features]\ncodex_hooks = true\n\n[mcp_servers.other]\ncommand = "unrelated-command"\n');
  write(home, '.codex/hooks.json', { hooks: { UserPromptSubmit: [original], Stop: [stop] } });
  const unrelated = (await nativeList(box)).hooks.find(entry => entry.command === 'unrelated-hook');
  assert.ok(unrelated);
  fs.appendFileSync(codexToml, `\n[hooks.state.${JSON.stringify(unrelated.key)}]\ntrusted_hash = ${JSON.stringify(unrelated.currentHash)}\n`);
  write(home, '.agents/agent-feedback/sentinel', 'old runtime');
  const oldSkill = write(box.root, 'old-skill/SKILL.md', '---\nname: agent-easy\n---\n\nRepository mount\n');
  fs.mkdirSync(path.join(home, '.agents/skills'), { recursive: true });
  fs.symlinkSync(path.dirname(oldSkill), path.join(home, '.agents/skills/agent-easy'), process.platform === 'win32' ? 'junction' : 'dir');
  write(home, '.claude/skills/agent-feedback/SKILL.md', '---\nname: agent-feedback\n---\n');
  write(env.AGENT_FEEDBACK_DIR, 'sample/20260101-010000-babe.md', '待办');
  write(env.AGENT_FEEDBACK_DIR, '.done/sample/20260101-010100-face.md', '归档');
  write(env.AGENT_FEEDBACK_DIR, '.done/sample/20260101-010100-face.receipt.json', { retained: true });
  const feedback = inventory(env.AGENT_FEEDBACK_DIR);
  const hits = [];
  let previousEntry;
  const ls = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      hits.push([req.url, req.headers['x-codeium-csrf-token'], JSON.parse(body)]);
      if (hits.length === 2) {
        try {
          const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n';
          const old = await run(process.execPath, [previousEntry], { ...box, input });
          assert.ok(success(old).result.tools.some(tool => tool.name === 'feedback'));
        } catch { return res.writeHead(500).end(); }
      }
      res.end('{}');
    });
  });
  await new Promise(resolve => ls.listen(0, '127.0.0.1', resolve));
  ls.unref();
  t.after(() => { ls.closeAllConnections(); ls.close(); });
  Object.assign(env, { ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${ls.address().port}`, ANTIGRAVITY_CSRF_TOKEN: 'fixture', AGENT_EASY_REFRESH_LS: '1' });

  assert.deepEqual(success(await execute(box, ['--hook-root', hookRoot])), {
    action: 'install', feedback: { pending: 1, archived: 1, added: 0 }, ls: 'refreshed',
  });
  const snapshot = read(home, `${state}/latest.json`).name;
  const first = read(home, `${state}/${snapshot}/manifest.json`);
  assert.deepEqual(first.feedback, first.feedbackAfter);
  assert.deepEqual(inventory(path.join(home, state, snapshot, 'feedback-before')), feedback);
  assert.match(fs.readFileSync(oldSkill, 'utf8'), /Repository mount/);
  const version = read(home, `${state}/active.json`).version;
  assert.equal(fs.realpathSync(path.join(home, '.claude/skills/agent-easy')), fs.realpathSync(path.join(home, runtime, version, 'skills/agent-easy')));
  assert.deepEqual(read(home, '.gemini/config/plugins/agent-feedback/mcp_config.json'), {});
  assert.deepEqual(read(home, '.gemini/config/config.json').plugins, { other: true });
  const agyFirst = read(home, agyMcp);
  const firstTools = agyFirst.mcpServers['agent-feedback'].tools;
  assert.deepEqual(firstTools, { ...agyTools, feedback: { eager: true, ...agyTools.feedback } });
  firstTools.feedback.eager = false;
  write(home, agyMcp, agyFirst);
  previousEntry = read(home, '.agents/mcp.json')['agent-feedback'].args[0];
  assert.equal(success(await execute(box)).ls, 'refreshed');
  const latestVersion = read(home, `${state}/active.json`).version;
  assert.notEqual(latestVersion, version);
  assert.equal(fs.existsSync(previousEntry), true);
  for (const file of ['.agents/mcp.json', agyMcp, '.claude.json']) {
    const config = read(home, file);
    const mcp = config.mcpServers ?? config;
    assert.deepEqual(mcp.other, other);
    assert.equal(mcp['agent-feedback'].args[0], path.join(home, runtime, latestVersion, 'src/mcp-server.mjs'));
    assert.deepEqual(mcp['agent-feedback'].tools, file === agyMcp ? firstTools : undefined);
  }
  assert.deepEqual(read(home, '.claude/settings.json').hooks.Stop, [stop]);
  assert.deepEqual(read(home, '.gemini/config/plugins/agent-easy-guard/hooks.json').adjacent, { Stop: ['keep'] });
  const discovered = (await nativeList(box)).hooks;
  const own = discovered.filter(entry => entry.command?.includes(`/${latestVersion}/hooks/guard-runner.mjs`));
  assert.equal(own.length, 2);
  assert.ok(own.every(entry => entry.trustStatus === 'trusted' && !/["']/.test(entry.command)));
  const { readCommand } = read(home, `${runtime}/${latestVersion}/install-feedback.json`);
  const tokens = readCommand.split(' ');
  assert.equal(tokens.length, 2);
  assert.ok(tokens.every(token => path.isAbsolute(token) && /^[\p{L}\p{N}_.:/\\~@-]+$/u.test(token)));
  assert.equal(fs.realpathSync(tokens[1]), fs.realpathSync(path.join(home, runtime, latestVersion, 'hooks/guard-runner.mjs')));
  assert.equal(own.find(entry => entry.command === `${readCommand} --event pre-tool`)?.matcher, 'apply_patch');
  assert.ok(own.some(entry => entry.command === `${readCommand} --event turn`));
  t.diagnostic('native hooks/list: UserPromptSubmit trusted, PreToolUse trusted (apply_patch)');
  const claude = read(home, '.claude/settings.json').hooks;
  assert.equal(claude.PreToolUse[0].matcher, 'Edit|Write|MultiEdit');
  assert.equal(claude.PreToolUse[0].hooks[0].command, `${readCommand} --event pre-tool`);
  assert.equal(discovered.find(entry => entry.command === unrelated.command)?.trustStatus, 'trusted');
  for (const handler of original.hooks) assert.equal(discovered.filter(entry => entry.command === handler.command).length, 1);
  assert.match(fs.readFileSync(codexToml, 'utf8'), /# keep this comment[\s\S]*\[mcp_servers.other\]/);
  if (process.platform === 'win32') {
    const ps = path.join(home, '.local/bin/agent-easy.ps1');
    const command = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps, '--help'];
    assert.equal((await run('powershell.exe', command, box)).code, 0);
    const compat = path.join(home, '.local/bin/agent-feedback.cmd');
    assert.equal((await run(`"${compat}" --help`, [], { ...box, shell: true })).code, 0);
  } else {
    for (const name of ['agent-easy', 'agent-feedback']) assert.equal((await run(path.join(home, '.local/bin', name), ['--help'], box)).code, 0);
  }
  assert.equal(success(await execute(box, ['--retire-legacy'])).action, 'retire-legacy');
  assert.equal(fs.existsSync(path.join(home, '.agents/agent-feedback')), false);
  assert.deepEqual(read(home, '.claude/settings.json').hooks.Stop, [{ hooks: unrelatedStop }]);
  assert.deepEqual(read(home, '.codex/hooks.json').hooks.Stop, [{ hooks: unrelatedStop }]);
  assert.equal(success(await execute(box, ['--rollback'])).action, 'rollback');
  assert.equal(fs.readFileSync(path.join(home, '.agents/agent-feedback/sentinel'), 'utf8'), 'old runtime');
  assert.deepEqual(read(home, '.claude/settings.json').hooks.Stop, [stop]);
  const rolledBack = (await nativeList(box)).hooks;
  for (const { command, matcher } of own) {
    const restored = rolledBack.find(entry => entry.command === command);
    assert.equal(restored?.trustStatus, 'trusted');
    assert.equal(restored.matcher, matcher);
  }
  assert.equal(rolledBack.find(entry => entry.command === unrelated.command)?.trustStatus, 'trusted');
  assert.equal(success(await execute(box, ['--uninstall'])).action, 'uninstall');
  assert.deepEqual(read(home, '.claude/settings.json'), configuration);
  assert.deepEqual(read(home, '.claude.json').mcpServers, { other });
  assert.deepEqual(read(home, agyMcp).mcpServers, { other });
  assert.equal((await nativeList(box)).hooks.find(entry => entry.command === unrelated.command)?.trustStatus, 'trusted');
  assert.equal(fs.existsSync(hookRoot), false);
  assert.deepEqual(inventory(env.AGENT_FEEDBACK_DIR), feedback);
  assert.equal(hits.length, 4);
  assert.ok(hits.every(([url, token, body]) => url.endsWith('/RefreshMcpServers') && token === 'fixture' && body.serverName === 'agent-feedback'));
});

test('installed guard commands allow and deny three client payloads', { skip: !codex, timeout: 50000 }, async t => {
  const box = sandbox(t);
  const { home, env } = box;
  const workspace = path.join(box.root, '模拟 工作区');
  fs.mkdirSync(workspace);
  write(home, '.gemini/config/config.json', '{}');
  write(home, '.claude/settings.json', '{}');
  write(home, '.codex/config.toml', '[features]\ncodex_hooks = true\n');
  success(await execute(box, ['--hook-root', box.hookRoot, '--no-sync']));
  const agyDir = path.join(home, '.gemini/config/plugins/agent-easy-guard');
  const agyToolHook = read(home, '.gemini/config/plugins/agent-easy-guard/hooks.json')['agent-easy-guard'].PreToolUse[0];
  assert.equal(agyToolHook.matcher, 'edit_file|write_file|replace_file_content|multi_replace_file_content');
  const agyCommand = agyToolHook.hooks[0].command;
  const claudeCommand = read(home, '.claude/settings.json').hooks.PreToolUse[0].hooks[0].command;
  const codexCommand = read(home, '.codex/hooks.json').hooks.PreToolUse[0].hooks[0].command;
  // The guard exempts work under .work/tmp. Probe an unwritten path with a distinct workspace.
  const checkout = process.cwd().split(/[\\/]\.work[\\/]tmp(?=[\\/]|$)/i)[0];
  const destination = path.join(checkout, 'install-hook-fixture', 'SKILL.md');
  const [trajectoryId, claudeSession, codexSession] = Array.from({ length: 3 }, () => randomUUID());
  const payloads = [
    [agyCommand, agyDir, { cwd: workspace, trajectoryId, toolCall: { name: 'write_file', args: { Path: destination } } }],
    [claudeCommand, workspace, { cwd: workspace, session_id: claudeSession, tool_name: 'Edit', tool_input: { file_path: destination } }],
    [codexCommand, workspace, { cwd: workspace, session_id: codexSession, tool_name: 'apply_patch',
      tool_input: { command: `*** Update File: ${destination}` } }],
  ];
  assert.ok(payloads.every(([command]) => !/["']/.test(command)));
  const invokeHook = ([command, cwd, payload], agy = false) => {
    const [node, ...args] = command.split(' ');
    return run(node, args, { env, cwd, input: JSON.stringify(payload), windowsVerbatimArguments: agy }).then(success);
  };
  write(workspace, '.work/changes/fixture.md', ['改前', '改后', '改动原因', '痛点、阻塞', '期望结果']
    .map(heading => `## ${heading}`).concat(`- \`${destination}\``).join('\n'));

  const { version } = read(home, `${state}/active.json`);
  const { readCommand } = read(home, `${runtime}/${version}/install-feedback.json`);
  assert.equal(typeof readCommand, 'string');
  const skill = fs.readFileSync(path.join(home, runtime, version, 'skills/agent-easy/SKILL.md'), 'utf8');
  const frontmatter = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/;
  assert.match(skill, frontmatter);
  const body = skill.replace(frontmatter, '');
  for (const [index, hook] of payloads.entries()) {
    const agy = index === 0;
    const denied = await invokeHook(hook, agy);
    assert.equal(agy ? denied.decision : denied.hookSpecificOutput?.permissionDecision, 'deny');
    const command = readRulesCommand(denied, readCommand);
    const result = await run(command, [], { env, cwd: workspace, shell: true });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, body);
    assert.deepEqual(await invokeHook(hook, agy), agy ? { decision: 'allow' } : {});
  }

  const [, , claudePayload] = payloads[1];
  const missingId = await invokeHook([claudeCommand, workspace, { ...claudePayload, session_id: undefined }]);
  assert.equal(missingId.hookSpecificOutput?.permissionDecision, 'deny');
});

test('Antigravity upgrade, rollback and uninstall handle both legacy guard hook shapes', { timeout: 30000 }, async t => {
  const box = sandbox(t);
  const { home, hookRoot } = box;
  const hooksFile = '.gemini/config/plugins/agent-easy-guard/hooks.json';
  const pointer = '.gemini/config/plugins/agent-easy-guard/hooks/current-version.json';
  const runner = write(home, '.gemini/config/plugins/agent-easy-guard/hooks/guard-runner.mjs', '// v1 guard runner\n');
  const toolMatcher = 'edit_file|write_file|replace_file_content|multi_replace_file_content';
  const legacyNode = path.win32.join('D:' + path.win32.sep, 'fixture-bin', 'node.exe');
  const oldTool = { type: 'command', command: `${legacyNode} hooks/guard-runner.mjs --event pre-tool`, timeout: 5 };
  const oldTurn = { ...oldTool, command: `${legacyNode} hooks/guard-runner.mjs --event turn` };
  const other = { type: 'command', command: 'node hooks/separate-hook.mjs' };
  const otherPrompt = { type: 'prompt', command: oldTool.command, prompt: 'keep' };
  const mixed = { matcher: 'write_file', hooks: [oldTool, other, otherPrompt], custom: true };
  const empty = { matcher: 'read_file', hooks: [], custom: true };
  const v1 = { adjacent: { Stop: ['keep'] }, 'agent-easy-guard': {
    PreInvocation: [oldTurn], PreToolUse: [{ matcher: toolMatcher, hooks: [oldTool] }, mixed, empty, oldTool],
  } };
  write(home, hooksFile, v1);
  const installArgs = ['--hook-root', hookRoot, '--no-sync'];
  assert.equal(success(await execute(box, installArgs)).action, 'install');
  const upgraded = read(home, hooksFile);
  const { PreInvocation, PreToolUse } = upgraded['agent-easy-guard'];
  assert.deepEqual(upgraded.adjacent, v1.adjacent);
  assert.equal(PreInvocation.length, 1);
  assert.match(PreInvocation[0].command, /^\S+ hooks\/guard-runner\.mjs --event turn$/);
  assert.deepEqual(PreInvocation[0], { type: 'command', command: PreInvocation[0].command, timeout: 5 });
  assert.equal(PreToolUse.length, 3);
  assert.deepEqual(PreToolUse[0], { ...mixed, hooks: [other, otherPrompt] });
  assert.deepEqual(PreToolUse[1], empty);
  const command = PreToolUse[2].hooks[0].command;
  assert.match(command, /^\S+ hooks\/guard-runner\.mjs --event pre-tool$/);
  assert.deepEqual(PreToolUse[2], { matcher: toolMatcher, hooks: [{ type: 'command', command, timeout: 5 }] });
  assert.deepEqual(read(home, pointer), { version: read(home, `${state}/active.json`).version });
  const cached = await run(process.execPath, ['hooks/guard-runner.mjs', '--event', 'pre-tool'], {
    cwd: path.dirname(path.dirname(runner)), env: box.env, input: JSON.stringify({ trajectoryId: 'fixture', toolCall: {} }),
  });
  assert.deepEqual(success(cached), { decision: 'allow' });

  assert.equal(success(await execute(box, ['--rollback', '--no-sync'])).action, 'rollback');
  assert.deepEqual(read(home, hooksFile), v1);
  assert.equal(fs.readFileSync(runner, 'utf8'), '// v1 guard runner\n');
  assert.equal(fs.existsSync(path.join(home, pointer)), false);
  assert.equal(success(await execute(box, installArgs)).action, 'install');
  const beforeUninstall = read(home, hooksFile);
  const flagged = { ...oldTool, command: `${oldTool.command} --antigravity --version version-deadbeef` };
  beforeUninstall['agent-easy-guard'].PreToolUse.push(oldTool, { matcher: toolMatcher, hooks: [flagged] });
  write(home, hooksFile, beforeUninstall);
  assert.equal(success(await execute(box, ['--uninstall', '--no-sync'])).action, 'uninstall');
  assert.deepEqual(read(home, hooksFile), { adjacent: v1.adjacent,
    'agent-easy-guard': { PreToolUse: [{ ...mixed, hooks: [other, otherPrompt] }, empty] } });
  assert.equal(fs.existsSync(runner), false);
  assert.equal(fs.existsSync(path.join(home, pointer)), false);
});

test('cached Antigravity guard command follows the installed version through upgrade and rollback', { timeout: 45000 }, async t => {
  const box = sandbox(t);
  const { home, env } = box;
  const workspace = path.join(box.root, '模拟 工作区');
  fs.mkdirSync(workspace);
  write(home, '.gemini/config/config.json', '{}');
  const cwd = path.join(home, '.gemini/config/plugins/agent-easy-guard');
  const pointer = path.join(cwd, 'hooks', 'current-version.json');
  const args = ['--hook-root', box.hookRoot, '--no-sync'];
  const version = () => read(home, `${state}/active.json`).version;
  const versionReadCommand = version => read(home, `${runtime}/${version}/install-feedback.json`).readCommand;
  const checkout = process.cwd().split(/[\\/]\.work[\\/]tmp(?=[\\/]|$)/i)[0];
  const destination = path.join(checkout, 'install-hook-fixture', 'SKILL.md');
  const trajectoryId = randomUUID();
  const registeredCommand = () => read(cwd, 'hooks.json')['agent-easy-guard'].PreToolUse[0].hooks[0].command;
  const cachedHook = (command, target = destination, hookEnv = env) => {
    const [node, ...args] = command.split(' ');
    return run(node, args, { cwd, env: hookEnv, input: JSON.stringify({ cwd: workspace, trajectoryId,
      toolCall: { name: 'write_file', args: { Path: target } } }) });
  };
  const checkGuard = async (expected, command) => {
    assert.deepEqual(read(cwd, 'hooks/current-version.json'), { version: expected });
    const denied = success(await cachedHook(command));
    assert.equal(denied.decision, 'deny');
    readRulesCommand(denied, versionReadCommand(expected));
    assert.deepEqual(success(await cachedHook(command, path.join(workspace, 'ordinary.txt'))), { decision: 'allow' });
  };

  assert.equal(success(await execute(box, args)).action, 'install');
  const first = version();
  const unflagged = registeredCommand();
  await checkGuard(first, unflagged);
  const flagged = `${unflagged} --antigravity --version ${first}`;
  write(cwd, 'skills/agent-easy/scripts/guard.mjs', 'throw new Error("Unexpected plugin-local guard");\n');
  assert.equal(success(await execute(box, args)).action, 'install');
  const second = version();
  const candidate = registeredCommand();
  assert.notEqual(first, second);
  await checkGuard(second, flagged);
  const validPointer = fs.readFileSync(pointer);
  fs.writeFileSync(pointer, JSON.stringify({ version: '../' + second }));
  const rejected = await cachedHook(flagged);
  assert.equal(rejected.code, 1, rejected.stderr);
  assert.match(rejected.stderr, /无效的守卫运行体版本/);
  const external = path.join(box.root, 'foreign-runtime');
  fs.mkdirSync(external);
  const linkedVersion = 'version-deadbeef';
  fs.symlinkSync(external, path.join(home, runtime, linkedVersion), process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(pointer, JSON.stringify({ version: linkedVersion }));
  const linked = await cachedHook(flagged);
  assert.equal(linked.code, 1, linked.stderr);
  assert.match(linked.stderr, /守卫运行体或版本指针不得经过链接/);
  fs.writeFileSync(pointer, validPointer);

  const preload = write(box.root, 'pause-pointer.mjs', `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const read = fs.readFileSync;
fs.readFileSync = function(file, ...args) {
  const data = read.call(this, file, ...args);
  if (file === process.env.TEST_GUARD_POINTER && !fs.existsSync(process.env.TEST_GUARD_READY)) {
    const ready = process.env.TEST_GUARD_READY + '.tmp';
    fs.writeFileSync(ready, data);
    fs.renameSync(ready, process.env.TEST_GUARD_READY);
    const signal = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 15000;
    while (!fs.existsSync(process.env.TEST_GUARD_RESUME)) {
      if (Date.now() > deadline) throw new Error('rollback was not released');
      Atomics.wait(signal, 0, 0, 20);
    }
  }
  return data;
};
syncBuiltinESMExports();
`);
  const ready = path.join(box.root, 'pointer-read.json');
  const resume = path.join(box.root, 'resume-guard');
  const inFlight = cachedHook(flagged, destination, { ...env, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    TEST_GUARD_POINTER: pointer, TEST_GUARD_READY: ready, TEST_GUARD_RESUME: resume });
  try {
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(ready)) {
      assert.ok(Date.now() < deadline, 'cached hook did not read the pointer');
      await wait(25);
    }
    assert.deepEqual(read(box.root, 'pointer-read.json'), { version: second });
    assert.equal(success(await execute(box, ['--rollback', '--no-sync'])).action, 'rollback');
    assert.equal(fs.existsSync(path.join(home, runtime, second)), false);
  } finally {
    fs.writeFileSync(resume, '');
    await inFlight;
  }
  const reply = success(await inFlight);
  assert.equal(reply.decision, 'deny');
  readRulesCommand(reply, versionReadCommand(first));
  assert.equal(version(), first);
  await checkGuard(first, candidate);
});

test('Windows discovers Codex from PATH then both profile locations and honors explicit selection', {
  skip: process.platform !== 'win32' || !codex, timeout: 50000,
}, async t => {
  const box = sandbox(t);
  const { home, env } = box;
  const pathDir = path.join(box.root, 'path; bin');
  const pathExe = path.join(pathDir, 'codex.exe');
  const native = path.join(box.root, 'native-codex.exe');
  const laterPath = write(box.root, 'later-bin/codex.exe', 'not an executable');
  const first = write(home, '.codex/.sandbox-bin/codex.exe', 'not an executable');
  const second = write(home, '.codex/plugins/.plugin-appserver/codex.exe', 'not an executable');
  write(home, '.codex/config.toml', '[features]\ncodex_hooks = true\n');
  fs.mkdirSync(pathDir);
  fs.copyFileSync(codex, native);
  let linked = false;
  try {
    fs.symlinkSync(native, pathExe, 'file');
    linked = true;
  } catch (error) {
    if (!['EPERM', 'EACCES'].includes(error.code)) throw error;
    t.diagnostic('当前 Windows 权限无法创建文件符号链接，改用普通文件验证 PATH 顺序');
    fs.renameSync(native, pathExe);
  }
  for (const name of Object.keys(env)) if (name.toUpperCase() === 'PATH') delete env[name];
  delete env.AGENT_EASY_CODEX;
  env.Path = `;;"${pathDir}";${path.dirname(laterPath)}`;
  const auto = (...args) => run(process.execPath, [install, '--home', home, '--hook-root', box.hookRoot, '--no-sync', ...args], box);
  assert.equal(success(await auto()).action, 'install');
  env.Path = `;;'${pathDir}';${path.dirname(laterPath)}`;
  assert.equal(success(await auto()).action, 'install');

  env.Path = `"${pathDir}"`;
  fs.unlinkSync(first);
  if (linked) fs.unlinkSync(pathExe);
  fs.renameSync(linked ? native : pathExe, first);
  assert.equal(success(await auto()).action, 'install');

  fs.unlinkSync(second);
  fs.renameSync(first, second);
  const trap = write(box.root, 'trap/codex.exe', 'not an executable');
  fs.rmdirSync(path.dirname(first));
  fs.symlinkSync(path.dirname(trap), path.dirname(first), 'junction');
  assert.equal(success(await auto()).action, 'install');

  const explicit = path.join(box.root, 'missing-codex.exe');
  const active = read(home, `${state}/active.json`);
  const result = await auto('--codex', explicit);
  assert.equal(result.code, 1, result.stderr);
  assert.ok(result.stderr.includes('missing-codex.exe'), result.stderr);
  assert.match(result.stderr, /ENOENT/);
  assert.deepEqual(read(home, `${state}/active.json`), active);
});

test('failed refresh rolls back mounts, configs and launch path while retaining new tickets', { timeout: 30000 }, async t => {
  const box = sandbox(t);
  const { home, hookRoot, env } = box;
  const config = write(home, '.gemini/config/mcp_config.json', '{"mcpServers":{"other":{"command":"keep"}}}');
  const baseline = inventory(path.join(home, '.gemini'));
  const old = write(env.AGENT_FEEDBACK_DIR, 'sample/20260101-010000-babe.md', 'old');
  let calls = 0;
  const ls = http.createServer((req, res) => {
    calls++;
    assert.ok(req.url.endsWith('/RefreshMcpServers'));
    const concurrent = JSON.parse(fs.readFileSync(config, 'utf8'));
    concurrent.mcpServers.peer = { command: 'concurrent' };
    fs.writeFileSync(config, JSON.stringify(concurrent));
    write(env.AGENT_FEEDBACK_DIR, 'sample/20260101-010100-face.md', 'arrived during switch');
    res.writeHead(500).end();
  });
  await new Promise(resolve => ls.listen(0, '127.0.0.1', resolve));
  ls.unref();
  t.after(() => { ls.closeAllConnections(); ls.close(); });
  Object.assign(env, { ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${ls.address().port}`, ANTIGRAVITY_CSRF_TOKEN: 'fixture', AGENT_EASY_REFRESH_LS: '1' });
  const result = await execute(box, ['--hook-root', hookRoot]);
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stderr, /HTTP 500/);
  assert.equal(calls, 2);
  assert.equal(fs.existsSync(hookRoot), false);
  assert.equal(fs.existsSync(path.join(home, runtime)), false);
  const restored = inventory(path.join(home, '.gemini'));
  assert.deepEqual(Object.keys(restored), Object.keys(baseline));
  assert.deepEqual(JSON.parse(fs.readFileSync(config, 'utf8')), { mcpServers: { other: { command: 'keep' }, peer: { command: 'concurrent' } } });
  assert.equal(fs.readFileSync(old, 'utf8'), 'old');
  assert.equal(fs.readFileSync(path.join(env.AGENT_FEEDBACK_DIR, 'sample/20260101-010100-face.md'), 'utf8'), 'arrived during switch');
});

test('rollback uses only the installed JSON changes and preserves concurrent keys or conflicts', { timeout: 35000 }, async t => {
  const box = sandbox(t);
  const { home, env, hookRoot } = box;
  const original = { 'agent-feedback': { command: 'old', tools: { feedback: { fixture: 'keep' }, sibling: { eager: false } } },
    other: { command: 'original' } };
  const config = write(home, '.gemini/config/mcp_config.json', { mcpServers: original });
  let mutate = true;
  const ls = http.createServer((_req, res) => {
    if (mutate) {
      const current = JSON.parse(fs.readFileSync(config, 'utf8'));
      current.mcpServers.peer = { command: 'concurrent' };
      fs.writeFileSync(config, JSON.stringify(current));
    }
    res.end('{}');
  });
  await new Promise(resolve => ls.listen(0, '127.0.0.1', resolve));
  ls.unref();
  t.after(() => { ls.closeAllConnections(); ls.close(); });
  Object.assign(env, { ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${ls.address().port}`, ANTIGRAVITY_CSRF_TOKEN: 'fixture', AGENT_EASY_REFRESH_LS: '1' });
  assert.equal(success(await execute(box, ['--hook-root', hookRoot])).action, 'install');
  mutate = false;
  const latest = read(home, `${state}/latest.json`).name;
  const manifest = read(home, `${state}/${latest}/manifest.json`);
  const item = manifest.items.find(item => item.target === config);
  assert.equal(read(home, `${state}/${latest}/after/${item.slot}`).mcpServers.peer, undefined);
  const installed = JSON.parse(fs.readFileSync(config, 'utf8'));
  assert.deepEqual(installed.mcpServers['agent-feedback'].tools, { feedback: { eager: true, fixture: 'keep' }, sibling: { eager: false } });
  fs.writeFileSync(config, JSON.stringify({ ...installed, mcpServers: { ...installed.mcpServers, 'agent-feedback': { command: 'concurrent' } } }));
  const blocked = await execute(box, ['--rollback']);
  assert.equal(blocked.code, 1, blocked.stderr);
  assert.match(blocked.stderr, /回滚冲突/);
  assert.equal(JSON.parse(fs.readFileSync(config, 'utf8')).mcpServers['agent-feedback'].command, 'concurrent');
  assert.equal(fs.existsSync(installed.mcpServers['agent-feedback'].args[0]), true);
  fs.writeFileSync(config, JSON.stringify(installed));
  assert.equal(success(await execute(box, ['--rollback'])).action, 'rollback');
  assert.deepEqual(JSON.parse(fs.readFileSync(config, 'utf8')), { mcpServers: { ...original, peer: { command: 'concurrent' } } });
});

test('Antigravity migrates legacy feedback settings into the shared MCP registry', { timeout: 35000 }, async t => {
  const sharedPath = '.gemini/config/mcp_config.json';
  const legacyPath = '.gemini/config/plugins/agent-feedback/mcp_config.json';
  const legacyFeedback = { httpUrl: 'https://legacy.invalid/mcp', type: 'http', env: { LEGACY_TOKEN: 'fixture' },
    tools: { feedback: { eager: false, legacy: 'keep', label: 'legacy' }, legacyTool: { eager: false } } };
  const legacy = { 'agent-feedback': legacyFeedback, peer: { command: 'keep-legacy-peer' } };
  const sharedFeedback = { url: 'https://shared.invalid/sse', type: 'sse', env: { SHARED_TOKEN: 'fixture' },
    tools: { feedback: { eager: true, label: 'shared' }, sharedTool: { eager: true } } };
  const shared = { 'agent-feedback': sharedFeedback, other: { command: 'keep-shared-peer' } };

  for (const existingShared of [false, true]) {
    const box = sandbox(t);
    const { home, hookRoot } = box;
    const oldConfig = existingShared ? legacy : { mcpServers: legacy, hostSetting: 'keep' };
    const legacyFile = write(home, legacyPath, JSON.stringify(oldConfig, null, 2) + '\n');
    const sharedFile = existingShared ? write(home, sharedPath, JSON.stringify(shared, null, 2) + '\n') : path.join(home, sharedPath);
    const originalLegacy = fs.readFileSync(legacyFile);
    const originalShared = existingShared ? fs.readFileSync(sharedFile) : undefined;
    assert.equal(success(await execute(box, ['--hook-root', hookRoot])).action, 'install');

    const installed = read(home, sharedPath);
    assert.equal(Object.hasOwn(installed, 'mcpServers'), !existingShared);
    const registered = installed.mcpServers ?? installed;
    const { version } = read(home, `${state}/active.json`);
    assert.deepEqual(registered['agent-feedback'], {
      command: process.execPath,
      args: [path.join(home, runtime, version, 'src/mcp-server.mjs')],
      env: { HOME: home, USERPROFILE: home, AGENT_FEEDBACK_DIR: box.env.AGENT_FEEDBACK_DIR },
      tools: existingShared ? {
        ...legacyFeedback.tools, ...sharedFeedback.tools,
        feedback: { ...legacyFeedback.tools.feedback, ...sharedFeedback.tools.feedback },
      } : legacyFeedback.tools,
    });
    assert.deepEqual(registered.other, existingShared ? shared.other : undefined);
    assert.deepEqual(read(home, legacyPath), existingShared ? { peer: legacy.peer } : { mcpServers: { peer: legacy.peer }, hostSetting: 'keep' });

    assert.equal(success(await execute(box, ['--rollback'])).action, 'rollback');
    assert.deepEqual(fs.readFileSync(legacyFile), originalLegacy);
    if (existingShared) assert.deepEqual(fs.readFileSync(sharedFile), originalShared);
    else assert.equal(fs.existsSync(sharedFile), false);
  }
});

test('rollback accepts recorded feedback boxes after switch and uninstall', { timeout: 45000 }, async t => {
  const box = sandbox(t);
  const { home, env, hookRoot } = box;
  const first = env.AGENT_FEEDBACK_DIR;
  const second = path.join(home, '另一反馈箱');
  const ticket = write(first, 'sample/20260101-010000-babe.md', 'first');
  write(first, 'targets.json', { sample: { aliases: ['historical'] } });
  fs.mkdirSync(path.join(first, 'historical'));
  fs.linkSync(ticket, path.join(first, 'historical/20260101-010000-babe.md'));
  write(second, '.done/sample/20260101-010100-face.md', 'second');
  write(home, '.gemini/config/plugins/agent-feedback/mcp_config.json', { mcpServers: {
    'agent-feedback': { command: 'old' }, peer: { command: 'preserve' },
  } });
  write(home, '.gemini/config/config.json', { plugins: { 'agent-feedback': true, peer: true } });
  const before = inventory(first);
  const beforeSecond = inventory(second);
  assert.deepEqual(success(await execute(box, ['--hook-root', hookRoot])).feedback, { pending: 1, archived: 0, added: 0 });
  assert.deepEqual(read(home, '.gemini/config/plugins/agent-feedback/mcp_config.json').mcpServers, { peer: { command: 'preserve' } });
  delete env.AGENT_FEEDBACK_DIR;
  assert.deepEqual(success(await execute(box)).feedback, { pending: 1, archived: 0, added: 0 });
  assert.equal(read(home, '.agents/mcp.json').mcpServers['agent-feedback'].env.AGENT_FEEDBACK_DIR, first);
  env.AGENT_FEEDBACK_DIR = second;
  assert.deepEqual(success(await execute(box)).feedback, { pending: 0, archived: 1, added: 0 });
  const latest = read(home, `${state}/latest.json`).name;
  const manifest = read(home, `${state}/${latest}/manifest.json`);
  assert.deepEqual(manifest.feedbackBoxes.map(box => box.root), [second, first]);
  assert.deepEqual(inventory(path.join(home, state, latest, 'feedback-before')), beforeSecond);
  assert.deepEqual(inventory(path.join(home, state, latest, 'feedback-previous-before')), before);
  env.AGENT_FEEDBACK_DIR = path.join(home, '无关反馈箱');
  const wrong = await execute(box, ['--rollback']);
  assert.equal(wrong.code, 1, wrong.stderr);
  assert.match(wrong.stderr, /已登记反馈箱/);
  assert.equal(read(home, `${state}/latest.json`).name, latest);
  env.AGENT_FEEDBACK_DIR = first;
  assert.deepEqual(success(await execute(box, ['--rollback'])).feedback, { pending: 1, archived: 0, added: 0 });
  delete env.AGENT_FEEDBACK_DIR;
  assert.deepEqual(success(await execute(box, ['--retire-legacy'])).feedback, { pending: 1, archived: 0, added: 0 });
  assert.deepEqual(read(home, '.gemini/config/plugins/agent-feedback/mcp_config.json').mcpServers, { peer: { command: 'preserve' } });
  assert.deepEqual(success(await execute(box, ['--uninstall'])).feedback, { pending: 1, archived: 0, added: 0 });
  env.AGENT_FEEDBACK_DIR = first;
  assert.deepEqual(success(await execute(box, ['--rollback'])).feedback, { pending: 1, archived: 0, added: 0 });
  const restored = read(home, '.agents/mcp.json').mcpServers['agent-feedback'];
  assert.equal(restored.env.AGENT_FEEDBACK_DIR, first);
  assert.equal(fs.existsSync(restored.args[0]), true);
  assert.deepEqual(inventory(first), before);
  assert.deepEqual(inventory(second), beforeSecond);
  assert.equal(fs.statSync(ticket).ino, fs.statSync(path.join(first, 'historical/20260101-010000-babe.md')).ino);
  assert.equal(fs.existsSync(path.join(home, '.agents/feedback')), false);
});

test('feedback snapshots retain their own hard-link graph and can be copied and reopened', { timeout: 30000 }, async t => {
  const box = sandbox(t);
  const root = box.env.AGENT_FEEDBACK_DIR;
  const first = 'docs/20250101-000101-abcd.md';
  const archived = '.done/' + first;
  const second = 'docs/20250101-000102-bcde.md';
  const live = write(root, first, 'fixture bytes');
  fs.mkdirSync(path.dirname(path.join(root, archived)), { recursive: true });
  fs.linkSync(live, path.join(root, archived));
  write(root, second, 'fixture bytes');
  const contents = inventory(root);
  const identity = file => {
    const { dev, ino } = fs.statSync(file, { bigint: true });
    return `${dev}:${ino}`;
  };
  const original = identity(live);
  const link = fs.linkSync;
  fs.linkSync = () => { throw Object.assign(new Error('fixture does not support hard links'), { code: 'EXDEV' }); };
  try {
    assert.throws(() => verifiedFeedbackCopy(root, path.join(box.root, 'unsupported')), /EXDEV/);
  } finally { fs.linkSync = link; }
  assert.deepEqual(inventory(root), contents);
  assert.equal(identity(path.join(root, archived)), original);

  assert.deepEqual(success(await execute(box, ['--no-sync'])).feedback, { pending: 1, archived: 1, added: 0 });
  const latest = read(box.home, `${state}/latest.json`).name;
  const backup = path.join(box.home, state, latest, 'feedback-before');
  const restored = path.join(box.root, 'restored');
  verifiedFeedbackCopy(backup, restored);
  const snapshotId = identity(path.join(backup, first));
  const restoredId = identity(path.join(restored, first));
  assert.equal(new Set([original, snapshotId, restoredId]).size, 3);
  for (const tree of [backup, restored]) {
    assert.deepEqual(inventory(tree), contents);
    assert.equal(identity(path.join(tree, first)), identity(path.join(tree, archived)));
    assert.notEqual(identity(path.join(tree, first)), identity(path.join(tree, second)));
  }
  assert.deepEqual(feedbackCounts(restored), { pending: 1, archived: 1 });
  const args = { done: ['docs/20250101-000102-bcde'], proof: 'wontfix:fixture complete' };
  const context = { homeDir: box.home, feedbackDir: restored };
  await feedback(args, context);
  await feedback(args, context);
  assert.deepEqual(feedbackCounts(restored), { pending: 0, archived: 2 });
  assert.deepEqual(inventory(root), contents);
});

test('skill switching keeps the old mount on a single EIO and preserves third-party changes', { timeout: 35000 }, async t => {
  const box = sandbox(t);
  const { home, hookRoot, env } = box;
  const opts = { home, hookRoot };
  const mount = path.join(home, '.agents/skills/agent-easy');
  const conf = '.gemini/config/mcp_config.json';
  write(home, conf, { mcpServers: { unrelated: { command: 'keep' } } });
  await deploy(opts, env);
  const old = fs.realpathSync(mount);
  const symlink = fs.symlinkSync;
  let injected = false;
  fs.symlinkSync = (source, dest, type) => {
    if (!injected && path.basename(dest) === 'prepared') {
      injected = true;
      assert.equal(fs.realpathSync(mount), old);
      const config = read(home, conf);
      config.mcpServers.peer = { command: 'during-switch' };
      write(home, conf, config);
      throw Object.assign(new Error('fixture mount EIO'), { code: 'EIO' });
    }
    return symlink(source, dest, type);
  };
  try { await assert.rejects(deploy(opts, env), /fixture mount EIO/); }
  finally { fs.symlinkSync = symlink; }
  assert.equal(injected, true);
  assert.equal(fs.realpathSync(mount), old);
  assert.equal(read(home, conf).mcpServers.peer.command, 'during-switch');
  const rename = fs.renameSync;
  fs.renameSync = (source, dest) => {
    if (dest === mount && path.basename(source) === 'prepared') {
      const code = fs.existsSync(mount) ? 'EPERM' : 'EIO';
      throw Object.assign(new Error(`fixture replacing the mount ${code}`), { code });
    }
    return rename(source, dest);
  };
  try { await assert.rejects(deploy(opts, env), /fixture replacing the mount EIO/); }
  finally { fs.renameSync = rename; }
  assert.equal(fs.realpathSync(mount), old);
  await deploy(opts, env);
  assert.notEqual(fs.realpathSync(mount), old);
  const config = read(home, conf);
  config.mcpServers.later = { command: 'before-rollback' };
  write(home, conf, config);
  assert.equal((await deploy({ ...opts, rollback: true }, env)).action, 'rollback');
  assert.equal(fs.realpathSync(mount), old);
  assert.equal(read(home, conf).mcpServers.peer.command, 'during-switch');
  assert.equal(read(home, conf).mcpServers.later.command, 'before-rollback');
});

test('an interrupted mount rename can be retried from the journal', { timeout: 30000 }, async t => {
  const box = sandbox(t);
  const { home, env } = box;
  const opts = { home, noSync: true };
  const mount = path.join(home, '.agents/skills/agent-easy');
  await deploy(opts, env);
  const old = fs.realpathSync(mount);
  const rename = fs.renameSync;
  fs.renameSync = (source, dest) => {
    const name = path.basename(source);
    if (dest === mount && (name === 'prepared' || name === 'previous')) {
      const code = fs.existsSync(mount) ? 'EPERM' : 'EIO';
      throw Object.assign(new Error(`fixture interrupted mount ${code}`), { code });
    }
    return rename(source, dest);
  };
  try { await assert.rejects(deploy(opts, env), /fixture interrupted mount EIO[\s\S]*回滚未完成/); }
  finally { fs.renameSync = rename; }
  const latest = read(home, `${state}/latest.json`).name;
  const item = read(home, `${state}/${latest}/manifest.json`).items.find(entry => entry.target === mount);
  assert.equal(fs.realpathSync(path.join(home, state, latest, 'mounts', String(item.slot), 'previous')), old);
  assert.equal(fs.existsSync(mount), false);
  assert.equal((await deploy({ ...opts, rollback: true }, env)).action, 'rollback');
  assert.equal(fs.realpathSync(mount), old);
});

test('a busy Windows stage preserves the switch result, rollback, and lock release', { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
  const box = sandbox(t);
  const { home, env, hookRoot } = box;
  const config = write(home, '.gemini/config/mcp_config.json', { mcpServers: { other: { command: 'keep' } } });
  const stateDir = path.join(home, state);
  const lock = path.join(stateDir, 'lock');
  let status = 200;
  let held;
  let gate = Promise.withResolvers();
  const ls = http.createServer(async (_req, res) => {
    try {
      if (!held) {
        const stage = fs.readdirSync(stateDir).find(name => name.startsWith('stage-'));
        const dir = path.join(stateDir, stage, 'codex');
        fs.mkdirSync(dir);
        const child = spawn(process.execPath, ['-e', 'process.stdin.resume(); process.stdout.write("ready")'], {
          cwd: dir, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
        });
        const closed = new Promise(resolve => child.once('close', resolve));
        held = { child, closed, dir };
        await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); });
        assert.throws(() => fs.rmdirSync(dir), { code: 'EBUSY' });
        assert.equal(fs.existsSync(lock), true);
        gate.resolve();
      }
      res.writeHead(status).end();
    } catch (error) {
      gate.reject(error);
      res.writeHead(500).end();
    }
  });
  await new Promise(resolve => ls.listen(0, '127.0.0.1', resolve));
  ls.unref();
  Object.assign(env, { ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${ls.address().port}`, ANTIGRAVITY_CSRF_TOKEN: 'fixture', AGENT_EASY_REFRESH_LS: '1' });

  async function releaseHolder() {
    if (!held) return;
    const { child, closed, dir } = held;
    child.stdin.end();
    const stop = setTimeout(() => child.kill(), 1000);
    try { await closed; } finally { clearTimeout(stop); }
    remove(path.dirname(dir));
    held = undefined;
  }

  async function switchWithBusyStage(args) {
    const result = execute(box, args);
    let completed = false;
    const ended = result.then(reply => { completed = true; return reply; });
    await Promise.race([gate.promise, ended.then(reply => assert.fail(reply.stderr || 'switch ended before the fixture held the stage'))]);
    while (fs.existsSync(lock) && !completed) await wait(25);
    assert.equal(completed, false, 'lock remains held during stage cleanup');
    const reply = await ended;
    assert.equal(fs.existsSync(lock), false);
    assert.equal(fs.existsSync(held.dir), true);
    assert.match(reply.stderr, /安装临时目录未能清理（EBUSY）/);
    return reply;
  }

  try {
    assert.equal(success(await switchWithBusyStage(['--hook-root', hookRoot])).action, 'install');
    const latest = read(home, `${state}/latest.json`);
    assert.equal(read(home, `${state}/${latest.name}/manifest.json`).complete, true);
    const installed = fs.readFileSync(config);
    await releaseHolder();

    status = 500;
    gate = Promise.withResolvers();
    const failure = await switchWithBusyStage(['--uninstall']);
    assert.equal(failure.code, 1);
    assert.match(failure.stderr, /Antigravity LS HTTP 500/);
    assert.deepEqual(fs.readFileSync(config), installed);
    assert.deepEqual(read(home, `${state}/latest.json`), latest);
  } finally {
    ls.closeAllConnections();
    ls.close();
    await releaseHolder();
  }
});

test('no-sync keeps pre-existing client MCP entries, and malformed config stops before switching', { timeout: 30000 }, async t => {
  const box = sandbox(t);
  const clientSettings = '{"mcpServers":{"agent-feedback":{"command":"previous","tools":{"feedback":{"fixture":"keep"}}}}}';
  const client = write(box.home, '.gemini/config/mcp_config.json', clientSettings);
  const unreadLegacy = 'invalid legacy config';
  const legacy = write(box.home, '.gemini/config/plugins/agent-feedback/mcp_config.json', unreadLegacy);
  const settings = write(box.home, '.claude/settings.json', 'invalid');
  const result = await execute(box, ['--hook-root', box.hookRoot, '--no-sync']);
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stderr, /JSON/);
  assert.equal(fs.existsSync(box.hookRoot), false);
  write(box.home, '.claude/settings.json', '{}');
  assert.equal(success(await execute(box, ['--hook-root', box.hookRoot, '--no-sync'])).ls, 'reconnect');
  assert.equal(fs.readFileSync(client, 'utf8'), clientSettings);
  assert.equal(read(box.home, '.agents/mcp.json').mcpServers['agent-feedback'].command, process.execPath);
  const input = '安装检查 🧪';
  const bin = path.join(box.home, '.local/bin');
  if (process.platform === 'win32') {
    const script = path.join(bin, 'agent-easy.ps1');
    const encoded = Buffer.from(`'${input}' | & '${script.replaceAll("'", "''")}' wrapper-ps -`, 'utf16le').toString('base64');
    const ps = await run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], box);
    assert.equal(ps.code, 0, ps.stderr);
    const cmd = path.join(bin, 'agent-feedback.cmd');
    const legacy = await run(`"${cmd}" wrapper-cmd -`, [], { ...box, shell: true, input });
    assert.equal(legacy.code, 0, legacy.stderr);
    for (const name of ['wrapper-ps', 'wrapper-cmd']) {
      const files = fs.readdirSync(path.join(box.env.AGENT_FEEDBACK_DIR, name));
      assert.equal(files.length, 1);
      assert.match(fs.readFileSync(path.join(box.env.AGENT_FEEDBACK_DIR, name, files[0]), 'utf8'), /安装检查 🧪/u);
    }
  } else {
    const shell = await run(path.join(bin, 'agent-feedback'), ['wrapper-sh', '-'], { ...box, input });
    assert.equal(shell.code, 0, shell.stderr);
    const folder = path.join(box.env.AGENT_FEEDBACK_DIR, 'wrapper-sh');
    assert.match(fs.readFileSync(path.join(folder, fs.readdirSync(folder)[0]), 'utf8'), /安装检查 🧪/u);
  }
  assert.equal(success(await execute(box, ['--uninstall', '--no-sync'])).action, 'uninstall');
  assert.equal(fs.readFileSync(client, 'utf8'), clientSettings);
  assert.equal(fs.readFileSync(legacy, 'utf8'), unreadLegacy);
  assert.equal(fs.existsSync(settings), true);
});
