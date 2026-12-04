import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { audit, feedback, feedbackCounts } from '../src/core.mjs';
import { startMcpServer } from '../src/mcp-server.mjs';

const pkg = fileURLToPath(new URL('../', import.meta.url));
const scratch = path.basename(path.dirname(path.resolve(pkg))) === 'plugins' ? path.resolve(pkg, '../..') : pkg;
const cli = path.join(pkg, 'bin', 'agent-easy.mjs');
const mcp = path.join(pkg, 'src', 'mcp-server.mjs');
const api = fileURLToPath(new URL('fixtures/feedback-agentapi.mjs', import.meta.url));
const bridge = fileURLToPath(new URL('fixtures/feedback-bridge.mjs', import.meta.url));
const target = '文档生成器';
const firstId = 'test-app-window-one';
const secondId = 'test-app-window-two';
const sampleId = '20200101-000000-abcd';
const metaKey = 'antigravity.google/conversation_id';
const reason = 'wontfix:已经覆盖该场景';

function put(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
}

const json = (file, data) => put(file, JSON.stringify(data));
const fromJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const exists = fs.existsSync;
const text = file => fs.readFileSync(file, 'utf8');

function sandbox(t) {
  const prefix = path.join(scratch, '.work', 'tmp', 'agent-easy-feedback');
  fs.mkdirSync(prefix, { recursive: true });
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(prefix, 'case-')));
  const home = path.join(tmp, '隔离 Home');
  const root = path.join(home, '反馈箱');
  const runtimeRoot = path.join(tmp, 'runtime');
  fs.mkdirSync(home);
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(?:ANTIGRAVITY_|AGY_BRIDGE_|AGENT_FEEDBACK_|GIT_|CODEX_)/i.test(key)));
  Object.assign(env, {
    HOME: home, USERPROFILE: home, TEMP: tmp, TMP: tmp, TMPDIR: tmp, AGENT_FEEDBACK_DIR: root,
    FEEDBACK_TEST_DIR: tmp,
  });
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(tmp)), fs.realpathSync.native(prefix));
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const options = { env, homeDir: home, runtimeRoot };
  return {
    tmp, home, root, env, runtimeRoot, options,
    feedback: (args, extra) => feedback(args, { ...options, ...extra }),
    pending: (id, name = target) => path.join(root, name, id + '.md'),
    archived: (id, name = target) => path.join(root, '.done', name, id + '.md'),
    receipt: (id, name = target) => path.join(root, '.done', name, id + '.receipt.json'),
    registry: path.join(root, 'targets.json'),
    log: path.join(tmp, 'list.log'),
    sends: () => exists(path.join(tmp, 'send.log'))
      ? text(path.join(tmp, 'send.log')).trim().split('\n').map(line => JSON.parse(line)) : [],
    node: (args, input) => run(process.execPath, args, { cwd: tmp, env, input }),
  };
}

function run(file, args, options) {
  const result = spawnSync(file, args, { windowsHide: true, timeout: 15000, encoding: 'utf8', ...options });
  assert.ifError(result.error);
  return result;
}

function ok(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return result.stdout;
}

function git(dir, ...args) {
  return ok(run('git', ['-C', dir, ...args], {})).trim();
}

function makeRepo(tmp, name = 'test-repo') {
  const repo = path.join(tmp, name);
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'fixture');
  return fs.realpathSync.native(repo);
}

function app(id = firstId, fields = {}) {
  return { id, annotations: { title: target + ' 维护', pinned: true, ...fields.annotations },
    metadata: { projectId: 'fixture-project', ...fields.metadata }, state: fields.state };
}

function client(box, repo, variant = {}) {
  const installed = path.join(box.home, '.gemini', 'config', 'plugins', 'agy-bridge', 'src', 'core.mjs');
  put(installed, fs.readFileSync(bridge));
  box.env.FEEDBACK_TEST_DIRECT = 'yes';
  box.env.ANTIGRAVITY_AGENTAPI_EXE = api;
  const scenario = { projects: { 'fixture-project': { folderPath: repo } }, items: [app()], ...variant };
  const file = path.join(box.tmp, 'client.json');
  json(file, scenario);
  return patch => json(file, { ...scenario, ...patch });
}

function registered(box, repo, entry = {}) {
  json(box.registry, { [target]: { repoPath: repo, sessionId: firstId, titleKeywords: [target], ...entry } });
}

const call = (id, args, session) => ({ jsonrpc: '2.0', id, method: 'tools/call',
  params: { name: 'feedback', arguments: args, ...(session ? { _meta: { [metaKey]: session } } : {}) } });
const request = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
const ndjson = (...messages) => messages.map(message => JSON.stringify(message) + '\n').join('');
const reply = result => JSON.parse(ok(result)).result;
const value = result => result.content[0].text;
const single = (box, args, session) => reply(box.node([mcp], ndjson(call(1, args, session))));

function idFrom(result) {
  assert.match(result, /^已记录: \d{8}-\d{6}-[0-9a-f]{4}$/);
  return result.slice('已记录: '.length);
}

test('stdio discovery exposes exactly the flat contract and keeps the service and old tool calls', t => {
  const box = sandbox(t);
  const result = ok(box.node([mcp], ndjson(
    request(1, 'initialize', { protocolVersion: '2024-11-05' }),
    request(2, 'tools/list'),
    request(3, 'tools/call', { name: 'feedback_submit', arguments: { name: target, title: '旧入口', content: '正文' } }),
    request(4, 'tools/call', { name: 'feedback_list', arguments: { name: target } }),
  ))).trim().split('\n').map(line => JSON.parse(line).result);
  assert.equal(result[0].serverInfo.name, 'agent-feedback');
  const [tool] = result[1].tools;
  assert.equal(result[1].tools.length, 1);
  assert.equal(tool.description, '记录、查询或结案反馈');
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ['target', 'add', 'done', 'urgent', 'bind', 'notify', 'proof', 'sheet']);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(tool.inputSchema.dependentRequired, { done: ['proof'] });
  assert.match(tool.inputSchema.properties.done.description, /唯一的四位尾号/);
  assert.match(tool.inputSchema.properties.proof.description, /随 done 必填/);
  assert.equal(tool.inputSchema.properties.sheet.type, 'string');
  const id = idFrom(value(result[2]));
  assert.equal(value(result[3]), '[' + id + '] # 旧入口\n\n正文');
  assert.deepEqual(single(box, { extra: true }), {
    content: [{ type: 'text', text: '反馈参数无效；请按 feedback 说明填写参数' }], isError: true,
  });
  const done = [id.slice(-4)];
  assert.deepEqual(single(box, { done }), {
    content: [{ type: 'text', text: '归档缺少凭据；请附已验证的提交号或结案依据' }], isError: true,
  });
  assert.ok(exists(box.pending(id)));
  assert.equal(value(single(box, { done, proof: reason })), '已归档: 1');
});

