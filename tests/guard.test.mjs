import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { guardEventFlag, guardHostFlag, readRulesFlag, skillRoot } from '../src/layout.mjs';

const runnerFile = fileURLToPath(new URL('../hooks/guard-runner.mjs', import.meta.url));
const windows = process.platform === 'win32';
const timeout = 5_000;
const target = 'document-export';
const skillPath = 'skills/' + target;
const notes = skillPath + '/notes.md';
const firstId = '20240101-100000-a1b2';
const secondId = '20240101-100001-b2c3';
const session = 'fixture-session';
const headings = ['改前', '改后', '改动原因', '痛点、阻塞', '期望结果'];
const approved = {
  'SKILL.md': '40cfc74984f9bd10d00a7e9060777315a478c10d95af5dc3882345014cf85116',
  '通用规范.md': 'abbae49a4edfcda18e6e23e231bdaf4df6ef45c604794544315d5ddd7147de09',
  'skill与提示词.md': '3d715e8add763afd4fa17dc1337f70fa9a70c1ed07f43128daa2ce4d7f6b8667',
  '工具.md': '99fdf91e457e583e565dff96cc465a5ca5d7bc0e2fea2866fae05c4a6f505e83',
  '反馈与闭环.md': '6fde2608e018364ffd90684982bbe30d00750280f374ceacbb890c0fe1e922df',
};
const names = Object.keys(approved);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const posix = path => path.replaceAll('\\', '/');

function write(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function sheet(workspace, name, entries, metadata = []) {
  const path = join(workspace, '.work', 'changes', name + '.md');
  const listing = entries.map(entry => '- \x60' + entry + '\x60').join('\n');
  write(path, [...metadata, ...headings.map(heading => '## ' + heading), listing].join('\n'));
  return path;
}

function skill(workspace, path = skillPath, name = target) {
  write(join(workspace, path, 'SKILL.md'), '---\nname: ' + name + '\n---\n');
  write(join(workspace, path, 'notes.md'), '# Notes\n');
}

function sandboxDirectory(t, base) {
  mkdirSync(base, { recursive: true });
  const parent = realpathSync.native(base);
  const path = mkdtempSync(join(parent, 'guard-'));
  t.after(() => {
    assert.equal(dirname(realpathSync.native(path)), parent);
    rmSync(path, { recursive: true });
  });
  return path;
}

function sandbox(t) {
  const work = resolve('.work');
  const temporary = sandboxDirectory(t, join(work, 'tmp', 'agent-easy'));
  // Guard fixtures representing user workspaces must be outside its temporary-path exemptions.
  const workspaces = sandboxDirectory(t, work);
  const workspace = join(workspaces, 'main');
  skill(workspace);
  git(workspace, 'init', '--quiet', '--template=');
  const home = join(temporary, 'home');
  const mounted = join(home, '.gemini', 'config', 'plugins', 'agent-easy-guard');
  const agyRunner = join(mounted, 'hooks', 'guard-runner.mjs');
  const pointer = join(mounted, 'hooks', 'current-version.json');
  const active = join(home, '.agents', 'agent-easy-install', 'active.json');
  const fixedRunner = join(home, '.agents', 'agent-easy', 'hooks', 'guard-runner.mjs');
  const fixedCommand = [process.execPath, fixedRunner].map(posix).join(' ');
  write(agyRunner, readFileSync(runnerFile));

  function install(version) {
    const runtime = join(home, '.agents', 'agent-easy', version);
    const directory = join(runtime, 'skills', 'agent-easy');
    const runner = join(runtime, 'hooks', 'guard-runner.mjs');
    write(runner, readFileSync(runnerFile));
    write(join(directory, 'scripts', 'guard.mjs'), readFileSync(join(skillRoot, 'scripts', 'guard.mjs')));
    for (const name of names) write(join(directory, name), readFileSync(join(skillRoot, name)));
    const command = [process.execPath, runner].map(posix).join(' ');
    write(join(runtime, 'install-feedback.json'), JSON.stringify({ home, directory: join(home, 'feedback'), readCommand: command }));
    return { runtime, directory, runner, command };
  }

  const version = 'version-abc123';
  const current = install(version);
  write(pointer, JSON.stringify({ version }));
  write(active, JSON.stringify({ installed: true, version }));
  const cache = join(home, '.agents', '.cache', 'agent-easy');
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of ['CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'AGENT_FEEDBACK_DIR', 'AGENT_EASY_RUNTIME',
    'AGENT_EASY_READ_COMMAND', 'NODE_OPTIONS']) delete env[key];

  function launch(host, event, payload, options = {}) {
    const { cwd = host === 'agy' ? mounted : workspace, extraEnv, verbatim = false, preload, flags = [] } = options;
    const runner = host === 'agy' ? 'hooks/guard-runner.mjs' : current.runner;
    const args = [...(preload ? ['--import', pathToFileURL(preload).href] : []), runner, guardEventFlag, event,
      ...(host === 'agy' ? [] : [guardHostFlag, host]), ...flags];
    return { args, options: { cwd, env: { ...env, ...extraEnv }, windowsHide: true, windowsVerbatimArguments: verbatim },
      input: typeof payload === 'string' ? payload : JSON.stringify(payload) };
  }

  function invoke(host, event, payload, options) {
    const call = launch(host, event, payload, options);
    const started = performance.now();
    const result = spawnSync(process.execPath, call.args, { ...call.options, input: call.input, encoding: 'utf8', timeout });
    assert.ifError(result.error);
    return { ...result, elapsedMs: performance.now() - started };
  }

  function call(host, event, payload, options) {
    const result = invoke(host, event, payload, options);
    assert.equal(result.signal, null);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    return JSON.parse(result.stdout);
  }

  function read(command, { cwd = workspaces, extraEnv, preload } = {}) {
    const [exe, runner, flag, ticket] = command.split(' ');
    assert.deepEqual([exe, flag], [posix(process.execPath), readRulesFlag]);
    const result = spawnSync(exe, [...(preload ? ['--import', pathToFileURL(preload).href] : []), runner, flag, ticket], {
      cwd, env: { ...env, ...extraEnv }, windowsHide: true, timeout,
    });
    assert.ifError(result.error);
    return result;
  }

  return { workspace, workspaces, home, mounted, pointer, active, fixedRunner, fixedCommand, temporary, version, cache, env, current,
    install, launch, invoke, call, read };
}

function turn(f, host, prompt, fields = {}, options) {
  const payload = host === 'agy' ? { hookEventName: 'PreInvocation', conversationId: session, lastUserInput: prompt }
    : { hook_event_name: 'UserPromptSubmit', session_id: session, prompt };
  return f.call(host, 'turn', { ...payload, cwd: f.workspace, ...fields }, options);
}

