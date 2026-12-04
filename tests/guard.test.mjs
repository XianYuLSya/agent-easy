import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { skillRoot } from '../src/layout.mjs';

const guardFile = join(skillRoot, 'scripts', 'guard.mjs');
const ruleName = 'SKILL.md';
const source = readFileSync(join(skillRoot, ruleName), 'utf8');
const headerEnd = /\n---[ \t]*\r?\n/.exec(source);
const rules = source.slice(headerEnd.index + headerEnd[0].length);
const runnerFile = new URL('../hooks/guard-runner.mjs', import.meta.url);
const windows = process.platform === 'win32';
const timeout = 5_000;
const name = 'document-export';
const skillPath = 'skills/' + name;
const notes = skillPath + '/notes.md';
const allowAgy = '{"decision":"allow"}\n';
const allowOther = '{}\n';

function write(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function sandboxDirectory(t, base) {
  mkdirSync(base, { recursive: true });
  const parent = realpathSync(base);
  const path = mkdtempSync(join(parent, 'guard-'));
  t.after(() => {
    assert.equal(dirname(realpathSync(path)), parent);
    rmSync(path, { recursive: true });
  });
  return path;
}

function sandbox(t) {
  const work = resolve('.work');
  const temporary = sandboxDirectory(t, join(work, 'tmp', 'agent-easy'));
  // Managed targets must be outside the guard's exempt temp path.
  const workspaces = sandboxDirectory(t, work);
  const workspace = join(workspaces, 'main');
  mkdirSync(join(workspace, '.git'), { recursive: true });
  write(join(workspace, skillPath, 'SKILL.md'), '---\nname: ' + name + '\n---\n');
  write(join(workspace, notes), '# Notes\n');
  const home = join(temporary, 'home');
  const agy = join(home, '.gemini', 'config', 'plugins', 'agent-easy-guard');
  const nativeRunner = join(home, 'hooks', 'guard-runner.mjs');
  const agyRunner = join(agy, 'hooks', 'guard-runner.mjs');
  const launch = 'await import(' + JSON.stringify(pathToFileURL(guardFile).href) + ');\n';
  write(nativeRunner, launch);
  write(agyRunner, launch);
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.AGENT_FEEDBACK_DIR;
  const cache = join(home, '.agents', '.cache');
  const transcriptPath = join(home, 'transcript.jsonl');
  const options = { env, encoding: 'utf8', timeout, windowsHide: true };

  function invocation(event, payload, { agyHost = false, runner, verbatim = false } = {}) {
    return {
      args: [runner ?? (agyHost ? agyRunner : nativeRunner), '--event', event],
      input: typeof payload === 'string' ? payload : JSON.stringify(payload),
      options: { ...options, cwd: agyHost ? agy : workspace, windowsVerbatimArguments: verbatim },
    };
  }

  function invoke(event, payload, settings) {
    const call = invocation(event, payload, settings);
    const result = spawnSync(process.execPath, call.args, { ...call.options, input: call.input });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    return result.stdout;
  }

  function invokeAsync(event, payload, settings = {}) {
    const call = invocation(event, payload, settings);
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, call.args, call.options, (error, stdout, stderr) => {
        if (error) reject(error);
        else if (stderr) reject(new Error(stderr));
        else resolve(stdout);
      });
      child.stdin.on('error', reject);
      if (settings.leaveInputOpen) child.stdin.write(call.input);
      else child.stdin.end(call.input);
    });
  }

  function read(command) {
    const [exe, ...args] = command.split(' ');
    const result = spawnSync(exe, args, { ...options, cwd: workspace });
    assert.ifError(result.error);
    return result;
  }

  function userInput(content, step = 1, source = 'USER_EXPLICIT') {
    appendFileSync(transcriptPath, JSON.stringify({
      type: 'USER_INPUT', source, content, step_index: step,
      created_at: new Date(1_700_000_000_000 + step * 1_000).toISOString(),
    }) + '\n');
  }

  function turn(fields = {}) {
    return {
      hookEventName: 'PreInvocation', trajectoryId: 'fixture-session', invocationNum: 0,
      workspace, transcriptPath, ...fields,
    };
  }

  return { workspace, workspaces, home, cache, transcriptPath, nativeRunner, agyRunner, invocation, invoke, invokeAsync, read, userInput, turn };
}