test('Content-Length accepts split UTF-8, multi-header frames and queued reads', async t => {
  const box = sandbox(t);
  const input = new PassThrough();
  const output = new PassThrough();
  const frames = [];
  const srv = startMcpServer({ stdin: input, stdout: output, env: box.env });
  t.after(() => srv.close());
  output.on('data', chunk => frames.push(chunk));
  const frame = message => {
    const body = JSON.stringify(message);
    return Buffer.from('Content-Type: application/json\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body);
  };
  const bytes = Buffer.concat([frame(call(1, { target, add: '补上表头 🧪' })), frame(call(2, { target }))]);
  const split = bytes.indexOf(Buffer.from('🧪')) + 2;
  input.write(bytes.subarray(0, split));
  input.end(bytes.subarray(split));
  for (let i = 0; i < 100 && frames.length < 2; i += 1) await delay(10);
  const results = frames.map(chunk => {
    const headerEnd = chunk.indexOf('\r\n\r\n');
    const body = chunk.subarray(headerEnd + 4);
    assert.equal(Number(chunk.subarray(0, headerEnd).toString().split(': ')[1]), body.length);
    return JSON.parse(body).result;
  });
  const id = idFrom(value(results[0]));
  assert.equal(value(results[1]), '[' + id + '] 补上表头 🧪');
});

test('CLI preserves literal targets, UTF-8 stdin and hook, submit, list and mcp subcommands', t => {
  const box = sandbox(t);
  const id = idFrom(ok(box.node([cli, '--', 'digest', '-'], '管道正文 🧪\r\n第二行')).trim());
  assert.equal(ok(box.node([cli, '--', 'digest'])), '[' + id + '] 管道正文 🧪\n第二行\n');
  assert.equal(ok(box.node([cli, 'hook', '--host', 'claude'])), '{}\n');
  const legacy = idFrom(ok(box.node([cli, 'submit', '--name', 'sample', '--content=反馈'])).trim());
  assert.equal(ok(box.node([cli, 'list', '--name', 'sample'])), '[' + legacy + '] 反馈\n');
  assert.equal(value(reply(box.node([cli, 'mcp'], ndjson(call(1, {}))))), 'digest:1 sample:1');
  const error = box.node([cli, '-d', id.slice(-4)]);
  assert.equal(error.status, 1);
  assert.equal(error.stdout, '');
  assert.equal(error.stderr.trim(), '归档缺少凭据；请附已验证的提交号或结案依据');
  assert.equal(ok(box.node([cli, '-d', id.slice(-4), '--wontfix', '保留原行为'])), '已归档: 1\n');
});

test('CLI treats flag-like positional bodies literally and restricts the commit option to hashes', t => {
  const box = sandbox(t);
  for (const body of ['--urgent', '--cwd', '--cwd=somewhere', '--commit', '--sheet', '--']) {
    const id = idFrom(ok(box.node([cli, target, body])).trim());
    assert.match(text(box.pending(id)), new RegExp('\n' + body + '\n$'));
  }
  const id = idFrom(ok(box.node([cli, '--urgent', '--', 'digest', '--cwd'])).trim());
  assert.match(text(box.pending(id, 'digest')), /--cwd\n$/);
  for (const fake of ['wontfix:should not archive', 'duplicate:abcd should not archive', 'HEAD', 'path~2']) {
    const result = box.node([cli, '-d', id, '--commit', fake]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /为 --commit 填写十六进制提交号/);
    assert.ok(exists(box.pending(id, 'digest')));
    assert.ok(!exists(box.archived(id, 'digest')));
  }
});

test('validates code points, actions, literal target syntax and host primitives', async t => {
  const box = sandbox(t);
  for (const add of ['中', '🧪'.repeat(600)]) idFrom(await box.feedback({ target, add }));
  await assert.rejects(box.feedback({ target, add: '🧪'.repeat(601) }), /超过 600/);
  for (const args of [{ target: '', add: 'A' }, { target: '../bad', add: 'A' }, { target: 'NUL', add: 'A' },
    { target: 'MCP:tools/Build.PS1', add: 'A' }, { target: 'functions.exec', add: 'A' },
    { target, add: true }, { target, add: '' }, { target, add: '  ' }, { target, done: [] }, { target, done: null },
    { target, urgent: false }, { target, notify: 1 }, { target, add: 'A', done: [sampleId] },
    { target, notify: true, bind: false }, { target, proof: reason }, { add: 'A' }, { bind: true }]) {
    await assert.rejects(box.feedback(args));
  }
  assert.equal(await box.feedback({}), target + ':2');
  assert.equal(await box.feedback({ target, bind: false }), await box.feedback({ target }));
});

test('private exact aliases and roster aliases share canonical queries including older layouts', async t => {
  const box = sandbox(t);
  json(path.join(box.runtimeRoot, 'private-target-aliases.json'), { [target]: ['sample-tool-old'] });
  json(box.registry, { [target]: { aliases: ['sample-tool'] } });
  const old = put(path.join(box.root, 'mcp', 'sample-tool-old', 'high', 'legacy.md'),
    '---\nkind: mcp\ncreatedAt: 2026-01-01T00:00:00Z\n---\n旧正文');
  put(box.pending('flat', 'sample-tool'), '旧目录');
  const fresh = idFrom(await box.feedback({ target: 'MCP:tools/SAMPLE-TOOL-OLD', add: '新单' }));
  assert.equal(await box.feedback({}), target + ':3');
  assert.match(await box.feedback({ target: 'SAMPLE-TOOL' }), /\[legacy\] 旧正文/);
  assert.ok(exists(old));
  assert.ok(exists(box.pending(fresh)));
  idFrom(await box.feedback({ target: 'sample-tool-other', add: '独立目标' }));
  assert.ok(exists(path.join(box.root, 'sample-tool-other')));
  json(box.registry, { [target]: { aliases: ['sample-tool'] }, 'SAMPLE-TOOL': {} });
  await assert.rejects(box.feedback({}), /别名冲突/);
});

test('alias archive identity drives listing and read-only counts without hiding independent equal bytes', async t => {
  const box = sandbox(t);
  json(box.registry, { [target]: { aliases: ['old-alias', 'other-alias'] } });
  const pending = put(box.pending(sampleId), '同一份材料');
  const oldArchive = box.archived(sampleId, 'old-alias');
  fs.mkdirSync(path.dirname(oldArchive), { recursive: true });
  fs.linkSync(pending, oldArchive);
  const secondArchive = box.archived(sampleId, 'other-alias');
  fs.mkdirSync(path.dirname(secondArchive), { recursive: true });
  fs.linkSync(pending, secondArchive);
  assert.equal(await box.feedback({ target }), '无待办反馈');
  assert.deepEqual(feedbackCounts(box.root), { pending: 0, archived: 1 });
  assert.equal(ok(box.node([cli, '-d', sampleId.slice(-4), '--wontfix', '存量归档', '--cwd', box.home])), '已归档: 1\n');
  const distinct = put(box.pending(sampleId, 'other-alias'), '同一份材料');
  assert.equal(await box.feedback({ target }), '[' + sampleId + '] 同一份材料');
  assert.deepEqual(feedbackCounts(box.root), { pending: 1, archived: 1 });
  await assert.rejects(box.feedback({ done: [sampleId], proof: reason }), /归档冲突/);
  assert.ok(exists(distinct) && exists(oldArchive) && exists(secondArchive));
});

test('modern and legacy Markdown keep body and archive receipt independently', async t => {
  const box = sandbox(t);
  const body = '---\nkind: code\n---\n正文';
  const id = idFrom(await box.feedback({ target, add: body }));
  assert.equal(await box.feedback({ target }), '[' + id + '] ' + body);
  const original = text(box.pending(id));
  assert.equal(await box.feedback({ done: [id + '.md', target + '/' + id, id.slice(-4)], proof: reason }), '已归档: 1');
  assert.equal(text(box.archived(id)), original);
  assert.deepEqual(fromJson(box.receipt(id)).proof, { kind: 'wontfix', reason: '已经覆盖该场景' });
  assert.equal(await box.feedback({ done: [id], proof: reason }), '已归档: 1');
  await assert.rejects(box.feedback({ done: [id], proof: 'wontfix:其他原因' }), /归档冲突/);
});

test('validates a whole batch before creating receipts and accepts an archived duplicate reference', async t => {
  const box = sandbox(t);
  const first = '20200101-000000-abcd';
  const second = '20200101-000001-abcd';
  put(box.pending(first), '同一实现');
  put(box.pending(second), '重复单');
  const old = '20200101-000002-eeee';
  put(box.archived(old), '既有归档');
  await assert.rejects(box.feedback({ done: [first, 'missing'], proof: reason }), /找不到单号/);
  await assert.rejects(box.feedback({ done: ['abcd'], proof: reason }), /有重名/);
  await assert.rejects(box.feedback({ done: [first, second], proof: 'duplicate:' + second + ' 同一实现' }), /归并目标同时/);
  assert.deepEqual(fs.readdirSync(path.dirname(box.archived(old))), [old + '.md']);
  assert.equal(await box.feedback({ done: [first], proof: 'duplicate:' + target + '/' + old + ' 同一实现' }), '已归档: 1');
  assert.equal(fromJson(box.receipt(first)).proof.reference, target + '/' + old);
});

test('a tail that already closed a different identity cannot close a newly created ticket', async t => {
  const box = sandbox(t);
  put(box.pending(sampleId), '先前单据');
  assert.equal(await box.feedback({ done: ['abcd'], proof: reason }), '已归档: 1');
  const other = '20200101-000017-abcd';
  put(box.pending(other), '新单');
  await assert.rejects(box.feedback({ done: ['abcd'], proof: reason }), /有重名/);
  assert.equal(await box.feedback({ done: [sampleId], proof: reason }), '已归档: 1');
  assert.ok(exists(box.pending(other)));
  assert.ok(!exists(box.receipt(other)));
});

test('archive conflict preserves the whole batch and rejects identical independent Markdown', async t => {
  const box = sandbox(t);
  const other = '20200101-000001-cdef';
  put(box.pending(sampleId), '相同正文');
  put(box.pending(other), '另一单');
  put(box.archived(sampleId), '相同正文');
  await assert.rejects(box.feedback({ done: [other, sampleId], proof: reason }), /归档冲突/);
  assert.equal(text(box.pending(sampleId)), '相同正文');
  assert.ok(exists(box.pending(other)));
  assert.ok(!exists(box.receipt(sampleId)) && !exists(box.receipt(other)));
});

test('archive reenters after receipt publication or a hard link interrupted before unlink', async t => {
  const box = sandbox(t);
  const body = '原正文';
  put(box.pending(sampleId), body);
  const link = fs.linkSync;
  fs.linkSync = (source, dest) => {
    if (dest === box.archived(sampleId)) throw new Error('interrupted before publishing Markdown');
    return link(source, dest);
  };
  try {
    await assert.rejects(box.feedback({ done: [sampleId], proof: reason }), /interrupted/);
  } finally { fs.linkSync = link; }
  assert.ok(exists(box.receipt(sampleId)) && !exists(box.archived(sampleId)));
  assert.equal(await box.feedback({ done: [sampleId], proof: reason }), '已归档: 1');
  fs.linkSync(box.archived(sampleId), box.pending(sampleId));
  assert.equal(await box.feedback({ target }), '无待办反馈');
  assert.equal(await box.feedback({ done: [sampleId], proof: reason }), '已归档: 1');
  assert.ok(!exists(box.pending(sampleId)));
  assert.equal(text(box.archived(sampleId)), body);
});

test('archive publishes from the claimed inode and leaves a concurrent atomic save at the live path', async t => {
  const box = sandbox(t);
  const pending = put(box.pending(sampleId), '认领前正文');
  const edit = put(pending + '.editor', '并发保存的新版本');
  const rename = fs.renameSync;
  fs.renameSync = (source, dest) => {
    const result = rename(source, dest);
    if (source === pending && dest.endsWith('.pending')) rename(edit, pending);
    return result;
  };
  try {
    assert.equal(await box.feedback({ done: [sampleId], proof: reason }), '已归档: 1');
  } finally { fs.renameSync = rename; }
  assert.equal(text(box.archived(sampleId)), '认领前正文');
  assert.equal(text(pending), '并发保存的新版本');
  assert.deepEqual(feedbackCounts(box.root), { pending: 1, archived: 1 });
});

test('a new inode saved immediately before the claim is restored without publishing a receipt', async t => {
  const box = sandbox(t);
  const pending = put(box.pending(sampleId), '旧正文');
  const edit = put(pending + '.editor', '保存后的正文');
  const rename = fs.renameSync;
  fs.renameSync = (source, dest) => {
    if (source === pending && dest.endsWith('.pending')) rename(edit, pending);
    return rename(source, dest);
  };
  try {
    await assert.rejects(box.feedback({ done: [sampleId], proof: reason }), /待办单据已改动/);
  } finally { fs.renameSync = rename; }
  assert.equal(text(pending), '保存后的正文');
  assert.ok(!exists(box.receipt(sampleId)) && !exists(box.archived(sampleId)));
  assert.deepEqual(fs.readdirSync(path.dirname(pending)), [path.basename(pending)]);
});

test('a killed archive process leaves a reentrant claim before receipt or after Markdown publication', async t => {
  for (const point of ['claim', 'publish']) {
    await t.test(point, t => {
      const box = sandbox(t);
      const pending = put(box.pending(sampleId), '认领前正文');
      const args = ['-d', sampleId, '--wontfix', '验证重入'];
      const crash = put(path.join(box.tmp, 'crash.mjs'), `
        import fs from 'node:fs';
        const { linkSync, renameSync } = fs;
        const point = ${JSON.stringify(point)};
        fs.renameSync = (source, dest) => {
          renameSync(source, dest);
          if (point === 'claim' && dest.endsWith('.pending')) process.exit(73);
        };
        fs.linkSync = (source, dest) => {
          linkSync(source, dest);
          if (point === 'publish' && dest.endsWith('.md') && source.endsWith('.pending')) process.exit(73);
        };
        await import(${JSON.stringify(pathToFileURL(cli).href)});
      `);
      const stopped = box.node([crash, ...args]);
      assert.equal(stopped.status, 73, stopped.stderr);
      assert.ok(!exists(pending));
      assert.equal(exists(box.archived(sampleId)), point === 'publish');
      assert.deepEqual(feedbackCounts(box.root), point === 'publish' ? { pending: 0, archived: 1 } : { pending: 1, archived: 0 });
      put(pending, '并发保存的新版本');
      assert.equal(ok(box.node([cli, ...args])), '已归档: 1\n');
      assert.equal(text(box.archived(sampleId)), '认领前正文');
      assert.equal(text(pending), '并发保存的新版本');
      assert.deepEqual(fs.readdirSync(path.dirname(pending)), [path.basename(pending)]);
    });
  }
});

function copyFeedbackWithLinks(source, dest, files = new Map()) {
  fs.mkdirSync(dest);
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyFeedbackWithLinks(from, to, files);
    else {
      assert.ok(entry.isFile());
      const { dev, ino } = fs.statSync(from, { bigint: true });
      const key = dev + ':' + ino;
      if (files.has(key)) fs.linkSync(files.get(key), to);
      else {
        fs.copyFileSync(from, to);
        const restoredTime = new Date(2000, 0, 1);
        fs.utimesSync(to, restoredTime, restoredTime);
        files.set(key, to);
      }
    }
  }
}

