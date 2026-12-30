/**
 * Wire types — these mirror the engine's JSON exactly.
 * Single source of truth for the whole UI; no component defines its own shapes.
 */

export type JobState =
  | 'candidate'
  | 'received'
  | 'matched'
  | 'queued'
  | 'running'
  | 'done'
  | 'failed'
  | 'blocked'
  | 'canceled';

export type PolicyVerdict = 'allow' | 'deny' | 'deny_redirect';
export type Risk = 'low' | 'medium' | 'high' | 'critical';
export type DecisionOutcome = 'recovered' | 'blocked' | 'pending';
export type Severity = 'low' | 'medium' | 'high' | 'critical';
export type TriggerKind = 'mention' | 'keyword' | 'manual';
export type PolicyMode = 'never_ask';
export type AgentMode = 'skill' | 'opencode' | 'gateway';

/** log = parsed an attachment; knowledge = answered from code/docs */
export type JobKind = 'log' | 'knowledge';
/** channel = public answer; private/restricted = requester only */
export type Visibility = 'channel' | 'private' | 'restricted';

export interface Citation {
  source: string;
  path: string;
  line: number;
  snippet: string;
  score: number;
}

export interface Job {
  provisional?: boolean;
  id: string;
  channel: string;
  requester: { id: string; name: string };
  trigger: { kind: TriggerKind; label: string; ruleId: string };
  question: string;
  state: JobState;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  durationMs: number | null;
  agent: string;
  acpSessionId: string;
  slot: number;
  tokens: { in: number; out: number };
  costUsd: number;
  policy: { allow: number; deny: number; redirect: number };
  verdict: string | null;
  severity: Severity | null;
  /** 0..1 turn progress, used for the live bar on the list. */
  progress: number;
  /** Which diagnostic skill produced the verdict. */
  skillId: string | null;
  kind: JobKind;
  visibility: Visibility;
  /** How many inbound messages were merged into this job. */
  messageCount: number;
  redacted: boolean;
  citations: Citation[];
  /** triage 结论：分数/档位/理由/实体（后端 triage 模块） */
  triage?: Triage | null;
  /** 归并到的 incident（incidentMerge=on 时才有） */
  incidentId?: string | null;
  /** 首结论耗时（快路径） */
  ttfiMs?: number | null;
  /** 人工标注：true_positive / false_positive */
  feedback?: string | null;
  /** 感知层：识别到的日志类型与关联风险（后端 perception 模块） */
  perception?: Perception | null;
}

/** 单个附件的感知结果 */
export interface PerceptionAttachment {
  name: string;
  /** alert | fault | ops | blackbox | debug | unknown */
  kind: string;
  lines: number;
  errors: number;
}

/** triage 三档：忽略 / 候选 / 自动开工 */
export interface Triage {
  score: number;
  band: 'ignore' | 'candidate' | 'fire';
  reasons: string[];
  entities: string[];
}

/** 感知层结论：类型识别 + 关联风险 */
export interface Perception {
  attachments: PerceptionAttachment[];
  /** 问题关键词在日志中出现的比例（0~1），0 表示可能贴错日志 */
  entityOverlap: number;
  duplicatePairs: number;
  /** 合并消息的时间跨度（毫秒） */
  spanMs: number;
  /** 需要人注意的风险，空数组表示看起来是一件事 */
  risks: string[];
}

/* ── job event stream ──────────────────────────────────────────── */

export interface TriggerMessage {
  id?: string;
  author: { id: string; name: string };
  channel: string;
  text: string;
  mentions: boolean;
  attachments?: { name: string; path: string; sizeBytes: number; mime: string }[];
}

/** Facts extracted from an uploaded log file. */
export interface FileFacts {
  name: string;
  path: string;
  sizeBytes: number;
  lines: number;
  errorLines: number;
  warnLines: number;
  firstTs: string | null;
  lastTs: string | null;
  topSignatures: [string, number][];
}

export interface Finding {
  stepId: string;
  title: string;
  severity: string;
  message: string;
  hits: number;
  samples: string[];
}

export interface SkillStep {
  id: string;
  title: string;
  pattern: string;
  severity: string;
  message: string;
}

export interface Skill {
  id: string;
  name: string;
  description: string;
  matches: string[];
  steps: SkillStep[];
  prompt: string;
}