function native(f, tool_name = 'Edit', tool_input = { file_path: notes }, fields = {}) {
  return { hook_event_name: 'PreToolUse', session_id: 'fixture-session', cwd: f.workspace, tool_name, tool_input, ...fields };
}

function agy(path = notes, fields = {}) {
  return {
    hookEventName: 'PreToolUse', trajectoryId: 'fixture-session',
    toolCall: { name: 'replace_file_content', args: { TargetFile: path } }, ...fields,
  };
}

function patch(f, lines, fields) {
  return native(f, 'apply_patch', { command: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') }, fields);
}

function denied(stdout, antigravity = false) {
  const result = JSON.parse(stdout);
  if (antigravity) {
    assert.equal(result.decision, 'deny');
    return result.reason;
  }
  const output = result.hookSpecificOutput;
  assert.equal(output?.hookEventName, 'PreToolUse', stdout);
  assert.equal(output.permissionDecision, 'deny');
  return output.permissionDecisionReason;
}

function request(stdout, runner, antigravity = false) {
  const reason = denied(stdout, antigravity);
  const command = reason.slice(reason.indexOf(process.execPath));
  assert.deepEqual(command.split(' ').slice(0, 3), [process.execPath, runner, '--read-rules'], reason);
  assert.match(command, / --read-rules [a-f0-9]{64}$/);
  return command;
}

function assertRead(f, command, expected = rules) {
  const result = f.read(command);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, expected);
}

function assertRejected(f, command) {
  const result = f.read(command);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /无法登记规则读取/);
}

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=.git/hooks', '-c', 'core.fsmonitor=false', ...args], {
    cwd, encoding: 'utf8', timeout, windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

test('the three hosts recover through their runner and isolate sessions', t => {
  const f = sandbox(t);
  const legacySheet = join(f.workspace, '.work', 'changes', 'legacy.md');
  const legacyContents = '## 改前\n## 改后\n## 改动原因\n## 痛点、阻塞\n## 期望结果\n- ' + notes;
  write(legacySheet, legacyContents);
  const calls = [
    [native(f), {}, f.nativeRunner, allowOther],
    [patch(f, ['*** Update File: ' + notes], { session_id: 'codex-fixture-session' }), {}, f.nativeRunner, allowOther],
    [agy(notes, { workspace: f.workspace }), { agyHost: true }, f.agyRunner, allowAgy],
  ];
  for (const [payload, options, runner, allow] of calls) {
    const edit = () => f.invoke('pre-tool', payload, options);
    const command = request(edit(), runner, options.agyHost);
    assert.notEqual(request(edit(), runner, options.agyHost), command);
    assertRead(f, command);
    assert.equal(edit(), allow);
  }
  assert.equal(readFileSync(legacySheet, 'utf8'), legacyContents);
});

test('ordinary writes, reads and shell tools leave guard state empty', t => {
  const f = sandbox(t);
  for (const file_path of ['roles.md', 'README.md', 'package.json', 'settings.json', skillPath + '/scripts/guide.md',
    skillPath + '/example.js', '.work/changes/SKILL.md', 'clean/SKILL.md']) {
    assert.equal(f.invoke('pre-tool', native(f, 'Write', { file_path }, { session_id: undefined })), allowOther, file_path);
  }
  assert.equal(f.invoke('pre-tool', native(f, 'Bash', { command: 'node --version' })), allowOther);
  assert.equal(f.invoke('pre-tool', native(f, 'Read', { file_path: notes })), allowOther);
  assert.equal(f.invoke('pre-tool', '{bad input'), allowOther);
  assert.equal(existsSync(f.cache), false);
});

