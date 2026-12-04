import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { skillRoot } from '../src/layout.mjs';

const guardUrl = pathToFileURL(join(skillRoot, 'scripts', 'guard.mjs')).href;
const windows = process.platform === 'win32';
const timeout = 5_000;
const target = 'document-export';
const skillPath = 'skills/' + target;
const notes = skillPath + '/notes.md';
const firstId = '20240101-100000-a1b2';
const secondId = '20240101-100001-b2c3';
const headings = ['改前', '改后', '改动原因', '痛点、阻塞', '期望结果'];
const allowAgy = '{"decision":"allow"}\n';
const allowOther = '{}\n';

function write(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

function sheet(workspace, name, entries, metadata = []) {
  const path = join(workspace, '.work', 'changes', name + '.md');
  const listing = entries.map(entry => '- `' + entry + '`').join('\n');
  write(path, [...metadata, ...headings.map(heading => '## ' + heading), listing].join('\n'));
  return path;
}

function skill(workspace, path = skillPath, name = target) {
  write(join(workspace, path, 'SKILL.md'), '---\nname: ' + name + '\n---\n');
  write(join(workspace, path, 'notes.md'), '# Notes\n');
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
  // The guard exempts managed temp paths, including when reached through a link.
  const workspaces = sandboxDirectory(t, work);
  const workspace = join(workspaces, 'main');
  skill(workspace);
  mkdirSync(join(workspace, '.work', 'changes'), { recursive: true });

  const home = join(temporary, 'home');
  const agy = join(home, '.gemini', 'config', 'plugins', 'agent-easy-guard');
  const runner = 'hooks/guard-runner.mjs';
  const otherRunner = join(home, runner);
  const launch = 'await import(' + JSON.stringify(guardUrl) + ');\n';
  write(join(agy, runner), launch);
  write(otherRunner, launch);
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.AGENT_FEEDBACK_DIR;
  const cache = join(home, '.agents', '.cache');

  function invoke(event, payload, { agyHost = false, verbatim = false } = {}) {
    const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const started = performance.now();
    const result = spawnSync(process.execPath, [agyHost ? runner : otherRunner, '--event', event], {
      cwd: agyHost ? agy : workspace, env, input, encoding: 'utf8', timeout,
      windowsHide: true, windowsVerbatimArguments: verbatim,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    return { stdout: result.stdout, elapsedMs: performance.now() - started };
  }

  return { workspace, workspaces, home, env, cache, invoke };
}

function preTool(fixture, tool_name, tool_input) {
  return fixture.invoke('pre-tool', {
    hook_event_name: 'PreToolUse', session_id: 'sample-session', cwd: fixture.workspace, tool_name, tool_input,
  }).stdout;
}

function agyEdit(fixture, trajectoryId, path) {
  return fixture.invoke('pre-tool', {
    trajectoryId, toolCall: { name: 'replace_file_content', args: { TargetFile: path } },
  }, { agyHost: true }).stdout;
}

function codexPatch(fixture, lines) {
  return preTool(fixture, 'apply_patch', { command: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') });
}

function denied(stdout, agy = false) {
  const result = JSON.parse(stdout);
  if (agy) {
    assert.equal(result.decision, 'deny');
    return result.reason;
  }
  const output = result.hookSpecificOutput;
  assert.equal(output?.hookEventName, 'PreToolUse', stdout);
  assert.equal(output.permissionDecision, 'deny');
  return output.permissionDecisionReason;
}

function sessionPath(cache, id) {
  const hash = createHash('sha256').update(id).digest('hex').slice(0, 32);
  return join(cache, 'agent-easy', 'sessions', hash);
}

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=.git/hooks', '-c', 'core.fsmonitor=false', ...args], {
    cwd, encoding: 'utf8', timeout, windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

test('Claude Code accepts a new five-column sheet and blocks uncovered writes', t => {
  const f = sandbox(t);
  const turn = f.invoke('turn', { hook_event_name: 'UserPromptSubmit', session_id: 'sample-session', cwd: f.workspace });
  assert.equal(turn.stdout, allowOther);
  assert.match(denied(preTool(f, 'Edit', { file_path: notes })), /五栏/);
  sheet(f.workspace, 'legacy', [notes]);
  assert.equal(preTool(f, 'Edit', { file_path: notes, old_string: 'Notes', new_string: 'Guide' }), allowOther);
  assert.match(denied(preTool(f, 'Write', { file_path: skillPath + '/other.md', content: 'Draft' })), /未覆盖目标路径/);
  assert.equal(f.invoke('pre-tool', '{bad input').stdout, allowOther);
});

test('Codex checks update, add, delete and move paths across sheets', t => {
  const f = sandbox(t);
  const entries = [
    ['Update File', notes],
    ['Add File', skillPath + '/added.md'],
    ['Delete File', skillPath + '/removed.md'],
    ['Move to', skillPath + '/moved.md'],
  ];
  const patch = entries.map(([action, entry]) => '*** ' + action + ': ' + entry);
  const paths = entries.map(([, entry]) => entry);
  for (let index = 0; index < paths.length; index += 1) {
    sheet(f.workspace, 'partial', paths.filter((_, position) => position !== index));
    assert.ok(denied(codexPatch(f, patch)).includes(paths[index].split('/').at(-1)));
  }
  sheet(f.workspace, 'second', [paths.at(-1)]);
  assert.equal(codexPatch(f, patch), allowOther);
});

test('Antigravity reads 150 KB and retrieves the turn workspace from JSONL', t => {
  const f = sandbox(t);
  for (const verbatim of windows ? [false, true] : [false]) {
    const payload = '{"toolCall":{"name":"view_file","args":{"padding":"' + 'x'.repeat(150_000) + '"}}}';
    const result = f.invoke('pre-tool', payload, { agyHost: true, verbatim });
    assert.equal(Buffer.byteLength(payload), 150_055);
    assert.equal(result.stdout, allowAgy);
    t.diagnostic(`Antigravity ${Buffer.byteLength(payload)} bytes, verbatim=${verbatim}, ${result.elapsedMs.toFixed(1)} ms`);
  }
  assert.equal(f.invoke('pre-tool', '{bad input', { agyHost: true }).stdout, allowAgy);

  const trajectoryId = 'sample-trajectory';
  const transcriptPath = join(f.home, 'transcript.jsonl');
  const log = sessionPath(f.cache, trajectoryId) + '.jsonl';
  const turn = { hookEventName: 'PreInvocation', trajectoryId, invocationNum: 0, workspace: f.workspace, transcriptPath };
  const userInput = {
    type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2024-01-01T00:00:00.000Z', step_index: 1,
  };
  const existing = JSON.stringify({ turnStartMs: 1, lastWorkspace: f.workspaces });
  const badTail = '{unfinished';
  write(log, existing + '\n' + badTail);
  write(transcriptPath, JSON.stringify(userInput));
  assert.equal(f.invoke('turn', turn, { agyHost: true }).stdout, allowOther);

  const appended = readFileSync(log, 'utf8');
  const [first, second, third, end] = appended.split('\n');
  assert.deepEqual([first, second, end], [existing, badTail, '']);
  assert.equal(JSON.parse(third).lastWorkspace, f.workspace);
  assert.equal(f.invoke('turn', { ...turn, invocationNum: 1 }, { agyHost: true }).stdout, allowOther);
  assert.equal(readFileSync(log, 'utf8'), appended);
  assert.match(denied(agyEdit(f, trajectoryId, notes), true), /五栏/);
  sheet(f.workspace, 'current', [notes]);
  assert.equal(agyEdit(f, trajectoryId, notes), allowAgy);

  appendFileSync(transcriptPath, '\n' + JSON.stringify({ ...userInput, created_at: '2024-01-01T00:01:00.000Z', step_index: 2 }));
  assert.equal(f.invoke('turn', { ...turn, invocationNum: 2 }, { agyHost: true }).stdout, allowOther);
  const latest = readFileSync(log, 'utf8');
  assert.ok(latest.startsWith(appended + '\n'));
  assert.equal(JSON.parse(latest.split('\n').at(-2)).agyTurn, '2024-01-01T00:01:00.000Z/2');
});

test('Antigravity merges existing JSONL, bad rows and both legacy caches', t => {
  const f = sandbox(t);
  const id = 'sample-cache';
  const log = sessionPath(f.cache, id);
  const legacy = join(f.cache, 'agent-easy-turns.json');
  const outside = join(f.workspaces, 'outside');
  skill(outside);
  const mainSheet = 'workspace';
  const record = lastWorkspace => JSON.stringify({ lastWorkspace, turnStartMs: 10, updatedAt: 10 });
  write(legacy, JSON.stringify({ [id]: JSON.parse(record(f.workspace)) }));
  assert.match(denied(agyEdit(f, id, notes), true), /五栏/);
  const path = sheet(f.workspace, mainSheet, [notes]);
  assert.equal(agyEdit(f, id, notes), allowAgy);
  write(log + '.json', JSON.stringify({ lastWorkspace: outside, turnStartMs: 11 }));
  assert.match(denied(agyEdit(f, id, notes), true), /五栏/);
  sheet(outside, 'outside', [notes]);
  assert.equal(agyEdit(f, id, notes), allowAgy);
  unlinkSync(path);
  const latest = JSON.stringify({ lastWorkspace: f.workspace, turnStartMs: 12 });
  write(log + '.jsonl', record(outside) + '\n{bad:' + 'x'.repeat(256 * 1024) + '\n' + latest + '\n{truncated');
  assert.match(denied(agyEdit(f, id, notes), true), /五栏/);
  sheet(f.workspace, mainSheet, [notes]);
  assert.equal(agyEdit(f, id, notes), allowAgy);
});

test('a Junction-mounted skill in a sibling worktree uses the main worktree sheet', t => {
  const f = sandbox(t);
  git(f.workspace, 'init', '--quiet', '--template=');
  git(f.workspace, 'add', '--', 'skills');
  git(f.workspace, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '--quiet', '-m', 'Fixture');
  const sibling = join(f.workspaces, 'sibling');
  git(f.workspace, 'worktree', 'add', '--quiet', '--detach', sibling, 'HEAD');

  const mount = join(f.workspaces, 'document-export-mount');
  symlinkSync(join(sibling, skillPath), mount, windows ? 'junction' : 'dir');
  const mountedNotes = join(mount, 'notes.md');
  try {
    const writeNotes = () => f.invoke('pre-tool', {
      hook_event_name: 'PreToolUse', session_id: 'sample-session', cwd: sibling, tool_name: 'Edit',
      tool_input: { file_path: mountedNotes },
    }).stdout;
    sheet(f.workspace, 'main', [skillPath + '/other.md']);
    assert.match(denied(writeNotes()), /未覆盖目标路径/);
    sheet(f.workspace, 'main', [notes]);
    assert.equal(writeNotes(), allowOther);
  } finally {
    unlinkSync(mount);
  }
});

test('skill shorthand needs a unique matching name', t => {
  const f = sandbox(t);
  const otherSkill = 'skills/backup-export';
  skill(f.workspace, otherSkill, 'document-export');
  sheet(f.workspace, 'shorthand', ['document-export/notes.md']);
  assert.match(denied(preTool(f, 'Edit', { file_path: notes })), /未覆盖目标路径/);
  skill(f.workspace, otherSkill, 'backup-export');
  assert.equal(preTool(f, 'Edit', { file_path: notes }), allowOther);
});

test('only all real archives expire a sheet, and another valid sheet still authorizes the write', t => {
  const f = sandbox(t);
  const feedback = join(f.home, '.agents', 'feedback');
  const archived = join(feedback, '.done', target);
  const pending = join(feedback, target, firstId + '.md');
  const firstArchive = join(archived, firstId + '.md');
  const secondArchive = join(archived, secondId + '.md');
  const receipt = join(archived, firstId + '.receipt.json');
  const firstBody = 'The heading is missing in the export.\n';
  const secondBody = 'The preview omits the final page.\n';
  const proof = '{"proof":"wontfix: superseded by the new export format"}\n';
  const linkedSheet = sheet(f.workspace, 'linked', [notes], [
    '关联反馈：' + target + '/' + firstId + '， ' + target + '/' + secondId,
    '归属会话：sample-session',
  ]);
  const sheetBody = readFileSync(linkedSheet, 'utf8');
  const edit = () => preTool(f, 'Edit', { file_path: notes });

  write(pending, firstBody);
  write(receipt, proof);
  assert.equal(edit(), allowOther);
  renameSync(pending, firstArchive);
  assert.equal(edit(), allowOther);
  write(secondArchive, secondBody);
  assert.match(denied(edit()), /五栏/);
  assert.match(denied(codexPatch(f, ['*** Update File: ' + notes])), /五栏/);
  assert.match(denied(agyEdit(f, 'sample-trajectory', join(f.workspace, notes)), true), /五栏/);

  sheet(f.workspace, 'next', [skillPath + '/other.md']);
  assert.match(denied(edit()), /未覆盖目标路径/);
  sheet(f.workspace, 'next', [notes]);
  assert.equal(edit(), allowOther);
  assert.equal(codexPatch(f, ['*** Update File: ' + notes]), allowOther);
  assert.equal(agyEdit(f, 'sample-trajectory', join(f.workspace, notes)), allowAgy);

  assert.equal(readFileSync(linkedSheet, 'utf8'), sheetBody);
  assert.deepEqual(readdirSync(archived).sort(), [firstId + '.md', firstId + '.receipt.json', secondId + '.md']);
  for (const [path, body] of [[firstArchive, firstBody], [secondArchive, secondBody], [receipt, proof]]) {
    assert.equal(readFileSync(path, 'utf8'), body);
  }
  assert.deepEqual(readdirSync(join(feedback, target)), []);
  assert.equal(existsSync(f.cache), false);
});

test('the feedback root override ignores the default box and excludes linked archive directories', t => {
  const f = sandbox(t);
  const feedback = join(f.home, '.agents', 'feedback');
  const fixtureArchive = join(feedback, '.done', target);
  const override = join(f.home, 'feedback-override');
  f.env.AGENT_FEEDBACK_DIR = ' ' + override + ' ';
  write(join(fixtureArchive, firstId + '.md'), 'Archived feedback\n');
  sheet(f.workspace, 'linked', [notes], ['关联反馈: ' + target + '/' + firstId]);
  const edit = () => preTool(f, 'Edit', { file_path: notes });
  assert.equal(edit(), allowOther);

  const linkedArchive = join(override, '.done', target);
  mkdirSync(dirname(linkedArchive), { recursive: true });
  symlinkSync(fixtureArchive, linkedArchive, windows ? 'junction' : 'dir');
  try {
    assert.equal(edit(), allowOther);
  } finally {
    unlinkSync(linkedArchive);
  }
  write(join(linkedArchive, firstId + '.md'), 'Archived feedback\n');
  assert.match(denied(edit()), /五栏/);
});

test('feedback and ownership metadata cannot contribute a path or a skill name', t => {
  const f = sandbox(t);
  const edit = () => preTool(f, 'Edit', { file_path: notes });
  sheet(f.workspace, 'metadata', [], ['  归属会话: `' + notes + '`']);
  assert.match(denied(edit()), /未覆盖目标路径/);
  sheet(f.workspace, 'metadata', ['notes.md'], ['\t关联反馈: ' + target + '/' + firstId]);
  assert.match(denied(edit()), /未覆盖目标路径/);
  sheet(f.workspace, 'metadata', ['notes.md'], ['归属会话：' + target]);
  assert.match(denied(edit()), /未覆盖目标路径/);
  sheet(f.workspace, 'metadata', ['notes.md', target], ['关联反馈：example/' + firstId]);
  assert.equal(edit(), allowOther);
});

test('invalid feedback metadata gives a repair message and leaves a second valid sheet usable', t => {
  const f = sandbox(t);
  const edit = () => preTool(f, 'Edit', { file_path: notes });
  sheet(f.workspace, 'invalid', [notes], ['关联反馈：' + target + '/a1b2']);
  const expected = 'DENY [agent-easy]: 五栏变更单的关联反馈格式无效。请在 .work/changes/ 修正为规范目标/完整单号，多条用逗号分隔。';
  assert.equal(denied(edit()), expected);
  sheet(f.workspace, 'invalid', [notes], [
    '关联反馈：' + target + '/' + firstId,
    '关联反馈: ' + target + '/' + secondId,
  ]);
  assert.equal(denied(edit()), expected);
  sheet(f.workspace, 'valid', [notes]);
  assert.equal(edit(), allowOther);
});

test('G1 rejects feedback targets reserved by the core and retains a valid authorization', t => {
  const f = sandbox(t);
  const edit = () => preTool(f, 'Edit', { file_path: notes });
  for (const name of ['guide.', 'NUL', 'LPT¹.txt', '.guide', 'guide..preview']) {
    sheet(f.workspace, 'invalid', [notes], ['关联反馈：' + name + '/' + firstId]);
    assert.match(denied(edit()), /关联反馈格式无效/, name);
  }
  sheet(f.workspace, 'legacy', [notes]);
  assert.equal(edit(), allowOther);
});

test('G1 checks Unicode canonical names and both alias sources across the three hosts', t => {
  const f = sandbox(t);
  const feedback = join(f.home, 'feedback-override');
  f.env.AGENT_FEEDBACK_DIR = feedback;
  const canonical = '文档导出';
  const registryAlias = 'export-preview';
  const installedAlias = 'export-legacy';
  write(join(feedback, 'targets.json'), JSON.stringify({ [canonical]: { aliases: [registryAlias] } }));
  write(join(f.home, '.agents', 'agent-easy', 'private-target-aliases.json'),
    JSON.stringify({ [canonical]: [installedAlias] }));
  const methods = [
    [() => preTool(f, 'Edit', { file_path: notes }), false, allowOther],
    [() => codexPatch(f, ['*** Update File: ' + notes]), false, allowOther],
    [() => agyEdit(f, 'sample-trajectory', join(f.workspace, notes)), true, allowAgy],
  ];
  const linked = sheet(f.workspace, 'linked', [notes], ['关联反馈：' + canonical + '/' + firstId]);
  for (const [edit, , allow] of methods) assert.equal(edit(), allow);

  write(join(feedback, '.done', canonical, firstId + '.md'), 'Archived feedback\n');
  for (const [edit, agy] of methods) assert.match(denied(edit(), agy), /五栏/);

  for (const alias of [registryAlias.toUpperCase(), installedAlias]) {
    sheet(f.workspace, 'linked', [notes], ['关联反馈：' + alias + '/' + firstId]);
    for (const [edit, agy] of methods) assert.match(denied(edit(), agy), /关联反馈格式无效/, alias);
  }
  sheet(f.workspace, 'expired', [notes], ['关联反馈：' + canonical + '/' + firstId]);
  sheet(f.workspace, 'valid', [notes], ['关联反馈：' + canonical + '/' + secondId]);
  for (const [edit, , allow] of methods) assert.equal(edit(), allow);
  assert.equal(readFileSync(linked, 'utf8').split('\n')[0], '关联反馈：' + installedAlias + '/' + firstId);
});

test('G1 isolates malformed alias configuration from the next valid sheet', t => {
  const f = sandbox(t);
  const map = join(f.home, '.agents', 'feedback', 'targets.json');
  const edit = () => preTool(f, 'Edit', { file_path: notes });
  write(map, '{malformed');
  sheet(f.workspace, 'linked', [notes], ['关联反馈：' + target + '/' + firstId]);
  assert.match(denied(edit()), /关联反馈格式无效/);
  sheet(f.workspace, 'legacy', [notes]);
  assert.equal(edit(), allowOther);
  assert.equal(readFileSync(map, 'utf8'), '{malformed');
});

test('a versioned installed guard uses the aliases from its own runtime', t => {
  const f = sandbox(t);
  const version = join(f.home, '.agents', 'agent-easy', 'version-abc123');
  const scripts = join(version, 'skills', 'agent-easy', 'scripts');
  for (const name of ['guard.mjs', 'link-contract.mjs']) {
    write(join(scripts, name), readFileSync(join(skillRoot, 'scripts', name), 'utf8'));
  }
  const moduleUrl = pathToFileURL(join(scripts, 'guard.mjs')).href;
  write(join(f.home, 'hooks', 'guard-runner.mjs'), `await import(${JSON.stringify(moduleUrl)});\n`);
  write(join(version, 'private-target-aliases.json'), JSON.stringify({ [target]: ['previous-export'] }));
  const edit = () => preTool(f, 'Edit', { file_path: notes });
  sheet(f.workspace, 'linked', [notes], ['关联反馈：previous-export/' + firstId]);
  assert.match(denied(edit()), /关联反馈格式无效/);
  sheet(f.workspace, 'linked', [notes], ['关联反馈：' + target + '/' + firstId]);
  assert.equal(edit(), allowOther);
});
