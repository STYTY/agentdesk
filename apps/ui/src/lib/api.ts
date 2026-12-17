/**
 * Typed HTTP client.
 *
 * All requests go to relative `/api/*`. In dev that's Vite's proxy; inside the
 * Tauri webview the engine sidecar is reached through the same path via the
 * custom protocol handler. The UI never knows the engine's port.
 */
import { apiUrl } from './runtime';
import type { Citation, Job } from './types';
import type {
  AgentInfo,
  AgentMode,
  DecisionsResponse,
  DryRunResult,
  IncidentsResponse,
  JobDetailResponse,
  JobSnapshot,
  JobsResponse,
  Metrics,
  PolicyRulesResponse,
  PolicyVerdict,
  Skill,
  SystemInfo,
  TriggerRule,
  TriggerRulesResponse,
} from './types';

export class ApiError extends Error {  constructor(
    message: string,
    readonly status: number,
    readonly path: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(apiUrl(path), {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });

  if (!res.ok) {
    let detail = res.statusText;
    try {
      const body = (await res.json()) as { error?: string };
      if (body?.error) detail = body.error;
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(detail, res.status, path);
  }

  return (await res.json()) as T;
}

/* ── jobs ──────────────────────────────────────────────────────── */

export function fetchJobs(params: { state?: string; q?: string; incident?: string; page?: number } = {}): Promise<JobsResponse> {
  const sp = new URLSearchParams();
  sp.set('limit','50');
  sp.set('offset',String((params.page ?? 0)*50));
  if(params.incident) sp.set('incident',params.incident);
  if (params.state && params.state !== 'all') sp.set('state', params.state);
  if (params.q) sp.set('q', params.q);
  const qs = sp.toString();
  return request<JobsResponse>(`/api/jobs${qs ? `?${qs}` : ''}`);
}

export function fetchJob(id: string): Promise<JobDetailResponse> {
  return request<JobDetailResponse>(`/api/jobs/${encodeURIComponent(id)}`);
}

export function fetchIncidents(): Promise<IncidentsResponse> {
  return request<IncidentsResponse>('/api/incidents');
}

/** 快照可能还没落盘（任务未结束 / snapshotEnabled=false），404 要当成空状态处理 */
export function fetchJobSnapshot(id: string): Promise<JobSnapshot> {
  return request<JobSnapshot>(`/api/jobs/${encodeURIComponent(id)}/snapshot`);
}

export function cancelJob(id: string): Promise<{ ok: boolean }> {
  return request(`/api/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
}

export function retryJob(id: string): Promise<{ ok: boolean;id:string }> {
  return request(`/api/jobs/${encodeURIComponent(id)}/retry`, { method: 'POST' });
}

/* ── policy ────────────────────────────────────────────────────── */

export function fetchPolicyRules(): Promise<PolicyRulesResponse> {
  return request<PolicyRulesResponse>('/api/policy/rules');
}

export function togglePolicyRule(id: string): Promise<{ ok: boolean }> {
  return request(`/api/policy/rules/${encodeURIComponent(id)}/toggle`, { method: 'POST' });
}

export function fetchDecisions(
  params: { verdict?: PolicyVerdict | 'all'; jobId?: string; q?: string } = {},
): Promise<DecisionsResponse> {
  const sp = new URLSearchParams();
  if (params.verdict && params.verdict !== 'all') sp.set('verdict', params.verdict);
  if (params.jobId) sp.set('jobId', params.jobId);
  if (params.q) sp.set('q', params.q);
  const qs = sp.toString();
  return request<DecisionsResponse>(`/api/policy/decisions${qs ? `?${qs}` : ''}`);
}

export function flagDecision(id: string): Promise<{ ok: boolean }> {
  return request(`/api/policy/decisions/${encodeURIComponent(id)}/flag`, { method: 'POST' });
}

/* ── trigger rules ─────────────────────────────────────────────── */

export function fetchTriggerRules(): Promise<TriggerRulesResponse> {
  return request<TriggerRulesResponse>('/api/rules');
}

export function patchTriggerRule(
  id: string,
  patch: Partial<Pick<TriggerRule, 'enabled' | 'keywords' | 'negative' | 'weight' | 'cooldownSec'>>,
): Promise<{ ok: boolean; rule: TriggerRule }> {
  return request(`/api/rules/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export function dryRunRules(ruleIds: string[]): Promise<DryRunResult> {
  return request<DryRunResult>('/api/rules/dryrun', {
    method: 'POST',
    body: JSON.stringify({ ruleIds }),
  });
}

/* ── metrics / system ──────────────────────────────────────────── */

export function fetchMetrics(range = '14d'): Promise<Metrics> {
  return request<Metrics>(`/api/metrics?range=${encodeURIComponent(range)}`);
}

export function fetchSystem(): Promise<SystemInfo> {
  return request<SystemInfo>('/api/system');
}

export function fetchHealth(): Promise<{ ok: boolean; policy: string; uptimeMs: number }> {
  return request('/api/health');
}

/* ── agent / skills / chat (Rust engine additions) ─────────────── */

export function fetchSkills(): Promise<{ skills: Skill[] }> {
  return request('/api/skills');
}

export function fetchAgent(): Promise<AgentInfo> {
  return request('/api/agent');
}

export function setAgentMode(mode: AgentMode): Promise<{ ok: boolean; mode: string }> {
  return request('/api/agent/mode', {
    method: 'POST',
    body: JSON.stringify({ mode }),
  });
}

export interface SendChatBody {
  text: string;
  channel?: string;
  author?: string;
  /** generate and attach the demo incident log */
  withLog?: boolean;
  /** attach an already-present file by name under logs/ */
  attach?: string;
}

export function sendChat(body: SendChatBody): Promise<{ ok: boolean }> {
  return request('/api/chat/send', { method: 'POST', body: JSON.stringify(body) });
}

export function triggerChatDemo(): Promise<{ ok: boolean; attached: boolean }> {
  return request('/api/chat/demo', { method: 'POST', body: '{}' });
}

export interface ChatMessage {
  id: string;
  channel: string;
  author: { id: string; name: string };
  text: string;
  mentions: boolean;
  attachments: { name: string; path: string; sizeBytes: number; mime: string }[];
  at: number;
}

export function fetchChatMessages(): Promise<{ messages: ChatMessage[] }> {
  return request('/api/chat/messages');
}

/* ── schema / migration ───────────────────────────────────────── */

export interface SchemaInfo {
  version: number;
  target: number;
  healthy: boolean;
  migration: {
    from: number;
    to: number;
    applied: string[];
    backup: string | null;
    warnings: string[];
    errors: string[];
    restored: boolean;
    at: number;
  } | null;
  backups: { name: string; path: string; bytes: number }[];
  configNotes: string[];
  dbPath: string;
}

export function fetchSchema(): Promise<SchemaInfo> {
  return request<SchemaInfo>('/api/schema');
}

export function validateSchema(): Promise<{
  ok: boolean;
  errors: string[];
  warnings: string[];
}> {
  return request('/api/schema/validate', { method: 'POST', body: '{}' });
}

/* ── logs ─────────────────────────────────────────────────────── */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogRecord {
  at: number;
  level: LogLevel;
  target: string;
  msg: string;
  jobId?: string;
  sessionId?: string;
  fields?: unknown;
}

export interface LogQueryResult {
  items: LogRecord[];
  count: number;
  level: LogLevel;
  file: string;
}

export function fetchLogs(params: {
  level?: string;
  q?: string;
  limit?: number;
}): Promise<LogQueryResult> {
  const sp = new URLSearchParams();
  if (params.level && params.level !== 'all') sp.set('level', params.level);
  if (params.q) sp.set('q', params.q);
  sp.set('limit', String(params.limit ?? 300));
  return request<LogQueryResult>(`/api/logs?${sp.toString()}`);
}

export function fetchLogTail(lines = 400): Promise<{
  lines: string[];
  count: number;
  file: string;
}> {
  return request(`/api/logs/tail?lines=${lines}`);
}

export interface LogFile {
  name: string;
  bytes: number;
  modifiedAt: number;
  current: boolean;
}

export function fetchLogFiles(): Promise<{
  dir: string;
  level: LogLevel;
  files: LogFile[];
}> {
  return request('/api/logs/files');
}

export async function fetchLogFile(name: string): Promise<string> {
  const res = await fetch(apiUrl(`/api/logs/file/${encodeURIComponent(name)}`));
  if (!res.ok) throw new ApiError('log file not found', res.status, name);
  return res.text();
}

export function setLogLevel(level: LogLevel): Promise<{ ok: boolean; level: LogLevel }> {
  return request('/api/logs/level', {
    method: 'POST',
    body: JSON.stringify({ level }),
  });
}

/* ── 配置（系统页展示优化开关） ───────────────────────────────── */

export interface ConfigView {
  knowledgeMaxFiles?: number;
  promptVersion?: string;
  snapshotEnabled?: boolean;
  agentMode?: string;
  logLevel?: string;
  docsDir?: string | null;
  repos?: RepoSpec[];
  chatWhitelist?: ChatWhitelist;
}

/** 诊断用的代码/文档来源（与 config.repos 对应）。 */
export interface RepoSpec {
  name: string;
  path?: string | null;
  url?: string | null;
  branch?: string | null;
  /** "code" | "docs" */
  kind: string;
}

/** 聊天白名单：为空 = 不限制；用户与频道之间是 AND。 */
export interface ChatWhitelist {
  users: string[];
  channels: string[];
}

export interface KnowledgeRoot {
  files?: number;
  extensions?: Record<string,number>;
  kind: string;
  name?: string;
  url?: string | null;
  configured?: string | null;
  resolved?: string | null;
}

export interface KnowledgeHealth {
  roots: KnowledgeRoot[];
}

export interface ConfigResponse {
  config: ConfigView;
  workspace: string;
  skillsDir?: string | null;
}

export function fetchConfig(): Promise<ConfigResponse> {
  return request<ConfigResponse>('/api/config');
}

/** 部分更新配置；代码库与白名单都走这里。 */
export function patchConfig(
  patch: Record<string, unknown>,
): Promise<{ ok: boolean; config: ConfigView }> {
  return request<{ ok: boolean; config: ConfigView }>('/api/config', {
    method: 'POST',
    body: JSON.stringify(patch),
  });
}

export function fetchKnowledgeHealth(): Promise<KnowledgeHealth> {
  return request<KnowledgeHealth>('/api/knowledge/health');
}

export function searchKnowledge(
  q: string,
  limit = 5,
): Promise<{ query: string; count: number; citations: Citation[] }> {
  const sp = new URLSearchParams({ q, limit: String(limit) });
  return request(`/api/knowledge/search?${sp.toString()}`);
}
/* ── 候选任务（triage 三档） ───────────────────────────────────── */

export function fetchCandidates(): Promise<{ candidates: Job[]; total: number }> {
  return request<{ candidates: Job[]; total: number }>('/api/candidates');
}

/** Submit text to the real manual-diagnosis pipeline; returns the real Job id. */
export function submitManualDiagnosis(
  text: string,
  files: string[] = [],
  clientCaseId?: string,
): Promise<{ ok: boolean; id: string }> {
  return request<{ ok: boolean; id: string }>('/api/manual', {
    method: 'POST',
    body: JSON.stringify({ text, files, ...(clientCaseId ? { clientCaseId } : {}) }),
  });
}

/** Upload one real attachment into the workspace logs directory for /api/manual. */
export function uploadManualFile(file: File): Promise<{ name: string }> {
  return request<{ name: string }>(`/api/manual/file?name=${encodeURIComponent(file.name)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file,
  });
}

/** Workbench state (conversations, local cases, inspection candidates, imported Markdown). */
export function fetchWorkbenchState(): Promise<{ ok: boolean; state: unknown | null }> {
  return request<{ ok: boolean; state: unknown | null }>('/api/workbench/state');
}

export function saveWorkbenchState(
  state: unknown,
): Promise<{ ok: boolean; bytes: number; savedAt: number }> {
  return request<{ ok: boolean; bytes: number; savedAt: number }>('/api/workbench/state', {
    method: 'POST',
    body: JSON.stringify(state),
  });
}

export interface WorkbenchKnowledgeDoc {
  id: string;
  fileName: string;
  title: string;
  content: string;
  source: string;
  importedAt: number;
  sizeBytes: number;
}

export function fetchWorkbenchKnowledge(): Promise<{ ok: boolean; docs: WorkbenchKnowledgeDoc[] }> {
  return request<{ ok: boolean; docs: WorkbenchKnowledgeDoc[] }>('/api/workbench/knowledge');
}

export function importWorkbenchKnowledge(input: {
  fileName: string;
  content: string;
  source?: string;
}): Promise<{ ok: boolean; doc: WorkbenchKnowledgeDoc }> {
  return request<{ ok: boolean; doc: WorkbenchKnowledgeDoc }>('/api/workbench/knowledge', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function deleteWorkbenchKnowledge(id: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/workbench/knowledge/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

/** Canonical workbench problem registry (SQLite; unique link to real JOB ids). */
export function fetchWorkbenchCases(): Promise<{ ok: boolean; cases: unknown[] }> {
  return request<{ ok: boolean; cases: unknown[] }>('/api/workbench/cases');
}

export function upsertWorkbenchCase(workbenchCase: unknown): Promise<{ ok: boolean; case: unknown }> {
  return request<{ ok: boolean; case: unknown }>('/api/workbench/cases', {
    method: 'POST',
    body: JSON.stringify(workbenchCase),
  });
}

export function promoteCandidate(id: string): Promise<{ job: Job }> {
  return request<{ job: Job }>(`/api/candidates/${id}/promote`, { method: 'POST' });
}

export function dismissCandidate(id: string): Promise<{ job: Job }> {
  return request<{ job: Job }>(`/api/candidates/${id}/dismiss`, { method: 'POST' });
}