test('Antigravity early delivery uses the latest explicit user content and the nested injection shape', t => {
  const f = sandbox(t);
  const turn = fields => f.invoke('turn', f.turn(fields), { agyHost: true });
  f.userInput('Update ' + notes);
  f.userInput('<USER_REQUEST>Check the build</USER_REQUEST><ADDITIONAL_METADATA>Update ' + notes + '</ADDITIONAL_METADATA>', 2);
  f.userInput('Update ' + notes, 3, 'SYSTEM');
  assert.equal(turn({ lastUserInput: 'Update ' + notes, metadata: { scope: notes } }), allowOther);
  assert.match(denied(f.invoke('pre-tool', agy(), { agyHost: true }), true), /--read-rules/);
  f.userInput('<USER_REQUEST>\nUpdate ' + notes + '\n</USER_REQUEST>', 4);
  appendFileSync(f.transcriptPath, '{"type":"USER_INPUT","source":"USER_EXPLICIT",');
  assert.deepEqual(JSON.parse(turn()), { injectSteps: [{ systemMessage: { systemMessage: rules } }] });
  assert.equal(turn({ invocationNum: 1 }), allowOther);
  assert.equal(f.invoke('pre-tool', agy(), { agyHost: true }), allowAgy);
});

test('early delivery recognizes the skill name and resolved managed scopes', t => {
  const f = sandbox(t);
  const skills = join(f.workspace, 'skills');
  const managed = 'skills/工程/agent-easy/工具.md';
  const report = 'reports/agent-easy/summary.txt';
  write(join(f.workspace, dirname(managed), 'SKILL.md'), '# Skill\n');
  write(join(f.workspace, managed), '# Tools\n');
  write(join(f.workspace, report), '# Report\n');
  write(join(f.workspace, 'ordinary', 'plugins', 'agent-easy'), '# Not a directory\n');
  mkdirSync(join(f.workspace, 'plugins', 'agent-easy'), { recursive: true });
  const cases = [
    ['维护 roles.md', false],
    ['更新配置 package.json', false],
    ['Inspect https://example.invalid/SKILL.md', false],
    ['Inspect https://example.invalid/plugins/agent-easy/', false],
    ['@https://example.invalid/SKILL.md', false],
    ['修改https://example.invalid/SKILL.md', false],
    ['修改' + report, false],
    ['@' + report, false],
    ['介绍一下 ' + name, false],
    ['介绍 agent-easy-extra', false],
    ['请使用agent-easy', true],
    ['Review plugins/agent-easy/', true],
    ['Review absent/plugins/agent-easy/', false],
    ['Review ordinary/plugins/agent-easy', false],
    ['Review (plugins\\agent-easy\\)', true],
    ['Review `' + name + '`', true, skills],
    ['Review ' + name, false, skills],
    ['Review `missing-skill`', false, skills],
    ['Edit the skill at ' + skillPath, true],
    ['@' + managed, true],
    ['修改' + managed, true],
    ['请查看@' + managed, true],
    ['工作范围 ' + notes + '#L1-L2', true],
    ['Update notes.md', false],
  ];
  for (const [index, [prompt, expected, workspace = f.workspace]] of cases.entries()) {
    f.userInput(prompt, index + 1);
    const result = f.invoke('turn', f.turn({ trajectoryId: 'turn-' + index, workspace }), { agyHost: true });
    assert.equal(Boolean(JSON.parse(result).injectSteps), expected, prompt);
  }
});

test('Codex and Claude Code receive UserPromptSubmit additionalContext before writing', t => {
  const f = sandbox(t);
  const report = 'reports/agent-easy/summary.txt';
  write(join(f.workspace, report), 'Ordinary report.\n');
  const calls = [
    native(f, 'Edit', { file_path: notes }, { session_id: 'claude-session' }),
    patch(f, ['*** Update File: ' + notes], { session_id: 'codex-session' }),
  ];
  for (const [index, { session_id }] of calls.entries()) {
    const turn = { hook_event_name: 'UserPromptSubmit', cwd: f.workspace, session_id };
    assert.equal(f.invoke('turn', { ...turn, prompt: '维护 roles.md' }), allowOther);
    for (const path of [report, report.replaceAll('/', '\\')]) {
      assert.equal(f.invoke('turn', { ...turn, prompt: 'Update ' + path }), allowOther, path);
    }
    const named = { ...turn, prompt: ['Use (agent-easy)', 'Use "agent-easy"'][index] };
    assert.deepEqual(JSON.parse(f.invoke('turn', named)), {
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: rules },
    });
    assert.equal(f.invoke('turn', named), allowOther);
  }
  for (const payload of calls) assert.equal(f.invoke('pre-tool', payload), allowOther);
});

