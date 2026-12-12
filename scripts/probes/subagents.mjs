/**
 * ACP 并行能力实测探针
 *
 * 回答三个问题：
 *   1. 当前 agent（opencode acp）是否声明并支持子 agent（subagent sessions）？
 *   2. 是否支持 session/fork？
 *   3. 一条连接上能否并行多个会话，事件是否按 sessionId 正确区分？
 *
 * 同时验证：当我们声明 `clientCapabilities.subagents` 时，agent 是否会回传
 * `subagent_update` / `session_message` 等子会话事件。
 *
 * 用法：node scripts/probe-subagents.mjs [cwd]
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

/* ── resolve agent binary ─────────────────────────────────────────── */

function resolveOpencode() {
  if (process.env.OPENCODE_BIN && existsSync(process.env.OPENCODE_BIN)) {
    return process.env.OPENCODE_BIN;
  }
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const candidates = [
    path.join(home, 'Apps', 'npm-global', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'),
    path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'),
    path.join(home, '.local', 'bin', 'opencode'),
    '/usr/local/bin/opencode',
  ];
  for (const p of candidates) if (p && existsSync(p)) return p;
  return null;
}

const bin = resolveOpencode();
if (!bin) {
  console.error('[probe] opencode not found');
  process.exit(1);
}

const cwd = process.argv[2] ?? process.cwd();
console.log(`[probe] agent : ${bin}`);
console.log(`[probe] cwd   : ${cwd}`);

/* ── transport ────────────────────────────────────────────────────── */

const child = spawn(bin, ['acp', '--cwd', cwd], {
  cwd,
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
});

let nextId = 1;
const pending = new Map(); // id -> { resolve, reject, method, at }
const frames = []; // 所有通知，用于事后分析
const sessionIds = new Set();
const t0 = Date.now();

function send(method, params) {
  const id = nextId++;
  const frame = { jsonrpc: '2.0', id, method, params };
  child.stdin.write(JSON.stringify(frame) + '\n');
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, method, at: Date.now() });
  });
}

function reply(id, result) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

function replyError(id, code, message) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

let buf = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    handle(msg);
  }
});

child.stderr.setEncoding('utf8');
const stderrLines = [];
child.stderr.on('data', (d) => {
  const s = String(d).trim();
  if (s) stderrLines.push(...s.split('\n'));
});

function handle(msg) {
  // 响应
  if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
    const p = pending.get(msg.id);
    if (p) {
      pending.delete(msg.id);
      if (msg.error) p.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }));
      else p.resolve(msg.result);
    }
    return;
  }

  // agent → client 的请求
  if (msg.method === 'session/request_permission') {
    const sid = msg.params?.sessionId;
    const options = msg.params?.options ?? [];
    // 自动放行：优先 allow_once / 第一个选项
    const pick =
      options.find((o) => o.kind === 'allow_once') ??
      options.find((o) => String(o.kind ?? '').startsWith('allow')) ??
      options[0];
    frames.push({
      kind: 'permission',
      at: Date.now() - t0,
      sessionId: sid,
      optionId: pick?.optionId,
      options: options.map((o) => o.kind),
      title: msg.params?.toolCall?.title,
    });
    reply(msg.id, { outcome: 'selected', optionId: pick?.optionId });
    return;
  }

  // agent → client 的请求：必须有 id
  if (msg.method && msg.id !== undefined) {
    // 未知的 client→ 方法，回 method not found，避免 agent 卡死
    frames.push({ kind: 'client-request', at: Date.now() - t0, method: msg.method, sessionId: msg.params?.sessionId });
    replyError(msg.id, -32601, `probe does not implement ${msg.method}`);
    return;
  }

  // 通知：session/update（无 id）、subagent_update、session_message …
  {
    const sid = msg.params?.sessionId;
    if (sid) sessionIds.add(sid);
    const kind =
      msg.method === 'session/update'
        ? msg.params?.update?.sessionUpdate ?? 'session/update'
        : msg.method ?? 'notification';
    frames.push({ kind, at: Date.now() - t0, sessionId: sid, method: msg.method });
  }
}

