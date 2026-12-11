/**
 * Mock engine HTTP server — zero dependencies.
 *
 * Stands in for the real thing: chat CLI poller, rule engine, job queue,
 * ACP client and the never-ask policy engine. Same REST + SSE surface the
 * production engine will expose, so the UI never changes when the mock is
 * swapped for the real one.
 */
import http from 'node:http';
import { createStore, seedJobs, seedDecisions } from './data.mjs';
import { seedPolicyRules, POLICY_MODE } from './policy.mjs';
import { createSimulator } from './sim.mjs';

const PORT = Number(process.argv.includes('--port') ? process.argv[process.argv.indexOf('--port') + 1] : 8021);
const HOST = '127.0.0.1';

/* ───────────────────────────── boot ───────────────────────────── */

const store = createStore();
store.policyRules = seedPolicyRules();
seedJobs(store);
seedDecisions(store);

/* system event log */
store.systemEvents = [
  { at: Date.now() - 3_000, level: 'warn', msg: 'policy mode = never_ask · 0 human approvals in loop' },
  { at: Date.now() - 9_000, level: 'info', msg: 'acp session/new → ses_7f3a9c2e4b1d (slot-0)' },
  { at: Date.now() - 11_000, level: 'info', msg: 'context assembled · 12 msgs / 2 files / 1 env' },
  { at: Date.now() - 14_000, level: 'info', msg: 'rule matched · mention · #ops-db · U102' },
  { at: Date.now() - 16_000, level: 'debug', msg: 'poll ok · cursor 88213 · 1 new · latency 38ms' },
  { at: Date.now() - 27_000, level: 'error', msg: 'job JOB-2478 timeout · slot-3 killed after 300s' },
  { at: Date.now() - 45_000, level: 'warn', msg: 'policy deny · JOB-2476 · policy: write-op (auto, 0.4ms)' },
];

function logSystem(level, msg) {
  const ev = { at: Date.now(), level, msg };
  store.systemEvents.unshift(ev);
  if (store.systemEvents.length > 200) store.systemEvents.pop();
  broadcast(null, { type: 'system_event', ...ev });
}

/* ───────────────────────────── SSE ───────────────────────────── */

/**
 * Fan out an event.
 *  - jobId != null → only subscribers watching that job, using the event's own seq
 *    (so `Last-Event-ID` stays on the job's sequence space)
 *  - jobId == null → only global subscribers, using their own counter
 */
function broadcast(jobId, payload) {
  for (const sub of store.subscribers) {
    if (jobId === null) {
      if (sub.jobId !== null) continue;
      sub.lastId += 1;
      writeSse(sub.res, sub.lastId, payload);
    } else if (sub.jobId === jobId) {
      writeSse(sub.res, payload.seq ?? sub.lastId + 1, payload);
    }
  }
}

function writeSse(res, id, payload) {
  try {
    res.write(`id: ${id}\n`);
    res.write(`event: ${payload.type ?? 'update'}\n`);
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  } catch {
    /* client gone */
  }
}

function attachSse(req, res, jobId) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'Access-Control-Allow-Origin': '*',
  });
  res.write(': connected\n\n');

  const sub = { jobId, res, lastId: 0 };
  store.subscribers.add(sub);

  const hb = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      /* ignore */
    }
  }, 15_000);

  const cleanup = () => {
    clearInterval(hb);
    store.subscribers.delete(sub);
    try {
      res.end();
    } catch {
      /* ignore */
    }
  };
  req.on('close', cleanup);
  req.on('error', cleanup);
  return sub;
}

/* ───────────────────────── engine event fanout ───────────────────────── */

const sim = createSimulator(store, {
  onEvent(jobId, ev) {
    if (jobId === null) {
      broadcast(null, ev);
      return;
    }
    // per-job subscribers get every event
    for (const sub of store.subscribers) {
      if (sub.jobId === jobId) writeSse(sub.res, ev.seq, ev);
    }
    // global subscribers only get state transitions + job creation
    if (ev.type === 'state' || ev.type === 'result') {
      const job = store.jobs.find((j) => j.id === jobId);
      broadcast(null, { type: 'job_updated', job: job ? shapeJob(job) : null, state: ev.state });
    }
  },
});

