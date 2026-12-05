#!/usr/bin/env node
// Stdio JSON-RPC with Content-Length framing and newline-delimited JSON.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_ADD_LENGTH, PACKAGE_VERSION, feedback, resolveHomeDir, submitLegacyFeedback } from './core.mjs';
import { readJson } from './registry.mjs';

export const TARGET_DESCRIPTION = 'Skill、插件或项目名';
const agyConversation = 'antigravity.google/conversation_id';

export const MCP_TOOLS = Object.freeze([
  {
    name: 'feedback',
    description: '记录、查询或结案反馈',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        target: { type: 'string', description: TARGET_DESCRIPTION },
        add: { type: 'string', minLength: 1, maxLength: MAX_ADD_LENGTH, description: '问题与改法，须有 target' },
        done: { type: 'array', minItems: 1, items: { type: 'string' },
          description: '#短号须有目标，也可用目标/#短号、完整单号或唯一四位尾号' },
        urgent: { type: 'boolean', description: '仅随 add，用于当前阻断' },
        bind: { type: 'boolean', description: '仅与 target 同传' },
        notify: { type: 'boolean', description: '仅与 target 同传' },
        proof: { type: 'string', minLength: 1, description: '随 done：已验证提交号，或 duplicate:<单号> <依据> / wontfix:<依据>' },
        sheet: { type: 'string', description: '可选，仅随 done 清理本会话关联的历史变更单' },
      },
      dependentRequired: { add: ['target'], done: ['proof'], sheet: ['done'], proof: ['done'],
        urgent: ['add'], bind: ['target'], notify: ['target'] },
    },
  },
]);

function textResult(value) {
  return { content: [{ type: 'text', text: value }] };
}

const isIdentity = value => typeof value === 'string' && value.trim() && !value.includes('\0');
const absoluteDirectory = value => typeof value === 'string' && path.isAbsolute(value);

function readWorkspace(env, host, identity) {
  const hash = createHash('sha256').update(host + '\0' + identity).digest('hex');
  try {
    return readJson(path.join(resolveHomeDir(undefined, env), '.agents', '.cache', 'agent-easy', 'workspaces', hash + '.json'));
  } catch {
    // Missing or unusable source data does not prevent inbox intake.
  }
}

function sourceDirectory(env, host, meta) {
  if (env.AGENT_FEEDBACK_PROJECT) return;
  if (host === 'claude') return absoluteDirectory(env.CLAUDE_PROJECT_DIR) ? env.CLAUDE_PROJECT_DIR : undefined;
  if (host === 'agy') {
    const identity = meta?.[agyConversation];
    if (!isIdentity(identity)) return;
    const record = readWorkspace(env, host, identity);
    if (record?.sessionId === identity && absoluteDirectory(record.cwd)) return record.cwd;
  }
  if (host === 'codex') {
    const turnMeta = meta?.['x-codex-turn-metadata'];
    const candidates = [
      [meta?.sessionId, turnMeta?.session_id],
      [meta?.threadId, turnMeta?.thread_id],
      [meta?.agentId, turnMeta?.agent_id],
      [meta?.turnId, turnMeta?.turn_id],
    ].map(pair => [...new Set(pair.filter(isIdentity))]);
    if (candidates.some(pair => pair.length > 1)) return;
    const [session, thread, reportedAgent, turn] = candidates.map(([value]) => value);
    const agent = reportedAgent === session ? undefined : reportedAgent;
    const identity = turn ?? agent ?? thread ?? session;
    if (!identity) return;
    const record = readWorkspace(env, host, identity);
    if (!absoluteDirectory(record?.cwd) || !isIdentity(record.sessionId) ||
        (session && record.sessionId !== session) ||
        (thread && ![record.sessionId, record.agentId].includes(thread)) ||
        (agent && record.agentId !== agent)) return;
    if (turn) {
      if (record.turnId !== turn) return;
      const child = agent ?? (thread === record.agentId ? thread : undefined);
      if (child) {
        const other = readWorkspace(env, host, child);
        if (other?.turnId === turn && (other.sessionId !== record.sessionId ||
            other.agentId !== record.agentId || other.cwd !== record.cwd)) return;
      }
    } else if (identity !== (record.agentId ?? record.sessionId) || (!record.agentId && record.turnId)) {
      // A parent-only call cannot claim a record written for a child or a particular turn.
      return;
    }
    return record.cwd;
  }
}

export async function handleMcpToolCall(toolName, args = {}, env = process.env, metadata) {
  const configuredHost = env.AGENT_FEEDBACK_HOST?.toLowerCase();
  const host = configuredHost === 'antigravity' ? 'agy' : configuredHost;
  const meta = typeof metadata === 'string' ? { [agyConversation]: metadata } : metadata;
  const conversationId = host === 'claude' || host === 'codex' ? undefined : meta?.[agyConversation];
  const options = { env, mode: 'mcp', conversationId };
  if (toolName === 'feedback_submit' || (toolName === 'feedback' && typeof args?.add === 'string')) {
    options.sourceCwd = sourceDirectory(env, host, meta);
  }
  if (toolName === 'feedback_submit') return textResult(await submitLegacyFeedback(args ?? {}, options));
  if (toolName === 'feedback_list') {
    return textResult(await feedback(args?.name === undefined ? {} : { target: args.name }, { ...options, legacy: true }));
  }
  if (toolName !== 'feedback') throw new Error('工具不存在；请调用 feedback');
  return textResult(await feedback(args, options));
}