export interface AgentInfo {
  mode: AgentMode;
  modes: AgentMode[];
  gatewayConfigured?: boolean;
  opencodePath: string | null;
  available: boolean;
  lastError: string | null;
  skills: number;
}

export interface ContextItem {
  kind: 'messages' | 'files' | 'env' | 'runbook';
  label: string;
  count: number;
}

export interface ResultAction {
  level: 'P0' | 'P1' | 'P2';
  text: string;
  owner: string;
}

interface BaseEvent {
  seq: number;
  at: number;
}

export type JobEvent =
  | (BaseEvent & { type: 'state'; state: JobState })
  | (BaseEvent & { type: 'trigger'; message: TriggerMessage })
  | (BaseEvent & { type: 'context'; items: ContextItem[] })
  | (BaseEvent & { type: 'assistant_text'; text: string })
  | (BaseEvent & { type: 'agent_thought'; text: string })
  | (BaseEvent & {
      type: 'conversation';
      count: number;
      windowMs: number;
      messages: string[];
    })
  | (BaseEvent & {
      type: 'knowledge';
      reason: string;
      count: number;
      citations: Citation[];
    })
  | (BaseEvent & { type: 'file'; file: FileFacts })
  | (BaseEvent & {
      type: 'skill';
      skillId: string;
      name: string;
      description: string;
      reason: string;
      findings: Finding[];
      steps: number;
    })
  | (BaseEvent & {
      type: 'tool_call';
      callId: string;
      name: string;
      toolClass: 'read' | 'write' | 'network' | 'exec';
      arg: string;
    })
  | (BaseEvent & {
      type: 'tool_result';
      callId: string;
      exitCode: number;
      durationMs: number;
      output: string;
      highlight?: string;
    })
  | (BaseEvent & {
      type: 'policy_decision';
      decisionId: string;
      verdict: PolicyVerdict;
      ruleId: string;
      ruleLabel: string;
      risk: Risk;
      reason: string;
      decidedInMs: number;
      redirectHint?: string;
      toolName: string;
      arg: string;
    })
  | (BaseEvent & { type: 'notice'; level: 'info' | 'redirect'; text: string })
  | (BaseEvent & {
      type: 'result';
      severity: Severity;
      title: string;
      rootCause: string;
      actions: ResultAction[];
      attachments: string[];
      policyNote: string;
    });

export type RenderedEventType = JobEvent['type'];

/* ── policy ────────────────────────────────────────────────────── */

export interface PolicyMatch {
  kind: 'tool_name' | 'cmd_allowlist' | 'cmd_regex' | 'always';
  value: string[] | string;
}

export interface PolicyRule {
  id: string;
  label: string;
  enabled: boolean;
  order: number;
  match: PolicyMatch;
  verdict: PolicyVerdict;
  risk: Risk;
  note: string;
  hits: number;
}

export interface PolicyDecision {
  id: string;
  jobId: string;
  at: number;
  toolName: string;
  arg: string;
  verdict: PolicyVerdict;
  ruleId: string;
  ruleLabel: string;
  risk: Risk;
  reason: string;
  decidedInMs: number;
  outcome: DecisionOutcome;
  flagged: boolean;
}

export interface PolicyStats {
  mode: PolicyMode;
  allow: number;
  deny: number;
  redirect: number;
  total: number;
  medianDecidedMs: number;
  recoveryRate: number;
}

/* ── trigger rules ─────────────────────────────────────────────── */

export interface TriggerRule {
  id: string;
  label: string;
  kind: 'mention' | 'keyword' | 'schedule';
  enabled: boolean;
  hits7d: number;
  detail: string;
  keywords: string[];
  negative: string[];
  channels: string[];
  weight: number;
  cooldownSec: number;
}

export interface DryRunSample {
  text: string;
  channel: string;
  hit: boolean;
  rule: string;
}

export interface DryRunResult {
  ruleIds: string[];
  windowDays: number;
  wouldTrigger: number;
  suspectedFalsePositives: number | null;
  precision: number | null;
  series: { day: number; count: number; bad: number }[];
  samples: DryRunSample[];
  evaluatedAt: number;
}

/* ── metrics ───────────────────────────────────────────────────── */