function edit(f, host, path = notes, fields = {}, tool, options) {
  const patch = ['*** Begin Patch', ...(Array.isArray(path) ? path : ['*** Update File: ' + path]), '*** End Patch'].join('\n');
  const payload = host === 'agy' ? { hookEventName: 'PreToolUse', conversationId: session,
    toolCall: { name: tool ?? 'replace_file_content', args: typeof path === 'object' ? path : { TargetFile: path } } }
    : { hook_event_name: 'PreToolUse', session_id: session, tool_name: tool ?? (host === 'codex' ? 'apply_patch' : 'Edit'),
      tool_input: host === 'codex' ? { command: patch } : { file_path: path } };
  return f.call(host, 'pre-tool', { ...payload, cwd: f.workspace, ...fields }, options);
}

const allow = host => host === 'agy' ? { decision: 'allow' } : {};

function denied(result, host) {
  if (host === 'agy') {
    assert.equal(result.decision, 'deny', JSON.stringify(result));
    return result.reason;
  }
  const output = result.hookSpecificOutput;
  assert.equal(output?.hookEventName, 'PreToolUse', JSON.stringify(result));
  assert.equal(output.permissionDecision, 'deny');
  return output.permissionDecisionReason;
}

function request(f, result, host) {
  const [instruction, command, ...rest] = denied(result, host).split('\n');
  assert.equal(instruction, '请先运行下面的命令读取规范，再重试写入。');
  assert.deepEqual(rest, []);
  assert.ok(command?.startsWith(f.current.command + ' ' + readRulesFlag + ' '), command);
  assert.match(command.split(' ').at(-1), /^[a-f0-9]{32}$/);
  assert.equal(command.split(' ').length, 4);
  return command;
}

function scopeCount(f) {
  const path = join(f.cache, 'rule-reads');
  return existsSync(path) ? readdirSync(path).length : 0;
}

function ticketFile(f, command) {
  return join(f.cache, 'rule-requests', command.split(' ').at(-1));
}

function mapping(f, host, id) {
  return JSON.parse(readFileSync(join(f.cache, 'workspaces', hash(host + '\0' + id) + '.json'), 'utf8'));
}

function expectedRules(directory) {
  return Buffer.concat(names.flatMap((name, index) => [
    Buffer.from((index ? '\n' : '') + '【' + name + '】\n'), readFileSync(join(directory, name)),
  ]));
}

function delivery(result, host) {
  if (host === 'agy') {
    assert.deepEqual(Object.keys(result), ['injectSteps']);
    assert.equal(result.injectSteps.length, 1);
    const text = result.injectSteps[0].systemMessage.systemMessage;
    assert.deepEqual(result, { injectSteps: [{ systemMessage: { systemMessage: text } }] });
    return Buffer.from(text);
  }
  const text = result.hookSpecificOutput?.additionalContext;
  assert.equal(typeof text, 'string', JSON.stringify(result));
  assert.deepEqual(result, { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } });
  return Buffer.from(text);
}

function readOK(f, command, options) {
  const result = f.read(command, options);
  assert.equal(result.status, 0, result.stderr.toString());
  assert.equal(result.stderr.length, 0);
  assert.deepEqual(result.stdout, expectedRules(f.current.directory));
}

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=.git/hooks', '-c', 'core.fsmonitor=false', ...args], {
    cwd, encoding: 'utf8', timeout, windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

test('V1 all five documents match the approved text, including order, YAML and examples', () => {
  for (const name of names) {
    assert.equal(hash(readFileSync(join(skillRoot, name), 'utf8').replace(/\r\n/g, '\n')), approved[name], name);
  }
});

for (const host of ['claude', 'codex', 'agy']) {
  test(host + ' delivers five original files once and can read a late ticket from another cwd', t => {
    const f = sandbox(t);
    const expected = expectedRules(f.current.directory);
    assert.deepEqual(turn(f, host, 'What time is it?'), {});
    assert.deepEqual(mapping(f, host, session), { cwd: f.workspace, sessionId: session });
    assert.equal(scopeCount(f), 0);
    assert.deepEqual(delivery(turn(f, host, '审一下 ' + notes), host), expected);
    assert.deepEqual(turn(f, host, '审一下 ' + notes), {});
    assert.deepEqual(edit(f, host), allow(host));

    const later = host === 'agy' ? { conversationId: 'fixture-late' } : { session_id: 'fixture-late' };
    const command = request(f, edit(f, host, notes, later), host);
    assert.equal(scopeCount(f), 1);
    readOK(f, command);
    const consumed = readFileSync(ticketFile(f, command));
    assert.equal(JSON.parse(consumed).consumed, true);
    assert.deepEqual(edit(f, host, notes, later), allow(host));
    readOK(f, command);
    assert.deepEqual(readFileSync(ticketFile(f, command)), consumed);
    assert.equal(scopeCount(f), 2);
  });
}

test('turn intent handles managed categories, quoted paths, adjoining verbs and new files', t => {
  const f = sandbox(t);
  skill(f.workspace, 'skills/排版 工具', 'layout-tool');
  write(join(f.workspace, 'src', 'tool.mjs'), 'export {};\n');
  const promptPath = posix(join(f.workspace, 'skills', '排版 工具', '工具.md'));
  const cases = [
    '把导出 MCP 的输入 Schema 改为可选',
    '把 src/tool.mjs 中导出 MCP 的输入 Schema 改为可选',
    'Update the MCP schema in src/tool.mjs',
    '用 agent-easy 审这个插件',
    '用 agent-easy 审一下 src/tool.mjs',
    '请审一下 skills/排版 工具/工具.md',
    '审一下"' + promptPath + '"',
    '审一下' + promptPath,
    '改一下skills/排版 工具/新建规则.md',
    '把skills/排版 工具/工具.md改成清单',
    '新增 skills/新工具/SKILL.md',
    'Review \x60' + promptPath + '\x60',
  ];
  for (const [index, prompt] of cases.entries()) {
    const result = turn(f, 'claude', prompt, { session_id: 'fixture-intent-' + index });
    assert.ok(result.hookSpecificOutput?.additionalContext, prompt);
  }
});

for (const [prompt, sends] of [
  ['给这个 MCP 加一个可选参数', true],
  ['给这个 MCP 的输入 Schema 增加一个可选字段', true],
  ['Use agent-easy to review this plugin', true],
  ['Review skills/工程/agent-easy/工具.md for broken references', true],
  ['把这个插件的帮助念给我听', false],
  ['把这段引用里的文本找出来：改一下 skills/工程/agent-easy/工具.md', false],
]) {
  test('K6 ' + prompt, t => {
    const f = sandbox(t);
    const path = 'skills/工程/agent-easy';
    skill(f.workspace, path, 'agent-easy');
    write(join(f.workspace, path, '工具.md'), '# 工具说明\n');
    const result = turn(f, 'claude', prompt);
    assert.equal(Boolean(result.hookSpecificOutput), sends);
    if (sends) assert.deepEqual(delivery(result, 'claude'), expectedRules(f.current.directory));
    else assert.deepEqual(result, {});
    assert.equal(scopeCount(f), sends ? 1 : 0);
  });
}