test('a restored published claim reenters and preserves the independently saved live file', async t => {
  const original = '认领后发布的版本';
  for (const saved of ['原位保存的新版本', original]) {
    await t.test(saved, async t => {
      const box = sandbox(t);
      const live = put(box.pending(sampleId), original);
      const archived = box.archived(sampleId);
      const receipt = box.receipt(sampleId);
      const action = { done: [sampleId], proof: reason };
      const unlink = fs.unlinkSync;
      fs.unlinkSync = file => {
        if (file.endsWith('.pending') && exists(archived)) throw new Error('stop before claim cleanup');
        unlink(file);
      };
      try { await assert.rejects(box.feedback(action), /已归档: 1/); }
      finally { fs.unlinkSync = unlink; }
      put(live, saved);
      const siblings = fs.readdirSync(path.dirname(live));
      const claim = path.join(path.dirname(live), siblings.find(name => name.endsWith('.pending')));
      const marker = claim.slice(0, -'.pending'.length) + '.json';
      const copy = path.join(box.tmp, 'restored');
      copyFeedbackWithLinks(box.root, copy);
      const restored = file => path.join(copy, path.relative(box.root, file));
      const id = file => {
        const { dev, ino } = fs.statSync(file, { bigint: true });
        return dev + ':' + ino;
      };
      assert.notEqual(id(restored(claim)), id(claim));
      assert.equal(id(restored(claim)), id(restored(archived)));
      assert.notEqual(id(restored(live)), id(restored(claim)));
      assert.notEqual(fs.statSync(restored(claim)).mtimeMs, fs.statSync(claim).mtimeMs);
      const marked = fromJson(restored(marker));
      const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
      assert.equal(marked.sha256, sha256(fs.readFileSync(restored(claim))));
      assert.equal(path.basename(restored(claim)), '.agent-easy-claim-' +
        sha256([marked.name, marked.version, marked.sha256].join('\0')) + '.pending');
      assert.equal(id(restored(claim)), id(restored(marker.slice(0, -5) + '.identity')));
      for (const file of [marker, receipt]) assert.deepEqual(fs.readFileSync(restored(file)), fs.readFileSync(file));
      assert.deepEqual(feedbackCounts(box.root), { pending: 1, archived: 1 });
      assert.deepEqual(feedbackCounts(copy), feedbackCounts(box.root));
      const atCopy = { feedbackDir: copy };
      assert.equal(await box.feedback({ target }, atCopy), '[' + sampleId + '] ' + saved);
      assert.equal(await box.feedback(action, atCopy), '已归档: 1');
      assert.deepEqual(feedbackCounts(copy), { pending: 1, archived: 1 });
      assert.equal(text(restored(live)), saved);
      assert.equal(text(restored(archived)), original);
      assert.deepEqual(fs.readFileSync(restored(receipt)), fs.readFileSync(receipt));
      assert.deepEqual(fs.readdirSync(path.dirname(restored(live))), [path.basename(live)]);
      assert.ok(exists(claim) && exists(marker));
    });
  }
});

