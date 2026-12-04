import { DEFAULT_AUDIT_DAYS, audit, feedback, isCommitHash, submitLegacyFeedback } from './core.mjs';
import { startMcpServer, TARGET_DESCRIPTION } from './mcp-server.mjs';

const AUDIT_USAGE = 'agent-easy audit [天数]';
const AUDIT_HELP = AUDIT_USAGE + '\n天数  默认为 ' + DEFAULT_AUDIT_DAYS + ' 天，0 列出全部变更单。\n';
const HELP = [
  '记录、查询或结案反馈',
  'agent-easy [--cwd <目录>] [--] [<target> [<正文>|-]]',
  'agent-easy --urgent <target> <正文>|-',
  'agent-easy bind <target>',
  'agent-easy digest <target>',
  'agent-easy -d <单号...> (--commit <提交号> | --duplicate "<单号> <依据>" | --wontfix <依据>)',
  AUDIT_USAGE,
  'target  ' + TARGET_DESCRIPTION + '。- 从 stdin 读正文，-- 后为字面参数。',
].join('\n') + '\n';

const LEGACY_OPTIONS = {
  hook: /^--(?:host|dir|home|min-tools)(?:=|$)/,
  list: /^--(?:kind|name|urgency|limit|include-targets|dir|home|json)(?:=|$)/,
  submit: /^--(?:kind|name|urgency|title|content|from|project|dir|home|json)(?:=|$)/,
};

function legacyFlags(argv) {
  const flags = Object.create(null);
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) continue;
    const [key, value] = argv[i].slice(2).split(/=(.*)/s, 2);
    if (value !== undefined) flags[key] = value;
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) flags[key] = argv[++i];
  }
  return flags;
}

const invalid = () => new Error('命令参数无效；请查看 agent-easy --help');

function readFlag(argv, i, flags) {
  const [key, inline] = argv[i].slice(2).split(/=(.*)/s, 2);
  const value = inline ?? argv[++i];
  if (!value || value.startsWith('--') || Object.hasOwn(flags, key)) throw invalid();
  flags[key] = value;
  return i;
}

function leadingOptions(argv) {
  const flags = {};
  let i = 0;
  for (; i < argv.length; i += 1) {
    if (argv[i] === '--urgent' && !flags.urgent) flags.urgent = true;
    else if (/^--cwd(?:=|$)/.test(argv[i])) i = readFlag(argv, i, flags);
    else break;
  }
  const literal = argv[i] === '--';
  return { values: argv.slice(i + Number(literal)), flags, literal };
}

function commandOptions(argv, flags, allowed) {
  const values = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (allowed.test(argv[i])) i = readFlag(argv, i, flags);
    else if (argv[i].startsWith('-')) throw invalid();
    else values.push(argv[i]);
  }
  return values;
}

async function readStdin(stdin) {
  const chunks = [];
  for await (const chunk of stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

export async function runCli(argv = process.argv.slice(2), {
  stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, env = process.env,
} = {}) {
  const [command, ...args] = argv;
  const legacy = Object.hasOwn(LEGACY_OPTIONS, command) && (!args.length || LEGACY_OPTIONS[command].test(args[0]));
  try {
    let result;
    if (command === '--help' || command === '-h') {
      stdout.write(HELP);
      return 0;
    }
    if (command === 'hook' && legacy) {
      stdout.write('{}\n');
      return 0;
    }
    if (command === 'mcp' && !args.length) {
      startMcpServer({ stdin, stdout, env });
      return 0;
    }
    if ((command === 'submit' || command === 'list') && legacy) {
      const flags = legacyFlags(args);
      const options = { homeDir: flags.home, feedbackDir: flags.dir, mode: 'cli', legacy: true, env };
      result = command === 'submit' ? await submitLegacyFeedback(flags, options)
        : await feedback(flags.name === undefined ? {} : { target: flags.name }, options);
    } else {
      const { values, flags, literal } = leadingOptions(argv);
      const [first, second, ...rest] = values;
      if (!literal && first === '-d') {
        const done = commandOptions(values.slice(1), flags, /^--(?:cwd|commit|duplicate|wontfix|sheet)(?:=|$)/);
        const { cwd, urgent, commit, duplicate, wontfix, sheet } = flags;
        const proofs = [commit, duplicate && 'duplicate:' + duplicate, wontfix && 'wontfix:' + wontfix].filter(Boolean);
        if (urgent || proofs.length > 1) throw invalid();
        if (commit && !isCommitHash(commit)) throw new Error('提交号无效；请为 --commit 填写十六进制提交号');
        const request = { done };
        if (proofs.length) request.proof = proofs[0];
        if (sheet) request.sheet = sheet;
        result = await feedback(request, { mode: 'cli', cwd, env });
      } else if (!literal && first === 'audit') {
        if (!flags.urgent && values.length === 2 && ['--help', '-h'].includes(second)) {
          stdout.write(AUDIT_HELP);
          return 0;
        }
        const days = commandOptions(values.slice(1), flags, /^--cwd(?:=|$)/);
        if (flags.urgent || days.length > 1 || (days.length && !/^\d+$/.test(days[0]))) throw invalid();
        result = audit(flags.cwd ?? process.cwd(), days.length ? Number(days[0]) : undefined, { env });
      } else {
        const { cwd, urgent } = flags;
        if (rest.length || (!literal && first?.startsWith('-'))) throw invalid();
        const options = { mode: 'cli', cwd, env };
        if (!literal && ['bind', 'digest'].includes(first)) {
          if (urgent || !second) throw invalid();
          result = await feedback({ target: second, [first === 'bind' ? 'bind' : 'notify']: true }, options);
        } else {
          const request = {};
          if (first !== undefined) request.target = first;
          if (second !== undefined) request.add = second === '-' ? await readStdin(stdin) : second;
          if (urgent) request.urgent = true;
          result = await feedback(request, options);
        }
      }
    }
    stdout.write(result + '\n');
    return 0;
  } catch (error) {
    stderr.write(error.message + '\n');
    return 1;
  }
}