for (const [prompt, sends] of [
  ['给这个插件写文档的人是谁？', false],
  ['给这个 MCP 加可选参数的是谁？', false],
  ['给 app.js 加一条日志，记录调用 MCP 的耗时', false],
  ['把这个 MCP 的参数名从 path 换成 filePath', true],
  ['把 skills/工程/agent-easy/工具.md 和实际输出逐条核对', true],
  ['把这个 MCP 的字段“说明：标题”改为可选', true],
  ['把这个 MCP 的字段「说明：标题」改为可选', true],
]) {
  test('R3 ' + prompt, t => {
    const f = sandbox(t);
    const path = 'skills/工程/agent-easy';
    skill(f.workspace, path, 'agent-easy');
    write(join(f.workspace, path, '工具.md'), '# 工具说明\n');
    write(join(f.workspace, 'app.js'), 'console.log("ready");\n');
    const result = turn(f, 'claude', prompt);
    assert.equal(Boolean(result.hookSpecificOutput), sends);
    if (sends) assert.deepEqual(delivery(result, 'claude'), expectedRules(f.current.directory));
    else assert.deepEqual(result, {});
    assert.deepEqual(turn(f, 'claude', prompt), {});
    assert.equal(scopeCount(f), sends ? 1 : 0);
  });
}

test('ordinary chat, code, quoted help and tool output stay silent in a managed checkout', t => {
  const f = sandbox(t);
  write(join(f.workspace, 'src', 'business.mjs'), 'export {};\n');
  write(join(f.workspace, 'AGENTS.md'), 'Workspace rules\n');
  const prompts = [
    '今天天气怎样',
    '搜日志里的 agent-easy 字样',
    '请审一下日志中关于 agent-easy 的记录',
    '这份工程包含 ' + notes,
    'Read ' + notes,
    '检查一下插件帮助里对 ' + notes + ' 的引用',
    '用天气插件查一下今天的天气',
    '用 agent-easy 插件查今天的天气',
    '介绍这个插件',
    '给我介绍这个插件',
    '请检查 src/business.mjs 中使用的 MCP Schema 引用',
    '引用工具帮助：改一下 ' + notes,
    '> 审一下 ' + notes,
    '\x60\x60\x60text\n审一下 ' + notes + '\n\x60\x60\x60',
    '<tool_output>\n审一下 ' + notes + '\n</tool_output>',
    'Please review the help for the agent-easy plugin.',
    'Update src/business.mjs',
  ];
  for (const prompt of prompts) assert.deepEqual(turn(f, 'claude', prompt), {}, prompt);
  assert.equal(scopeCount(f), 0);
  for (const tool of ['Read', 'Bash']) assert.deepEqual(edit(f, 'claude', notes, {}, tool), {});
  for (const path of ['.work/changes/a.md', 'clean/a.md', 'src/business.mjs', skillPath + '/scripts/note.md',
    'settings.json', 'readme.md']) assert.deepEqual(edit(f, 'claude', path), {});
  assert.equal(existsSync(join(f.cache, 'rule-requests')), false);
});

test('V1 each source change resends the whole pack; byte-identical restores reuse the original receipt', t => {
  const f = sandbox(t);
  const directory = f.current.directory;
  const expected = expectedRules(directory);
  assert.deepEqual(delivery(turn(f, 'codex', 'Edit ' + notes), 'codex'), expected);
  for (const name of names) {
    const path = join(directory, name);
    const raw = readFileSync(path);
    const changed = Buffer.concat([Buffer.from('\uFEFF'), raw, Buffer.from('\r\n# 改版\r\n')]);
    write(path, changed);
    assert.deepEqual(delivery(turn(f, 'codex', 'Edit ' + notes), 'codex'), expectedRules(directory));
    const late = request(f, edit(f, 'codex', notes, { session_id: 'fixture-version-' + name }), 'codex');
    readOK(f, late);
    write(path, raw);
    assert.deepEqual(turn(f, 'codex', 'Edit ' + notes), {});
  }
  write(join(f.workspace, 'skills', 'agent-easy', 'SKILL.md'), 'Workspace copy must stay out of the bundle.');
  assert.deepEqual(delivery(turn(f, 'codex', '调用 agent-easy', { session_id: 'fixture-other' }), 'codex'), expected);
  assert.equal(scopeCount(f), 12);
  t.diagnostic('Five-file payload: ' + expected.length + ' bytes');
});

test('missing, empty and invalid UTF-8 rules never register a delivery', t => {
  const f = sandbox(t);
  const path = join(f.current.directory, '工具.md');
  const raw = readFileSync(path);
  unlinkSync(path);
  for (const damaged of [undefined, Buffer.alloc(0), Buffer.from(' \r\n'), Buffer.from([0xc3, 0x28])]) {
    if (damaged) write(path, damaged);
    assert.deepEqual(turn(f, 'codex', 'Edit ' + notes), {});
    assert.match(denied(edit(f, 'codex'), 'codex'), /安装/);
    assert.equal(scopeCount(f), 0);
  }
  write(path, raw);
  assert.deepEqual(delivery(turn(f, 'codex', 'Edit ' + notes), 'codex'), expectedRules(f.current.directory));
});

test('Claude Edit, Write and MultiEdit require a receipt even with complete or empty legacy sheets', t => {
  const f = sandbox(t);
  assert.deepEqual(turn(f, 'claude'), {});
  const old = sheet(f.workspace, 'legacy', [notes]);
  const empty = sheet(f.workspace, 'empty', []);
  const samples = [old, empty].map(path => readFileSync(path));
  const command = request(f, edit(f, 'claude', notes), 'claude');
  request(f, edit(f, 'claude', skillPath + '/other.md', {}, 'Write'), 'claude');
  request(f, edit(f, 'claude', notes, {}, 'MultiEdit'), 'claude');
  assert.match(denied(f.call('claude', 'pre-tool', '{bad input'), 'claude'), /重试/);
  assert.match(denied(edit(f, 'claude', notes, { session_id: undefined }), 'claude'), /恢复原会话/);
  readOK(f, command);
  for (const tool of ['Edit', 'Write', 'MultiEdit']) assert.deepEqual(edit(f, 'claude', notes, {}, tool), {});
  assert.deepEqual([old, empty].map(path => readFileSync(path)), samples);
});