test('all three hosts deliver early for new managed paths with adjoining Chinese verbs', t => {
  const f = sandbox(t);
  const managed = 'skills/工程/agent-easy/review-unwritten-fixture.md';
  const ordinary = 'reports/agent-easy/review-unwritten-fixture.md';
  const shadow = 'skills/工程/agent-easy/literal-priority.md';
  const skills = join(f.workspace, 'skills');
  const managedFromSkills = '工程/agent-easy/review-unwritten-fixture.md';
  const ordinaryFromSkills = '工程/review-unwritten-report.md';
  write(join(f.workspace, dirname(managed), 'SKILL.md'), '# Skill\n');
  mkdirSync(join(f.workspace, dirname(ordinary)), { recursive: true });
  write(join(f.workspace, shadow), '# Managed file\n');
  write(join(f.workspace, '新增' + shadow), '# Ordinary literal path\n');
  write(join(f.workspace, '请审查@' + shadow), '# Ordinary literal reference\n');
  const cases = [
    ['新增' + managed, true],
    ['请审查' + managed, true],
    ['请创建@' + managed, true],
    ['新增 ' + managed, true],
    ['@' + managed, true],
    ['新增SKILL.md', true],
    ['新增 SKILL.md', true],
    ['@SKILL.md', true],
    ['新增AGENTS.md', true],
    ['新增 AGENTS.md', true],
    ['@AGENTS.md', true],
    ['新增review-unwritten-report.md', false],
    ['新增' + ordinary, false],
    ['请创建@' + ordinary, false],
    ['新增 ' + ordinary, false],
    ['@' + ordinary, false],
    ['新增https://example.invalid/' + managed, false],
    ['请创建@https://example.invalid/' + managed, false],
    ['新增' + shadow, false],
    ['请审查@' + shadow, false],
    ['@' + managedFromSkills, true, skills],
    [managedFromSkills, true, skills],
    ['./' + managedFromSkills, true, skills],
    ['审查' + managedFromSkills, true, skills],
    ['写入' + managedFromSkills, true, skills],
    ['写入 ' + managedFromSkills, true, skills],
    ['写入@' + managedFromSkills, true, skills],
    ['查看' + managedFromSkills, true, skills],
    ['请查看@' + managedFromSkills, true, skills],
    ['@' + ordinaryFromSkills, false, skills],
    [ordinaryFromSkills, false, skills],
    ['./' + ordinaryFromSkills, false, skills],
    ['查看' + ordinaryFromSkills, false, skills],
    ['写入' + ordinaryFromSkills, false, skills],
    ['查看https://example.invalid/' + managedFromSkills, false, skills],
    ['@https://example.invalid/' + managedFromSkills, false, skills],
  ];
  for (const host of ['codex', 'claude', 'agy']) {
    const agyHost = host === 'agy';
    const delivered = agyHost ? { injectSteps: [{ systemMessage: { systemMessage: rules } }] }
      : { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: rules } };
    for (const [index, [prompt, managedPath, cwd = f.workspace]] of cases.entries()) {
      const session = host + '-new-path-' + index;
      if (agyHost) f.userInput(prompt, index + 1);
      const payload = agyHost ? f.turn({ trajectoryId: session, workspace: cwd })
        : { hook_event_name: 'UserPromptSubmit', cwd, session_id: session, prompt };
      const result = JSON.parse(f.invoke('turn', payload, { agyHost }));
      assert.deepEqual(result, managedPath ? delivered : {}, host + ' ' + prompt);
    }
  }
  assert.equal(existsSync(join(f.workspace, managed)), false);
  assert.equal(existsSync(join(f.workspace, 'SKILL.md')), false);
  assert.equal(existsSync(join(f.workspace, 'AGENTS.md')), false);
  assert.equal(existsSync(join(f.workspace, ordinary)), false);
  assert.equal(existsSync(join(skills, ordinaryFromSkills)), false);
});