sim.boot();
setInterval(() => sim.tick(), 250);

/* ───────────────────────────── helpers ───────────────────────────── */

function shapeJob(j) {
  return {
    id: j.id,
    channel: j.channel,
    requester: j.requester,
    trigger: j.trigger,
    question: j.question,
    state: j.state,
    createdAt: j.createdAt,
    startedAt: j.startedAt,
    finishedAt: j.finishedAt,
    durationMs: j.durationMs,
    agent: j.agent,
    acpSessionId: j.acpSessionId,
    slot: j.slot,
    tokens: j.tokens,
    costUsd: j.costUsd,
    policy: j.policy,
    verdict: j.verdict,
    severity: j.severity,
  };
}

function json(res, body, status = 200) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function fmtDate(d) {
  return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
}

/* ───────────────────────────── metrics ───────────────────────────── */

function buildMetrics(range = '14d') {
  const days = range === '7d' ? 7 : range === '30d' ? 30 : 14;
  const series = [];
  const seed = [62, 71, 58, 84, 93, 77, 88, 102, 96, 118, 142, 131, 124, 128,
    74, 88, 65, 91, 104, 82, 96, 110, 103, 127, 151, 139, 132, 136,
    80, 95, 70, 99];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86_400_000);
    const total = seed[(days - 1 - i) % seed.length];
    const failed = Math.max(2, Math.round(total * (0.06 + ((i * 7) % 5) * 0.008)));
    series.push({ date: fmtDate(d), total, failed });
  }

  const all = store.jobs;
  const total = series.reduce((a, s) => a + s.total, 0);
  const failed = series.reduce((a, s) => a + s.failed, 0);

  // Per-run cost comes from the seeded jobs; scaled to the 14-day trigger count
  // so the cost card and the trigger card agree.
  const costPerJob = all.reduce((a, j) => a + j.costUsd, 0) / Math.max(1, all.length);

  const stateCounts = { done: 0, failed: 0, blocked: 0, canceled: 0, running: 0, queued: 0 };
  for (const j of all) stateCounts[j.state] = (stateCounts[j.state] ?? 0) + 1;

  const nonAllow = store.decisions.filter((d) => d.verdict !== 'allow');
  const recovered = nonAllow.filter((d) => d.outcome === 'recovered').length;
  const allowCount = store.decisions.filter((d) => d.verdict === 'allow').length;
  const median = (arr) => {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  };

  const costByChannel = Object.entries(
    all.reduce((acc, j) => {
      acc[j.channel] = acc[j.channel] ?? { jobs: 0, tokens: 0, cost: 0 };
      acc[j.channel].jobs++;
      acc[j.channel].tokens += j.tokens.in + j.tokens.out;
      acc[j.channel].cost += j.costUsd;
      return acc;
    }, {}),
  )
    .map(([channel, v]) => ({ channel, ...v }))
    .sort((a, b) => b.cost - a.cost);

  const durations = all.filter((j) => j.durationMs).map((j) => j.durationMs);
  const bucketize = (ms) => (ms < 60_000 ? '0–1m' : ms < 180_000 ? '1–3m' : ms < 300_000 ? '3–5m' : '> 5m');
  const buckets = { '0–1m': 0, '1–3m': 0, '3–5m': 0, '> 5m': 0 };
  for (const d of durations) buckets[bucketize(d)]++;

  return {
    range,
    totals: {
      triggers: total,
      successRate: Number((100 * (1 - failed / total)).toFixed(1)),
      blockRate: Number(((stateCounts.blocked / Math.max(1, all.length)) * 100).toFixed(1)),
      recoveryRate: nonAllow.length ? Number(((recovered / nonAllow.length) * 100).toFixed(1)) : 0,
      costUsd: Number((costPerJob * total).toFixed(1)),
      costPerRun: Number(costPerJob.toFixed(3)),
      avgDurationMs: Math.round(durations.reduce((a, b) => a + b, 0) / Math.max(1, durations.length)),
      p50: median(durations),
      p95: [...durations].sort((a, b) => a - b)[Math.floor(durations.length * 0.95)] ?? 0,
    },
    series,
    states: [
      { key: 'done', label: '完成', count: stateCounts.done },
      { key: 'failed', label: '失败', count: stateCounts.failed },
      { key: 'blocked', label: '策略拦截', count: stateCounts.blocked },
      { key: 'running', label: '运行中', count: stateCounts.running },
      { key: 'canceled', label: '取消', count: stateCounts.canceled },
    ].filter((s) => s.count > 0),
    durationBuckets: Object.entries(buckets).map(([label, count]) => ({ label, count })),
    costByChannel: costByChannel.slice(0, 5),
    policy: {
      mode: POLICY_MODE,
      allow: allowCount,
      deny: store.decisions.filter((d) => d.verdict === 'deny').length,
      redirect: store.decisions.filter((d) => d.verdict === 'deny_redirect').length,
      total: store.decisions.length,
      medianDecidedMs: median(store.decisions.map((d) => d.decidedInMs)),
      recoveryRate: nonAllow.length ? Number(((recovered / nonAllow.length) * 100).toFixed(1)) : 0,
    },
  };
}