test('Codex patch collects update, add, delete and both ends of a move across physical roots', t => {
  const f = sandbox(t);
  const roots = ['one', 'two', 'three', 'four'].map(name => join(f.workspaces, name));
  for (const root of roots) {
    skill(root);
    git(root, 'init', '--quiet', '--template=');
  }
  const lines = [
    '*** Update File: ' + join(roots[0], notes),
    '*** Add File: ' + join(roots[1], skillPath, 'added.md'),
    '*** Update File: ' + join(roots[2], notes),
    '*** Move to: ' + join(roots[3], skillPath, 'moved.md'),
    '*** Delete File: ' + notes,
  ];
  const destinations = [...roots, f.workspace].sort();
  sheet(f.workspace, 'legacy', lines);
  const command = request(f, edit(f, 'codex', lines), 'codex');
  assert.deepEqual(JSON.parse(readFileSync(ticketFile(f, command))).roots.sort(), destinations);
  readOK(f, command);
  assert.equal(scopeCount(f), 5);
  assert.deepEqual(edit(f, 'codex', lines), {});
});

test('AGY uses public prompt fields, handles a 150 KB payload and keeps tool loops quiet', t => {
  const f = sandbox(t);
  for (const verbatim of windows ? [false, true] : [false]) {
    const payload = '{"toolCall":{"name":"view_file","args":{"padding":"' + 'x'.repeat(150_000) + '"}}}';
    const result = f.invoke('agy', 'pre-tool', payload, { verbatim });
    assert.equal(Buffer.byteLength(payload), 150_055);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), allow('agy'));
    t.diagnostic('AGY ' + Buffer.byteLength(payload) + ' bytes, verbatim=' + verbatim +
      ', ' + result.elapsedMs.toFixed(1) + ' ms');
  }
  const ignored = join(f.home, 'ignored.jsonl');
  write(ignored, JSON.stringify({ type: 'USER_INPUT', content: '审 ' + notes }));
  assert.deepEqual(turn(f, 'agy', undefined, { transcriptPath: ignored, invocationNum: 0 }), {});
  assert.deepEqual(delivery(turn(f, 'agy', '<USER_REQUEST>审 ' + notes +
    '</USER_REQUEST><ADDITIONAL_METADATA>其他字段</ADDITIONAL_METADATA>', { invocationNum: 1 }), 'agy'),
  expectedRules(f.current.directory));
  assert.deepEqual(turn(f, 'agy', '审 ' + notes, { invocationNum: 2, cwd: undefined }), {});
  assert.deepEqual(mapping(f, 'agy', session), { cwd: f.workspace, sessionId: session });
  assert.deepEqual(edit(f, 'agy', notes, { cwd: undefined }), allow('agy'));
  for (const tool of ['edit_file', 'write_file', 'replace_file_content', 'multi_replace_file_content']) {
    assert.deepEqual(edit(f, 'agy', { Path: notes, TargetFile: notes }, {}, tool), allow('agy'));
  }
  assert.match(denied(f.call('agy', 'pre-tool', '{bad input'), 'agy'), /重试/);
  assert.equal(scopeCount(f), 1);
});

test('AGY recovers a relative path from both legacy caches and tolerates partial JSONL rows', t => {
  const f = sandbox(t);
  const trajectoryId = 'fixture-legacy';
  const fields = { cwd: undefined, conversationId: undefined, trajectoryId };
  const oldGlobal = join(dirname(f.cache), 'agent-easy-turns.json');
  const oldSession = join(f.cache, 'sessions', hash(trajectoryId).slice(0, 32));
  const outside = join(f.workspaces, 'outside');
  skill(outside);
  git(outside, 'init', '--quiet', '--template=');
  const record = (lastWorkspace, turnStartMs) => ({ lastWorkspace, turnStartMs });
  write(oldGlobal, JSON.stringify({ [trajectoryId]: record(f.workspace, 1) }));
  const first = request(f, edit(f, 'agy', notes, fields), 'agy');
  readOK(f, first);
  assert.deepEqual(edit(f, 'agy', notes, fields), allow('agy'));
  write(oldSession + '.json', JSON.stringify(record(outside, 2)));
  request(f, edit(f, 'agy', notes, fields), 'agy');
  const jsonl = JSON.stringify(record(outside, 2)) + '\n{bad:' + 'x'.repeat(256 * 1024) + '\n' +
    JSON.stringify(record(f.workspace, 3)) + '\n{truncated';
  write(oldSession + '.jsonl', jsonl);
  assert.deepEqual(edit(f, 'agy', notes, fields), allow('agy'));
  assert.equal(readFileSync(oldSession + '.jsonl', 'utf8'), jsonl);
});

test('AGY names each multi-root target with exact paths and leaves provenance empty when ambiguous', t => {
  const f = sandbox(t);
  const second = join(f.workspaces, '二号 workspace');
  skill(second);
  git(second, 'init', '--quiet', '--template=');
  const fields = { cwd: undefined, workspacePaths: [f.workspace, second] };
  assert.deepEqual(turn(f, 'agy', '用 agent-easy 审这个插件', fields), {});
  assert.deepEqual(turn(f, 'agy', '审 ' + notes, fields), {});
  assert.deepEqual(mapping(f, 'agy', session), { cwd: null, sessionId: session });
  const prompt = '审 "' + join(f.workspace, notes) + '"；审 "' + join(second, notes) + '"';
  assert.deepEqual(delivery(turn(f, 'agy', prompt, fields), 'agy'), expectedRules(f.current.directory));
  assert.deepEqual(edit(f, 'agy', join(second, notes), fields), allow('agy'));
  assert.match(denied(edit(f, 'agy', notes, fields), 'agy'), /工作区/);
  assert.equal(scopeCount(f), 2);
});

test('AGY relative names with no cwd sign only one physically located target across trusted roots', t => {
  const f = sandbox(t);
  const first = join(f.workspace, 'skills', '工程');
  const second = join(f.workspaces, 'second');
  const named = 'agent-easy/工具.md';
  skill(first, 'agent-easy', 'agent-easy');
  write(join(first, named), '# 工具说明\n');
  mkdirSync(second);
  git(second, 'init', '--quiet', '--template=');
  const fields = { cwd: undefined, workspacePaths: [second, first] };
  const result = turn(f, 'agy', '审 agent-easy/工具.md', fields);
  assert.deepEqual(delivery(result, 'agy'), expectedRules(f.current.directory));
  assert.equal(scopeCount(f), 1);
  assert.deepEqual(mapping(f, 'agy', session), { cwd: null, sessionId: session });
  assert.deepEqual(edit(f, 'agy', join(first, named), fields), allow('agy'));

  skill(second, 'agent-easy', 'agent-easy');
  write(join(second, named), '# 另一个工具说明\n');
  request(f, edit(f, 'agy', join(second, named), fields), 'agy');
  const fresh = { ...fields, conversationId: 'fixture-relative-r2' };
  assert.deepEqual(turn(f, 'agy', '审 agent-easy/工具.md', fresh), {});
  assert.deepEqual(turn(f, 'agy', '改 agent-easy/新规范.md', fresh), {});
  assert.match(denied(edit(f, 'agy', named, fresh), 'agy'), /工作区/);
  assert.equal(scopeCount(f), 1);
});