test('ordinary adds, list and text proof never probe the simulated client', async t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  client(box, repo);
  registered(box, repo);
  const result = idFrom(await box.feedback({ target, add: '普通新单' }, { conversationId: firstId }));
  assert.equal(await box.feedback({}), target + ':1');
  assert.match(await box.feedback({ target }), /普通新单/);
  assert.equal(await box.feedback({ done: [result], proof: reason }), '已归档: 1');
  assert.ok(!exists(box.log));
  assert.deepEqual(box.sends(), []);
});

test('Git proof trusts the registered repository and reachable same-source worktree HEAD only', async t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  const unrelated = makeRepo(box.tmp, 'other-repo');
  const linked = path.join(box.tmp, 'linked-tree');
  git(repo, 'worktree', 'add', '-q', '--detach', linked);
  git(linked, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '-q', '--allow-empty', '-m', 'worktree fixture');
  const commit = git(linked, 'rev-parse', 'HEAD');
  registered(box, repo);
  put(box.pending(sampleId), '待办');
  await assert.rejects(box.feedback({ done: [sampleId], proof: commit }, { mode: 'cli', cwd: unrelated }), /当前分支历史/);
  assert.ok(!exists(box.receipt(sampleId)));
  const result = box.node([cli, '-d', sampleId, '--commit', commit.slice(0, 9), '--cwd', linked]);
  assert.equal(ok(result), '已归档: 1\n');
  assert.equal(fromJson(box.receipt(sampleId)).proof.commit, commit);
  json(box.registry, {});
  assert.equal(ok(box.node([cli, '-d', sampleId, '--commit', commit.slice(0, 9), '--cwd', unrelated])), '已归档: 1\n');
});

test('all registered worktree HEADs validate before a mixed batch can write archive data', async t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  const linked = path.join(box.tmp, 'linked-proof');
  git(repo, 'worktree', 'add', '-q', '--detach', linked);
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '-q', '--allow-empty', '-m', 'only one of two heads');
  const commit = git(repo, 'rev-parse', 'HEAD');
  json(box.registry, { [target]: { repoPath: repo }, linked: { repoPath: linked } });
  put(box.pending(sampleId), '可达工位');
  put(box.pending(sampleId, 'linked'), '不可达工位');
  const names = [target + '/' + sampleId, 'linked/' + sampleId];
  for (const done of [names, [...names].reverse()]) {
    await assert.rejects(box.feedback({ done, proof: commit }), /当前分支历史/);
    assert.ok(!exists(path.join(box.root, '.done')));
    assert.deepEqual(fs.readdirSync(path.dirname(box.pending(sampleId))), [sampleId + '.md']);
  }
  const caller = { mode: 'cli', cwd: repo };
  assert.equal(await box.feedback({ done: names, proof: commit }, caller), '已归档: 2');
});

test('a mixed archive batch rejects independent repositories even when the requested commit exists in both', async t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  const clone = path.join(box.tmp, 'independent-clone');
  git(box.tmp, 'clone', '-q', '--no-hardlinks', repo, clone);
  const commit = git(repo, 'rev-parse', 'HEAD');
  assert.equal(git(clone, 'rev-parse', 'HEAD'), commit);
  assert.notEqual(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'),
    git(clone, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  put(box.pending(sampleId), '先结案');
  const first = { done: [target + '/' + sampleId], proof: commit };
  assert.equal(await box.feedback(first, { mode: 'cli', cwd: repo }), '已归档: 1');
  const receipt = fs.readFileSync(box.receipt(sampleId));
  put(box.pending(sampleId, 'other'), '另一仓仍待办');
  const done = [target + '/' + sampleId, 'other/' + sampleId];
  const checkPending = () => {
    assert.equal(text(box.pending(sampleId, 'other')), '另一仓仍待办');
    assert.deepEqual(fs.readdirSync(path.dirname(box.pending(sampleId, 'other'))), [sampleId + '.md']);
    assert.ok(!exists(box.archived(sampleId, 'other')) && !exists(box.receipt(sampleId, 'other')));
    assert.deepEqual(fs.readFileSync(box.receipt(sampleId)), receipt);
  };
  json(box.registry, { [target]: { repoPath: repo }, other: { repoPath: clone } });
  for (const order of [done, [...done].reverse()]) {
    await assert.rejects(box.feedback({ done: order, proof: commit }), /多个仓库/);
    checkPending();
  }

  json(box.registry, { other: { repoPath: clone } });
  await assert.rejects(box.feedback({ done, proof: commit }), /登记仓/);
  checkPending();
  await assert.rejects(box.feedback({ done, proof: commit }, { mode: 'cli', cwd: clone }), /登记仓/);
  assert.equal(await box.feedback(first), '已归档: 1');
  checkPending();

  const newer = '20200101-000001-aabb';
  put(box.pending(newer), '同一未登记目标的新待办');
  const singleTarget = { done: [...first.done, target + '/' + newer], proof: commit };
  assert.equal(await box.feedback(singleTarget, { mode: 'cli', cwd: repo }), '已归档: 2');
  assert.equal(fromJson(box.receipt(newer)).proof.commit, commit);
  checkPending();
});

test('a same-source caller can verify a multi-target batch of new pending tickets', async t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  const linked = path.join(box.tmp, 'caller-worktree');
  git(repo, 'worktree', 'add', '-q', '--detach', linked);
  const proof = git(repo, 'rev-parse', 'HEAD');
  json(box.registry, { [target]: { repoPath: repo } });
  put(box.pending(sampleId), '已登记目标待办');
  put(box.pending(sampleId, 'other'), '未登记目标待办');
  const done = [target + '/' + sampleId, 'other/' + sampleId];
  await assert.rejects(box.feedback({ done, proof }), /登记仓/);
  assert.ok(!exists(path.join(box.root, '.done')));
  assert.equal(await box.feedback({ done, proof }, { mode: 'cli', cwd: linked }), '已归档: 2');
  for (const name of [target, 'other']) {
    assert.equal(fromJson(box.receipt(sampleId, name)).proof.commit, proof);
    assert.ok(!exists(box.pending(sampleId, name)));
  }
});

test('a same-source mixed batch compares archived receipts to the newly resolved full SHA', async t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  const linked = path.join(box.tmp, 'linked-receipt');
  git(repo, 'worktree', 'add', '-q', '--detach', linked);
  const sha = git(repo, 'rev-parse', 'HEAD');
  const prefix = sha.slice(0, 10);
  json(box.registry, { [target]: { repoPath: repo }, linked: { repoPath: linked } });
  put(box.pending(sampleId), '先结案');
  assert.equal(await box.feedback({ done: [target + '/' + sampleId], proof: sha }), '已归档: 1');
  const receipt = box.receipt(sampleId);
  const bytes = fs.readFileSync(receipt);
  const old = fromJson(receipt);
  old.proof.commit = sha.slice(0, -1) + (sha.endsWith('0') ? '1' : '0');
  json(receipt, old);
  put(box.pending(sampleId, 'linked'), '同源待办');
  const done = [target + '/' + sampleId, 'linked/' + sampleId];
  await assert.rejects(box.feedback({ done, proof: prefix }), /归档冲突/);
  assert.ok(!exists(box.receipt(sampleId, 'linked')));
  assert.equal(text(box.pending(sampleId, 'linked')), '同源待办');
  fs.writeFileSync(receipt, bytes);
  assert.equal(await box.feedback({ done, proof: prefix }), '已归档: 2');
  assert.equal(fromJson(box.receipt(sampleId, 'linked')).proof.commit, sha);
  assert.deepEqual(fs.readFileSync(receipt), bytes);
});

