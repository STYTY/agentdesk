/**
 * 思考档位 / 模式 / 模型的实测对比
 *
 * 关键点：每个条件用**全新会话**，避免历史累积污染 token 与延迟。
 *
 * 用法：node scripts/probe-effort.mjs [cwd]
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

function resolveOpencode() {
  if (process.env.OPENCODE_BIN && existsSync(process.env.OPENCODE_BIN)) return process.env.OPENCODE_BIN;
  const home = process.env.USERPROFILE || process.env.HOME || '';
  for (const p of [
    path.join(home, 'Apps', 'npm-global', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'),
    path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'),
  ]) if (existsSync(p)) return p;
  return null;
}

const bin = resolveOpencode();
if (!bin) { console.error('opencode not found'); process.exit(1); }
const cwd = process.argv[2] ?? process.cwd();

const child = spawn(bin, ['acp', '--cwd', cwd], { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

let nextId = 1;
const pending = new Map();
const eventCounts = new Map();
let permissions = 0;
const t0 = Date.now();

function send(method, params) {
  const id = nextId++;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}
function reply(id, result) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

let buf = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let m;
    try { m = JSON.parse(line); } catch { continue; }

    if (m.id !== undefined && (m.result !== undefined || m.error !== undefined)) {
      const p = pending.get(m.id);
      if (p) {
        pending.delete(m.id);
        m.error ? p.reject(Object.assign(new Error(m.error.message), { code: m.error.code })) : p.resolve(m.result);
      }
      continue;
    }
    if (m.method === 'session/request_permission') {
      permissions++;
      const opts = m.params?.options ?? [];
      const pick = opts.find((o) => o.kind === 'allow_once') ?? opts[0];
      reply(m.id, { outcome: 'selected', optionId: pick?.optionId });
      continue;
    }
    if (m.method && m.id !== undefined) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'nope' } }) + '\n');
      continue;
    }
    if (m.method) {
      const k = m.params?.update?.sessionUpdate ?? m.method;
      eventCounts.set(k, (eventCounts.get(k) ?? 0) + 1);
    }
  }
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, label) => {
  let t;
  return Promise.race([
    p,
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label} timeout`)), ms); }),
  ]).finally(() => clearTimeout(t));
};

const QUESTION = '用一句话说明：数据库连接池耗尽最可能的原因是什么？';
const rows = [];

async function newSession() {
  const r = await withTimeout(send('session/new', { cwd, mcpServers: [] }), 30_000, 'session/new');
  return r.sessionId;
}

async function setOption(sessionId, configId, value) {
  try {
    const r = await withTimeout(
      send('session/set_config_option', { sessionId, configId, value }),
      15_000,
      `set ${configId}`,
    );
    const opt = (r.configOptions ?? []).find((o) => o.id === configId);
    return opt?.currentValue ?? '(unknown)';
  } catch (e) {
    return `ERROR: ${e.message}`;
  }
}

async function run(label, { effort, model, mode, prompt }) {
  const sessionId = await newSession();
  const applied = {};
  if (effort) applied.effort = await setOption(sessionId, 'effort', effort);
  if (mode) applied.mode = await setOption(sessionId, 'mode', mode);
  if (model) applied.model = await setOption(sessionId, 'model', model);

  const started = Date.now();
  let res, err;
  try {
    res = await withTimeout(
      send('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt ?? QUESTION }] }),
      240_000,
      label,
    );
  } catch (e) { err = e.message; }
  const ms = Date.now() - started;
  const u = res?.usage ?? {};
  rows.push({ label, ms, applied, usage: u, error: err });
  console.log(
    `  ${label.padEnd(26)} ${String(ms).padStart(6)}ms  in=${u.inputTokens ?? '-'} out=${u.outputTokens ?? '-'} ` +
      `thought=${u.thoughtTokens ?? '-'} cached=${u.cachedReadTokens ?? '-'}  ${err ? 'ERR ' + err : ''}`,
  );
  return { sessionId, res, applied };
}

async function main() {
  const init = await withTimeout(
    send('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: false }, terminal: false, subagents: true },
      clientInfo: { name: 'agentdesk-probe', version: '0.0.2' },
    }),
    30_000,
    'init',
  );
  console.log('agent:', init.agentInfo?.name, init.agentInfo?.version);
  console.log('sessionCapabilities:', JSON.stringify(init.agentCapabilities?.sessionCapabilities ?? null));
  console.log('\n同一个问题、每次全新会话：');

  await run('effort=low #1', { effort: 'low' });
  await run('effort=max #1', { effort: 'max' });
  await run('effort=low #2', { effort: 'low' });
  await run('effort=max #2', { effort: 'max' });
  await run('model=glm-flash-free', { model: 'opencode/glm-5.3-flash-free' });
  await run('mode=plan', { mode: 'plan' });

  console.log('\n--- 只读模式验证（mode=plan）---');
  const planned = await run('plan: 尝试写文件', {
    mode: 'plan',
    prompt: '创建文件 /tmp/probe-plan-test.txt 并写入 hello。如果被拒绝，请说明原因。',
  });
  console.log('  applied:', JSON.stringify(planned.applied));

  console.log('\n--- 汇总 ---');
  for (const r of rows) {
    console.log(
      `${r.label}: ${r.ms}ms  ${JSON.stringify(r.applied)}${
        Object.keys(r.usage ?? {}).length ? '  ' + JSON.stringify(r.usage) : ''
      }`,
    );
  }
  console.log('permission 请求次数:', permissions);
  console.log('事件类型:', JSON.stringify([...eventCounts.entries()]));
}

main()
  .catch((e) => console.error('fatal:', e.message))
  .finally(async () => {
    await sleep(300);
    child.kill('SIGKILL');
    process.exit(0);
  });