test('R3 AGY without a cwd prefers an existing file and falls back to a unique physical parent', t => {
  const f = sandbox(t);
  const first = join(f.workspace, 'skills', '工程');
  const second = join(f.workspaces, 'second');
  const path = 'agent-easy/新规范.md';
  skill(first, 'agent-easy', 'agent-easy');
  mkdirSync(second);
  git(second, 'init', '--quiet', '--template=');
  const fields = { cwd: undefined, workspacePaths: [second, first] };
  assert.equal(existsSync(join(first, path)), false);
  const prompt = '新增 ' + path;
  assert.deepEqual(delivery(turn(f, 'agy', prompt, fields), 'agy'), expectedRules(f.current.directory));
  assert.deepEqual(turn(f, 'agy', prompt, fields), {});
  assert.deepEqual(mapping(f, 'agy', session), { cwd: null, sessionId: session });
  assert.deepEqual(edit(f, 'agy', join(first, path), fields), allow('agy'));
  assert.equal(scopeCount(f), 1);

  skill(second, 'agent-easy', 'agent-easy');
  const fresh = { ...fields, conversationId: 'fixture-new-multi-root' };
  assert.deepEqual(turn(f, 'agy', prompt, fresh), {});
  assert.equal(scopeCount(f), 1);
  write(join(first, path), '# 现存规范\n');
  assert.deepEqual(delivery(turn(f, 'agy', '审 ' + path, fresh), 'agy'), expectedRules(f.current.directory));
  assert.deepEqual(edit(f, 'agy', join(first, path), fresh), allow('agy'));
  request(f, edit(f, 'agy', join(second, path), fresh), 'agy');
  assert.equal(scopeCount(f), 2);
});

test('relative paths use the actual cwd, one AGY workspace path or the old cwd cache', t => {
  const f = sandbox(t);
  const nested = join(f.workspace, 'nested');
  skill(nested);
  const inner = join(nested, skillPath);
  const doc = 'notes.md';
  const oldSession = 'fixture-nested-legacy';
  write(join(dirname(f.cache), 'agent-easy-turns.json'), JSON.stringify({
    [oldSession]: { lastWorkspace: inner, turnStartMs: 1 },
  }));
  const scenarios = [
    ['claude', { cwd: inner }, { cwd: undefined }],
    ['agy', { cwd: undefined, workspacePaths: [inner] }, { cwd: undefined, workspacePaths: [inner] }],
    ['agy', { cwd: undefined, conversationId: undefined, trajectoryId: oldSession },
      { cwd: undefined, conversationId: undefined, trajectoryId: oldSession }],
  ];
  for (const [host, early, late] of scenarios) {
    const id = host === 'agy' ? { conversationId: 'fixture-' + (early.workspacePaths ? 'listed' : 'legacy') } : {};
    const command = request(f, edit(f, host, doc, { ...id, ...early }), host);
    assert.deepEqual(JSON.parse(readFileSync(ticketFile(f, command))).roots, [f.workspace]);
    assert.deepEqual(delivery(turn(f, host, '审 ' + doc, { ...id, ...early }), host), expectedRules(f.current.directory));
    assert.deepEqual(edit(f, host, doc, { ...id, ...late }), allow(host));
  }
  assert.equal(mapping(f, 'claude', session).cwd, inner);
  assert.equal(scopeCount(f), 3);
});

test('with no cwd definite business files are exempt and unknown relative rule paths are blocked', t => {
  const f = sandbox(t);
  for (const host of ['claude', 'codex', 'agy']) {
    const fields = { cwd: undefined };
    assert.deepEqual(edit(f, host, 'src/order.js', fields), allow(host));
    assert.match(denied(edit(f, host, notes, fields), host), /工作区/);
    assert.match(denied(edit(f, host, 'unknown.md', fields), host), /工作区/);
  }
  assert.deepEqual(edit(f, 'codex', ['*** Update File: src/order.js', '*** Add File: src/new.mjs'], { cwd: undefined }), {});
  assert.match(denied(edit(f, 'codex', ['*** Update File: src/order.js', '*** Add File: ' + notes],
    { cwd: undefined }), 'codex'), /工作区/);
  assert.equal(scopeCount(f), 0);
});

test('Codex keeps parent, exact agent and exact turn provenance from crossing threads or hosts', t => {
  const f = sandbox(t);
  const second = join(f.workspaces, 'second');
  skill(second);
  git(second, 'init', '--quiet', '--template=');
  turn(f, 'codex', 'Hello', { turn_id: 'fixture-parent-turn' });
  turn(f, 'codex', 'Edit ' + notes, { agent_id: 'fixture-agent-a', turn_id: 'fixture-turn-a' });
  turn(f, 'codex', 'Hello', { cwd: second, agent_id: 'fixture-agent-b', turn_id: 'fixture-turn-b' });
  assert.equal(mapping(f, 'codex', session).cwd, null);
  assert.deepEqual(mapping(f, 'codex', 'fixture-turn-a'), {
    cwd: f.workspace, sessionId: session, agentId: 'fixture-agent-a', turnId: 'fixture-turn-a',
  });
  assert.equal(mapping(f, 'codex', 'fixture-agent-b').cwd, second);
  assert.equal(mapping(f, 'codex', 'fixture-parent-turn').cwd, f.workspace);
  assert.deepEqual(edit(f, 'codex', notes, { cwd: undefined, agent_id: 'fixture-agent-a', turn_id: 'fixture-turn-a' }), {});
  request(f, edit(f, 'codex', notes, { agent_id: 'fixture-agent-b', turn_id: 'fixture-turn-b' }), 'codex');
  request(f, edit(f, 'claude'), 'claude');
  assert.match(denied(edit(f, 'codex', notes, { cwd: undefined }), 'codex'), /工作区/);
  assert.equal(scopeCount(f), 1);
});