test('Antigravity reads a 150 KB payload and uses the cached physical workspace', t => {
  const f = sandbox(t);
  for (const verbatim of windows ? [false, true] : [false]) {
    const payload = '{"toolCall":{"name":"view_file","args":{"padding":"' + 'x'.repeat(150_000) + '"}}}';
    assert.equal(Buffer.byteLength(payload), 150_055);
    assert.equal(f.invoke('pre-tool', payload, { agyHost: true, verbatim }), allowAgy);
  }
  assert.equal(f.invoke('pre-tool', '{bad input', { agyHost: true }), allowAgy);
  const id = 'previous';
  const digest = createHash('sha256').update(id).digest('hex').slice(0, 32);
  write(join(f.cache, 'agent-easy-turns.json'), JSON.stringify({ [id]: { lastWorkspace: f.workspace, turnStartMs: 1 } }));
  write(join(f.cache, 'agent-easy', 'sessions', digest + '.jsonl'), '{bad tail');
  const edit = () => f.invoke('pre-tool', agy(notes, { trajectoryId: id }), { agyHost: true });
  assertRead(f, request(edit(), f.agyRunner, true));
  assert.equal(edit(), allowAgy);
});

test('managed writes without an ID or with timed out input deny while shell remains available', async t => {
  const f = sandbox(t);
  for (const session_id of [undefined, '', 'default', ' ']) {
    const output = f.invoke('pre-tool', native(f, 'Edit', { file_path: notes }, { session_id }));
    assert.doesNotMatch(denied(output), /--read-rules/);
  }
  assert.doesNotMatch(denied(f.invoke('pre-tool', agy(join(f.workspace, notes), { trajectoryId: undefined }),
    { agyHost: true }), true), /--read-rules/);
  assert.equal(existsSync(f.cache), false);
  const pendingPatch = JSON.stringify(native(f, 'apply_patch', {})).slice(0, -2) + '"command":';
  const [timedWrite, timedShell, timedPatch] = await Promise.all([
    f.invokeAsync('pre-tool', native(f), { leaveInputOpen: true }),
    f.invokeAsync('pre-tool', native(f, 'Bash', { command: 'node --version' }), { leaveInputOpen: true }),
    f.invokeAsync('pre-tool', pendingPatch, { leaveInputOpen: true }),
  ]);
  assertRead(f, request(timedWrite, f.nativeRunner));
  assert.equal(timedShell, allowOther);
  const retry = /输入未接收完整，请重新发起写入/;
  assert.match(denied(timedPatch), retry);
  assert.match(denied(f.invoke('pre-tool', pendingPatch)), retry);
  const incompleteAgy = JSON.stringify(agy()).split('"args"')[0] + '"args":';
  assert.match(denied(f.invoke('pre-tool', incompleteAgy, { agyHost: true }), true), retry);
  assert.equal(f.invoke('pre-tool', JSON.stringify(native(f, 'Read')).split('"tool_input"')[0]), allowOther);
  const batch = path => patch(f, ['*** Update File: ' + path, '*** Update File: unfinished']);
  const truncatedBatch = path => JSON.stringify(batch(path)).split('unfinished')[0] + 'un';
  assert.match(denied(f.invoke('pre-tool', truncatedBatch('README.md'))), retry);
  request(f.invoke('pre-tool', truncatedBatch(notes)), f.nativeRunner);
  const incomplete = JSON.stringify(native(f, 'Edit', { file_path: notes, new_string: 'unfinished' }));
  request(f.invoke('pre-tool', incomplete.slice(0, incomplete.indexOf('unfinished') + 3)), f.nativeRunner);
  assert.equal(f.invoke('pre-tool', native(f)), allowOther);
});