export function startMcpServer({
  stdin = process.stdin,
  stdout = process.stdout,
  env = process.env,
} = {}) {
  function writeFrame(obj, framing = 'ndjson') {
    const json = JSON.stringify(obj);
    if (framing === 'content-length') {
      const byteLen = Buffer.byteLength(json, 'utf8');
      stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      stdout.write(`${json}\n`);
    }
  }

  async function dispatch(msg, framing) {
    if (!msg || typeof msg !== 'object') return;

    if (msg.method === 'initialize') {
      writeFrame(
        {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion || '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'agent-feedback', version: PACKAGE_VERSION },
          },
        },
        framing
      );
      return;
    }

    if (msg.method === 'notifications/initialized' || msg.id === undefined) {
      return;
    }

    if (msg.method === 'ping') {
      writeFrame({ jsonrpc: '2.0', id: msg.id, result: {} }, framing);
      return;
    }

    if (msg.method === 'tools/list') {
      writeFrame({ jsonrpc: '2.0', id: msg.id, result: { tools: MCP_TOOLS } }, framing);
      return;
    }

    if (msg.method === 'tools/call') {
      try {
        const result = await handleMcpToolCall(msg.params?.name, msg.params?.arguments, env, msg.params?._meta);
        writeFrame({ jsonrpc: '2.0', id: msg.id, result }, framing);
      } catch (err) {
        writeFrame(
          {
            jsonrpc: '2.0',
            id: msg.id,
            result: { ...textResult(err.message), isError: true },
          },
          framing
        );
      }
      return;
    }

    writeFrame(
      {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: 'MCP 方法不存在；请使用受支持的 MCP 方法' },
      },
      framing
    );
  }

  let rawBuffer = Buffer.alloc(0);
  let requests = Promise.resolve();

  function enqueue(json, framing) {
    try {
      const message = JSON.parse(json);
      requests = requests.then(() => dispatch(message, framing));
    } catch {
      // Skip an invalid JSON frame and continue reading.
    }
  }

  const onData = (chunk) => {
    const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    rawBuffer = rawBuffer.length === 0 ? bufChunk : Buffer.concat([rawBuffer, bufChunk]);

    while (rawBuffer.length > 0) {
      // Skip leading CR/LF whitespace between frames
      let firstNonWs = 0;
      while (
        firstNonWs < rawBuffer.length &&
        (rawBuffer[firstNonWs] === 0x0d || rawBuffer[firstNonWs] === 0x0a)
      ) {
        firstNonWs += 1;
      }
      if (firstNonWs > 0) {
        rawBuffer = rawBuffer.subarray(firstNonWs);
      }
      if (rawBuffer.length === 0) break;

      const headPreview = rawBuffer.subarray(0, Math.min(rawBuffer.length, 64)).toString('latin1');
      if (
        rawBuffer[0] !== 0x7b &&
        rawBuffer[0] !== 0x5b &&
        /^[A-Za-z0-9-]+:\s*/.test(headPreview)
      ) {
        const crlfSepIdx = rawBuffer.indexOf('\r\n\r\n');
        const lfSepIdx = rawBuffer.indexOf('\n\n');
        let sepIdx = -1;
        let sepLen = 4;
        if (crlfSepIdx !== -1 && (lfSepIdx === -1 || crlfSepIdx < lfSepIdx)) {
          sepIdx = crlfSepIdx;
          sepLen = 4;
        } else if (lfSepIdx !== -1) {
          sepIdx = lfSepIdx;
          sepLen = 2;
        }
        if (sepIdx === -1) break;

        const headerText = rawBuffer.subarray(0, sepIdx).toString('latin1');
        const m = headerText.match(/^Content-Length:\s*(\d+)\s*$/im);
        if (!m) {
          rawBuffer = rawBuffer.subarray(sepIdx + sepLen);
          continue;
        }
        const contentLen = Number.parseInt(m[1], 10);
        const bodyStart = sepIdx + sepLen;
        if (rawBuffer.length < bodyStart + contentLen) break;

        const jsonText = rawBuffer.subarray(bodyStart, bodyStart + contentLen).toString('utf8');
        rawBuffer = rawBuffer.subarray(bodyStart + contentLen);
        enqueue(jsonText, 'content-length');
        continue;
      }

      const nlIdx = rawBuffer.indexOf(0x0a);
      if (nlIdx === -1) break;
      const lineText = rawBuffer.subarray(0, nlIdx).toString('utf8').trim();
      rawBuffer = rawBuffer.subarray(nlIdx + 1);
      if (!lineText) continue;
      enqueue(lineText, 'ndjson');
    }
  };

  stdin.on('data', onData);
  return {
    close() {
      stdin.off('data', onData);
    },
  };
}

const invokedDirectly =
  process.argv[1] &&
  (() => {
    const a = path.resolve(process.argv[1]);
    const b = fileURLToPath(import.meta.url);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  })();

if (invokedDirectly) {
  startMcpServer();
}