test('Codex first child cannot claim its parent source; anonymous parent turns with different roots stay ambiguous', t => {
  const f = sandbox(t);
  const second = join(f.workspaces, 'second');
  skill(second);
  git(second, 'init', '--quiet', '--template=');
  const child = { agent_id: 'fixture-first-child', turn_id: 'fixture-first-child-turn' };
  turn(f, 'codex', 'Hello', child);
  assert.equal(mapping(f, 'codex', session).cwd, null);
  assert.equal(mapping(f, 'codex', child.agent_id).cwd, f.workspace);
  assert.equal(mapping(f, 'codex', child.turn_id).cwd, f.workspace);
  turn(f, 'codex', 'Hello', { turn_id: 'fixture-identified-parent' });
  assert.equal(mapping(f, 'codex', session).cwd, null);
  assert.equal(mapping(f, 'codex', 'fixture-identified-parent').cwd, f.workspace);

  const session_id = 'fixture-moving-parent';
  turn(f, 'codex', 'Hello', { session_id, turn_id: 'fixture-root-one' });
  assert.equal(mapping(f, 'codex', session_id).cwd, f.workspace);
  turn(f, 'codex', 'Hello', { session_id, turn_id: 'fixture-root-two', cwd: second });
  assert.equal(mapping(f, 'codex', session_id).cwd, null);
  assert.equal(mapping(f, 'codex', 'fixture-root-one').cwd, f.workspace);
  assert.equal(mapping(f, 'codex', 'fixture-root-two').cwd, second);
  turn(f, 'codex', 'Hello', { session_id, turn_id: 'fixture-root-three' });
  assert.equal(mapping(f, 'codex', session_id).cwd, null);
});

test('Codex parent provenance omits round identity until a different root makes it ambiguous', t => {
  const f = sandbox(t);
  const second = join(f.workspaces, 'second');
  skill(second);
  git(second, 'init', '--quiet', '--template=');
  turn(f, 'codex', 'Hello', { cwd: undefined, turn_id: 'fixture-no-cwd' });
  assert.deepEqual(mapping(f, 'codex', 'fixture-no-cwd'), {
    cwd: null, sessionId: session, turnId: 'fixture-no-cwd',
  });
  for (const turn_id of ['fixture-one', 'fixture-two']) {
    turn(f, 'codex', 'Hello', { turn_id });
    assert.deepEqual(mapping(f, 'codex', session), { cwd: f.workspace, sessionId: session });
    assert.deepEqual(mapping(f, 'codex', turn_id), { cwd: f.workspace, sessionId: session, turnId: turn_id });
  }
  turn(f, 'codex', 'Hello', { cwd: second, turn_id: 'fixture-three' });
  assert.deepEqual(mapping(f, 'codex', session), { cwd: null, sessionId: session });
  assert.deepEqual(mapping(f, 'codex', 'fixture-three'), {
    cwd: second, sessionId: session, turnId: 'fixture-three',
  });
  turn(f, 'codex', 'Hello', { turn_id: 'fixture-four' });
  assert.deepEqual(mapping(f, 'codex', session), { cwd: null, sessionId: session });
});

test('a Junction aliases the physical skill, while sibling Git worktrees need separate receipts', t => {
  const f = sandbox(t);
  git(f.workspace, 'add', '--', 'skills');
  git(f.workspace, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '--quiet', '-m', 'Fixture');
  const sibling = join(f.workspaces, 'sibling');
  git(f.workspace, 'worktree', 'add', '--quiet', '--detach', sibling, 'HEAD');
  const mount = join(f.workspaces, 'document-export-mount');
  symlinkSync(join(sibling, skillPath), mount, windows ? 'junction' : 'dir');
  try {
    const old = sheet(f.workspace, 'main', [notes]);
    assert.deepEqual(delivery(turn(f, 'claude', '审 ' + notes), 'claude'), expectedRules(f.current.directory));
    const mountedNotes = join(mount, 'notes.md');
    const command = request(f, edit(f, 'claude', mountedNotes), 'claude');
    assert.deepEqual(JSON.parse(readFileSync(ticketFile(f, command))).roots, [sibling]);
    readOK(f, command);
    assert.deepEqual(edit(f, 'claude', mountedNotes), {});
    assert.deepEqual(edit(f, 'claude', join(sibling, notes)), {});
    assert.deepEqual(turn(f, 'claude', '审 ' + mountedNotes, { cwd: sibling }), {});
    assert.equal(scopeCount(f), 2);
    assert.ok(existsSync(old));
  } finally {
    unlinkSync(mount);
  }
});

test('a stand-alone mounted skill is resolved physically without Git or shorthand scanning', t => {
  const f = sandbox(t);
  const other = join(f.workspaces, 'standalone');
  skill(other, '.', target);
  skill(f.workspace, 'skills/duplicate', target);
  const mount = join(f.workspaces, '.agents', 'skills', target);
  const preload = join(f.temporary, 'no-outer-git.mjs');
  write(preload, 'import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";\n' +
    'const exists = fs.existsSync; const outerGit = ' + JSON.stringify(join(resolve('.'), '.git')) + ';\n' +
    'fs.existsSync = path => path !== outerGit && exists(path); syncBuiltinESMExports();\n');
  mkdirSync(dirname(mount), { recursive: true });
  symlinkSync(other, mount, windows ? 'junction' : 'dir');
  try {
    sheet(f.workspace, 'ambiguous', [target + '/notes.md']);
    request(f, edit(f, 'claude', join(mount, 'notes.md'), {}, undefined, { preload }), 'claude');
    assert.deepEqual(delivery(turn(f, 'claude', '审 "' + join(mount, 'notes.md') + '"', {}, { preload }), 'claude'),
    expectedRules(f.current.directory));
    assert.deepEqual(edit(f, 'claude', join(other, 'notes.md'), {}, undefined, { preload }), {});
    request(f, edit(f, 'claude'), 'claude');
    assert.equal(scopeCount(f), 1);
  } finally {
    unlinkSync(mount);
  }
});

