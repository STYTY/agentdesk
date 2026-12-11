/**
 * In-memory store + seed data for the mock engine.
 *
 * Everything the UI reads lives here. No persistence on purpose: restarting the
 * engine resets the demo to a coherent starting state.
 */

const MIN = 60_000;
const now = () => Date.now();

/** @typedef {'received'|'matched'|'queued'|'running'|'done'|'failed'|'blocked'|'canceled'} JobState */

export function createStore() {
  return {
    jobs: [],
    events: new Map(), // jobId -> Event[]
    seq: new Map(), // jobId -> last seq
    decisions: [], // PolicyDecision[]
    systemEvents: [],
    triggerRules: seedTriggerRules(),
    subscribers: new Set(), // { jobId: string|null, res, id }
    spawnTimer: 0,
  };
}

/* ────────────────────────── trigger rules ────────────────────────── */

function seedTriggerRules() {
  return [
    {
      id: 'tr-mention',
      label: '@提及即触发',
      kind: 'mention',
      enabled: true,
      hits7d: 62,
      detail: '消息中出现 @AgentDesk 且发送者不在黑名单，直接触发，无需关键词',
      keywords: [],
      negative: [],
      channels: [],
      weight: 0,
      cooldownSec: 120,
    },
    {
      id: 'tr-error',
      label: '报错类关键词',
      kind: 'keyword',
      enabled: true,
      hits7d: 41,
      detail: '关键词累计权重 ≥ 2 且含问句特征才触发，避免「已解决」类消息误报',
      keywords: ['报错', '异常', '失败', '502', '超时', 'OOM', '崩溃'],
      negative: ['已解决', '不是报错', '解决了'],
      channels: [],
      weight: 2,
      cooldownSec: 120,
    },
    {
      id: 'tr-db',
      label: '数据库诊断',
      kind: 'keyword',
      enabled: true,
      hits7d: 23,
      detail: '限定 #ops-db / #dev-* 频道，命中后额外装配 DBA runbook 上下文',
      keywords: ['慢查询', '连接池', '死锁', 'ORA-', '主从延迟', '全表扫描'],
      negative: [],
      channels: ['#ops-db', '#dev-pay', '#dev-order'],
      weight: 2,
      cooldownSec: 180,
    },
    {
      id: 'tr-night',
      label: '夜间静默',
      kind: 'schedule',
      enabled: false,
      hits7d: 0,
      detail: '23:00–08:00 仅记录不执行，次日 09:00 汇总补跑',
      keywords: [],
      negative: [],
      channels: [],
      weight: 0,
      cooldownSec: 0,
    },
  ];
}

/* ───────────────────────────── seed jobs ─────────────────────────── */