test('a legacy receiptless archive requires a real commit while a verified receipt replays offline', async t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  const sha = git(repo, 'rev-parse', 'HEAD');
  registered(box, repo);
  put(box.archived(sampleId), '旧归档');
  await assert.rejects(box.feedback({ done: [sampleId], proof: '0'.repeat(40) }), /提交号无效/);
  assert.equal(await box.feedback({ done: [sampleId], proof: sha }), '已归档: 1');
  assert.ok(!exists(box.receipt(sampleId)));
  const newId = '20200101-000001-aabb';
  put(box.pending(newId), '有凭据的归档');
  assert.equal(await box.feedback({ done: [newId], proof: sha }), '已归档: 1');
  const receipt = fs.readFileSync(box.receipt(newId));
  registered(box, path.join(box.tmp, 'offline-repo'));
  assert.equal(await box.feedback({ done: [newId], proof: sha.slice(0, 10) }), '已归档: 1');
  assert.deepEqual(fs.readFileSync(box.receipt(newId)), receipt);
  await assert.rejects(box.feedback({ done: [sampleId], proof: sha }), /可信仓库|登记 Git 仓/);
});

test('MCP trusts request metadata, ignores argument injection and never trusts its process cwd', t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  client(box, repo);
  put(box.pending(sampleId), '待办');
  const commit = git(repo, 'rev-parse', 'HEAD');
  box.env.ANTIGRAVITY_CONVERSATION_ID = firstId;
  const action = { done: [sampleId], proof: commit };
  assert.match(value(single(box, action)), /缺少可信仓库/);
  assert.equal(single(box, { ...action, cwd: repo }, firstId).isError, true);
  assert.match(value(single(box, action, 'test-app')), /缺少可信仓库/);
  assert.ok(!exists(box.receipt(sampleId)));
  assert.equal(value(single(box, action, firstId)), '已归档: 1');
});

test('rejects cross-repository batches and non-commit Git objects without touching pending tickets', async t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  const second = makeRepo(box.tmp, 'second-repo');
  json(box.registry, { [target]: { repoPath: repo }, other: { repoPath: second } });
  put(box.pending(sampleId), '待办');
  put(box.pending(sampleId, 'other'), '另一仓');
  const commit = git(repo, 'rev-parse', 'HEAD');
  const tree = git(repo, 'rev-parse', 'HEAD^{tree}');
  await assert.rejects(box.feedback({ done: [target + '/' + sampleId, 'other/' + sampleId], proof: commit }), /多个仓库/);
  await assert.rejects(box.feedback({ target, done: [sampleId], proof: tree }), /提交号无效/);
  assert.ok(!exists(path.join(box.root, '.done')));
});

function sheetFile(repo, filename, owner, links) {
  const relative = '.work/changes/' + filename;
  const content = '# 约定\n\n关联反馈：' + links.join(', ') + '\n' + (owner ? '归属会话：' + owner + '\n' : '');
  return { file: put(path.join(repo, relative), content), relative, content };
}

test('only moves an explicit sheet from its verified owner after every association is archived', t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  client(box, repo);
  const other = '20200101-000002-bbbb';
  const links = [sampleId, other].map(id => target + '/' + id);
  const matching = sheetFile(repo, 'mine.md', firstId, links);
  const foreign = sheetFile(repo, 'other.md', secondId, links);
  const legacy = sheetFile(repo, 'legacy.md', '', links);
  for (const id of [sampleId, other]) put(box.pending(id), '待办');
  const done = (id, sheet, owner) => single(box, { done: [id], proof: reason, sheet: sheet.relative }, owner);
  assert.equal(value(done(sampleId, matching, firstId)), '已归档: 1');
  assert.ok(exists(matching.file));
  assert.equal(value(done(other, foreign, firstId)), '已归档: 1');
  assert.equal(value(done(other, legacy, firstId)), '已归档: 1');
  assert.equal(value(done(other, matching)), '已归档: 1');
  assert.ok(exists(foreign.file) && exists(legacy.file) && exists(matching.file));
  assert.equal(value(done(other, matching, firstId)), '已归档: 1');
  assert.ok(!exists(matching.file));
  const clean = path.join(repo, 'clean', 'agent-easy');
  const [moved] = fs.readdirSync(clean);
  assert.equal(text(path.join(clean, moved)), matching.content);
});

test('CLI environment session resolves a Git repository but cannot authorize sheet cleanup', t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  const unrelated = makeRepo(box.tmp, 'other-caller');
  client(box, repo);
  box.env.ANTIGRAVITY_CONVERSATION_ID = firstId;
  const sheet = sheetFile(repo, 'owner.md', firstId, [target + '/' + sampleId]);
  const commit = git(repo, 'rev-parse', 'HEAD');
  put(box.pending(sampleId), '待办');
  assert.doesNotMatch(ok(box.node([cli, '--help'])), /--sheet/);
  assert.equal(ok(box.node([cli, '--cwd', unrelated, '-d', sampleId, '--commit', commit, '--sheet', sheet.relative])), '已归档: 1\n');
  assert.ok(exists(box.archived(sampleId)) && exists(sheet.file));
  assert.ok(!exists(path.join(repo, 'clean')));
  assert.equal(value(single(box, { done: [sampleId], proof: commit, sheet: sheet.relative }, firstId)), '已归档: 1');
  assert.ok(!exists(sheet.file));
});

test('sheet cleanup and audit share canonical name validation with the guard', t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  client(box, repo);
  json(box.registry, { [target]: { aliases: ['old-label'] } });
  const sheet = sheetFile(repo, 'alias.md', firstId, ['old-label/' + sampleId]);
  const reserved = sheetFile(repo, 'reserved.md', firstId, ['COM1/' + sampleId]);
  const age = new Date(Date.now() - 9 * 86400000);
  fs.utimesSync(sheet.file, age, age);
  fs.utimesSync(reserved.file, age, age);
  put(box.pending(sampleId), '待办');
  assert.equal(value(single(box, { done: [sampleId], proof: reason, sheet: sheet.relative }, firstId)), '已归档: 1');
  assert.ok(exists(sheet.file));
  const report = audit(repo, 7, box.options);
  assert.match(report, /alias\.md .* 关联格式无效/);
  assert.match(report, /reserved\.md .* 关联格式无效/);
});

test('sheet traversal, junctions, unlinked tickets and forged owners cannot clean outside the association', t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  client(box, repo);
  const ref = target + '/' + sampleId;
  const outside = sheetFile(box.tmp, 'outside.md', firstId, [ref]);
  fs.mkdirSync(path.join(repo, '.work', 'changes'), { recursive: true });
  fs.symlinkSync(path.dirname(outside.file), path.join(repo, '.work', 'changes', 'junction'), 'junction');
  const other = '20200101-000001-aabb';
  const unlinked = sheetFile(repo, 'unlinked.md', firstId, [target + '/' + other]);
  put(box.pending(sampleId), '待办');
  put(box.archived(other), '已有归档');
  for (const sheet of ['.work/changes/../changes/junction/outside.md', outside.file, unlinked.relative]) {
    assert.equal(value(single(box, { done: [sampleId], proof: reason, sheet }, firstId)), '已归档: 1');
  }
  assert.ok(exists(outside.file) && exists(unlinked.file) && !exists(path.join(repo, 'clean')));
});

test('a sheet changed at the rename boundary returns to its original location with the newer content', async t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  client(box, repo);
  const sheet = sheetFile(repo, 'edited.md', firstId, [target + '/' + sampleId]);
  put(box.pending(sampleId), '待办');
  const rename = fs.renameSync;
  fs.renameSync = (source, dest) => {
    if (source === sheet.file) fs.appendFileSync(source, '并发更新\n');
    return rename(source, dest);
  };
  try {
    assert.equal(await box.feedback({ done: [sampleId], proof: reason, sheet: sheet.relative },
      { conversationId: firstId }), '已归档: 1');
  } finally { fs.renameSync = rename; }
  assert.equal(text(sheet.file), sheet.content + '并发更新\n');
  assert.deepEqual(fs.readdirSync(path.join(repo, 'clean', 'agent-easy')), []);
});