test('a failed stdout write releases the early claim without recording a read', async t => {
  const f = sandbox(t);
  const readOnlyOutput = join(f.home, 'read-only-output.txt');
  write(readOnlyOutput, '');
  for (const mode of ['read-only-file', 'broken-pipe']) {
    const session_id = 'failed-' + mode;
    const turn = { hook_event_name: 'UserPromptSubmit', cwd: f.workspace, session_id, prompt: 'Use agent-easy' };
    const { args, input, options } = f.invocation('turn', turn);
    if (mode === 'read-only-file') {
      const fd = openSync(readOnlyOutput, 'r');
      try {
        const result = spawnSync(process.execPath, args, { ...options, input, stdio: ['pipe', fd, 'pipe'] });
        assert.ifError(result.error);
        assert.equal(result.status, 1, result.stderr);
        assert.equal(readFileSync(readOnlyOutput, 'utf8'), '');
      } finally {
        closeSync(fd);
      }
    } else {
      const child = spawn(process.execPath, args, options);
      child.stdout.destroy();
      child.stdin.end(input);
      assert.deepEqual(await once(child, 'close'), [1, null]);
    }
    const edit = () => f.invoke('pre-tool', native(f, 'Edit', { file_path: notes }, { session_id }));
    request(edit(), f.nativeRunner);
    assert.deepEqual(JSON.parse(f.invoke('turn', turn)), {
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: rules },
    });
    assert.equal(edit(), allowOther);
  }
});

test('parallel cold writes both deny and parallel Antigravity turns inject once', async t => {
  const f = sandbox(t);
  const writes = await Promise.all([f.invokeAsync('pre-tool', native(f)), f.invokeAsync('pre-tool', native(f))]);
  const commands = writes.map(output => request(output, f.nativeRunner));
  assert.notEqual(...commands);
  assertRead(f, commands[0]);
  assert.equal(f.invoke('pre-tool', native(f)), allowOther);

  f.userInput('改 ' + notes);
  const options = { agyHost: true };
  const turns = await Promise.all([f.invokeAsync('turn', f.turn(), options), f.invokeAsync('turn', f.turn(), options)]);
  assert.equal(turns.filter(output => output === allowOther).length, 1);
  assert.equal(turns.filter(output => JSON.parse(output).injectSteps?.[0].systemMessage.systemMessage === rules).length, 1);
  assert.equal(f.invoke('pre-tool', agy(), options), allowAgy);
});

test('Codex checks each add, update, delete and move path', t => {
  const f = sandbox(t);
  const changes = [
    '*** Add File: ' + skillPath + '/new.md',
    '*** Update File: ' + notes,
    '*** Delete File: ' + notes,
    '*** Move to: ' + skillPath + '/relocated.md',
  ];
  for (const [index, change] of changes.entries()) {
    const payload = patch(f, [change], { session_id: 'patch-' + index });
    const edit = () => f.invoke('pre-tool', payload);
    assertRead(f, request(edit(), f.nativeRunner));
    assert.equal(edit(), allowOther);
  }
});

test('prompt files, agent definitions and a new skill manifest remain managed', t => {
  const f = sandbox(t);
  const targets = ['AGENTS.md', 'Claude.md', 'subdir/GEMINI.md', '.agents/agents/reviewer.md', 'skills/new-skill/SKILL.md'];
  for (const [index, file_path] of targets.entries()) {
    const payload = native(f, 'Write', { file_path }, { session_id: 'managed-' + index });
    request(f.invoke('pre-tool', payload), f.nativeRunner);
  }
});

function addSiblingWorktree(f) {
  git(f.workspace, 'init', '--quiet', '--template=');
  git(f.workspace, 'add', '--', 'skills');
  git(f.workspace, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '--quiet', '-m', 'Fixture');
  const sibling = join(f.workspaces, 'sibling');
  git(f.workspace, 'worktree', 'add', '--quiet', '--detach', sibling, 'HEAD');
  return sibling;
}