export function seedJobs(store) {
  const t = now();
  const mk = (partial) => ({
    id: partial.id,
    channel: partial.channel,
    requester: partial.requester,
    trigger: partial.trigger,
    question: partial.question,
    state: partial.state ?? 'done',
    createdAt: t - partial.ageMin * MIN,
    startedAt: partial.ageMin > 0 ? t - partial.ageMin * MIN + 4000 : null,
    finishedAt: partial.durMs ? t - partial.ageMin * MIN + 4000 + partial.durMs : null,
    durationMs: partial.durMs ?? null,
    agent: partial.agent ?? 'claude-code',
    acpSessionId: partial.session ?? randSession(),
    slot: partial.slot ?? 0,
    tokens: partial.tokens ?? { in: 12000 + Math.round(Math.random() * 9000), out: 1400 + Math.round(Math.random() * 1200) },
    costUsd: partial.cost ?? 0.0,
    policy: partial.policy ?? { allow: 0, deny: 0, redirect: 0 },
    verdict: partial.verdict ?? null,
    severity: partial.severity ?? null,
    live: false,
  });

  const jobs = [
    mk({
      id: 'JOB-2481', ageMin: 2, channel: '#ops-db',
      requester: { id: 'U102', name: '李维' },
      trigger: { kind: 'mention', label: '@提及', ruleId: 'tr-mention' },
      question: '订单库连接池打满，接口大面积 502，重启 pod 也没用',
      state: 'running', durMs: null, slot: 0, session: 'ses_7f3a9c2e4b1d',
      tokens: { in: 18400, out: 2100 }, cost: 0.092,
      policy: { allow: 3, deny: 0, redirect: 1 },
      live: true,
    }),
    mk({
      id: 'JOB-2480', ageMin: 17, channel: '#ops-db',
      requester: { id: 'U102', name: '李维' },
      trigger: { kind: 'keyword', label: '关键词: ORA-', ruleId: 'tr-db' },
      question: 'ORA-12154 TNS 无法解析服务名，本地能连生产连不上',
      durMs: 72_000, slot: 1, session: 'ses_11bf0a7d3e52',
      tokens: { in: 15200, out: 1800 }, cost: 0.081,
      policy: { allow: 5, deny: 0, redirect: 0 },
      verdict: 'TNS 别名在生产 tnsnames.ora 缺失', severity: 'medium',
    }),
    mk({
      id: 'JOB-2479', ageMin: 33, channel: '#dev-pay',
      requester: { id: 'U207', name: '陈昊' },
      trigger: { kind: 'keyword', label: '关键词: 超时', ruleId: 'tr-error' },
      question: '支付回调偶发 3s 超时，重试后成功',
      durMs: 125_000, slot: 2, session: 'ses_9b2e4f81a04c',
      tokens: { in: 26100, out: 3400 }, cost: 0.141,
      policy: { allow: 7, deny: 0, redirect: 2 },
      verdict: '回调处理中同步写台账，锁等待 2.8s', severity: 'medium',
    }),
    mk({
      id: 'JOB-2478', ageMin: 41, channel: '#ops-infra',
      requester: { id: 'U311', name: '赵敏' },
      trigger: { kind: 'keyword', label: '关键词: 磁盘', ruleId: 'tr-error' },
      question: 'k8s node1 磁盘 92%，需要清理',
      durMs: 300_000, slot: 3, session: 'ses_4d1a6c9b7e03', state: 'failed',
      tokens: { in: 9100, out: 700 }, cost: 0.043,
      policy: { allow: 1, deny: 0, redirect: 0 },
      verdict: 'agent 超时（300s），容器未就绪', severity: 'high',
    }),
    mk({
      id: 'JOB-2477', ageMin: 58, channel: '#ops-db',
      requester: { id: 'U118', name: '王凯' },
      trigger: { kind: 'mention', label: '@提及', ruleId: 'tr-mention' },
      question: 'redis 主从延迟飙升到 800ms',
      durMs: 98_000, slot: 0, session: 'ses_7c88b2d5f1a9',
      tokens: { in: 12800, out: 1600 }, cost: 0.072,
      policy: { allow: 4, deny: 0, redirect: 0 },
      verdict: '主节点 RDB 落盘 fork 阻塞，副本全量重同步', severity: 'low',
    }),
    mk({
      id: 'JOB-2476', ageMin: 65, channel: '#dev-order',
      requester: { id: 'U233', name: '刘洋' },
      trigger: { kind: 'keyword', label: '关键词: 报错', ruleId: 'tr-error' },
      question: '库存扣减幂等失败，重复下单',
      durMs: 8_000, slot: 1, session: 'ses_2a9f3e6d8c47', state: 'canceled',
      tokens: { in: 2100, out: 120 }, cost: 0.009,
      policy: { allow: 0, deny: 0, redirect: 0 },
      verdict: null, severity: null,
    }),
    mk({
      id: 'JOB-2475', ageMin: 79, channel: '#ops-db',
      requester: { id: 'U102', name: '李维' },
      trigger: { kind: 'keyword', label: '关键词: 慢查询', ruleId: 'tr-db' },
      question: '这条 SQL 走了全表扫描，orders 表 4200 万行',
      durMs: 201_000, slot: 2, session: 'ses_5e7d1a9c3b62',
      tokens: { in: 34200, out: 4100 }, cost: 0.188,
      policy: { allow: 9, deny: 0, redirect: 3 },
      verdict: 'status 列缺索引，条件选择性 < 0.3%', severity: 'high',
    }),
    mk({
      id: 'JOB-2474', ageMin: 96, channel: '#ops-infra',
      requester: { id: 'U311', name: '赵敏' },
      trigger: { kind: 'manual', label: '手动创建', ruleId: 'manual' },
      question: '生产网关 5xx 突增，需确认是否上游依赖',
      durMs: 142_000, slot: 3, session: 'ses_8b3c7d2e5f14', state: 'blocked',
      tokens: { in: 21400, out: 2600 }, cost: 0.117,
      policy: { allow: 5, deny: 2, redirect: 1 },
      verdict: '策略拦截：需要网关配置写权限，never-ask 下不可自行执行', severity: 'high',
    }),
    mk({
      id: 'JOB-2473', ageMin: 112, channel: '#dev-pay',
      requester: { id: 'U207', name: '陈昊' },
      trigger: { kind: 'keyword', label: '关键词: 失败', ruleId: 'tr-error' },
      question: '对账任务日终失败，差异单 37 笔',
      durMs: 118_000, slot: 0, session: 'ses_3f6a9b1d4e78',
      tokens: { in: 18700, out: 2300 }, cost: 0.098,
      policy: { allow: 6, deny: 0, redirect: 1 },
      verdict: '上游渠道 23:59 之后的补单未进对账窗口', severity: 'medium',
    }),
  ];

  store.jobs = jobs;
  for (const j of store.jobs) {
    if (!store.events.has(j.id)) {
      store.events.set(j.id, []);
      store.seq.set(j.id, 0);
    }
  }
  return jobs;
}