test('audit reads both source worktrees, applies age or full closure, and keeps every file unchanged', t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  const linked = path.join(box.tmp, 'linked-tree');
  git(repo, 'worktree', 'add', '-q', '--detach', linked);
  const old = sheetFile(repo, 'old.md', '', []);
  const all = sheetFile(linked, 'all.md', secondId, [target + '/' + sampleId]);
  const fresh = sheetFile(linked, 'fresh.md', firstId, [target + '/20200101-000002-bbbb']);
  const age = new Date(Date.now() - 8 * 86400000);
  const future = new Date(Date.now() + 86400000);
  fs.utimesSync(old.file, age, age);
  fs.utimesSync(fresh.file, future, future);
  const archived = put(box.archived(sampleId), '已归档');
  const before = [old.file, all.file, fresh.file, archived].map(file => [text(file), fs.statSync(file).mtimeMs]);
  const result = audit(linked, 7, box.options);
  assert.match(result, /主仓 \.work\/changes\/old.md .* 8 天 .* 需查责任人/);
  assert.match(result, /all.md .* 已归档 1\/1 .* test-app-window-two/);
  assert.doesNotMatch(result, /fresh.md/);
  assert.equal(ok(box.node([cli, 'audit', '--help'])),
    'agent-easy audit [天数]\n天数  默认为 7 天，0 列出全部变更单。\n');
  assert.equal(ok(box.node([cli, 'audit', '--cwd', linked])).trim(), result);
  assert.equal(ok(box.node([cli, 'audit', '7', '--cwd', linked])).trim(), result);
  const full = ok(box.node([cli, 'audit', '0', '--cwd', linked])).trim();
  assert.deepEqual(full.split('\n').filter(line => !line.includes('fresh.md')), result.split('\n'));
  assert.match(full, /fresh\.md \| 0 天 \| 已归档 0\/1/);
  assert.deepEqual([old.file, all.file, fresh.file, archived].map(file => [text(file), fs.statSync(file).mtimeMs]), before);
  assert.ok(!exists(box.registry) && !exists(path.join(linked, 'clean')));
});

test('bind verifies exact pinned request, can rebind, and respects the configured repository and keywords', t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  const foreign = makeRepo(box.tmp, 'unrelated');
  const configure = client(box, repo, { projects: {
    'fixture-project': { folderPath: repo }, 'foreign-project': { folderPath: foreign },
  } });
  const action = { target, bind: true };
  assert.equal(value(single(box, action, firstId)), '已绑定：' + target);
  const initial = fromJson(box.registry)[target];
  assert.deepEqual(initial, { repoPath: repo, sessionId: firstId, titleKeywords: [target] });
  const saved = { sentAt: '2025-01-01T00:00:00Z', ticketIds: [sampleId] };
  registered(box, repo, { titleKeywords: ['自定义'], lastDigest: saved });
  configure({ items: [app(secondId, { metadata: { projectId: 'foreign-project' } })] });
  assert.equal(single(box, action, secondId).isError, true);
  configure({ items: [app(secondId, { annotations: { pinned: 'true' } })] });
  assert.equal(single(box, action, secondId).isError, true);
  configure({ items: [app(secondId, { annotations: { title: '新标题' } })] });
  assert.equal(value(single(box, action, secondId)), '已绑定：' + target);
  assert.deepEqual(fromJson(box.registry)[target], { repoPath: repo, sessionId: secondId, titleKeywords: ['自定义'], lastDigest: saved });
  assert.deepEqual(box.sends(), []);
});

test('CLI bind requires one repository/title match and recognizes a junction to the same repository', t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  const junction = path.join(box.tmp, 'junction');
  fs.symlinkSync(repo, junction, 'junction');
  const configure = client(box, junction, { items: [app(), app(secondId)] });
  const args = [cli, '--cwd', repo, 'bind', target];
  assert.equal(box.node(args).status, 1);
  assert.ok(!exists(box.registry));
  configure({ items: [app(), app(secondId, { metadata: { parentConversationId: firstId } })] });
  assert.equal(ok(box.node(args)).trim(), '已绑定：' + target);
  assert.equal(fromJson(box.registry)[target].sessionId, firstId);
  fs.unlinkSync(box.registry);
  box.env.ANTIGRAVITY_CONVERSATION_ID = '';
  assert.equal(ok(box.node(args)).trim(), '已绑定：' + target);
  assert.equal(fromJson(box.registry)[target].sessionId, firstId);
  fs.unlinkSync(box.registry);
  box.env.ANTIGRAVITY_CONVERSATION_ID = 'invalid id';
  assert.equal(box.node(args).status, 1);
  assert.ok(!exists(box.registry));
});

test('optional bridge absence keeps inbox, digest fallback and registered proof usable', async t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  registered(box, repo);
  const id = idFrom(await box.feedback({ target, add: '紧急但本地可用', urgent: true }));
  assert.equal(await box.feedback({ target, notify: true }), '待办：1');
  assert.equal(await box.feedback({ done: [id], proof: git(repo, 'rev-parse', 'HEAD') }), '已归档: 1');
  assert.equal(await box.feedback({ target, notify: true }), '无新增待办');
  assert.ok(!exists(box.log));
});

test('direct listing disables discovery on repeated tokens, the twentieth page, malformed replies and errors', async t => {
  for (const [mode, count] of [['repeat', 2], ['limit', 20], ['unproved', 1], ['failure', 1]]) {
    await t.test(mode, async t => {
      const box = sandbox(t);
      const repo = makeRepo(box.tmp);
      registered(box, repo);
      client(box, repo, { mode, items: [app(secondId)] });
      put(box.pending(sampleId), '待办');
      assert.equal(await box.feedback({ target, notify: true }), '待办：1');
      assert.equal(text(box.log).trim().split('\n').length, count);
      assert.equal(fromJson(box.registry)[target].sessionId, firstId);
      assert.deepEqual(box.sends(), []);
      if (mode === 'repeat' || mode === 'limit') {
        registered(box, repo, { sessionId: secondId });
        assert.equal(await box.feedback({ target, notify: true }), '已汇总：1');
        assert.deepEqual(box.sends().map(send => send.id), [secondId]);
        assert.equal(text(box.log).trim().split('\n').length, 3 * count);
      }
    });
  }
});

test('repeated pagination keeps consistent exact IDs and excludes conflicting IDs', async t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  const configure = client(box, repo, { mode: 'paged', items: [app(), app(), app(secondId)] });
  put(box.pending(sampleId), '待办');
  registered(box, repo);
  assert.equal(await box.feedback({ target, notify: true }), '待办：1');
  assert.deepEqual(box.sends(), []);

  configure({ mode: 'repeat', firstPage: [app(), app(secondId)], items: [
    app(firstId, { annotations: { title: undefined } }), app(secondId, { annotations: { archived: true } }), app(secondId),
  ] });
  registered(box, repo, { sessionId: secondId });
  assert.equal(await box.feedback({ target, notify: true }), '待办：1');
  assert.deepEqual(box.sends(), []);
  assert.equal(fromJson(box.registry)[target].sessionId, secondId);

  const bound = 'untitled-repeat';
  assert.equal(value(single(box, { target: bound, bind: true }, firstId)), '已绑定：' + bound);
  assert.deepEqual(fromJson(box.registry)[bound].titleKeywords, [bound]);
  const unregistered = 'repeat-proof';
  put(box.pending(sampleId, unregistered), '待办');
  const done = { target: unregistered, done: [sampleId], proof: git(repo, 'rev-parse', 'HEAD') };
  assert.equal(value(single(box, done, firstId)), '已归档: 1');
  registered(box, repo);
  assert.equal(await box.feedback({ target, notify: true }), '已汇总：1');
  assert.deepEqual(box.sends().map(send => send.id), [firstId]);
});