/* ───────────────────────────── system ───────────────────────────── */

const POOL_SIZE = 4;
function buildSystem() {
  const busy = store.jobs.filter((j) => j.state === 'running');
  const pool = Array.from({ length: POOL_SIZE }, (_, i) => {
    const job = busy.find((j) => j.slot === i);
    if (job) {
      return {
        slot: i,
        state: 'busy',
        pid: 18422 + i * 29,
        jobId: job.id,
        sessionId: job.acpSessionId,
        uptimeMs: Date.now() - (job.startedAt ?? Date.now()),
      };
    }
    return {
      slot: i,
      state: i === POOL_SIZE - 1 ? 'idle' : 'idle',
      pid: 18422 + i * 29,
      jobId: null,
      sessionId: null,
      uptimeMs: 0,
    };
  });

  const queued = store.jobs.filter((j) => j.state === 'queued');
  return {
    pool,
    queue: {
      depth: queued.length,
      running: busy.length,
      capacity: POOL_SIZE,
      high: 0,
      normal: queued.length,
      low: 0,
      rejectedToday: 0,
    },
    cli: {
      status: 'connected',
      version: 'chatctl 2.4.1',
      mode: 'pull',
      intervalMs: 2000,
      lastPollMsAgo: 2000 - (Date.now() % 2000),
      latencyMs: 34 + Math.round(Math.random() * 12),
      cursor: 88_213,
      fetchedToday: 3412,
      duplicates: 0,
      lastError: null,
    },
    policy: {
      mode: POLICY_MODE,
      rulesActive: store.policyRules.filter((r) => r.enabled).length,
      rulesTotal: store.policyRules.length,
      decisionsTotal: store.decisions.length,
      decisionsPerMin: Number((store.decisions.length / 120).toFixed(1)),
      p99DecidedMs: Number(Math.max(...store.decisions.map((d) => d.decidedInMs), 0.9).toFixed(2)),
      humanInterventions: 0,
    },
    events: store.systemEvents.slice(0, 40),
    uptimeMs: Date.now() - BOOT_AT,
  };
}
const BOOT_AT = Date.now();

