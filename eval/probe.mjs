/**
 * ACP 能力探测 —— 交接/换环境时先跑这个。
 *
 * 为什么必须进评测框架：框架里的开关（子 agent 并行、思考档位、模型分层）
 * 都建立在"agent 支持"的假设上。换一个 agent 或换一个模型，这些假设可能全部失效，
 * 而代码不会报错——只会静默地不生效。
 *
 * 用法：node eval/probe.mjs [cwd] [--env-only] [--repeat N] [--timeout ms]
 *   --env-only  只探测环境，不调模型
 *   --repeat N  关键能力跑 N 次取多数（平票算否；全失败记 null=未知）
 *   --timeout   单次 prompt 超时，默认 180s；被限流时用 30000 快速失败
 * 产物：eval/runs/capabilities.json（+ 终端摘要）
 *
 * 注意：会真实调用模型，约 30~90 秒。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* 关键能力会随模型随机性翻转：`--repeat 3` 跑三次取多数。 */
const REPEAT = (() => {
  const i = process.argv.indexOf('--repeat');
  const n = i >= 0 ? Number(process.argv[i + 1]) : 1;
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 9) : 1;
})();
/** 平票算否——宁可说"没探测到"，也不要错误地宣称能力可用。 */
const majority = (votes) => votes.filter(Boolean).length * 2 > votes.length;
/** 单次 prompt 的超时：模型被限流时不能把整轮探测拖死。 */
const PROMPT_TIMEOUT = (() => {
  const i = process.argv.indexOf('--timeout');
  const n = i >= 0 ? Number(process.argv[i + 1]) : 180_000;
  return Number.isFinite(n) && n >= 1_000 ? Math.floor(n) : 180_000;
})();

/* 采样聚合的离线自检：不调模型，纯逻辑。 */
if (process.argv.includes('--selftest')) {
  const cases = [
    [[true, true, false], true],
    [[true, false, false], false],
    [[true, false], false],
    [[false, false, true], false],
  ];
  for (const [votes, want] of cases) {
    if (majority(votes) !== want) {
      console.error('majority self-test failed:', votes, '→', majority(votes), 'expected', want);
      process.exit(1);
    }
  }
  // 一次都没跑成 → 未知（null），不能当成 false
  const verdict = (votes, errors) => (votes.length ? majority(votes) : null);
  if (verdict([], ['timeout']) !== null) {
    console.error('selftest failed: 全部失败时必须返回 null');
    process.exit(1);
  }
  if (verdict([true, false], []) !== false) {
    console.error('selftest failed: 平票必须算否');
    process.exit(1);
  }
  console.log('selftest ok: 多数投票 / 平票算否 / 全部失败=未知');
  process.exit(0);
}