/* ── 工具 ─────────────────────────────────────────────────────────── */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error(`${label} timeout after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/* ── 测试 ─────────────────────────────────────────────────────────── */

const results = [];

async function main() {
  /* T1: initialize —— 声明 subagents + sessionFork 能力 */
  let init;
  try {
    init = await withTimeout(
      send('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: false },
          terminal: false,
          subagents: true,
          sessionFork: true,
        },
        clientInfo: { name: 'agentdesk-probe', version: '0.0.1' },
      }),
      30_000,
      'initialize',
    );
    console.log('\n=== T1 initialize ===');
    console.log(JSON.stringify(init, null, 2));
    results.push({ test: 'T1 initialize', ok: true });
  } catch (e) {
    console.log('\n=== T1 initialize FAILED ===');
    console.log(e.message);
    results.push({ test: 'T1 initialize', ok: false, error: e.message });
    return;
  }

  /* T2: session/new */
  let s1;
  try {
    s1 = await withTimeout(
      send('session/new', { cwd, mcpServers: [] }),
      30_000,
      'session/new',
    );
    console.log('\n=== T2 session/new ===');
    console.log(JSON.stringify(s1, null, 2));
    results.push({ test: 'T2 session/new', ok: true, sessionId: s1.sessionId });
  } catch (e) {
    console.log('\n=== T2 session/new FAILED ===', e.message);
    results.push({ test: 'T2 session/new', ok: false, error: e.message });
    return;
  }

  /* T3: session/fork */
  try {
    const fork = await withTimeout(
      send('session/fork', { sessionId: s1.sessionId, cwd }),
      15_000,
      'session/fork',
    );
    console.log('\n=== T3 session/fork ===');
    console.log(JSON.stringify(fork, null, 2));
    results.push({ test: 'T3 session/fork', ok: true, sessionId: fork.sessionId });
  } catch (e) {
    console.log('\n=== T3 session/fork 不支持 ===');
    console.log(`code=${e.code ?? '?'} message=${e.message}`);
    results.push({ test: 'T3 session/fork', ok: false, error: e.message, code: e.code });
  }

  /* T4: 同一连接上再开一个会话 */
  let s2;
  try {
    s2 = await withTimeout(
      send('session/new', { cwd, mcpServers: [] }),
      30_000,
      'session/new #2',
    );
    console.log('\n=== T4 第二个会话 ===');
    console.log('sessionA =', s1.sessionId);
    console.log('sessionB =', s2.sessionId);
    results.push({ test: 'T4 并发会话创建', ok: s1.sessionId !== s2.sessionId });
  } catch (e) {
    console.log('\n=== T4 第二个会话 FAILED ===', e.message);
    results.push({ test: 'T4 并发会话创建', ok: false, error: e.message });
  }

  /* T5: 并发 prompt —— 两个会话同时提问，看事件是否交错 */
  if (s1 && s2) {
    const before = frames.length;
    const p1 = withTimeout(
      send('session/prompt', {
        sessionId: s1.sessionId,
        prompt: [{ type: 'text', text: '只回答一个词：A' }],
      }),
      90_000,
      'prompt A',
    ).catch((e) => ({ error: e.message }));

    const p2 = withTimeout(
      send('session/prompt', {
        sessionId: s2.sessionId,
        prompt: [{ type: 'text', text: '只回答一个词：B' }],
      }),
      90_000,
      'prompt B',
    ).catch((e) => ({ error: e.message }));

    const [r1, r2] = await Promise.all([p1, p2]);
    const during = frames.slice(before);
    const bySession = new Map();
    for (const f of during) {
      const k = f.sessionId ?? '(none)';
      bySession.set(k, (bySession.get(k) ?? 0) + 1);
    }
    console.log('\n=== T5 并发 prompt ===');
    console.log('A result:', JSON.stringify(r1).slice(0, 200));
    console.log('B result:', JSON.stringify(r2).slice(0, 200));
    console.log('事件按会话分布:', JSON.stringify([...bySession.entries()]));
    results.push({
      test: 'T5 并发 prompt',
      ok: !r1.error && !r2.error,
      interleaved: bySession.size >= 2,
      bySession: [...bySession.entries()],
    });
  }

  /* T6: 诱导 agent 使用子 agent / task 工具 */
  if (s1) {
    const before = frames.length;
    const beforeSessions = new Set(sessionIds);
    try {
      const r = await withTimeout(
        send('session/prompt', {
          sessionId: s1.sessionId,
          prompt: [
            {
              type: 'text',
              text:
                '请使用你的 task 或 subagent 工具，派生一个子任务去统计当前目录下的文件数量，' +
                '然后汇报结果。如果你没有这类工具，请直接回答「没有子agent工具」。不要修改任何文件。',
            },
          ],
        }),
        120_000,
        'subagent prompt',
      );
      const during = frames.slice(before);
      const newSessions = [...sessionIds].filter((x) => !beforeSessions.has(x));
      const subagentKinds = during
        .map((f) => f.kind)
        .filter((k) => /subagent|session_message|child/i.test(String(k)));
      console.log('\n=== T6 子 agent 诱导 ===');
      console.log('result:', JSON.stringify(r).slice(0, 300));
      console.log('新增会话 ID:', JSON.stringify(newSessions));
      console.log('子 agent 相关事件:', JSON.stringify([...new Set(subagentKinds)]));
      results.push({
        test: 'T6 子 agent',
        ok: true,
        newSessions: newSessions.length,
        subagentEvents: [...new Set(subagentKinds)],
      });
    } catch (e) {
      console.log('\n=== T6 FAILED ===', e.message);
      results.push({ test: 'T6 子 agent', ok: false, error: e.message });
    }
  }

  /* T7: 能否通过 config option 控制「思考档位」和「模式」 */
  let effortLevels = [];
  if (s1) {
    for (const [configId, value] of [
      ['effort', 'max'],
      ['effort', 'low'],
      ['mode', 'plan'],
    ]) {
      try {
        const r = await withTimeout(
          send('session/set_config_option', { sessionId: s1.sessionId, configId, value }),
          15_000,
          `set_config_option ${configId}=${value}`,
        );
        console.log(`\n=== T7 session/set_config_option ${configId}=${value} ===`);
        console.log(JSON.stringify(r).slice(0, 400));
        results.push({ test: `T7 set ${configId}=${value}`, ok: true });
      } catch (e) {
        console.log(`\n=== T7 ${configId}=${value} 不支持 === code=${e.code ?? '?'} ${e.message}`);
        results.push({ test: `T7 set ${configId}=${value}`, ok: false, error: e.message, code: e.code });
        break; // 方法不存在就别继续试
      }
    }
  }

  /* T8: 同一问题在 low / max 两档思考下的延迟对比 */
  if (s1) {
    const question = '用一句话说明：连接池耗尽最可能的原因是什么？';
    for (const level of ['low', 'max']) {
      try {
        await withTimeout(
          send('session/set_config_option', { sessionId: s1.sessionId, configId: 'effort', value: level }),
          10_000,
          `set effort ${level}`,
        );
        const started = Date.now();
        const r = await withTimeout(
          send('session/prompt', { sessionId: s1.sessionId, prompt: [{ type: 'text', text: question }] }),
          180_000,
          `prompt@${level}`,
        );
        const ms = Date.now() - started;
        const u = r?.usage ?? {};
        effortLevels.push({ level, ms, ...u });
        console.log(`\n=== T8 effort=${level} ===`);
        console.log(`latency=${ms}ms usage=${JSON.stringify(u)}`);
      } catch (e) {
        console.log(`\n=== T8 effort=${level} FAILED === ${e.message}`);
        effortLevels.push({ level, error: e.message });
      }
    }
    results.push({ test: 'T8 思考档位延迟对比', ok: effortLevels.length === 2, effortLevels });
  }

  /* 汇总 */
  console.log('\n================ 汇总 ================');
  const caps = init.agentCapabilities ?? {};
  console.log('agentCapabilities keys:', Object.keys(caps).join(', ') || '(无)');
  console.log('声称支持 subagents :', JSON.stringify(caps.subagents ?? null));
  console.log('声称支持 sessionFork:', JSON.stringify(caps.sessionFork ?? null));
  console.log('观察到的事件类型:', JSON.stringify([...new Set(frames.map((f) => f.kind))]));
  for (const r of results) {
    console.log(`${r.ok ? '✓' : '✗'} ${r.test}${r.error ? ' — ' + r.error : ''}`);
  }
  if (stderrLines.length) {
    console.log('\n--- agent stderr（前 10 行）---');
    for (const l of stderrLines.slice(0, 10)) console.log('  ' + l);
  }
}

main()
  .catch((e) => console.error('[probe] fatal:', e))
  .finally(async () => {
    await sleep(500);
    child.kill('SIGKILL');
    process.exit(0);
  });