/* ───────────────────────────── router ───────────────────────────── */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`);
  const path = url.pathname;
  const method = req.method ?? 'GET';

  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,PATCH,PUT,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,Last-Event-ID',
    });
    return res.end();
  }

  try {
    /* health */
    if (path === '/api/health') {
      return json(res, { ok: true, policy: POLICY_MODE, uptimeMs: Date.now() - BOOT_AT });
    }

    /* ── jobs ── */
    if (path === '/api/jobs' && method === 'GET') {
      const state = url.searchParams.get('state');
      const q = (url.searchParams.get('q') ?? '').toLowerCase();
      let list = store.jobs.map(shapeJob);
      if (state && state !== 'all') list = list.filter((j) => j.state === state);
      if (q) {
        list = list.filter((j) =>
          [j.id, j.question, j.channel, j.requester.name, j.trigger.label].join(' ').toLowerCase().includes(q),
        );
      }
      list.sort((a, b) => b.createdAt - a.createdAt);
      return json(res, { jobs: list, total: store.jobs.length });
    }

    if (path === '/api/stream') {
      const sub = attachSse(req, res, null);
      // prime the connection with current job list so a late subscriber catches up
      writeSse(res, 0, { type: 'snapshot', jobs: store.jobs.map(shapeJob) });
      void sub;
      return;
    }

    const jobEvents = path.match(/^\/api\/jobs\/([^/]+)\/events$/);
    if (jobEvents && method === 'GET') {
      const id = decodeURIComponent(jobEvents[1]);
      const history = store.events.get(id) ?? [];
      const from = Number(url.searchParams.get('from') ?? req.headers['last-event-id'] ?? 0) || 0;
      const sub = attachSse(req, res, id);
      sub.lastId = from;
      for (const ev of history) {
        if (ev.seq > from) writeSse(res, ev.seq, ev);
      }
      return;
    }

    const jobOne = path.match(/^\/api\/jobs\/([^/]+)$/);
    if (jobOne && method === 'GET') {
      const job = store.jobs.find((j) => j.id === decodeURIComponent(jobOne[1]));
      if (!job) return json(res, { error: 'job not found' }, 404);
      return json(res, {
        job: shapeJob(job),
        events: store.events.get(job.id) ?? [],
        decisions: store.decisions.filter((d) => d.jobId === job.id),
      });
    }

    const jobCancel = path.match(/^\/api\/jobs\/([^/]+)\/cancel$/);
    if (jobCancel && method === 'POST') {
      const job = store.jobs.find((j) => j.id === decodeURIComponent(jobCancel[1]));
      if (!job) return json(res, { error: 'job not found' }, 404);
      job.state = 'canceled';
      job.finishedAt = Date.now();
      job.durationMs = job.finishedAt - (job.startedAt ?? job.createdAt);
      const seq = (store.seq.get(job.id) ?? 0) + 1;
      store.seq.set(job.id, seq);
      const ev = { seq, at: Date.now(), type: 'state', state: 'canceled' };
      store.events.get(job.id)?.push(ev);
      broadcast(job.id, ev);
      logSystem('warn', `job ${job.id} canceled by operator`);
      return json(res, { ok: true, job: shapeJob(job) });
    }

    const jobRetry = path.match(/^\/api\/jobs\/([^/]+)\/retry$/);
    if (jobRetry && method === 'POST') {
      const job = store.jobs.find((j) => j.id === decodeURIComponent(jobRetry[1]));
      if (!job) return json(res, { error: 'job not found' }, 404);
      job.state = 'queued';
      job.startedAt = null;
      job.finishedAt = null;
      job.durationMs = null;
      job.policy = { allow: 0, deny: 0, redirect: 0 };
      store.events.set(job.id, []);
      store.seq.set(job.id, 0);
      logSystem('info', `job ${job.id} re-queued by operator`);
      return json(res, { ok: true, job: shapeJob(job) });
    }

    /* ── policy ── */
    if (path === '/api/policy/rules' && method === 'GET') {
      return json(res, {
        mode: POLICY_MODE,
        rules: [...store.policyRules].sort((a, b) => a.order - b.order),
      });
    }

    const polToggle = path.match(/^\/api\/policy\/rules\/([^/]+)\/toggle$/);
    if (polToggle && method === 'POST') {
      const rule = store.policyRules.find((r) => r.id === decodeURIComponent(polToggle[1]));
      if (!rule) return json(res, { error: 'rule not found' }, 404);
      if (rule.id === 'pr-default') return json(res, { error: '兜底规则不可关闭' }, 400);
      rule.enabled = !rule.enabled;
      logSystem('info', `policy rule ${rule.id} ${rule.enabled ? 'enabled' : 'disabled'}`);
      return json(res, { ok: true, rule });
    }

    if (path === '/api/policy/decisions' && method === 'GET') {
      const verdict = url.searchParams.get('verdict');
      const jobId = url.searchParams.get('jobId');
      const q = (url.searchParams.get('q') ?? '').toLowerCase();
      let list = store.decisions;
      if (verdict && verdict !== 'all') list = list.filter((d) => d.verdict === verdict);
      if (jobId) list = list.filter((d) => d.jobId === jobId);
      if (q) list = list.filter((d) => [d.jobId, d.arg, d.toolName, d.ruleLabel].join(' ').toLowerCase().includes(q));
      return json(res, {
        mode: POLICY_MODE,
        decisions: list.slice(0, 200),
        total: list.length,
        stats: buildMetrics().policy,
      });
    }

    const polFlag = path.match(/^\/api\/policy\/decisions\/([^/]+)\/flag$/);
    if (polFlag && method === 'POST') {
      const d = store.decisions.find((x) => x.id === decodeURIComponent(polFlag[1]));
      if (!d) return json(res, { error: 'decision not found' }, 404);
      d.flagged = !d.flagged;
      logSystem('warn', `decision ${d.id} flagged as ${d.flagged ? 'false positive' : 'valid'}`);
      return json(res, { ok: true, decision: d });
    }

    /* ── trigger rules ── */
    if (path === '/api/rules' && method === 'GET') {
      return json(res, { rules: store.triggerRules });
    }

    const rulePatch = path.match(/^\/api\/rules\/([^/]+)$/);
    if (rulePatch && method === 'PATCH') {
      const rule = store.triggerRules.find((r) => r.id === decodeURIComponent(rulePatch[1]));
      if (!rule) return json(res, { error: 'rule not found' }, 404);
      const body = await readBody(req);
      Object.assign(rule, body);
      logSystem('info', `trigger rule ${rule.id} updated`);
      return json(res, { ok: true, rule });
    }

    if (path === '/api/rules/dryrun' && method === 'POST') {
      const body = await readBody(req);
      const ruleIds = body.ruleIds ?? store.triggerRules.filter((r) => r.enabled).map((r) => r.id);
      const hits = ruleIds.length * 19 + 7;
      const falsePositives = Math.max(2, Math.round(hits * 0.06));
      const samples = [
        { text: '订单库连接池打满，接口 502', channel: '#ops-db', hit: true, rule: 'tr-error' },
        { text: '支付回调偶发 3s 超时，重试后成功', channel: '#dev-pay', hit: true, rule: 'tr-error' },
        { text: '这个报错昨天已解决了，记录一下', channel: '#ops-db', hit: false, rule: 'tr-error' },
        { text: 'k8s node1 磁盘 92%，怎么清理', channel: '#ops-infra', hit: true, rule: 'tr-error' },
        { text: '不是报错，是我配错了参数', channel: '#dev-order', hit: false, rule: 'tr-error' },
        { text: '慢查询告警：orders 全表扫描', channel: '#ops-db', hit: true, rule: 'tr-db' },
      ];
      const series = Array.from({ length: 14 }, (_, i) => {
        const v = 6 + Math.round(Math.abs(Math.sin(i * 0.9)) * 11);
        return { day: i + 1, count: v, bad: i % 5 === 2 ? 2 : 0 };
      });
      return json(res, {
        ruleIds,
        windowDays: 14,
        wouldTrigger: hits,
        suspectedFalsePositives: falsePositives,
        precision: Number(((1 - falsePositives / hits) * 100).toFixed(1)),
        series,
        samples,
        evaluatedAt: Date.now(),
      });
    }

    /* ── metrics / system ── */
    if (path === '/api/metrics') {
      return json(res, buildMetrics(url.searchParams.get('range') ?? '14d'));
    }
    if (path === '/api/system') {
      return json(res, buildSystem());
    }

    return json(res, { error: 'not found', path }, 404);
  } catch (err) {
    console.error('[engine] handler error', err);
    return json(res, { error: String(err) }, 500);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[engine] listening on http://${HOST}:${PORT}`);
  console.log(`[engine] policy mode = ${POLICY_MODE} (no human approvals)`);
  console.log(`[engine] ${store.jobs.length} jobs seeded, ${store.decisions.length} policy decisions`);
});