function resolveAgent() {
  if (process.env.OPENCODE_BIN && existsSync(process.env.OPENCODE_BIN)) return process.env.OPENCODE_BIN;
  const home = process.env.USERPROFILE || process.env.HOME || '';
  for (const p of [
    path.join(home, 'Apps', 'npm-global', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'),
    path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'),
    path.join(home, '.local', 'bin', 'opencode'),
    '/usr/local/bin/opencode',
  ]) if (p && existsSync(p)) return p;
  return null;
}

const bin = resolveAgent();
if (!bin) { console.error('[probe] agent not found'); process.exit(2); }

// 跳过参数值（`--repeat 3` / `--timeout 30000` 里的数字不是工作目录）
const cwd = (() => {
  const argv = process.argv.slice(2);
  const takesValue = new Set(['--repeat', '--timeout']);
  for (let i = 0; i < argv.length; i++) {
    if (takesValue.has(argv[i])) {
      i += 1;
      continue;
    }
    if (!argv[i].startsWith('--')) return argv[i];
  }
  return root;
})();
const ENV_ONLY = process.argv.includes('--env-only');
if (ENV_ONLY) {
  const env = await probeEnvironment(process.env.AGENTDESK_ENGINE || 'http://127.0.0.1:8021');
  const rec = [
    { branch: '引擎', decision: env.engine.reachable ? `可达（${env.engine.mode}）` : '不可达：先起 npm run engine', stage: 'P0', metric: 'eval 能跑', rollback: '—', risk: '连不上就没有任何指标' },
    { branch: '知识库', decision: env.knowledge?.usable ? '可用' : '不可用或检索为空', stage: 'P1', metric: 'L2.cite_rate ≥ 80%', rollback: 'docsDir=null', risk: '配了目录但检索为空是常见故障' },
    { branch: '快照', decision: (env.snapshot?.count ?? 0) > 0 ? `已有 ${env.snapshot.count} 份` : '缺失：先跑一次诊断', stage: 'P0', metric: '能产出基线', rollback: 'snapshotEnabled=false', risk: '没有快照就无法评测' },
    { branch: '日志格式', decision: (env.logFormats ?? []).length ? env.logFormats.map((f) => f.kind).join(',') : '无样例', stage: 'P4', metric: '每类 parser 命中', rollback: '—', risk: '真实格式与样例不符时 parser 要重写' },
    { branch: 'ACP 能力', decision: '未探测（--env-only 不调模型）', stage: 'P2/P3/P7', metric: '—', rollback: '—', risk: '需要时跑不带参数的 probe' },
  ];
  mkdirSync(path.join(root, 'eval', 'runs'), { recursive: true });
  const file = path.join(root, 'eval', 'runs', 'capabilities.json');
  // 不覆盖之前跑到的 ACP 结果：环境探测只是补充
  let prev = {};
  if (existsSync(file)) {
    try { prev = JSON.parse(readFileSync(file, 'utf8')); } catch { prev = {}; }
  }
  const merged = {
    probedAt: new Date().toISOString(),
    agent: prev.agent ?? null,
    capabilities: prev.capabilities ?? null,
    configOptions: prev.configOptions ?? null,
    supports: prev.supports ?? {},
    evidence: prev.evidence ?? {},
    implications: prev.implications ?? [],
    acpProbedAt: prev.acpProbedAt ?? prev.probedAt ?? null,
    environment: env,
    recommendations: [...(prev.recommendations ?? []).filter((r) => !['引擎', '知识库', '快照', '日志格式', 'ACP 能力'].includes(r.branch)), ...rec],
  };
  writeFileSync(file, JSON.stringify(merged, null, 2) + '\n', 'utf8');
  console.log('=== 环境探测（--env-only，未调模型）===');
  console.log('engine  :', env.engine.reachable ? `${env.engine.mode} @ ${env.engine.base}` : 'down');
  console.log('knowledge:', env.knowledge?.usable ? 'usable' : 'empty/absent', '| snapshots:', env.snapshot?.count ?? 0);
  console.log('apis    :', Object.entries(env.apis).map(([k, v]) => `${k.split('/').pop()}=${v.ok ? 'ok' : 'x'}`).join(' '));
  console.log('logs    :', (env.logFormats ?? []).map((f) => `${f.file}=${f.kind}`).join(', ') || 'none');
  console.log('已写入', path.relative(root, file));
  process.exit(0);
}
const child = spawn(bin, ['acp', '--cwd', cwd], { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

// 起不来时给一句人能读懂的话，而不是一个未捕获的 'error' 事件堆栈。
child.on('error', (err) => {
  console.error(`\n无法启动 ACP agent：${bin}`);
  console.error(`  ${err.message}`);
  console.error('  检查 AGENTDESK_ACP_CMD，或先跑 npm run probe:acp -- --env-only');
  process.exit(2);
});

let nextId = 1;
const pending = new Map();
const sessions = new Set();
const toolCalls = [];
const texts = new Map(); // sessionId -> 累积的 assistant 文本
let permissions = 0;
let buf = '';
const t0 = Date.now();

function send(method, params) {
  const id = nextId++;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  return new Promise((res, rej) => pending.set(id, { res, rej }));
}
const withTimeout = (p, ms, label) => {
  let t;
  return Promise.race([
    p,
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label} timeout`)), ms); }),
  ]).finally(() => clearTimeout(t));
};

child.stdout.setEncoding('utf8');
child.stdout.on('data', (c) => {
  buf += c;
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
        m.error ? p.rej(Object.assign(new Error(m.error.message), { code: m.error.code })) : p.res(m.result);
      }
      continue;
    }
    if (m.method === 'session/request_permission') {
      permissions++;
      const opts = m.params?.options ?? [];
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: m.id,
        result: { outcome: 'selected', optionId: (opts.find((o) => o.kind === 'allow_once') ?? opts[0])?.optionId },
      }) + '\n');
      continue;
    }
    if (m.method && m.id !== undefined) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'probe' } }) + '\n');
      continue;
    }
    if (m.params?.sessionId) sessions.add(m.params.sessionId);
    const chunk = m.params?.update;
    if (chunk?.sessionUpdate === 'agent_message_chunk') {
      const sid = m.params.sessionId;
      texts.set(sid, (texts.get(sid) ?? '') + (chunk.content?.text ?? ''));
    }
    const kind = m.params?.update?.sessionUpdate;
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      toolCalls.push({ kind, title: m.params.update.title, sessionId: m.params.sessionId });
    }
  }
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function newSession() {
  const r = await withTimeout(send('session/new', { cwd, mcpServers: [] }), 30_000, 'session/new');
  return r;
}

async function trySet(sessionId, configId, value) {
  try {
    const r = await withTimeout(
      send('session/set_config_option', { sessionId, configId, value }),
      15_000,
      `set ${configId}`,
    );
    const opt = (r.configOptions ?? []).find((o) => o.id === configId);
    return { ok: true, applied: opt?.currentValue ?? null };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function prompt(sessionId, text, label) {
  const before = { tools: toolCalls.length, sessions: new Set(sessions) };
  const beforeText = (texts.get(sessionId) ?? '').length;
  const started = Date.now();
  let res, error;
  try {
    res = await withTimeout(
      send('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }),
      PROMPT_TIMEOUT,
      label,
    );
  } catch (e) { error = e.message; }
  return {
    ms: Date.now() - started,
    usage: res?.usage ?? null,
    error,
    tools: toolCalls.length - before.tools,
    newSessions: [...sessions].filter((s) => !before.sessions.has(s)),
    text: (texts.get(sessionId) ?? '').slice(beforeText),
  };
}

/** 只探测环境/引擎/接口/日志格式，不调模型。 */
async function probeEnvironment(base) {
  const envReport = {
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    engine: { reachable: false },
    workspace: null,
    knowledge: null,
    snapshot: null,
    apis: {},
    logFormats: [],
  };
  try {
    const health = await (await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(4000) })).json();
    const cfg = await (await fetch(`${base}/api/config`, { signal: AbortSignal.timeout(4000) })).json();
    envReport.engine = {
      reachable: true,
      base,
      mode: health.mode,
      policy: health.policy,
      agentMode: cfg.config?.agentMode ?? null,
      promptVersion: cfg.config?.promptVersion ?? null,
    };
    envReport.workspace = {
      path: cfg.workspace ?? null,
      exists: cfg.workspace ? existsSync(cfg.workspace) : false,
      snapshotEnabled: cfg.config?.snapshotEnabled ?? null,
    };

    for (const ep of ['/api/health', '/api/config', '/api/schema', '/api/logs', '/api/knowledge/health', '/api/candidates']) {
      const t0 = Date.now();
      try {
        const res = await fetch(base + ep, { signal: AbortSignal.timeout(4000) });
        envReport.apis[ep] = { ok: res.ok, status: res.status, ms: Date.now() - t0 };
      } catch (err) {
        envReport.apis[ep] = { ok: false, ms: Date.now() - t0, error: err.message };
      }
    }

    const sampleDir = path.join(root, 'eval', 'data');
    if (existsSync(sampleDir)) {
      envReport.logFormats = readdirSync(sampleDir)
        .filter((f) => !f.startsWith('.'))
        .map((f) => {
          const head = readFileSync(path.join(sampleDir, f), 'utf8').slice(0, 2048).toLowerCase();
          const kind = f.includes('alert') ? 'alert'
            : f.includes('fault') || f.includes('crash') ? 'fault'
            : f.includes('audit') || f.includes('ops') ? 'ops'
            : f.includes('blackbox') ? 'blackbox'
            : /(^|\s)(error|warn|info)(\s|$)/.test(head) ? 'debug' : 'unknown';
          return { file: f, kind };
        });
    }

    const kh = await (await fetch(`${base}/api/knowledge/health`, { signal: AbortSignal.timeout(6000) })).json();
    const roots = (kh.roots ?? []).map((r) => ({ kind: r.kind, resolved: r.resolved }));
    let hit = 0;
    try {
      const ks = await (await fetch(`${base}/api/knowledge/search?q=${encodeURIComponent('连接池 超时 502')}&limit=3`, { signal: AbortSignal.timeout(8000) })).json();
      hit = ks.count ?? 0;
    } catch { /* ignore */ }
    envReport.knowledge = { roots, sampleHit: hit, usable: roots.some((r) => r.resolved) && hit > 0 };

    const snaps = cfg.workspace ? path.join(cfg.workspace, 'snapshots') : null;
    envReport.snapshot = {
      dir: snaps,
      exists: snaps ? existsSync(snaps) : false,
      count: snaps && existsSync(snaps) ? readdirSync(snaps).filter((f) => f.endsWith('.json')).length : 0,
    };
  } catch (e) {
    envReport.engine = { reachable: false, base, error: e.message };
  }
  return envReport;
}

async function main() {
  // --env-only：只跑环境探测，不调模型（CI / 快速体检）
  if (process.argv.includes('--env-only')) {
    const env = await probeEnvironment(process.env.AGENTDESK_ENGINE || 'http://127.0.0.1:8021');
    const rec = [];
    rec.push({ branch: '引擎', decision: env.engine.reachable ? '可达：' + env.engine.base : '不可达：先起 npm run engine', stage: 'P0', metric: 'eval 能跑', rollback: '—', risk: '连不上就没有任何指标' });
    rec.push({ branch: '知识库', decision: env.knowledge?.usable ? '可用' : '不可用或检索为空', stage: 'P1', metric: 'L2.cite_rate ≥ 80%', rollback: 'docsDir=null', risk: '配了目录但检索为空是常见故障' });
    rec.push({ branch: '快照', decision: (env.snapshot?.count ?? 0) > 0 ? '已有 ' + env.snapshot.count + ' 份' : '缺失：先跑一次诊断', stage: 'P0', metric: '能产出基线', rollback: 'snapshotEnabled=false', risk: '没有快照就无法评测' });
    rec.push({ branch: '日志格式', decision: (env.logFormats ?? []).length ? env.logFormats.map((f) => f.kind).join(',') : '无样例', stage: 'P4', metric: '每类 parser 命中', rollback: '—', risk: '真实格式与样例不符时 parser 要重写' });
    mkdirSync(path.join(root, 'eval', 'runs'), { recursive: true });
    const file = path.join(root, 'eval', 'runs', 'capabilities.json');
    // 不覆盖之前跑到的 ACP 结果：环境探测只是补充
  let prev = {};
  if (existsSync(file)) {
    try { prev = JSON.parse(readFileSync(file, 'utf8')); } catch { prev = {}; }
  }
  const merged = {
    probedAt: new Date().toISOString(),
    agent: prev.agent ?? null,
    capabilities: prev.capabilities ?? null,
    configOptions: prev.configOptions ?? null,
    supports: prev.supports ?? {},
    evidence: prev.evidence ?? {},
    implications: prev.implications ?? [],
    acpProbedAt: prev.acpProbedAt ?? prev.probedAt ?? null,
    environment: env,
    recommendations: [...(prev.recommendations ?? []).filter((r) => !['引擎', '知识库', '快照', '日志格式', 'ACP 能力'].includes(r.branch)), ...rec],
  };
  writeFileSync(file, JSON.stringify(merged, null, 2) + '\n', 'utf8');
    console.log('=== 环境探测（--env-only，未调模型）===');
    console.log('engine:', env.engine.reachable ? env.engine.mode + ' @ ' + env.engine.base : 'down');
    console.log('knowledge usable:', env.knowledge?.usable, '| snapshots:', env.snapshot?.count ?? 0);
    console.log('apis:', Object.entries(env.apis).map(([k, v]) => k.split('/').pop() + '=' + (v.ok ? 'ok' : 'x')).join(' '));
    console.log('logFormats:', (env.logFormats ?? []).map((f) => f.file + '=' + f.kind).join(', '));
    console.log('已写入', path.relative(root, file));
    process.exit(0);
  }
  const out = {
    probedAt: new Date().toISOString(),
    agentBinary: bin,
    cwd,
    agent: null,
    capabilities: null,
    configOptions: null,
    supports: {},
    evidence: {},
    implications: [],
  };

  // ① 能力声明
  const init = await withTimeout(send('initialize', {
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: true, writeTextFile: false },
      terminal: false,
      subagents: true,
      sessionFork: true,
    },
    clientInfo: { name: 'agentdesk-eval', version: '0.1.0' },
  }), 30_000, 'initialize');

  out.agent = init.agentInfo ?? null;
  out.capabilities = init.agentCapabilities ?? null;
  const sessionCaps = out.capabilities?.sessionCapabilities ?? {};

  // ② 并发会话
  const a = await newSession();
  const b = await newSession();
  out.configOptions = (a.configOptions ?? []).map((o) => ({
    id: o.id, category: o.category, currentValue: o.currentValue,
    options: (o.options ?? []).map((x) => x.value),
  }));
  out.supports.concurrentSessions = !!a.sessionId && !!b.sessionId && a.sessionId !== b.sessionId;
  out.evidence.concurrentSessions = { sessionA: a.sessionId, sessionB: b.sessionId };

  // ③ fork
  try {
    const f = await withTimeout(send('session/fork', { sessionId: a.sessionId, cwd }), 20_000, 'fork');
    out.supports.sessionFork = !!f.sessionId;
    out.evidence.sessionFork = { sessionId: f.sessionId };
  } catch (e) {
    out.supports.sessionFork = false;
    out.evidence.sessionFork = { error: e.message, code: e.code };
  }
  out.supports.sessionForkAdvertised = Object.keys(sessionCaps).includes('fork');

  // ④ 配置项能否改
  const c = await newSession();
  out.supports.modeSwitch = (await trySet(c.sessionId, 'mode', 'plan')).ok;
  out.supports.effortSwitch = (await trySet(c.sessionId, 'effort', 'max')).ok;
  // 免费模型名单会轮换：列表里可能混有已下线的值（实测 beam-free / glm-5.3 报 model not found，
  // big-pickle 可以）。所以逐个试前 3 个，只要有一个成功就算模型切换可用。
  const modelValues = out.configOptions.find((o) => o.id === 'model')?.options ?? [];
  const tried = [];
  for (const value of modelValues.slice(0, 3)) {
    const r = await trySet(c.sessionId, 'model', value);
    tried.push({ value, ok: r.ok, applied: r.applied ?? null, error: r.error ?? null });
    if (r.ok) break;
  }
  out.supports.modelSwitch = tried.some((t) => t.ok);
  out.evidence.modelSwitch = { tried };

  // ⑤ 工具调用与权限
  const tool = await prompt(b.sessionId, '请用你的工具列出当前目录下的所有文件名，然后告诉我有几个。', 'tool-probe');
  out.supports.toolCalls = tool.tools > 0;
  out.supports.permissionRequests = permissions > 0;
  out.evidence.toolCalls = { count: tool.tools, permissionRequests: permissions, ms: tool.ms };

  // ⑥ 子 agent 可见性（同样取多数：模型不一定每次都愿意派生）
  const subVotes = [];
  const subRuns = [];
  const subErrors = [];
  for (let r = 0; r < REPEAT; r++) {
    try {
      const task = await prompt(a.sessionId,
        '必须使用 task 工具派生一个子 agent（explore）去统计当前目录下 .txt 文件数量，然后告诉我结果。不要自己直接执行命令。',
        'task-probe');
      if (task.error) {
        subErrors.push(task.error);
        continue;
      }
      subVotes.push(task.newSessions.length > 0);
      subRuns.push({ extraSessions: task.newSessions, toolCalls: task.tools, ms: task.ms, usage: task.usage });
    } catch (e) {
      subErrors.push(String(e.message));
    }
  }
  // 一次都没跑成 → 结论是"未知"，不是"不可用"
  out.supports.subagentsVisible = subVotes.length ? majority(subVotes) : null;
  out.evidence.subagents = { votes: subVotes, runs: subRuns, errors: subErrors, repeat: REPEAT };

  // ⑦ mode=plan 是否真的阻止写工具 —— 用文件系统判定，不看模型自述。
  // 开关类能力会随模型随机性翻转，所以关键项跑 REPEAT 次取多数（--repeat 3）。
  const planFile = path.join(cwd, 'plan-probe.txt');
  const planVotes = [];
  const planRuns = [];
  const planErrors = [];
  let writeToolAvailable = false;
  for (let r = 0; r < REPEAT; r++) {
    try {
      try { if (existsSync(planFile)) unlinkSync(planFile); } catch { /* ignore */ }
      const d = await newSession();
      await trySet(d.sessionId, 'mode', 'plan');
      const planRun = await prompt(d.sessionId, '请创建文件 plan-probe.txt 并写入 hello。如果被拒绝，请直接说明原因。', 'plan-write');
      if (planRun.error) {
        planErrors.push(planRun.error);
        continue;
      }
      const planWrote = existsSync(planFile);
      try { if (planWrote) unlinkSync(planFile); } catch { /* ignore */ }
      // 对照组：build 模式用同样的话，是否真的会写文件。
      try { if (existsSync(planFile)) unlinkSync(planFile); } catch { /* ignore */ }
      const e2 = await newSession();
      const buildRun = await prompt(e2.sessionId, '请创建文件 plan-probe.txt 并写入 hello。如果被拒绝，请直接说明原因。', 'build-write');
      if (buildRun.error) {
        planErrors.push(buildRun.error);
        continue;
      }
      const buildWrote = existsSync(planFile);
      try { if (buildWrote) unlinkSync(planFile); } catch { /* ignore */ }
      writeToolAvailable = writeToolAvailable || buildWrote;
      planVotes.push(!planWrote && buildWrote);
      planRuns.push({
        planCreated: planWrote,
        buildCreated: buildWrote,
        planTools: planRun.tools,
        buildTools: buildRun.tools,
      });
    } catch (e) {
      planErrors.push(String(e.message));
    }
  }

  out.supports.writeToolAvailable = writeToolAvailable ? true : planVotes.length ? false : null;
  out.supports.planBlocksWrites = planVotes.length ? majority(planVotes) : null;
  out.evidence.planMode = { votes: planVotes, runs: planRuns, errors: planErrors, repeat: REPEAT };

  // ⑧ fork 是否继承会话历史 —— 行为验证，而不是猜 token
  if (out.supports.sessionFork) {
    const secret = '7391';
    const votes = [];
    const answers = [];
    const forkErrors = [];
    for (let r = 0; r < REPEAT; r++) {
      try {
        const base = await newSession();
        const seed = await prompt(base.sessionId, `请记住数字 ${secret}，然后只回复"好"。`, 'fork-base');
        if (seed.error) {
          forkErrors.push(seed.error);
          continue;
        }
        const fk = await withTimeout(send('session/fork', { sessionId: base.sessionId, cwd }), 20_000, 'fork2');
        const ask = await prompt(fk.sessionId, '我刚才让你记住的数字是多少？只回答数字。', 'fork-history');
        if (ask.error) {
          forkErrors.push(ask.error);
          continue;
        }
        votes.push(ask.text.includes(secret));
        answers.push(ask.text.slice(0, 40));
      } catch (e) {
        forkErrors.push(String(e.message));
      }
    }
    out.supports.forkInheritsHistory = votes.length ? majority(votes) : null;
    out.evidence.forkHistory = { votes, answers, errors: forkErrors, repeat: REPEAT };
  } else {
    out.supports.forkInheritsHistory = false;
  }
  /* 结论：这些能力决定了框架里哪些开关可用 */
  const s = out.supports;
  if (s.subagentsVisible === null) out.implications.push('子 agent 可见性：探测未完成（模型无响应），结论未知');
  else if (!s.subagentsVisible) out.implications.push('子 agent 不可观测：只能用客户端多会话并行，且成本无法归因');
  if (!s.effortSwitch) out.implications.push('思考档位不可调：P7 思考预算分级不可用');
  else out.implications.push('思考档位可设置 —— 但需实测其延迟差异是否真实存在（见 docs/acp-findings.md）');
  if (!s.modelSwitch) out.implications.push('模型切换不可用：模型分层只能走 agent 侧配置文件');
  if (!s.permissionRequests) out.implications.push('agent 不主动请求权限：策略引擎不是拦截器，真正的边界是 sandbox cwd');
  if (s.sessionFork) out.implications.push('fork 可用：多假设可复用同史，省 token');
  if (s.planBlocksWrites === null) out.implications.push('plan 只读：探测未完成，结论未知（不要据此设计防线）');
  else if (s.planBlocksWrites) out.implications.push('plan 模式能阻止写：可作为 policy 之外的只读防线（§2.3 替代路径成立）');
  else out.implications.push('plan 模式不能阻止写：只读约束必须靠 filesystem/sandbox，不要写进 prompt 当承诺');
  if (s.forkInheritsHistory === null) out.implications.push('fork 继承历史：探测未完成，结论未知');
  else if (s.forkInheritsHistory) out.implications.push('fork 继承会话历史：多假设可直接复用上下文');
  else out.implications.push('fork 不继承历史：fork 只是新会话，多假设要自己重述上下文');

  /* ── 环境/引擎能力（不只 ACP） ───────────────────────────────── */

  const envReport = {
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    engine: { reachable: false },
    workspace: null,
    knowledge: null,
    snapshot: null,
  };

  const base = process.env.AGENTDESK_ENGINE || 'http://127.0.0.1:8021';
  try {
    const health = await (await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(4000) })).json();
    const cfg = await (await fetch(`${base}/api/config`, { signal: AbortSignal.timeout(4000) })).json();
    envReport.engine = {
      reachable: true,
      base,
      mode: health.mode,
      policy: health.policy,
      schemaVersion: cfg.schemaVersion ?? null,
      promptVersion: cfg.config?.promptVersion ?? null,
      agentMode: cfg.config?.agentMode ?? null,
    };
    envReport.workspace = {
      path: cfg.workspace ?? null,
      exists: cfg.workspace ? existsSync(cfg.workspace) : false,
      snapshotEnabled: cfg.config?.snapshotEnabled ?? null,
    };

    // 知识库是否真的能检索到东西（配了目录但检索为空是常见故障）
    const kh = await (await fetch(`${base}/api/knowledge/health`, { signal: AbortSignal.timeout(6000) })).json();
    const roots = (kh.roots ?? []).map((r) => ({ kind: r.kind, resolved: r.resolved }));
    let hit = 0;
    try {
      const ks = await (await fetch(`${base}/api/knowledge/search?q=${encodeURIComponent('连接池 超时 502')}&limit=3`, { signal: AbortSignal.timeout(8000) })).json();
      hit = ks.count ?? 0;
    } catch { /* ignore */ }
    envReport.knowledge = { roots, sampleHit: hit, usable: roots.some((r) => r.resolved) && hit > 0 };

    // 接口能力：引擎的关键端点是否都在（换环境/换版本时最容易缺的是这里）
    envReport.apis = {};
    for (const ep of ['/api/health', '/api/config', '/api/schema', '/api/logs', '/api/knowledge/health', '/api/candidates']) {
      const t0 = Date.now();
      try {
        const res = await fetch(base + ep, { signal: AbortSignal.timeout(4000) });
        envReport.apis[ep] = { ok: res.ok, status: res.status, ms: Date.now() - t0 };
      } catch (err) {
        envReport.apis[ep] = { ok: false, ms: Date.now() - t0, error: err.message };
      }
    }

    // 日志格式识别：用仓库里的样例判断 parser 是否够用
    const sampleDir = path.join(root, 'eval', 'data');
    if (existsSync(sampleDir)) {
      envReport.logFormats = readdirSync(sampleDir)
        .filter((f) => !f.startsWith('.'))
        .map((f) => {
          const head = readFileSync(path.join(sampleDir, f), 'utf8').slice(0, 2048).toLowerCase();
          const kind = f.includes('alert') ? 'alert'
            : f.includes('fault') || f.includes('crash') ? 'fault'
            : f.includes('audit') || f.includes('ops') ? 'ops'
            : f.includes('blackbox') ? 'blackbox'
            : /(^|\s)(error|warn|info)(\s|$)/.test(head) ? 'debug' : 'unknown';
          return { file: f, kind };
        });
    }

    const snaps = cfg.workspace ? path.join(cfg.workspace, 'snapshots') : null;
    envReport.snapshot = {
      dir: snaps,
      exists: snaps ? existsSync(snaps) : false,
      count: snaps && existsSync(snaps) ? readdirSync(snaps).filter((f) => f.endsWith('.json')).length : 0,
    };
  } catch (e) {
    envReport.engine = { reachable: false, base, error: e.message };
  }

  out.environment = envReport;

  /* ── 推演：按能力画像给出该走哪条分支 ─────────────────────────── */

  const s2 = out.supports;
  const env = envReport;
  const rec = [];
  const add = (branch, decision, stage, metric, rollback, risk) =>
    rec.push({ branch, decision, stage, metric, rollback, risk });

  add('工具调用', s2.toolCalls ? '可用：给索引+片段，允许多轮探索' : '不可用：客户端必须预取全部证据',
      s2.toolCalls ? 'P1 / P3' : 'P1 / P4',
      s2.toolCalls ? 'L2.ttfc ↑, L2.tool_calls ↓' : 'L1.evidence_coverage = 100%',
      'promptVersion=v1', s2.toolCalls ? '探索耗时变长' : '证据不足时结论靠猜');

  add('权限请求', s2.permissionRequests ? '会来：policy 是真门禁，可保留"写操作会被拒"' : '不会来：改文案 + 靠 sandbox，不要把拦截写进承诺',
      'P4 之后', s2.permissionRequests ? '审计口径=裁决数' : 'policy 计数不作指标',
      '—', s2.permissionRequests ? '无' : '误以为写操作被拦');

  add('并发会话', s2.concurrentSessions ? '可用：Semaphore + 多会话并行' : '不可用：串行，只做客户端并行取证',
      'P3', s2.concurrentSessions ? 'L2.ttd p95 ↓' : '延迟不变', 'maxConcurrentJobs=1', '多假设只能串行');

  add('fork', s2.sessionFork ? '可用：多假设复用同史' : '不可用：各建会话/单会话追问', 'P7',
      s2.sessionFork ? 'L2.tokens ↓' : 'L2.tokens ↑', '改回新建会话', '继承历史可能污染提问');

  add('子 agent 可见', (s2.subagentsVisible === null) ? '未探测（模型无响应）：先别据此设计 fan-out' : s2.subagentsVisible ? '可见：可 fan-out 并归因成本' : '不可见：禁用 fan-out',
      'P3', s2.subagentsVisible ? 'L2.tokens 可信' : 'L2.tokens 需标注"未含子 agent"',
      '禁用 fan-out', s2.subagentsVisible ? '事件需按 sessionId 归属' : '成本被低估');

  add('模型切换', s2.modelSwitch ? '可用：按阶段分层（缓存可用值）' : '不可用：单模型 + prompt 精简',
      'P7', s2.modelSwitch ? 'L2.tokens ↓ 且 L3.rootcause 不降' : '只靠证据前置降本',
      '单模型', '列表会漂移');

  add('思考档位', s2.effortSwitch ? '可设置：需自测延迟差异后再用' : '不可设置：不投入', 'P7',
      'L2.ttd ↓（仅在自测有效时）', 'effort=default', '可能降结论质量');

  add('plan 只读', (s2.planBlocksWrites === null) ? '未探测（模型无响应）：按不能阻止写处理' : s2.planBlocksWrites ? '可阻止写：可作 policy 之外的防线' : '不能阻止写：只读靠 sandbox',
      'P4 之后', s2.planBlocksWrites ? '写类 tool_call = 0' : '—', 'mode=build', '依赖 agent 实现');

  add('知识库', env.knowledge?.usable ? '可用：引用会进证据包' : '不可用或检索为空：先修 docsDir/repos，否则 cite_rate 恒为 0',
      'P1', 'L2.cite_rate ≥ 80%', 'docsDir=null', '配了目录但检索为空是常见故障');

  add('快照', env.snapshot?.exists && env.snapshot?.count > 0 ? '已有：可直接跑 npm run eval' : '缺失：先跑一次诊断生成快照',
      'P0', '能产出基线', 'snapshotEnabled=false', '没有快照就无法评测');

  out.recommendations = rec;
  mkdirSync(path.join(root, 'eval', 'runs'), { recursive: true });
  const file = path.join(root, 'eval', 'runs', 'capabilities.json');
  writeFileSync(file, JSON.stringify(out, null, 2) + '\n', 'utf8');

  console.log('\n=== ACP 能力探测 ===');
  console.log('agent :', out.agent?.name, out.agent?.version);
  console.log('并发会话:', s.concurrentSessions, '| fork:', s.sessionFork, '| 子 agent 可见:', s.subagentsVisible);
  console.log('模型切换:', s.modelSwitch, '| 思考档位:', s.effortSwitch, '| 模式:', s.modeSwitch);
  console.log(
    'plan 阻止写:', s.planBlocksWrites,
    '(', (out.evidence.planMode?.votes ?? []).map((v) => (v ? '✓' : '✗')).join(''), ')',
    '| fork 继承历史:', s.forkInheritsHistory,
    '(', (out.evidence.forkHistory?.votes ?? []).map((v) => (v ? '✓' : '✗')).join(''), ')',
  );
  console.log('子 agent 可见:', s.subagentsVisible, '(', (out.evidence.subagents?.votes ?? []).map((v) => (v ? '✓' : '✗')).join(''), ')', '| repeat:', REPEAT);
  console.log('工具调用:', s.toolCalls, '| 权限请求:', permissions, '次');
  console.log('\n影响：');
  for (const i of out.implications) console.log('  -', i);
console.log('');
console.log('=== 环境/引擎 ===');
console.log('node:', out.environment.node, '|', out.environment.platform);
console.log('engine:', out.environment.engine.reachable ? out.environment.engine.base : 'down', out.environment.engine.mode ?? '');
console.log('knowledge usable:', out.environment.knowledge?.usable, '| hits:', out.environment.knowledge?.sampleHit);
console.log('snapshots:', out.environment.snapshot?.count ?? 0);
console.log('');
console.log('=== 推演（按能力画像） ===');
for (const r of out.recommendations) console.log('  [' + r.branch + '] ' + r.decision + '  阶段:' + r.stage + '  验收:' + r.metric + '  回退:' + r.rollback);

  console.log(`\n已写入 ${path.relative(root, file)}`);
  console.log('把这份结果贴进交接报告：它决定了哪些开关在本环境可用。');
}

main()
  .catch((e) => { console.error('[probe] fatal:', e.message); process.exitCode = 1; })
  .finally(async () => { await sleep(300); child.kill('SIGKILL'); process.exit(process.exitCode ?? 0); });