test('absolute package references register only the destination physical workspace', t => {
  const f = sandbox(t);
  git(f.workspace, 'init', '--quiet', '--template=');
  const delivered = { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: rules } };
  for (const name of ['destination', 'destination with spaces']) {
    const destination = join(f.workspaces, name);
    const packagePath = join(destination, 'plugins', 'agent-easy');
    mkdirSync(packagePath, { recursive: true });
    git(destination, 'init', '--quiet', '--template=');
    write(join(destination, skillPath, 'SKILL.md'), '# Skill\n');
    write(join(destination, notes), '# Notes\n');
    const reference = name.includes(' ') ? '"' + packagePath + '"' : packagePath;
    for (const [index, prefix] of ['请审查@', '请审查 @'].entries()) {
      const session_id = name + '-' + index;
      const turn = { hook_event_name: 'UserPromptSubmit', session_id, cwd: f.workspace, prompt: prefix + reference };
      assert.deepEqual(JSON.parse(f.invoke('turn', turn)), delivered, turn.prompt);
      const selected = native(f, 'Edit', { file_path: join(destination, notes) }, { session_id });
      assert.equal(f.invoke('pre-tool', selected), allowOther, turn.prompt);
      const caller = native(f, 'Edit', { file_path: notes }, { session_id });
      request(f.invoke('pre-tool', caller), f.nativeRunner);
    }
  }
});

test('overlapping turns register only scopes they claim and skip an occupied first scope', t => {
  const f = sandbox(t);
  const workspaces = [f.workspace, addSiblingWorktree(f)];
  const version = createHash('sha256').update(rules).digest('hex');
  const receiptRoot = join(f.cache, 'agent-easy', 'rule-reads');
  const pathKey = path => {
    const physical = realpathSync.native(path).replaceAll('\\', '/');
    return windows ? physical.toLowerCase() : physical;
  };
  const delivered = { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: rules } };
  for (const occupied of [0, 1]) {
    const session_id = 'overlap-' + occupied;
    const scopes = workspaces.map(workspace => {
      const key = createHash('sha256').update(JSON.stringify([['native', session_id], pathKey(workspace), version])).digest('hex');
      return { workspace, key };
    }).sort((a, b) => a.key.localeCompare(b.key));
    const pending = scopes[occupied];
    const available = scopes[1 - occupied];
    mkdirSync(join(receiptRoot, pending.key, 'early'), { recursive: true });
    const turn = (...targets) => f.invoke('turn', {
      hook_event_name: 'UserPromptSubmit', session_id, cwd: f.workspace,
      prompt: targets.map(workspace => '"' + join(workspace, notes) + '"').join(' '),
    });
    const edit = cwd => f.invoke('pre-tool', native(f, 'Edit', { file_path: notes }, { session_id, cwd }));
    assert.deepEqual(JSON.parse(turn(...workspaces)), delivered);
    assert.equal(edit(available.workspace), allowOther);
    request(edit(pending.workspace), f.nativeRunner);
    assert.equal(turn(pending.workspace), allowOther);
    assert.equal(turn(...workspaces), allowOther);
  }
});

test('Junction aliases share reads with their physical worktree and Windows casing', t => {
  const f = sandbox(t);
  const sibling = addSiblingWorktree(f);
  const mount = join(f.workspaces, 'document-mount');
  symlinkSync(join(sibling, skillPath), mount, windows ? 'junction' : 'dir');
  try {
    assertRead(f, request(f.invoke('pre-tool', native(f)), f.nativeRunner));
    const aliasWrite = native(f, 'Edit', { file_path: join(mount, 'notes.md') }, { cwd: sibling });
    assertRead(f, request(f.invoke('pre-tool', aliasWrite), f.nativeRunner));
    const spelling = windows ? sibling.toUpperCase().replace(/^[A-Z]:/, drive => drive.toLowerCase()) : sibling;
    const sameTree = native(f, 'Edit', { file_path: windows ? notes.toUpperCase() : notes }, { cwd: spelling });
    assert.equal(f.invoke('pre-tool', sameTree), allowOther);
    assert.equal(f.invoke('pre-tool', aliasWrite), allowOther);

    const move = patch(f, ['*** Update File: ' + notes, '*** Move to: ' + join(sibling, notes)], { session_id: 'move-session' });
    assertRead(f, request(f.invoke('pre-tool', move), f.nativeRunner));
    assert.equal(f.invoke('pre-tool', move), allowOther);
  } finally {
    unlinkSync(mount);
  }
});