function liveBridge(box) {
  const ipc = path.join(box.tmp, 'ipc');
  json(path.join(ipc, 'host.json'), { version: 2, pid: process.pid, instanceId: 'feedback-fixture' });
  return ipc;
}

function sidecarClient(box, repo, scenario) {
  client(box, repo, { sidecar: {}, ...scenario });
  delete box.env.FEEDBACK_TEST_DIRECT;
  return liveBridge(box);
}

function sidecarRows(count, head) {
  return [head, ...Array.from({ length: count - 1 }, (_, index) =>
    app('archived-fixture-' + index, { annotations: { archived: true } }))];
}

function sidecarRequests(box, ipc) {
  assert.ok(!exists(box.log), 'Sidecar-only listing must use file IPC');
  assert.deepEqual(box.sends(), [], 'Sidecar delivery must not call the direct executable');
  assert.deepEqual(fs.readdirSync(ipc).sort(), ['host.json', 'requests.log']);
  const requests = text(path.join(ipc, 'requests.log')).trim().split('\n').map(JSON.parse);
  for (const request of requests) {
    assert.ok(request.expiresAtMs > request.createdAtMs);
    if (request.action === 'list_conversations') assert.deepEqual(request.params, {});
  }
  return requests;
}

test('Sidecar-only MCP bind and request-ID cwd accept an untitled exact session at the discovery limit', t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  const items = sidecarRows(1900, app(secondId, { annotations: { title: undefined } }));
  const ipc = sidecarClient(box, repo, { items });
  assert.equal(value(single(box, { target, bind: true }, secondId)), '已绑定：' + target);
  assert.deepEqual(fromJson(box.registry)[target], { repoPath: repo, sessionId: secondId, titleKeywords: [target] });
  registered(box, repo, { titleKeywords: ['人工关键词'] });
  assert.equal(value(single(box, { target, bind: true }, secondId)), '已绑定：' + target);
  assert.deepEqual(fromJson(box.registry)[target], { repoPath: repo, sessionId: secondId, titleKeywords: ['人工关键词'] });
  const other = 'unregistered';
  put(box.pending(sampleId, other), '未登记仓的待办');
  const done = { target: other, done: [sampleId], proof: git(repo, 'rev-parse', 'HEAD') };
  assert.match(value(single(box, done, firstId)), /缺少可信仓库/);
  assert.equal(value(single(box, done, secondId)), '已归档: 1');
  assert.deepEqual(sidecarRequests(box, ipc).map(request => request.action), Array(4).fill('list_conversations'));
});

test('Sidecar-only bound delivery at 1900 rechecks an untitled exact ID before sending', async t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  registered(box, repo);
  const items = sidecarRows(1900, app(firstId, { annotations: { title: undefined } }));
  const unavailable = sidecarRows(1900, app(firstId, { annotations: { title: undefined, pinned: false } }));
  const ipc = sidecarClient(box, repo, { items, sidecar: {
    listReplies: [{ ok: true, conversations: items }, { ok: true, conversations: unavailable }],
  } });
  put(box.pending(sampleId), '待办');
  assert.equal(await box.feedback({ target, notify: true }), '待办：1');
  assert.equal(await box.feedback({ target, notify: true }), '已汇总：1');
  const requests = sidecarRequests(box, ipc);
  assert.deepEqual(requests.map(request => request.action), [...Array(4).fill('list_conversations'), 'send_app_message']);
  assert.equal(requests.at(-1).params.targetId, firstId);
  assert.equal(fromJson(box.registry)[target].sessionId, firstId);
});

test('Sidecar-only discovery counts raw rows and permits drift at 1899', async t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  registered(box, repo);
  const ipc = sidecarClient(box, repo, { items: sidecarRows(1899, app(secondId)) });
  put(box.pending(sampleId), '待办');
  assert.equal(await box.feedback({ target, notify: true }), '已汇总：1');
  const requests = sidecarRequests(box, ipc);
  assert.deepEqual(requests.map(request => request.action), ['list_conversations', 'list_conversations', 'send_app_message']);
  assert.equal(requests.at(-1).params.targetId, secondId);
  assert.equal(fromJson(box.registry)[target].sessionId, secondId);
  assert.equal(ok(box.node([cli, '--cwd', repo, 'bind', target])).trim(), '已绑定：' + target);
});

test('Sidecar-only discovery closes at 1900 and leaves urgent feedback in the inbox', async t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  registered(box, repo);
  const ipc = sidecarClient(box, repo, { items: sidecarRows(1900, app(secondId)) });
  const before = text(box.registry);
  const id = idFrom(await box.feedback({ target, add: '紧急单留箱', urgent: true }));
  assert.ok(exists(box.pending(id)));
  assert.equal(await box.feedback({ target, notify: true }), '待办：1');
  assert.equal(box.node([cli, '--cwd', repo, 'bind', target]).status, 1);
  assert.deepEqual(sidecarRequests(box, ipc).map(request => request.action), Array(3).fill('list_conversations'));
  assert.equal(text(box.registry), before);
});

test('Sidecar-only listing rejects invalid replies and requires a live host', async t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  registered(box, repo);
  const ipc = sidecarClient(box, repo, { sidecar: { listReplies: [
    { ok: false, conversations: [app()] },
    { ok: true, conversations: {} },
    { ok: true, conversations: [app(), null] },
  ] } });
  put(box.pending(sampleId), '待办');
  for (let index = 0; index < 3; index += 1) {
    assert.equal(await box.feedback({ target, notify: true }), '待办：1');
  }
  const requests = sidecarRequests(box, ipc);
  assert.deepEqual(requests.map(request => request.action), Array(3).fill('list_conversations'));
  json(path.join(ipc, 'host.json'), { version: 2, instanceId: 'dead-fixture' });
  assert.equal(await box.feedback({ target, notify: true }), '待办：1');
  assert.deepEqual(sidecarRequests(box, ipc), requests);
});

test('complete pagination supports unique drift and confirmed digests include newly added older IDs', async t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  registered(box, repo);
  client(box, repo, { mode: 'paged', items: [
    app(firstId, { annotations: { pinned: false } }),
    app(secondId),
  ] });
  const original = '20260101-010203-aabb';
  put(box.pending(original), '核对预览');
  assert.equal(await box.feedback({ target, notify: true }), '已汇总：1');
  assert.equal(fromJson(box.registry)[target].sessionId, secondId);
  assert.deepEqual(fromJson(box.registry)[target].lastDigest.ticketIds, [original]);
  const before = text(box.log);
  assert.equal(await box.feedback({ target, notify: true }), '无新增待办');
  assert.equal(text(box.log), before);
  put(box.pending(sampleId), 'Trace src/hidden-file.js ' + firstId.toUpperCase() + ' pageToken\n补录较旧单');
  assert.equal(await box.feedback({ target, notify: true }), '已汇总：1');
  assert.deepEqual(box.sends().map(send => send.id), [secondId, secondId]);
  assert.match(box.sends()[1].text, /待办 2 项.*\n• 补录较旧单/);
  assert.doesNotMatch(box.sends()[1].text, /核对预览/);
  assert.doesNotMatch(box.sends()[1].text, /hidden-file|test-app-window|pageToken/i);
});

test('stale, unpinned, ambiguous, malformed, unavailable and self windows never send', async t => {
  const variants = {
    stale: { items: [] }, unpinned: { items: [app(firstId, { annotations: { pinned: false } })] },
    ambiguous: { items: [app(secondId), app('test-app-window-three')] },
    unmapped: { items: [app(secondId, { metadata: { projectId: 'unknown-project' } }), app('test-app-window-three')] },
    archived: { items: [app(firstId, { annotations: { archived: true } })] },
    unavailable: { items: [app(firstId, { state: { runState: 'RUN_STATE_KILLED' } })] },
    secondSnapshot: { rounds: [[app(secondId)], [app(secondId, { annotations: { pinned: false } })]] },
    self: { items: [app()] },
  };
  for (const [name, variant] of Object.entries(variants)) {
    await t.test(name, async t => {
      const box = sandbox(t);
      const repo = makeRepo(box.tmp);
      registered(box, repo);
      client(box, repo, variant);
      put(box.pending(sampleId), '待办');
      assert.equal(await box.feedback({ target, notify: true }, { conversationId: name === 'self' ? firstId : undefined }), '待办：1');
      assert.deepEqual(box.sends(), []);
      assert.equal(fromJson(box.registry)[target].sessionId, firstId);
    });
  }
});