export interface Metrics {
  scanner?: {reading:number;waiting:number;cached:number;cacheBytes:number};
  capacity?: number;
  range: string;
  totals: {
    triggers: number;
    successRate: number;
    blockRate: number;
    recoveryRate: number;
    costUsd: number;
    costPerRun: number;
    avgDurationMs: number;
    p50: number;
    p95: number;
  };
  series: { date: string; total: number; failed: number }[];
  states: { key: JobState; label: string; count: number }[];
  durationBuckets: { label: string; count: number }[];
  costByChannel: { channel: string; jobs: number; tokens: number; cost: number }[];
  policy: PolicyStats;
}

/* ── system ────────────────────────────────────────────────────── */

export interface PoolSlot {
  slot: number;
  state: 'busy' | 'idle' | 'starting';
  pid: number;
  jobId: string | null;
  sessionId: string | null;
  uptimeMs: number;
}

export interface SystemInfo {
  pool: PoolSlot[];
  queue: {
    depth: number;
    running: number;
    capacity: number;
    high: number;
    normal: number;
    low: number;
    rejectedToday: number;
  };
  cli: {
    status: string;
    version: string;
    mode: string;
    intervalMs: number;
    lastPollMsAgo: number;
    latencyMs: number;
    cursor: number;
    fetchedToday: number;
    duplicates: number;
    lastError: string | null;
  };
  policy: {
    mode: PolicyMode;
    rulesActive: number;
    rulesTotal: number;
    decisionsTotal: number;
    decisionsPerMin: number;
    p99DecidedMs: number;
    humanInterventions: number;
  };
  events: { at: number; level: 'info' | 'warn' | 'error' | 'debug'; msg: string }[];
  uptimeMs: number;
  dbPath: string;
  agent: {
    mode: AgentMode;
    opencodePath: string | null;
    skills: number;
  };
}

/* ── envelopes ─────────────────────────────────────────────────── */

export interface JobsResponse {
  counts: Record<string,number>;
  jobs: Job[];
  total: number;
}

export interface JobDetailResponse {
  brief?: string;
  job: Job;
  events: JobEvent[];
  decisions: PolicyDecision[];
}

export interface PolicyRulesResponse {
  mode: PolicyMode;
  rules: PolicyRule[];
}

export interface DecisionsResponse {
  mode: PolicyMode;
  decisions: PolicyDecision[];
  total: number;
  stats: PolicyStats;
}

export interface TriggerRulesResponse {
  rules: TriggerRule[];
}

/* ── incident 归并 ─────────────────────────────────────────────── */

export interface Incident {
  id: string;
  /** true = 至少两个任务被归到一起 */
  merged: boolean;
  jobs: number;
  jobIds: string[];
  entities: string[];
  firstAt: number;
  lastAt: number;
  severity: Severity | null;
}

export interface IncidentsResponse {
  ok: boolean;
  incidents: Incident[];
  total: number;
}

/* ── 快照里的日志证据（/api/jobs/{id}/snapshot）────────────────── */

export interface LogpackLine {
  src: string;
  line: number;
  ts: number | null;
  level: string | null;
  text: string;
  keys: [string, string][];
}

export interface LogpackView {
  formats: [string, string][];
  timeline: LogpackLine[];
  correlation: [string, number][];
  blackboxDiff: [string, string, string][];
  unstructured: number;
}

export interface SnapshotEvidence {
  attachments: number;
  attachmentsInPrompt: number;
  errorsInLog: number;
  errorLineSelected: boolean;
  coverage: number;
}

export interface JobSnapshot {
  schemaVersion: number;
  jobId: string;
  derived?: {
    logpack?: LogpackView | null;
    evidence?: SnapshotEvidence;
    /** 本次检索到的历史案例（弱监督参考） */
    history?: HistoryCase[];
    /** 技能路由结果 */
    skillRouting?: SkillRoutingView;
  };
  timing?: { ttfi?: number | null; ttd?: number | null };
  prompt?: { version?: string; chars?: number };
}

export interface HistoryCase {
  id: string;
  symptom: string;
  conclusion: string;
  category: string | null;
  score: number;
}

export interface RankedSkillView {
  skillId: string;
  score: number;
  reasons: string[];
}

export interface SkillRoutingView {
  chosen: string | null;
  ambiguous: boolean;
  margin: number;
  candidates: RankedSkillView[];
}