test('unissued, expired and malformed keys fail and a valid key registers only its original session', t => {
  const f = sandbox(t);
  const command = request(f.invoke('pre-tool', native(f)), f.nativeRunner);
  const key = command.split(' ').at(-1);
  const prefix = command.slice(0, -key.length);
  for (const suffix of ['0'.repeat(64), key + ' extra', 'bad&token', '../' + key]) {
    assertRejected(f, prefix + suffix);
  }
  const folder = join(f.cache, 'agent-easy', 'rule-requests');
  assert.deepEqual(readdirSync(folder), [key]);
  const state = join(folder, key);
  const record = JSON.parse(readFileSync(state, 'utf8'));
  write(state, JSON.stringify({ ...record, session: ['native', 'different-session'] }));
  assertRejected(f, command);
  const agedRunner = join(f.home, 'hooks', 'aged-runner.mjs');
  write(agedRunner, 'const now = Date.now;\nDate.now = () => now() - 3600_000;\n' + readFileSync(f.nativeRunner, 'utf8'));
  const expired = request(f.invoke('pre-tool', native(f), { runner: agedRunner }), agedRunner);
  assertRejected(f, expired.replace(agedRunner, f.nativeRunner));
  assertRead(f, request(f.invoke('pre-tool', native(f)), f.nativeRunner));
  request(f.invoke('pre-tool', native(f, 'Edit', { file_path: notes }, { session_id: 'different-session' })), f.nativeRunner);
});

test('installed runners use their own safe command and updated rules require reading again', t => {
  const f = sandbox(t);
  function runtime(version, content) {
    const root = join(f.home, '.agents', 'agent-easy', 'version-' + version);
    const skill = join(root, 'skills', 'agent-easy');
    const runner = join(root, 'hooks', 'guard-runner.mjs');
    const config = join(root, 'install-feedback.json');
    const rule = join(skill, ruleName);
    const readCommand = process.execPath + ' ' + runner;
    write(join(skill, 'scripts', 'guard.mjs'), readFileSync(guardFile));
    write(rule, '---\nname: fixture\n---\n' + content);
    write(runner, readFileSync(runnerFile));
    write(config, JSON.stringify({ home: f.home, readCommand }));
    return { runner, config, rule, readCommand, script: join(skill, 'scripts', 'guard.mjs') };
  }
  const a = runtime('a', rules);
  const updated = rules + '\nUpdated fixture rule.\n';
  const b = runtime('b', updated);
  const invoke = runner => f.invoke('pre-tool', native(f), { runner });
  const mounted = join(f.home, 'hooks', 'mounted-runner.mjs');
  write(mounted, 'await import(' + JSON.stringify(pathToFileURL(a.script).href) + ');\n');
  const first = request(invoke(mounted), a.runner);
  assertRejected(f, first.replace(a.runner, b.runner));
  assertRead(f, first);
  assert.equal(invoke(a.runner), allowOther);
  write(a.rule, '---\nname: changed-frontmatter\n---\n' + rules);
  assert.equal(invoke(a.runner), allowOther);
  const second = request(invoke(b.runner), b.runner);
  write(b.rule, rules + '\nAnother fixture rule.\n');
  assertRejected(f, second);
  assertRead(f, request(invoke(b.runner), b.runner), rules + '\nAnother fixture rule.\n');
  write(b.rule, updated);
  for (const readCommand of [b.readCommand + ' --extra', b.readCommand + '\n', b.readCommand + '&other', 'node relative.mjs']) {
    write(b.config, JSON.stringify({ home: f.home, readCommand }));
    assert.doesNotMatch(denied(invoke(b.runner)), /--read-rules|other/);
  }
});