function asyncCli(box, t, args) {
  const child = spawn(process.execPath, [cli, ...args], { cwd: box.tmp, env: box.env,
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const result = new Promise((resolve, reject) => {
    child.on('error', reject).once('close', status => resolve({ status, stdout, stderr }));
  });
  return { child, result };
}

test('parallel archive requests converge on the same unchanged Markdown and one receipt', async t => {
  const box = sandbox(t);
  put(box.pending(sampleId), '原正文');
  const commands = [[sampleId], [target + '/' + sampleId + '.md'], [sampleId.slice(-4)]]
    .map(ids => asyncCli(box, t, ['-d', ...ids, '--wontfix', '保留原行为']).result);
  for (const result of await Promise.all(commands)) assert.equal(ok(result), '已归档: 1\n');
  assert.equal(text(box.archived(sampleId)), '原正文');
  assert.equal(fromJson(box.receipt(sampleId)).proof.reason, '保留原行为');
  assert.equal(fs.readdirSync(path.dirname(box.archived(sampleId))).length, 2);
  assert.ok(!exists(box.pending(sampleId)));
});

test('a failed pre-send window check releases the attempt for the same pending snapshot', async t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  registered(box, repo);
  client(box, repo, { rounds: [[app()], [app(firstId, { annotations: { pinned: false } })]] });
  put(box.pending(sampleId), '待办');
  assert.equal(await box.feedback({ target, notify: true }), '待办：1');
  assert.equal(box.sends().length, 0);
  assert.equal(await box.feedback({ target, notify: true }), '已汇总：1');
  assert.equal(box.sends().length, 1);
});

test('cross-process urgent and digest reserve once, normalize duplicates and hide sensitive text', async t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  registered(box, repo);
  client(box, repo, { pause: 400 });
  const unsafe = 'Trace ' + firstId.toUpperCase() + ' at ' + path.join(box.tmp, 'synthetic', 'secret') + ' with pageToken';
  const issue = '恢复表头';
  const urgent = [unsafe + '\r\n' + issue, '  ' + unsafe + '\n' + issue + '  ', '另一处阻断'];
  const writers = urgent.map(body => asyncCli(box, t, ['--urgent', target, body]).result);
  for (const result of await Promise.all(writers)) idFrom(ok(result).trim());
  const first = box.sends();
  assert.equal(first.length, 1);
  assert.doesNotMatch(first[0].text, /synthetic|pageToken|test-app-window/i);
  assert.match(first[0].text, /反馈/);
  const digests = Array.from({ length: 3 }, () => asyncCli(box, t, ['digest', target]).result);
  const results = (await Promise.all(digests)).map(result => ok(result).trim());
  assert.equal(results.filter(result => result === '已汇总：3').length, 1);
  assert.equal(box.sends().length, 2);
  assert.equal(ok(box.node([cli, 'digest', target])).trim(), '无新增待办');
});

test('generic unsuccessful receipt is retained and later digest sends only the new ticket', async t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  registered(box, repo);
  const configure = client(box, repo, { reply: 'unknown' });
  put(box.pending(sampleId), '未知回执旧项');
  assert.equal(ok(box.node([cli, 'digest', target])).trim(), '待办：1');
  assert.equal(fromJson(box.registry)[target].lastDigest, undefined);
  assert.equal(ok(box.node([cli, 'digest', target])).trim(), '无新增待办');
  assert.equal(box.sends().length, 1);
  const fresh = '20200101-000006-aabb';
  put(box.pending(fresh), '新增项');
  configure({ reply: 'sent' });
  assert.equal(ok(box.node([cli, 'digest', target])).trim(), '已汇总：1');
  assert.deepEqual(fromJson(box.registry)[target].lastDigest.ticketIds, [fresh]);
  assert.doesNotMatch(box.sends()[1].text, /未知回执旧项/);
  assert.match(box.sends()[1].text, /新增项/);
});

test('a disappeared sender keeps its durable snapshot and a later process handles only new work', async t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  registered(box, repo);
  const configure = client(box, repo);
  const ipc = liveBridge(box);
  put(box.pending(sampleId), '旧尝试');
  const sending = asyncCli(box, t, ['digest', target]);
  let reqFile;
  for (let i = 0; i < 250 && !reqFile; i += 1) {
    reqFile = fs.readdirSync(ipc).find(file => file.endsWith('.req.json'));
    if (!reqFile) await delay(20);
  }
  assert.ok(reqFile);
  const req = fromJson(path.join(ipc, reqFile));
  assert.equal(req.action, 'send_app_message');
  sending.child.kill();
  assert.equal((await sending.result).status, null);
  fs.unlinkSync(path.join(ipc, 'host.json'));
  assert.equal(ok(box.node([cli, 'digest', target])).trim(), '无新增待办');
  put(box.pending('20200101-000009-aabb'), '新尝试');
  configure({});
  assert.equal(ok(box.node([cli, 'digest', target])).trim(), '已汇总：1');
  assert.doesNotMatch(box.sends()[0].text, /旧尝试/);
});

test('live Sidecar consumes a direct-verified snapshot and an ambiguous IPC receipt never falls back', async t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  registered(box, repo);
  client(box, repo);
  const ipc = liveBridge(box);
  put(box.pending(sampleId), 'IPC 验证');
  const sending = asyncCli(box, t, ['digest', target]);
  let reqFile;
  for (let i = 0; i < 250 && !reqFile; i += 1) {
    reqFile = fs.readdirSync(ipc).find(file => file.endsWith('.req.json'));
    if (!reqFile) await delay(20);
  }
  assert.ok(reqFile);
  const req = fromJson(path.join(ipc, reqFile));
  json(path.join(ipc, req.id + '.res.json'), { ok: false, error: '执行失败' });
  assert.equal(ok(await sending.result).trim(), '待办：1');
  assert.deepEqual(box.sends(), []);
  assert.deepEqual(fs.readdirSync(ipc), ['host.json']);
  assert.equal(ok(box.node([cli, 'digest', target])).trim(), '无新增待办');
});

test('unknown urgent IPC receipt excludes only that ticket from digest while cooling down urgent sends', async t => {
  const box = sandbox(t);
  const repo = makeRepo(box.tmp);
  registered(box, repo);
  client(box, repo);
  const ipc = liveBridge(box);
  const sensitive = ['', 'home', 'fixture', 'private.txt'].join('/');
  const urgent = asyncCli(box, t, ['--urgent', target, '参考：' + sensitive + '\n仍可复现场景']);
  let request;
  for (let i = 0; i < 250 && !request; i += 1) {
    const file = fs.readdirSync(ipc).find(name => name.endsWith('.req.json'));
    if (file) request = fromJson(path.join(ipc, file));
    else await delay(20);
  }
  assert.ok(request);
  assert.equal(request.action, 'send_app_message');
  assert.equal(request.params.targetId, firstId);
  assert.doesNotMatch(request.params.text, /private\.txt|参考：/);
  assert.match(request.params.text, /仍可复现场景/);
  json(path.join(ipc, request.id + '.res.json'), { ok: false, error: '模拟未知回执' });
  const unknownId = idFrom(ok(await urgent.result).trim());
  assert.ok(exists(box.pending(unknownId)));
  assert.equal(ok(box.node([cli, 'digest', target])).trim(), '无新增待办');
  assert.deepEqual(fs.readdirSync(ipc), ['host.json']);
  fs.unlinkSync(path.join(ipc, 'host.json'));
  const eligible = idFrom(ok(box.node([cli, '--urgent', target, '冷却中的新增项'])).trim());
  assert.deepEqual(box.sends(), []);
  assert.equal(ok(box.node([cli, 'digest', target])).trim(), '已汇总：1');
  assert.deepEqual(fromJson(box.registry)[target].lastDigest.ticketIds, [eligible]);
  assert.equal(box.sends().length, 1);
  assert.match(box.sends()[0].text, /冷却中的新增项/);
  assert.doesNotMatch(box.sends()[0].text, /仍可复现场景/);
});