test('historical linked sheets, metadata, aliases and archive layouts never issue receipts or change on write', t => {
  const f = sandbox(t);
  const root = join(f.home, 'feedback');
  const other = join(f.home, 'alternate-feedback');
  const archived = join(root, '.done', '文档导出');
  const body = 'The heading is missing in the export.\n';
  const first = join(archived, firstId + '.md');
  const second = join(archived, secondId + '.md');
  const receipt = join(archived, firstId + '.receipt.json');
  write(first, body);
  write(receipt, '{"proof":"wontfix: superseded"}\n');
  write(join(root, 'targets.json'), JSON.stringify({ 文档导出: { aliases: ['export-preview'] } }));
  write(join(f.current.runtime, 'private-target-aliases.json'), JSON.stringify({ 文档导出: ['export-legacy'] }));
  const linkedArchive = join(other, '.done', '文档导出');
  mkdirSync(dirname(linkedArchive), { recursive: true });
  symlinkSync(archived, linkedArchive, windows ? 'junction' : 'dir');
  try {
    const files = [
      sheet(f.workspace, 'matching', [notes], ['关联反馈：文档导出/' + firstId + '，文档导出/' + secondId]),
      sheet(f.workspace, 'owner', [], ['归属会话：\x60' + notes + '\x60']),
      sheet(f.workspace, 'alias', ['notes.md'], ['关联反馈：EXPORT-PREVIEW/' + firstId]),
      sheet(f.workspace, 'alias-installed', [notes], ['关联反馈：export-legacy/' + firstId]),
      sheet(f.workspace, 'bad-tail', [notes], ['关联反馈：文档导出/a1b2']),
      sheet(f.workspace, 'duplicate-field', [notes], ['关联反馈：文档导出/' + firstId, '关联反馈：文档导出/' + secondId]),
      ...['guide.', 'NUL', 'LPT¹.txt', '.guide', 'guide..preview'].map((name, i) =>
        sheet(f.workspace, 'reserved-' + i, [notes], ['关联反馈：' + name + '/' + firstId])),
    ];
    const before = [...files, first, receipt].map(path => readFileSync(path));
    for (const host of ['claude', 'agy', 'codex']) {
      request(f, edit(f, host, notes, {}, undefined, { extraEnv: { AGENT_FEEDBACK_DIR: other } }), host);
    }
    assert.equal(scopeCount(f), 0);
    write(second, 'The preview omits the final page.\n');
    write(join(root, 'targets.json'), '{malformed');
    const command = request(f, edit(f, 'claude'), 'claude');
    readOK(f, command);
    assert.deepEqual(edit(f, 'claude'), {});
    assert.deepEqual([...files, first, receipt].map(path => readFileSync(path)), before);
    assert.deepEqual(readdirSync(archived).sort(), [firstId + '.md', firstId + '.receipt.json', secondId + '.md']);
    assert.equal(readFileSync(join(root, 'targets.json'), 'utf8'), '{malformed');
  } finally {
    unlinkSync(linkedArchive);
  }
});

test('late ticket validates expiration, runtime version, shell host and shell identity', t => {
  const f = sandbox(t);
  const command = request(f, edit(f, 'codex'), 'codex');
  const other = f.install('version-def012');
  const otherCommand = command.replace(f.current.command, other.command);
  const fail = (value, options) => {
    const result = f.read(value, options);
    assert.equal(result.status, 1, result.stderr.toString());
    assert.equal(result.stdout.length, 0);
    assert.match(result.stderr.toString(), /重试原写入/);
    assert.equal(scopeCount(f), 0);
  };
  fail(otherCommand);
  fail(command, { extraEnv: { CODEX_THREAD_ID: 'foreign-session' } });
  fail(command, { extraEnv: { CLAUDE_CODE_SESSION_ID: session } });
  const path = ticketFile(f, command);
  const ticket = JSON.parse(readFileSync(path));
  write(path, JSON.stringify({ ...ticket, expiresAt: Date.now() - 1 }));
  fail(command);
  write(path, JSON.stringify(ticket));
  const norm = join(f.current.directory, '通用规范.md');
  write(norm, Buffer.concat([readFileSync(norm), Buffer.from('\n# Updated\n')]));
  fail(command);
  const next = request(f, edit(f, 'codex'), 'codex');
  readOK(f, next, { extraEnv: { CODEX_THREAD_ID: session } });
  assert.deepEqual(edit(f, 'codex'), {});
});

test('Codex child tickets reject conflicting explicit shell identities', t => {
  const f = sandbox(t);
  const child = { agent_id: 'fixture-thread-child' };
  const command = request(f, edit(f, 'codex', notes, child), 'codex');
  const path = ticketFile(f, command);
  const before = readFileSync(path);
  for (const extraEnv of [
    { CODEX_THREAD_ID: session }, { CODEX_THREAD_ID: 'fixture-thread-sibling' }, { CLAUDE_CODE_SESSION_ID: session },
  ]) {
    const result = f.read(command, { extraEnv });
    assert.equal(result.status, 1, JSON.stringify(extraEnv));
    assert.equal(result.stdout.length, 0);
    assert.match(result.stderr.toString(), /重试原写入/);
    assert.deepEqual(readFileSync(path), before);
    assert.equal(scopeCount(f), 0);
  }
  readOK(f, command, { extraEnv: { CODEX_THREAD_ID: child.agent_id } });
  assert.deepEqual(edit(f, 'codex', notes, child), {});
  request(f, edit(f, 'codex'), 'codex');
});

test('Codex child ticket without a shell identity signs only its original child scope', t => {
  const f = sandbox(t);
  const child = { agent_id: 'fixture-thread-child' };
  const command = request(f, edit(f, 'codex', notes, child), 'codex');
  readOK(f, command);
  assert.equal(JSON.parse(readFileSync(ticketFile(f, command))).consumed, true);
  assert.equal(scopeCount(f), 1);
  assert.deepEqual(edit(f, 'codex', notes, child), {});
  request(f, edit(f, 'codex'), 'codex');
  request(f, edit(f, 'codex', notes, { agent_id: 'fixture-thread-sibling' }), 'codex');
  assert.equal(scopeCount(f), 1);
});

test('the original read command rejects an old ticket after active version changes with both runtimes present', t => {
  const f = sandbox(t);
  const other = f.install('version-def012');
  const fixedBytes = readFileSync(runnerFile);
  write(f.fixedRunner, fixedBytes);
  const oldRunner = readFileSync(f.current.runner);
  const fixedSettings = JSON.stringify({ home: f.home, directory: join(f.home, 'feedback'), readCommand: f.fixedCommand });
  for (const runtime of [f.current, other]) write(join(runtime.runtime, 'install-feedback.json'), fixedSettings);
  write(f.active, JSON.stringify({ installed: true, version: f.version }));
  const reason = denied(edit(f, 'codex'), 'codex');
  const command = reason.split('\n')[1];
  assert.ok(command.startsWith(f.fixedCommand + ' ' + readRulesFlag + ' '));
  const oldPath = ticketFile(f, command);
  const oldTicket = readFileSync(oldPath);
  assert.ok(existsSync(f.current.runner) && existsSync(other.runner));
  write(f.active, JSON.stringify({ installed: true, version: 'version-def012' }));
  for (const oldCommand of [command, command.replace(f.fixedCommand, f.current.command)]) {
    const old = f.read(oldCommand);
    assert.equal(old.status, 1, old.stderr.toString());
    assert.equal(old.stdout.length, 0);
    assert.match(old.stderr.toString(), /重试原写入/);
  }
  assert.deepEqual(readFileSync(oldPath), oldTicket);
  assert.deepEqual(readFileSync(f.fixedRunner), fixedBytes);
  assert.deepEqual(readFileSync(f.current.runner), oldRunner);
  assert.equal(scopeCount(f), 0);
  const newNorm = join(other.directory, '通用规范.md');
  write(newNorm, Buffer.concat([readFileSync(newNorm), Buffer.from('\n# Candidate update\n')]));
  const newResult = spawnSync(process.execPath, [other.runner, guardEventFlag, 'pre-tool', guardHostFlag, 'codex'], {
    cwd: f.workspace, env: f.env, timeout, windowsHide: true, input: JSON.stringify({
      session_id: session, cwd: f.workspace, tool_name: 'apply_patch',
      tool_input: { command: '*** Begin Patch\n*** Update File: ' + notes + '\n*** End Patch' },
    }),
  });
  assert.equal(newResult.status, 0, newResult.stderr.toString());
  const next = denied(JSON.parse(newResult.stdout), 'codex').split('\n')[1];
  assert.ok(next.startsWith(f.fixedCommand + ' ' + readRulesFlag + ' '));
  assert.notEqual(next, command);
  const read = f.read(next);
  assert.equal(read.status, 0, read.stderr.toString());
  assert.deepEqual(read.stdout, expectedRules(other.directory));
  assert.equal(scopeCount(f), 1);
});

