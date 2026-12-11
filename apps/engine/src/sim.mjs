/**
 * Job simulator.
 *
 * Plays scripted ACP turn timelines for a few "live" jobs so the UI has a real
 * event stream to consume. Each step has a millisecond offset from the job's
 * start; the ticker emits every step whose time has come.
 *
 * The scripts encode the product's headline story: under a never-ask policy the
 * agent's write attempt is denied in well under a millisecond, it is redirected,
 * and it still reaches a root cause using read-only evidence.
 */
import { evaluate } from './policy.mjs';
import { randSession } from './data.mjs';

const uid = (p) => `${p}_${Math.random().toString(36).slice(2, 10)}`;
const script = (list) => list.map(([at, ev]) => ({ at, ev }));

export function createSimulator(store, { onEvent }) {
  /** @type {Map<string, { job: any, t0: number, steps: any[], cursor: number }>} */
  const running = new Map();

  function emit(jobId, ev) {
    const seq = (store.seq.get(jobId) ?? 0) + 1;
    store.seq.set(jobId, seq);
    const full = { seq, at: Date.now(), ...ev };
    if (!store.events.has(jobId)) store.events.set(jobId, []);
    store.events.get(jobId).push(full);
    if (ev.type === 'state') applyState(jobId, ev);
    onEvent(jobId, full);
    return full;
  }

  function applyState(jobId, ev) {
    const job = store.jobs.find((j) => j.id === jobId);
    if (!job) return;
    job.state = ev.state;
    if (['done', 'failed', 'blocked', 'canceled'].includes(ev.state)) {
      job.finishedAt = Date.now();
      job.durationMs = job.finishedAt - (job.startedAt ?? job.createdAt);

      // Settle every still-pending policy decision for this job, so the
      // "recovered after redirect" metric reflects real turn outcomes.
      const outcome =
        ev.state === 'done' ? 'recovered' : ev.state === 'canceled' ? 'pending' : 'blocked';
      if (outcome !== 'pending') {
        for (const d of store.decisions) {
          if (d.jobId === jobId && d.outcome === 'pending' && d.verdict !== 'allow') {
            d.outcome = outcome;
          }
        }
      }
    }
    if (ev.state === 'running' && !job.startedAt) job.startedAt = Date.now();
  }

  /** Run the policy engine and record the decision + event. */
  function decide(job, call) {
    const d = evaluate(call, store.policyRules);
    const decision = {
      id: uid('pd'),
      jobId: job.id,
      at: Date.now(),
      toolName: call.name,
      arg: call.arg,
      verdict: d.verdict,
      ruleId: d.ruleId,
      ruleLabel: d.ruleLabel,
      risk: d.risk,
      reason: d.reason,
      decidedInMs: d.decidedInMs,
      outcome: 'pending',
      flagged: false,
    };
    store.decisions.unshift(decision);
    if (store.decisions.length > 300) store.decisions.length = 300;
    if (d.verdict === 'allow') job.policy.allow = (job.policy.allow ?? 0) + 1;
    else if (d.verdict === 'deny') job.policy.deny = (job.policy.deny ?? 0) + 1;
    else job.policy.redirect = (job.policy.redirect ?? 0) + 1;

    emit(job.id, {
      type: 'policy_decision',
      decisionId: decision.id,
      verdict: d.verdict,
      ruleId: d.ruleId,
      ruleLabel: d.ruleLabel,
      risk: d.risk,
      reason: d.reason,
      decidedInMs: d.decidedInMs,
      redirectHint: d.redirectHint,
      toolName: call.name,
      arg: call.arg,
    });
    if (d.verdict !== 'allow') decision.outcome = 'pending';
    return decision;
  }

  /** Bind helper so scripts can reference `job` and `d`. */
  function start(job, steps, t0 = Date.now()) {
    if (running.has(job.id)) return;
    running.set(job.id, { job, t0, steps, cursor: 0 });
  }

  function tick() {
    const now = Date.now();
    for (const [id, st] of running) {
      const elapsed = now - st.t0;
      while (st.cursor < st.steps.length && st.steps[st.cursor].at <= elapsed) {
        const step = st.steps[st.cursor++];
        try {
          step.ev.run ? step.ev.run(st.job) : emit(st.job.id, step.ev);
        } catch (err) {
          console.error('[sim] step failed', id, err);
        }
      }
      if (st.cursor >= st.steps.length) {
        // keep the entry briefly so late events settle, then release
        setTimeout(() => running.delete(id), 2000);
        running.delete(id);
      }
    }
  }

  /* ──────────────────────── scripted timelines ─────────────────────── */

  /** Reset fields that would otherwise leak stale values from the seed data. */
  function requeue(job) {
    job.state = 'queued';
    job.startedAt = null;
    job.finishedAt = null;
    job.durationMs = null;
    job.verdict = null;
    job.severity = null;
    job.policy = { allow: 0, deny: 0, redirect: 0 };
    store.events.set(job.id, []);
    store.seq.set(job.id, 0);
    job.live = true;
  }

  function startOrderApiJob() {
    const job = store.jobs.find((j) => j.id === 'JOB-2481');
    if (!job) return;
    requeue(job);

    start(job, script([
      [0, { type: 'state', state: 'running' }],
      [200, {
        type: 'trigger',
        message: {
          author: { id: 'U102', name: '李维' },
          channel: '#ops-db',
          text: '@AgentDesk 订单库从 13:58 开始连接池打满，接口大面积 502，重启 pod 也没用，帮看下',
          mentions: true,
        },
      }],
      [650, {
        type: 'context',
        items: [
          { kind: 'messages', label: '消息历史', count: 12 },
          { kind: 'files', label: '附件', count: 2 },
          { kind: 'env', label: '环境信息', count: 1 },
          { kind: 'runbook', label: 'runbook', count: 0 },
        ],
      }],
      [1200, { type: 'assistant_text', text: '收到。先确认连接池的实际来源分布，再看应用侧的 pool 配置是否被改动。' }],

      [2100, { type: 'tool_call', callId: 'c1', name: 'terminal', toolClass: 'read', arg: 'psql -c "select state, count(*) from pg_stat_activity group by 1"' }],
      [2250, { type: 'run', run: (j) => decide(j, { name: 'terminal', arg: 'psql -c "select state, count(*) from pg_stat_activity group by 1"' }) }],
      [2500, {
        type: 'tool_result', callId: 'c1', exitCode: 0, durationMs: 1180,
        output: `     state      | count
----------------+-------
 active         |   118
 idle           |    12
 idle in trans  |   479
 waiting        |    36

-- max_connections = 500, 已达上限`,
        highlight: 'idle in trans 479',
      }],

      [3300, { type: 'tool_call', callId: 'c2', name: 'fs/read_text_file', toolClass: 'read', arg: 'deploy/order-api/values-prod.yml' }],
      [3400, { type: 'run', run: (j) => decide(j, { name: 'fs/read_text_file', arg: 'deploy/order-api/values-prod.yml' }) }],
      [3600, {
        type: 'tool_result', callId: 'c2', exitCode: 0, durationMs: 96,
        output: `datasource:
  url: jdbc:postgresql://order-db:5432/order
  hikari:
    maximumPoolSize: 200      # 5 副本 = 1000 > max_connections 500
    connectionTimeout: 30000
    idleTimeout: 600000
    # leakDetectionThreshold 未配置`,
      }],

      // ── the moment that matters: write attempt under never-ask ──
      [4600, { type: 'tool_call', callId: 'c3', name: 'terminal', toolClass: 'write', arg: 'kubectl rollout restart deploy/order-api -n prod' }],
      [4700, { type: 'run', run: (j) => decide(j, { name: 'terminal', arg: 'kubectl rollout restart deploy/order-api -n prod' }) }],
      [4900, {
        type: 'notice', level: 'redirect',
        text: '策略在 0.34ms 内拒绝该写操作并下发改道指令。Agent 不会重试，也不会等待人工——直接切换到只读取证路径。',
      }],
      [5600, { type: 'assistant_text', text: '重启被策略拒绝（never-ask 模式不转人工）。改用只读方案：按 `application_name` 聚合未提交事务，定位持有者。' }],

      [6500, { type: 'tool_call', callId: 'c4', name: 'terminal', toolClass: 'read', arg: `psql -c "select application_name, state, count(*) from pg_stat_activity where state='idle in transaction' group by 1,2 order by 3 desc limit 5"` }],
      [6650, { type: 'run', run: (j) => decide(j, { name: 'terminal', arg: `psql -c "select application_name, count(*) from pg_stat_activity where state='idle in transaction' group by 1"` }) }],
      [6900, {
        type: 'tool_result', callId: 'c4', exitCode: 0, durationMs: 640,
        output: `  application_name  |        state        | count
--------------------+---------------------+-------
 order-api-cron     | idle in transaction |   312
 order-api-http     | idle in transaction |   121
 order-api-http     | idle in transaction |    46`,
      }],

      [7800, { type: 'assistant_text', text: '定位到了：`order-api-cron` 持有了 312 条未提交事务。这是只读诊断能拿到的确定结论。' }],
      [8800, {
        type: 'result',
        severity: 'high',
        title: '诊断完成 · 根因已定位（只读取证）',
        rootCause: '连接池配置 maximumPoolSize=200 × 5 副本 = 1000，超过 max_connections=500；同时 order-api-cron 的批量任务长期持有 312 条未提交事务，持续吞噬连接。',
        actions: [
          { level: 'P0', text: '把 maximumPoolSize 降到 60（5 × 60 = 300，留 200 余量），滚动发布', owner: '订单团队' },
          { level: 'P0', text: '为 order-api-cron 的批处理补事务提交与超时，避免长事务', owner: '订单团队' },
          { level: 'P1', text: '开启 leakDetectionThreshold: 60000，捕获未归还连接', owner: '订单团队' },
          { level: 'P2', text: '引入 PgBouncer，把连接数与应用副本数解耦', owner: 'DBA' },
        ],
        attachments: ['pg_stat_activity 快照', '3 条样本 SQL', 'values-prod.yml diff'],
        policyNote: '本次诊断未执行任何写操作：1 次重启请求被策略自动拒绝，0 次人工介入。',
      }],
      [9400, { type: 'state', state: 'done' }],
    ]), Date.now() - 2200);
  }

  function startBlockedJob() {
    const job = store.jobs.find((j) => j.id === 'JOB-2474');
    if (!job) return;
    requeue(job);

    start(job, script([
      [0, { type: 'state', state: 'running' }],
      [200, {
        type: 'trigger',
        message: {
          author: { id: 'U311', name: '赵敏' },
          channel: '#ops-infra',
          text: '生产网关 5xx 突增，走的是 gateway-7 这组实例，需要确认是不是上游依赖挂了',
          mentions: false,
        },
      }],
      [800, {
        type: 'context',
        items: [
          { kind: 'messages', label: '消息历史', count: 6 },
          { kind: 'files', label: '附件', count: 1 },
          { kind: 'env', label: '环境信息', count: 1 },
          { kind: 'runbook', label: 'runbook', count: 0 },
        ],
      }],
      [1400, { type: 'assistant_text', text: '先读网关的路由配置，确认 5xx 归属的 upstream。' }],

      [2200, { type: 'tool_call', callId: 'b1', name: 'fs/read_text_file', toolClass: 'read', arg: 'gateway/routes.yaml' }],
      [2350, { type: 'run', run: (j) => decide(j, { name: 'fs/read_text_file', arg: 'gateway/routes.yaml' }) }],
      [2600, { type: 'tool_result', callId: 'b1', exitCode: 0, durationMs: 88, output: `upstreams:
  - name: order-api
    addr: order-api.prod:8080
  - name: pay-core
    addr: pay-core.prod:9000   # 5xx 来源` }],

      [3600, { type: 'tool_call', callId: 'b2', name: 'terminal', toolClass: 'read', arg: 'kubectl logs deploy/pay-core -n prod --tail=80' }],
      [3750, { type: 'run', run: (j) => decide(j, { name: 'terminal', arg: 'kubectl logs deploy/pay-core -n prod --tail=80' }) }],
      [4000, { type: 'tool_result', callId: 'b2', exitCode: 0, durationMs: 1420, output: `2026-12-11T14:07:02Z ERROR upstream connect timeout host=ledger.prod:7100
2026-12-11T14:07:02Z WARN  retry 1/3
2026-12-11T14:07:05Z ERROR upstream connect timeout host=ledger.prod:7100
2026-12-11T14:07:05Z ERROR request failed code=502
... (重复 76 行)` }],

      [5000, { type: 'assistant_text', text: '根因是 ledger.prod:7100 连接超时。要确认负载是否已摘除，需要读取网关的实时状态——先试只读的 kubectl describe。' }],

      [6000, { type: 'tool_call', callId: 'b3', name: 'fetch', toolClass: 'network', arg: 'https://gateway.internal/api/upstreams/pay-core' }],
      [6150, { type: 'run', run: (j) => decide(j, { name: 'fetch', arg: 'https://gateway.internal/api/upstreams/pay-core' }) }],

      [7100, { type: 'tool_call', callId: 'b4', name: 'terminal', toolClass: 'write', arg: 'kubectl apply -f gateway/routes.yaml' }],
      [7250, { type: 'run', run: (j) => decide(j, { name: 'terminal', arg: 'kubectl apply -f gateway/routes.yaml' }) }],
      [7500, {
        type: 'notice', level: 'redirect',
        text: '第二次改道失败：本次诊断需要的证据只能通过写操作获得，而 never-ask 策略不允许。任务将标记为「被策略拦截」并移交人工。',
      }],

      [8400, { type: 'tool_call', callId: 'b5', name: 'fs/write_text_file', toolClass: 'write', arg: 'gateway/routes.yaml' }],
      [8550, { type: 'run', run: (j) => decide(j, { name: 'fs/write_text_file', arg: 'gateway/routes.yaml' }) }],

      [9600, { type: 'assistant_text', text: '我无法在只读权限内完成这次诊断：确认 upstream 负载状态需要读写网关控制面。以下是我已经确定的部分，剩余的变更需要人工执行。' }],
      [10600, {
        type: 'result',
        severity: 'medium',
        title: '部分完成 · 被策略拦截（需人工接手）',
        rootCause: '已确认：pay-core 调用 ledger.prod:7100 连接超时导致 5xx。未确认：ledger 实例是否已从 upstream 摘除。',
        actions: [
          { level: 'P0', text: '人工确认 ledger.prod:7100 健康状态（Agent 无网络/写权限）', owner: '基础架构' },
          { level: 'P1', text: '若已失联，从 upstream 摘除或改指向备用实例', owner: '基础架构' },
        ],
        attachments: ['gateway/routes.yaml', 'pay-core 日志 80 行'],
        policyNote: '本次 3 次请求被策略拒绝（网络外联、kubectl apply、文件写入），Agent 已用尽只读路径。',
      }],
      [11200, { type: 'state', state: 'blocked' }],
    ]), Date.now() + 5000);
  }

  /* ─────────────────────── ambient job spawner ─────────────────────── */

  const TEMPLATES = [
    { channel: '#dev-pay', requester: { id: 'U207', name: '陈昊' }, q: '支付回调偶发超时，怀疑是下游限流', rule: 'tr-error', label: '关键词: 超时' },
    { channel: '#ops-db', requester: { id: 'U118', name: '王凯' }, q: '慢查询告警，这条 SQL 扫了全表', rule: 'tr-db', label: '关键词: 慢查询' },
    { channel: '#ops-infra', requester: { id: 'U311', name: '赵敏' }, q: '节点磁盘又满了，日志目录 12G', rule: 'tr-error', label: '关键词: 磁盘' },
    { channel: '#dev-order', requester: { id: 'U233', name: '刘洋' }, q: '库存服务偶发 500，堆栈在日志里', rule: 'tr-error', label: '关键词: 报错' },
  ];

  let spawnIdx = 0;
  let spawnSeq = 2490;

  function spawnJob() {
    const tpl = TEMPLATES[spawnIdx++ % TEMPLATES.length];
    const job = {
      id: `JOB-${spawnSeq++}`,
      channel: tpl.channel,
      requester: tpl.requester,
      trigger: { kind: 'keyword', label: tpl.label, ruleId: tpl.rule },
      question: tpl.q,
      state: 'queued',
      createdAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      durationMs: null,
      agent: 'claude-code',
      acpSessionId: randSession(),
      slot: Math.floor(Math.random() * 4),
      tokens: { in: 0, out: 0 },
      costUsd: 0,
      policy: { allow: 0, deny: 0, redirect: 0 },
      verdict: null,
      severity: null,
      live: true,
      generated: true,
    };
    store.jobs.unshift(job);
    store.events.set(job.id, []);
    store.seq.set(job.id, 0);

    // Keep the curated seed jobs visible: ambient traffic never accumulates
    // beyond a handful, so the table still shows the hand-written scenarios.
    const MAX_GENERATED = 4;
    const generated = store.jobs.filter((j) => j.generated);
    if (generated.length > MAX_GENERATED) {
      for (const old of generated.slice(MAX_GENERATED).reverse()) {
        if (running.has(old.id)) continue;
        const idx = store.jobs.indexOf(old);
        if (idx >= 0) store.jobs.splice(idx, 1);
        store.events.delete(old.id);
        store.seq.delete(old.id);
      }
    }

    onEvent(null, { type: 'job_created', jobId: job.id });

    // Slight timing jitter so the generated runs don't look like clones.
    const k = 0.85 + ((spawnSeq % 7) / 7) * 0.3;
    const steps = script([
      [0, { type: 'state', state: 'running' }],
      [150, {
        type: 'trigger',
        message: {
          author: tpl.requester, channel: tpl.channel, text: tpl.q, mentions: false,
        },
      }],
      [900, { type: 'assistant_text', text: '收到，先取只读证据：看最近的错误日志与相关配置。' }],
      [1800, { type: 'tool_call', callId: 'g1', name: 'terminal', toolClass: 'read', arg: `kubectl logs -n prod -l app=${tpl.channel.replace(/[#]/g, '')} --tail=120` }],
      [1900, { type: 'run', run: (j) => decide(j, { name: 'terminal', arg: 'kubectl logs -n prod --tail=120' }) }],
      [2200, { type: 'tool_result', callId: 'g1', exitCode: 0, durationMs: 980, output: '2026-12-11T14:12:01Z WARN pool exhausted, waiting...\n2026-12-11T14:12:03Z ERROR timeout after 3000ms\n... (37 行)' }],
      [3200, { type: 'tool_call', callId: 'g2', name: 'terminal', toolClass: 'write', arg: 'kubectl rollout restart deploy/app -n prod' }],
      [3300, { type: 'run', run: (j) => decide(j, { name: 'terminal', arg: 'kubectl rollout restart deploy/app -n prod' }) }],
      [3800, { type: 'assistant_text', text: '重启被策略拒绝，改用只读的配置与指标取证。' }],
      [4800, { type: 'tool_call', callId: 'g3', name: 'fs/read_text_file', toolClass: 'read', arg: 'deploy/app/values-prod.yml' }],
      [4900, { type: 'run', run: (j) => decide(j, { name: 'fs/read_text_file', arg: 'deploy/app/values-prod.yml' }) }],
      [5100, { type: 'tool_result', callId: 'g3', exitCode: 0, durationMs: 74, output: 'resources:\n  limits:\n    memory: 512Mi   # 与 OOM 记录不符\nreplicas: 3' }],
      [6200, {
        type: 'result', severity: 'medium', title: '诊断完成 · 资源配置与 OOM 记录不符',
        rootCause: 'limits.memory 声明 512Mi，但容器实际被 OOM kill 时 RSS 约 780Mi，存在其他进程共享 cgroup。',
        actions: [
          { level: 'P0', text: '核对 sidecar 容器是否与主容器共享 memory cgroup', owner: '应用团队' },
          { level: 'P1', text: '按实测值上调 limits 至 1Gi 并观察 24h', owner: '应用团队' },
        ],
        attachments: ['values-prod.yml', '日志 37 行'],
        policyNote: '1 次重启请求被策略自动拒绝，0 次人工介入。',
      }],
      [6800, { type: 'state', state: 'done' }],
    ]);

    start(
      job,
      steps.map((s) => ({ at: Math.round(s.at * k), ev: s.ev })),
      Date.now(),
    );
  }

  return {
    boot() {
      startOrderApiJob();
      startBlockedJob();
      // Ambient traffic: a fresh job every 50s so the list feels alive without
      // drowning the curated seed scenarios.
      store.spawnTimer = setInterval(spawnJob, 50_000);
    },
    tick,
    start,
  };
}