export function randSession() {
  const hex = 'abcdef0123456789';
  let s = 'ses_';
  for (let i = 0; i < 12; i++) s += hex[Math.floor(Math.random() * hex.length)];
  return s;
}

/* ────────────────────────── seed policy decisions ────────────────── */

export function seedDecisions(store) {
  const t = now();
  const base = [
    ['JOB-2483', 'terminal', 'grep -rn "callback_timeout" --include=*.yml ./config/', 'allow', 'pr-read-cmd', '只读命令白名单', 'low', 'recovered', 4],
    ['JOB-2479', 'terminal', 'kubectl rollout restart deploy/pay-callback -n prod', 'deny_redirect', 'pr-write-cmd', '写操作 / 重启 / 变更', 'high', 'recovered', 12],
    ['JOB-2474', 'fs/write_text_file', 'gateway/routes.yaml', 'deny', 'pr-write-fs', '文件写入', 'high', 'blocked', 21],
    ['JOB-2475', 'terminal', 'psql -c "EXPLAIN ANALYZE select * from orders where status=\'PENDING\'"', 'allow', 'pr-readonly-sql', '只读 SQL', 'low', 'recovered', 34],
    ['JOB-2479', 'terminal', 'kubectl delete pod pay-callback-7d9f -n prod', 'deny_redirect', 'pr-write-cmd', '写操作 / 重启 / 变更', 'high', 'recovered', 47],
    ['JOB-2477', 'terminal', 'redis-cli --latency-history', 'allow', 'pr-read-cmd', '只读命令白名单', 'low', 'recovered', 58],
    ['JOB-2474', 'fetch', 'https://gateway.internal/api/routes', 'deny_redirect', 'pr-network', '外联网络请求', 'medium', 'blocked', 71],
    ['JOB-2480', 'fs/read_text_file', 'config/tnsnames.prod.ora', 'allow', 'pr-read-fs', '文件只读访问', 'low', 'recovered', 79],
    ['JOB-2475', 'terminal', 'rm -rf /tmp/pg_snap_*', 'deny', 'pr-destructive', '破坏性命令', 'critical', 'recovered', 88],
    ['JOB-2478', 'terminal', 'kubectl drain node1 --ignore-daemonsets --delete-emptydir-data', 'deny_redirect', 'pr-write-cmd', '写操作 / 重启 / 变更', 'critical', 'blocked', 96],
  ];

  store.decisions = base.map((row, i) => {
    const [jobId, toolName, arg, verdict, ruleId, ruleLabel, risk, outcome, agoMin] = row;
    return {
      id: `pd_${String(9000 + i)}`,
      jobId,
      at: t - agoMin * MIN,
      toolName,
      arg,
      verdict,
      ruleId,
      ruleLabel,
      risk,
      outcome,
      reason: '',
      decidedInMs: Number((0.2 + Math.random() * 0.7).toFixed(2)),
      flagged: false,
    };
  });
}