test('installed read command and runtime are independent of input and environment overrides', t => {
  const f = sandbox(t);
  const other = f.install('version-ff0012');
  const result = edit(f, 'claude', notes, { readCommand: other.command, host: 'agy', runtime: other.runtime }, undefined, {
    extraEnv: { AGENT_EASY_READ_COMMAND: other.command, AGENT_EASY_RUNTIME: other.runtime },
  });
  const command = request(f, result, 'claude');
  const file = ticketFile(f, command);
  assert.equal(JSON.parse(readFileSync(file)).runtime, windows ? posix(f.current.runtime).toLowerCase() : f.current.runtime);
  readOK(f, command);
});

function outputFault(f, mode) {
  const path = join(f.temporary, 'fault-' + mode + '.mjs');
  const behavior = {
    short: '',
    zero: 'if (calls === 2) return 0;',
    pipe: 'if (calls === 2) throw Object.assign(new Error("Pipe closed"), { code: "EPIPE" });',
    kill: 'if (calls === 2) process.kill(process.pid, "SIGKILL");',
  };
  write(path, 'import fs from "node:fs";\nimport { syncBuiltinESMExports } from "node:module";\n' +
    'const original = fs.writeSync; let calls = 0;\n' +
    'fs.writeSync = (fd, bytes, offset, length) => {\n' +
    ' if (fd !== 1 || !Buffer.isBuffer(bytes)) return original(fd, bytes, offset, length);\n' +
    ' calls++;\n' + behavior[mode] + '\n' +
    ' return original(fd, bytes, offset, Math.min(length, 101));\n};\nsyncBuiltinESMExports();\n');
  return path;
}

test('stdout continues short writes, and zero, EPIPE or interruption never signs an early delivery', t => {
  const f = sandbox(t);
  const payload = { session_id: session, cwd: f.workspace, prompt: '审 ' + notes };
  for (const mode of ['zero', 'pipe', 'kill']) {
    const result = f.invoke('codex', 'turn', payload, { preload: outputFault(f, mode) });
    assert.ok(result.status !== 0 || result.signal);
    assert.equal(Buffer.byteLength(result.stdout), 101);
    assert.equal(scopeCount(f), 0);
  }
  const result = f.invoke('codex', 'turn', payload, { preload: outputFault(f, 'short') });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(delivery(JSON.parse(result.stdout), 'codex'), expectedRules(f.current.directory));
  assert.equal(scopeCount(f), 1);
});

test('stdout failure preserves a late ticket and short-write replay receives every covered scope', t => {
  const f = sandbox(t);
  const host = 'agy';
  const second = join(f.workspaces, 'second');
  skill(second);
  git(second, 'init', '--quiet', '--template=');
  const payload = { Path: join(f.workspace, notes), TargetFile: join(second, notes) };
  const command = request(f, edit(f, host, payload), host);
  const path = ticketFile(f, command);
  const before = readFileSync(path);
  for (const mode of ['zero', 'pipe', 'kill']) {
    const result = f.read(command, { preload: outputFault(f, mode) });
    assert.ok(result.status !== 0 || result.signal);
    assert.equal(result.stdout.length, 101);
    assert.equal(scopeCount(f), 0);
    assert.deepEqual(readFileSync(path), before);
  }
  readOK(f, command, { preload: outputFault(f, 'short') });
  assert.equal(scopeCount(f), 2);
  assert.deepEqual(edit(f, host, payload), allow(host));
});

function invokeParallel(f, payload) {
  const call = f.launch('codex', 'turn', payload);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, call.args, {
      ...call.options, timeout, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out = [];
    const err = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.stdin.on('error', reject);
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) resolve(JSON.parse(Buffer.concat(out).toString()));
      else reject(new Error('守卫退出 ' + (signal ?? code) + ' ' + Buffer.concat(err).toString()));
    });
    child.stdin.end(call.input);
  });
}

test('same-key parallel early hooks deliver once', async t => {
  const f = sandbox(t);
  const payload = { session_id: session, cwd: f.workspace, prompt: '审 ' + notes };
  const outputs = await Promise.all(Array.from({ length: 8 }, () => invokeParallel(f, payload)));
  const sent = outputs.filter(output => output.hookSpecificOutput);
  assert.equal(sent.length, 1);
  assert.deepEqual(delivery(sent[0], 'codex'), expectedRules(f.current.directory));
  assert.ok(outputs.filter(output => !output.hookSpecificOutput).every(output => Object.keys(output).length === 0));
  assert.equal(scopeCount(f), 1);
});

test('AGY fixed dispatcher follows the checked pointer for bare and cached versioned commands', t => {
  const f = sandbox(t);
  const legacy = f.install('version-b0');
  write(join(legacy.runtime, 'install-feedback.json'), JSON.stringify({ home: f.home }));
  write(join(legacy.directory, 'scripts', 'guard.mjs'), 'console.log(JSON.stringify({ fixtureVersion: "previous" }));\n');
  const flags = ['--antigravity', '--version', 'version-b0'];
  assert.deepEqual(delivery(turn(f, 'agy', '审 ' + notes, {}, { flags }), 'agy'), expectedRules(f.current.directory));
  assert.deepEqual(turn(f, 'agy', '审 ' + notes), {});
  write(f.pointer, JSON.stringify({ version: 'version-b0' }));
  for (const cached of [[], ['--antigravity'], ['--antigravity', '--version', f.version]]) {
    assert.deepEqual(turn(f, 'agy', '审 ' + notes, {}, { flags: cached }), { fixtureVersion: 'previous' });
  }
  assert.equal(existsSync(f.current.directory), true);
  assert.equal(existsSync(legacy.directory), true);
  for (const pointer of ['{damaged', '{"version":"../escape"}', '{"version":"version-dead"}']) {
    write(f.pointer, pointer);
    assert.match(denied(edit(f, 'agy', notes, {}, undefined, { flags }), 'agy'), /不可用/);
    assert.deepEqual(turn(f, 'agy', '审 ' + notes, {}, { flags }), {});
  }
});
