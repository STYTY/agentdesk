import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  deleteWorkbenchKnowledge,
  fetchWorkbenchCases,
  fetchWorkbenchKnowledge,
  fetchWorkbenchState,
  importWorkbenchKnowledge,
  saveWorkbenchState,
  submitManualDiagnosis,
  upsertWorkbenchCase,
} from '@/lib/api';

/* ───────────────────────── Types ───────────────────────── */

export type AgentCitationCat = 'code' | 'knowledge' | 'case' | 'mechanism';

export interface AgentCitation {
  cat: AgentCitationCat;
  title: string;
  path: string;
  snippet: string;
  repo?: string;
}

export interface AgentFile {
  name: string;
  size: string;
  type: string;
}

export interface AgentUserMessage {
  id: string;
  role: 'user';
  text: string;
  files: AgentFile[];
  at: number;
}

export interface AgentAnswerMessage {
  id: string;
  role: 'agent';
  kind: 'diagnosis' | 'answer';
  at: number;
  title: string;
  summary: string;
  steps?: string[];
  findings?: string[];
  citations: AgentCitation[];
  confidence?: number;
  caseId?: string;
  realJobId?: string;
  realState?: string;
  realVerdict?: string;
  realSeverity?: string;
  capabilities: string[];
  body?: string[];
  query?: string;
}

export type AgentMessage = AgentUserMessage | AgentAnswerMessage;

export interface AgentConversation {
  id: string;
  title: string;
  updatedAt: number;
  messages: AgentMessage[];
}

export type CapKey = 'rules' | 'knowledge' | 'code' | 'mechanism' | 'history';
export type AgentCaps = Record<CapKey, boolean>;

export const CAP_LABELS: Record<CapKey, string> = {
  rules: '本地规则',
  knowledge: '知识检索',
  code: '代码仓库',
  mechanism: '机制问询',
  history: '历史问题',
};

const DEFAULT_CAPS: AgentCaps = {
  rules: true,
  knowledge: true,
  code: true,
  mechanism: true,
  history: true,
};

export interface WorkbenchCase {
  id: string;
  title: string;
  /** Real engine JOB linked to this local problem record, once explicitly submitted. */
  realJobId?: string;
  status: 'running' | 'waiting' | 'done' | 'blocked';
  source: string;
  device: string;
  symptom: string;
  hypothesis: string;
  confidence: number | null;
  timeline: { time: string; text: string }[];
  knowledge: string[];
  createdAt: number;
}

export interface Routine {
  id: string;
  name: string;
  schedule: string;
  scope: string;
  detector: string;
  enabled: boolean;
  last: string;
  hits: number;
  /** Scheduler interval in seconds; 0/undefined = not scheduled (legacy routines). */
  intervalSecs?: number;
  /** Unix ms when the app-process scheduler should run this routine next. */
  nextRunAt?: number;
}

export type CandidateStatus = 'pending' | 'confirmed' | 'dismissed';

export interface InspectionCandidate {
  id: string;
  title: string;
  realJobId?: string;
  device: string;
  routineId: string;
  hits: number;
  status: CandidateStatus;
  last: string;
  silenced: boolean;
  evidence: string[];
  caseId?: string;
}

export interface KnowledgeDoc {
  id: string;
  fileName: string;
  title: string;
  content: string;
  source: string;
  importedAt: number;
  sizeBytes: number;
}

/* ───────────────────────── Seed data ───────────────────────── */

const MD_EACCES = [
  '# EACCES 配置读取失败',
  '',
  '## 现象',
  '',
  'AgentDesk 启动时读取 `profile.json` 被拒绝，日志出现 `EACCES: profile.json permission denied`，启动流程停在配置读取阶段。',
  '',
  '## 原因',
  '',
  '启动流程在初始化前读取配置；文件不存在、无读权限或 JSON 校验失败都会中止初始化。',
  '',
  '## 适用范围',
  '',
  '- AgentDesk v1.9.x',
  '- 启动阶段的配置读取失败',
  '',
  '## 依据',
  '',
  '- AD-2311 配置读取失败导致启动失败',
  '- `profile.json` 第 12 行读取记录',
  '',
  '## 验证',
  '',
  '```bash',
  'icacls profile.json',
  '```',
].join('\n');

const MD_POOL = [
  '# 连接池排查手册',
  '',
  '## 现象',
  '',
  '连接池耗尽，接口超时或 502。',
  '',
  '## 原因',
  '',
  '长事务占用连接或连接泄漏。',
  '',
  '## 排查步骤',
  '',
  '- 先看连接占用来源',
  '- 再看长事务',
  '- **不要先重启**',
  '',
  '## 依据',
  '',
  '- AD-2280 连接池耗尽',
].join('\n');

const MD_PAY = [
  '# 支付回调超时排查手册',
  '',
  '## 现象',
  '',
  '支付回调接口 504，重复请求明显增多。',
  '',
  '## 排查顺序',
  '',
  '1. 看下游网关耗时是否超过 30 秒',
  '2. 检查回调重试次数',
  '3. 必要时降级并通知业务',
  '',
  '## 依据',
  '',
  '- AD-2309 支付回调 504 超时',
].join('\n');

function minutesAgo(minutes: number): number {
  return Date.now() - minutes * 60_000;
}

function seedCases(): WorkbenchCase[] {
  return [
    {
      id: 'AD-2418',
      title: '订单库连接池打满 502',
      status: 'running',
      source: 'Agent 对话',
      device: 'A17',
      symptom: '订单库从 10:38 开始连接池打满，接口大面积 502；重启 pod 后仍复现。',
      hypothesis: '连接池耗尽（长事务占用），配置读取失败可能与重启有关。',
      confidence: 0.82,
      timeline: [
        { time: '10:42', text: 'Agent 对话受理：提交调试日志与解析清单' },
        { time: '10:44', text: '本地规则命中：连接池耗尽' },
      ],
      knowledge: ['EACCES 配置读取失败', '连接池排查手册'],
      createdAt: minutesAgo(38),
    },
    {
      id: 'AD-2411',
      title: 'A17 设备启动超时',
      status: 'done',
      source: '主动巡检',
      device: 'A17',
      symptom: 'A17 设备启动超过 60 秒未就绪。',
      hypothesis: '配置读取权限不足导致启动中止。',
      confidence: 0.86,
      timeline: [{ time: '09:12', text: '巡检候选确认成单；本地规则命中配置读取失败' }],
      knowledge: ['EACCES 配置读取失败'],
      createdAt: minutesAgo(120),
    },
    {
      id: 'AD-2311',
      title: '配置读取失败导致启动失败',
      status: 'done',
      source: 'Agent 对话',
      device: 'A17',
      symptom: '启动时读取 profile.json 被拒绝，进程退出。',
      hypothesis: 'profile.json 无读权限。',
      confidence: 0.95,
      timeline: [{ time: '昨天 16:20', text: '受理并确认根因：权限不足' }],
      knowledge: ['EACCES 配置读取失败'],
      createdAt: minutesAgo(1_440),
    },
    {
      id: 'AD-2309',
      title: '支付回调 504 超时',
      status: 'done',
      source: 'Agent 对话',
      device: '支付网关',
      symptom: '支付回调接口等待下游网关超过 30 秒，返回 504。',
      hypothesis: '下游网关响应慢。',
      confidence: 0.88,
      timeline: [{ time: '昨天 14:05', text: '受理；完成：下游网关超时' }],
      knowledge: ['支付回调超时排查手册'],
      createdAt: minutesAgo(1_500),
    },
  ];
}

function seedConversations(): AgentConversation[] {
  return [
    {
      id: 'c1',
      title: '订单库连接池打满 502',
      updatedAt: minutesAgo(2),
      messages: [
        {
          id: 'c1-u1',
          role: 'user',
          at: minutesAgo(8),
          text: '订单库连接池打满 502，接口大面积超时，帮我看看。',
          files: [
            { name: 'debug.log', size: '2.1 MB', type: '日志' },
            { name: 'index.agentdesk.json', size: '1.2 KB', type: '解析清单' },
          ],
        },
        {
          id: 'c1-a1',
          role: 'agent',
          kind: 'diagnosis',
          at: minutesAgo(7),
          title: '诊断结论：连接池耗尽，可能叠加配置读取失败',
          summary:
            'DEBUG 日志命中 HikariPool 连接超时 30s；连接池上限 200；文件系统日志出现 EACCES: profile.json permission denied。',
          steps: [
            '已接收 2 个文件：debug.log（日志）、index.agentdesk.json（解析清单）',
            '按七类来源解析：DEBUG / 文件系统 / 配置',
            '本地规则命中：连接池耗尽（2 处）',
            '知识检索命中：EACCES 配置读取失败',
            '代码仓库查询：order-api Hikari 超时 30s',
            '机制问询：配置读取失败会中止启动',
          ],
          findings: [
            '连接池耗尽（置信度 0.82）',
            '配置读取失败可能是重启后未恢复的原因（证据不足）',
          ],
          citations: [
            {
              cat: 'code',
              repo: 'order-api',
              title: 'HikariPool 超时日志',
              path: 'services/order-api/src/db/pool.rs:214',
              snippet: 'Connection is not available, request timed out after 30000ms',
            },
            {
              cat: 'knowledge',
              title: 'EACCES 配置读取失败',
              path: 'knowledge/EACCES-config-read.md',
              snippet: '启动时读取 profile.json 被拒绝，启动流程中止。',
            },
            {
              cat: 'case',
              title: 'AD-2280 · 连接池耗尽',
              path: '问题单 · 已审核',
              snippet: '连接数上限 200，长事务占用连接。',
            },
            {
              cat: 'mechanism',
              title: '配置读取失败为什么阻塞启动',
              path: 'docs/profile-spec.md · 第 12 页',
              snippet: '启动时读取 profile.json；失败即中止初始化并记录错误码。',
            },
          ],
          confidence: 0.82,
          caseId: 'AD-2418',
          capabilities: ['证据解析', '本地规则', '知识检索', '代码仓库', '机制问询', '历史问题'],
        },
      ],
    },
    {
      id: 'c2',
      title: 'A17 启动超时',
      updatedAt: minutesAgo(65),
      messages: [
        {
          id: 'c2-u1',
          role: 'user',
          at: minutesAgo(72),
          text: 'A17 启动超时，已经重启过了，帮忙定位一下。',
          files: [{ name: 'filesystem.log', size: '88 KB', type: '日志' }],
        },
        {
          id: 'c2-a1',
          role: 'agent',
          kind: 'diagnosis',
          at: minutesAgo(70),
          title: '诊断结论：配置读取失败导致启动中止',
          summary:
            '文件系统日志出现 EACCES: profile.json permission denied；启动流程在配置读取阶段失败，未进入初始化。',
          steps: [
            '已接收 1 个文件：filesystem.log（日志）',
            '本地规则命中：配置读取失败',
            '知识检索命中：EACCES 配置读取失败',
            '代码仓库查询：engine/config.rs:152',
          ],
          findings: ['配置读取失败（置信度 0.86）', '需确认 profile.json 权限；旧版本需检查缓存回退'],
          citations: [
            {
              cat: 'code',
              repo: 'agentdesk-engine',
              title: 'engine/config.rs',
              path: 'src-tauri/src/engine/config.rs:152',
              snippet: 'parse_profile() 返回 Err 后，调用方直接退出初始化流程。',
            },
            {
              cat: 'knowledge',
              title: 'EACCES 配置读取失败',
              path: 'knowledge/EACCES-config-read.md',
              snippet: '启动时读取 profile.json 被拒绝，启动流程中止。',
            },
          ],
          confidence: 0.86,
          caseId: 'AD-2411',
          capabilities: ['证据解析', '本地规则', '知识检索', '代码仓库'],
        },
      ],
    },
    {
      id: 'c3',
      title: '七类日志如何解析',
      updatedAt: minutesAgo(1_200),
      messages: [
        {
          id: 'c3-u1',
          role: 'user',
          at: minutesAgo(1_210),
          text: '七类日志在程序里是如何解析的？',
          files: [],
        },
        {
          id: 'c3-a1',
          role: 'agent',
          kind: 'answer',
          at: minutesAgo(1_210),
          title: '七类日志由 manifest 描述，解析器只发布完成后的清单。',
          summary:
            '现场解析器先完成解包与解码，按七类来源发布 index.agentdesk.json；AgentDesk 从完成的清单开始诊断。',
          body: [
            '清单描述 packageId、parserVersion、status、files 与 errors。',
            'AgentDesk 读取清单并校验相对路径、文件数量和大小上限；部分解析（partial）仍可诊断。',
          ],
          query: '七类日志如何解析',
          citations: [
            {
              cat: 'code',
              repo: 'agentdesk-engine',
              title: 'bundle.rs',
              path: 'src-tauri/src/engine/bundle.rs:40',
              snippet: '读取清单并校验相对路径、文件数量与大小上限。',
            },
            {
              cat: 'knowledge',
              title: '七类日志与清单规范',
              path: 'docs/parser-spec.md',
              snippet: 'manifest 描述 packageId、parserVersion、status、files 与 errors。',
            },
          ],
          capabilities: ['查询与问询', '代码仓库', '知识检索', '机制问询'],
        },
      ],
    },
  ];
}

function normalizeRoutine(r: Routine): Routine {
  const intervalSecs = r.intervalSecs && r.intervalSecs > 0 ? r.intervalSecs : 3600;
  return { ...r, intervalSecs, nextRunAt: r.nextRunAt ?? Date.now() + intervalSecs * 1000 };
}

function seedRoutines(): Routine[] {
  return [
    {
      id: 'R1',
      name: '启动超时巡检',
      schedule: '每小时 · 09:00–23:00',
      scope: '设备 A17 / 启动日志',
      detector: '技能：启动超时',
      enabled: true,
      last: '10:00',
      hits: 12,
    },
    {
      id: 'R2',
      name: '连接池水位巡检',
      schedule: '每 30 分钟',
      scope: '订单库 / debug.log',
      detector: '规则：连接池耗尽',
      enabled: true,
      last: '10:30',
      hits: 8,
    },
    {
      id: 'R3',
      name: '磁盘使用率巡检',
      schedule: '每天 09:00',
      scope: '全部设备',
      detector: '阈值：磁盘 > 90%',
      enabled: false,
      last: '昨天 09:00',
      hits: 2,
    },
  ];
}

function seedCandidates(): InspectionCandidate[] {
  return [
    {
      id: 'c1',
      title: 'A17 启动超时',
      device: 'A17',
      routineId: 'R1',
      hits: 2,
      status: 'pending',
      last: '10:00',
      silenced: false,
      evidence: ['debug.log 214 行 · 启动中止', 'filesystem.log 88 行 · EACCES', '缺少 config.json 读取记录'],
    },
    {
      id: 'c2',
      title: '订单库连接池水位高',
      device: '订单库',
      routineId: 'R2',
      hits: 1,
      status: 'pending',
      last: '10:30',
      silenced: false,
      evidence: ['debug.log 命中 2 处', 'pool active=184 max=200'],
    },
    {
      id: 'c3',
      title: 'B12 重启循环',
      device: 'B12',
      routineId: 'R1',
      hits: 3,
      status: 'pending',
      last: '10:00',
      silenced: false,
      evidence: ['重启日志 3 次', '缺少内核日志'],
    },
    {
      id: 'c4',
      title: '磁盘使用率 92%',
      device: 'A17',
      routineId: 'R3',
      hits: 1,
      status: 'dismissed',
      last: '昨天 09:00',
      silenced: false,
      evidence: ['df -h 92%'],
    },
  ];
}

function seedKnowledgeDocs(): KnowledgeDoc[] {
  const now = Date.now();
  return [
    {
      id: 'kd-eacces',
      fileName: 'EACCES-config-read.md',
      title: 'EACCES 配置读取失败',
      content: MD_EACCES,
      source: '示例文档',
      importedAt: now - 3_600_000,
      sizeBytes: new Blob([MD_EACCES]).size,
    },
    {
      id: 'kd-pool',
      fileName: 'connection-pool.md',
      title: '连接池排查手册',
      content: MD_POOL,
      source: '示例文档',
      importedAt: now - 7_200_000,
      sizeBytes: new Blob([MD_POOL]).size,
    },
    {
      id: 'kd-pay',
      fileName: 'pay-callback-timeout.md',
      title: '支付回调超时排查手册',
      content: MD_PAY,
      source: '示例文档',
      importedAt: now - 86_400_000,
      sizeBytes: new Blob([MD_PAY]).size,
    },
  ];
}

/* ───────────────────────── Helpers / reply builder ───────────────────────── */

function fileType(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.agentdesk.json')) return '解析清单';
  if (lower.endsWith('.log') || lower.endsWith('.txt')) return '日志';
  if (lower.endsWith('.jsonl')) return '结构化日志';
  if (lower.endsWith('.zip')) return '解析包';
  if (/\.(png|jpg|jpeg|webp)$/.test(lower)) return '截图';
  if (lower.endsWith('.json')) return '配置';
  return '文件';
}

export function attachmentType(name: string): string {
  return fileType(name);
}

function filterCaps(citations: AgentCitation[], caps: AgentCaps): AgentCitation[] {
  return citations.filter((c) => {
    if (c.cat === 'code') return caps.code;
    if (c.cat === 'knowledge') return caps.knowledge;
    if (c.cat === 'mechanism') return caps.mechanism;
    return caps.history;
  });
}

const CITATION_LABELS: Record<AgentCitationCat, string> = {
  code: '代码仓库',
  knowledge: '知识检索',
  mechanism: '机制问询',
  case: '历史问题',
};

function citedCaps(citations: AgentCitation[]): string[] {
  const used = new Set(citations.map((c) => CITATION_LABELS[c.cat]));
  return Array.from(used);
}

interface ReplyResult {
  message: AgentAnswerMessage;
  newCase?: WorkbenchCase;
}

function buildAgentReply(
  text: string,
  files: AgentFile[],
  caps: AgentCaps,
  nextCaseId: () => string,
): ReplyResult {
  const now = Date.now();
  const questionLike =
    files.length === 0 &&
    (/为什么|是什么|有哪些|原理|机制|区别|什么时候|何时/.test(text) ||
      (/如何|怎么/.test(text) && /解析|工作|实现|原理|处理/.test(text)));
  const diag =
    !questionLike &&
    (/诊断|故障|报错|日志|连接池|502|启动|超时|EACCES|排查|帮我看|看下/.test(text) ||
      files.length > 0);

  if (diag) {
    const lower = `${text} ${files.map((f) => f.name).join(' ')}`.toLowerCase();
    let title = '';
    let summary = '';
    let findings: string[] = [];
    let confidence = 0.4;
    let caseTitle = '';
    let citations: AgentCitation[] = [];
    let status: WorkbenchCase['status'] = 'running';
    if (/启动|eacces|配置|a17/.test(lower)) {
      title = '诊断结论：配置读取失败导致启动中止';
      summary =
        '文件系统日志出现 EACCES: profile.json permission denied；启动流程在配置读取阶段失败，未进入初始化。';
      findings = ['配置读取失败（置信度 0.86）', '需确认 profile.json 权限；旧版本需检查缓存回退（v1.9.3 已移除）'];
      confidence = 0.86;
      caseTitle = '配置读取失败导致启动中止';
      citations = [
        {
          cat: 'code',
          repo: 'agentdesk-engine',
          title: 'engine/config.rs',
          path: 'src-tauri/src/engine/config.rs:152',
          snippet: 'parse_profile() 返回 Err 后，调用方直接退出初始化流程。',
        },
        {
          cat: 'knowledge',
          title: 'EACCES 配置读取失败',
          path: 'knowledge/EACCES-config-read.md',
          snippet: '启动时读取 profile.json 被拒绝，启动流程中止。',
        },
        {
          cat: 'case',
          title: 'AD-2311 · 配置读取失败导致启动失败',
          path: '问题单 · 已审核',
          snippet: 'A17 上 profile.json 权限不足。',
        },
        {
          cat: 'mechanism',
          title: '配置加载流程 · v1.9.3',
          path: 'docs/profile-spec.md · 第 12 页',
          snippet: '启动时读取 profile.json；失败即中止初始化并记录错误码。',
        },
      ];
    } else if (/连接池|502|pool|打满/.test(lower)) {
      title = '诊断结论：连接池耗尽，可能叠加配置读取失败';
      summary =
        'DEBUG 日志命中 HikariPool 连接超时 30s；连接池上限 200；文件系统日志出现 EACCES: profile.json permission denied。';
      findings = ['连接池耗尽（置信度 0.82）', '配置读取失败可能是重启后未恢复的原因（证据不足）'];
      confidence = 0.82;
      caseTitle = '订单库连接池打满 502';
      citations = [
        {
          cat: 'code',
          repo: 'order-api',
          title: 'HikariPool 超时日志',
          path: 'services/order-api/src/db/pool.rs:214',
          snippet: 'Connection is not available, request timed out after 30000ms',
        },
        {
          cat: 'knowledge',
          title: 'EACCES 配置读取失败',
          path: 'knowledge/EACCES-config-read.md',
          snippet: '启动时读取 profile.json 被拒绝，启动流程中止。',
        },
        {
          cat: 'case',
          title: 'AD-2280 · 连接池耗尽',
          path: '问题单 · 已审核',
          snippet: '连接数上限 200，长事务占用连接。',
        },
        {
          cat: 'mechanism',
          title: '配置读取失败为什么阻塞启动',
          path: 'docs/profile-spec.md · 第 12 页',
          snippet: '启动时读取 profile.json；失败即中止初始化并记录错误码。',
        },
      ];
    } else if (/支付|504|回调/.test(lower)) {
      title = '诊断结论：支付回调等待下游网关超时';
      summary = '回调等待下游网关超过 30 秒返回 504；请确认网关耗时与重试策略。';
      findings = ['下游网关响应慢（置信度 0.80）'];
      confidence = 0.8;
      caseTitle = '支付回调 504 超时';
      citations = [
        {
          cat: 'code',
          repo: 'order-api',
          title: 'gateway client timeout',
          path: 'services/order-api/src/clients/gateway.rs:88',
          snippet: 'request timeout after 30000ms',
        },
        {
          cat: 'knowledge',
          title: '支付回调超时排查手册',
          path: 'knowledge/pay-callback-timeout.md',
          snippet: '先确认下游网关耗时与重试策略，再决定是否降级。',
        },
        {
          cat: 'case',
          title: 'AD-2309 · 支付回调 504 超时',
          path: '问题单 · 已审核',
          snippet: '回调接口等待下游网关超过 30 秒。',
        },
      ];
    } else {
      title = '诊断结论：已接收材料，仍需补充信息';
      summary = '已解析附件但未命中明确规则；请补充设备、故障发生时间与请求号。';
      findings = ['缺少关键日志或现象描述'];
      confidence = 0.35;
      caseTitle = '待补证：Agent 对话提交';
      status = 'waiting';
    }
    const steps: string[] = [];
    if (files.length) {
      steps.push(`已接收 ${files.length} 个文件：${files.map((f) => `${f.name}（${f.type}）`).join('、')}`);
    } else {
      steps.push('纯文本输入，无附件（可作为待补证登记）');
    }
    steps.push(files.length ? '按七类来源解析：识别文件类型与来源' : '等待补充日志/清单');
    if (caps.rules && status === 'running') {
      steps.push(
        '本地规则命中：' +
          (/启动|eacces|配置|a17/.test(lower) ? '配置读取失败' : /支付|504|回调/.test(lower) ? '支付回调超时' : '连接池耗尽'),
      );
    }
    const filteredCitations = filterCaps(citations, caps);
    if (caps.knowledge && filteredCitations.some((c) => c.cat === 'knowledge')) {
      steps.push('知识检索命中：' + filteredCitations.filter((c) => c.cat === 'knowledge').map((c) => c.title).join('、'));
    }
    if (caps.code && filteredCitations.some((c) => c.cat === 'code')) {
      steps.push('代码仓库查询：' + filteredCitations.find((c) => c.cat === 'code')!.path);
    }
    if (caps.mechanism && filteredCitations.some((c) => c.cat === 'mechanism')) {
      steps.push('机制问询：' + filteredCitations.find((c) => c.cat === 'mechanism')!.title);
    }
    if (caps.history && filteredCitations.some((c) => c.cat === 'case')) {
      steps.push('历史问题比对：' + filteredCitations.filter((c) => c.cat === 'case').map((c) => c.title).join('、'));
    }
    steps.push('汇总证据并生成诊断建议（只读）');
    const caseId = nextCaseId();
    const newCase: WorkbenchCase = {
      id: caseId,
      title: caseTitle,
      status,
      source: 'Agent 对话',
      device: 'A17',
      symptom: text || `附件：${files.map((f) => f.name).join('、')}`,
      hypothesis: title,
      confidence,
      timeline: [{ time: '刚刚', text: 'Agent 对话诊断' }],
      knowledge: [],
      createdAt: now,
    };
    return {
      message: {
        id: `agent-${now}-${Math.random().toString(36).slice(2, 6)}`,
        role: 'agent',
        kind: 'diagnosis',
        at: now,
        title,
        summary,
        steps,
        findings,
        citations: filteredCitations,
        confidence,
        caseId,
        capabilities: ['证据解析', '本地规则', ...citedCaps(filteredCitations)].filter((x) => x !== '本地规则' || caps.rules),
      },
      newCase,
    };
  }

  const lower = text.toLowerCase();
  let title = '';
  let summary = '';
  let body: string[] = [];
  let citations: AgentCitation[] = [];
  if (/七类|解析|清单|parser|manifest/.test(lower)) {
    title = '七类日志由 manifest 描述，解析器只发布完成后的清单。';
    summary = '现场解析器先完成解包与解码，再按七类来源发布 index.agentdesk.json；AgentDesk 从完成的清单开始诊断。';
    body = [
      '清单描述 packageId、parserVersion、status、files 与 errors。',
      'AgentDesk 读取清单并校验相对路径、文件数量与大小上限；部分解析（partial）仍可诊断。',
    ];
    citations = [
      {
        cat: 'code',
        repo: 'agentdesk-engine',
        title: 'bundle.rs',
        path: 'src-tauri/src/engine/bundle.rs:40',
        snippet: '读取清单并校验相对路径、文件数量与大小上限。',
      },
      {
        cat: 'knowledge',
        title: '七类日志与清单规范',
        path: 'docs/parser-spec.md',
        snippet: 'manifest 描述 packageId、parserVersion、status、files 与 errors。',
      },
    ];
  } else if (/调度|scheduler|慢|模型|触发/.test(lower)) {
    title = '本地规则先出结果；慢 Agent 只在需要复核时调用。';
    summary = '聊天或手工输入先经本地规则与证据解析；慢模型按预算、置信度与证据冲突决定是否复核。';
    body = ['调度完整策略仍在实验台验证；当前交付以本地规则 + 手动复核为主。'];
    citations = [
      {
        cat: 'mechanism',
        title: '智能调度器设计',
        path: 'docs/integration/diagnosis-scheduler.md',
        snippet: '按优先级、证据完整度与预算决定何时调用慢模型。',
      },
      {
        cat: 'code',
        repo: 'agentdesk-engine',
        title: 'scheduler 模块',
        path: 'src-tauri/src/engine/scheduler.rs',
        snippet: '本地规则命中后标记可复核；超预算时回退本地结果。',
      },
    ];
  } else if (/配置|启动|为什么|阻塞/.test(lower)) {
    title = '启动流程在读取配置时就失败，因此没有进入后续初始化。';
    summary = 'AgentDesk 启动时先读取 profile.json；读取失败会直接中止初始化，并把错误写入启动日志。';
    body = [
      '触发条件：配置文件不存在、无读权限（EACCES）或 JSON 校验失败。',
      '版本差异：v1.8.2 存在缓存回退，v1.9.3 已移除。',
    ];
    citations = [
      {
        cat: 'code',
        repo: 'agentdesk-engine',
        title: 'engine/config.rs',
        path: 'src-tauri/src/engine/config.rs:152',
        snippet: 'parse_profile() 返回 Err 后直接退出初始化流程。',
      },
      {
        cat: 'knowledge',
        title: 'EACCES 配置读取失败',
        path: 'knowledge/EACCES-config-read.md',
        snippet: '启动时读取 profile.json 被拒绝，启动流程中止。',
      },
    ];
  } else {
    title = '需要更多上下文，或者可以直接发起诊断';
    summary = '这个问题暂时没有匹配到代码仓/知识/机制依据。你可以补充问题范围，或把现象发给 Agent 做只读诊断。';
    body = ['不会创建问题单。'];
  }
  const filteredCitations = filterCaps(citations, caps);
  const capsUsed = ['查询与问询', ...citedCaps(filteredCitations)].filter((v, i, arr) => arr.indexOf(v) === i);
  return {
    message: {
      id: `agent-${now}-${Math.random().toString(36).slice(2, 6)}`,
      role: 'agent',
      kind: 'answer',
      at: now,
      title,
      summary,
      body,
      query: text,
      citations: filteredCitations,
      capabilities: capsUsed,
    },
  };
}

/* ───────────────────────── Store ───────────────────────── */

interface WorkbenchContextValue {
  agent: {
    conversations: AgentConversation[];
    activeId: string;
    caps: AgentCaps;
  };
  cases: WorkbenchCase[];
  routines: Routine[];
  candidates: InspectionCandidate[];
  knowledgeDocs: KnowledgeDoc[];
  persistence: 'loading' | 'saved' | 'offline';
  savedAt: number | null;
  newConversation: () => void;
  selectConversation: (id: string) => void;
  toggleCap: (key: CapKey) => void;
  sendAgentMessage: (text: string, files: AgentFile[]) => {
    userMessageId: string;
    agentMessageId: string;
    caseId?: string;
    isDiagnosis: boolean;
  };
  attachRealJob: (messageId: string, jobId: string) => void;
  applyRealJobResult: (messageId: string, result: { state: string; verdict?: string | null; severity?: string | null }) => void;
  createWorkbenchCase: (input: Partial<WorkbenchCase> & { title: string; symptom: string }) => string;
  toggleRoutine: (id: string) => void;
  trialRun: (routineId: string) => string;
  attachCandidateRealJob: (candidateId: string, jobId: string) => void;
  addRoutine: (input: { name: string; schedule: string; scope: string; detector: string }) => void;
  confirmCandidate: (id: string) => void;
  dismissCandidate: (id: string) => void;
  reopenCandidate: (id: string) => void;
  toggleSilence: (id: string) => void;
  addKnowledgeDocs: (docs: { fileName: string; content: string }[]) => Promise<KnowledgeDoc[]>;
  removeKnowledgeDoc: (id: string) => Promise<void>;
}

const WorkbenchContext = createContext<WorkbenchContextValue | null>(null);

interface PersistedWorkbenchState {
  agent: { conversations: AgentConversation[]; activeId: string; caps: Partial<AgentCaps> };
  cases: WorkbenchCase[];
  routines: Routine[];
  candidates: InspectionCandidate[];
  knowledgeDocs: KnowledgeDoc[];
}

function readPersistedState(raw: unknown): PersistedWorkbenchState | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const agent = obj.agent as Record<string, unknown> | undefined;
  if (!agent || typeof agent !== 'object' || !Array.isArray(agent.conversations)) return null;
  if (typeof agent.activeId !== 'string') return null;
  for (const key of ['cases', 'routines', 'candidates', 'knowledgeDocs']) {
    if (!Array.isArray(obj[key])) return null;
  }
  return raw as PersistedWorkbenchState;
}

export function WorkbenchProvider({ children }: { children: ReactNode }) {
  const [agent, setAgent] = useState(() => ({
    conversations: seedConversations(),
    activeId: 'c1',
    caps: { ...DEFAULT_CAPS },
  }));
  const [cases, setCases] = useState<WorkbenchCase[]>(seedCases);
  const [routines, setRoutines] = useState<Routine[]>(() => seedRoutines().map(normalizeRoutine));
  const [candidates, setCandidates] = useState<InspectionCandidate[]>(seedCandidates);
  const [knowledgeDocs, setKnowledgeDocs] = useState<KnowledgeDoc[]>(seedKnowledgeDocs);
  const [persistence, setPersistence] = useState<'loading' | 'saved' | 'offline'>('loading');
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [hydrated, setHydrated] = useState(false);

  const seq = useRef({ conv: 4, caseNo: 2419, routine: 4, candidate: 5, doc: 1 });

  // Load workspace state + file-backed knowledge copies once. Missing state falls
  // back to seeds; on a fresh workspace the sample docs are imported as real files.
  useEffect(() => {
    let cancelled = false;
    void Promise.all([fetchWorkbenchState(), fetchWorkbenchKnowledge(), fetchWorkbenchCases()])
      .then(async ([res, kb, caseRes]) => {
        if (cancelled) return;
        const saved = readPersistedState(res.state);
        if (saved) {
          const conversations = saved.agent.conversations.length
            ? saved.agent.conversations
            : seedConversations();
          const activeId = conversations.some((c) => c.id === saved.agent.activeId)
            ? saved.agent.activeId
            : conversations[0].id;
          setAgent({
            conversations,
            activeId,
            caps: { ...DEFAULT_CAPS, ...(saved.agent.caps ?? {}) },
          });
          setRoutines(saved.routines.map(normalizeRoutine));
          setCandidates(saved.candidates);
        }
        let docs = kb.docs as KnowledgeDoc[];
        if (docs.length === 0) {
          // Migrate legacy state-document copies, or seed the three sample docs
          // into real workspace files on a brand-new workspace.
          const sourceDocs: KnowledgeDoc[] = saved ? saved.knowledgeDocs : seedKnowledgeDocs();
          // Import oldest → newest so the API's importedAt-desc order keeps
          // the first sample document (EACCES) selected on a fresh workspace.
          const toImport = [...sourceDocs].reverse();
          const imported: KnowledgeDoc[] = [];
          for (const d of toImport) {
            try {
              const result = await importWorkbenchKnowledge({
                fileName: d.fileName,
                content: d.content,
                source: d.source,
              });
              imported.push(result.doc as KnowledgeDoc);
            } catch (err) {
              console.warn('[workbench] 初始化知识副本失败', err);
            }
          }
          if (cancelled) return;
          docs = imported.length ? imported : sourceDocs;
        }
        setKnowledgeDocs(docs);
        let casesToUse = (caseRes.cases as WorkbenchCase[]).filter((c) => c && typeof c.id === 'string');
        if (casesToUse.length === 0) {
          // Migrate legacy state cases into the backend problem registry, or
          // seed it on a brand-new workspace.
          const sourceCases: WorkbenchCase[] = saved ? saved.cases : seedCases();
          const migrated: WorkbenchCase[] = [];
          for (const c of sourceCases) {
            try {
              const result = await upsertWorkbenchCase(c);
              migrated.push(result.case as WorkbenchCase);
            } catch (err) {
              console.warn('[workbench] 迁移问题单到注册表失败', err);
              migrated.push(c);
            }
          }
          if (cancelled) return;
          casesToUse = migrated;
        }
        setCases(casesToUse);
        setHydrated(true);
        setPersistence('saved');
        setSavedAt(Date.now());
      })
      .catch((err) => {
        if (cancelled) return;
        console.warn('[workbench] 加载本地工作区状态失败，使用会话种子数据', err);
        setHydrated(true);
        setPersistence('offline');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Debounced save of workbench state (knowledge copies live as workspace files).
  useEffect(() => {
    if (!hydrated) return;
    const timer = window.setTimeout(() => {
      void saveWorkbenchState({ agent, cases: [], routines, candidates, knowledgeDocs: [] })
        .then((res) => {
          setPersistence('saved');
          setSavedAt(res.savedAt);
        })
        .catch((err) => {
          console.warn('[workbench] 保存本地工作区状态失败（本轮状态仅保留在内存）', err);
          setPersistence('offline');
        });
    }, 220);
    return () => window.clearTimeout(timer);
  }, [hydrated, agent, routines, candidates]);

  // Cases are a canonical backend registry; upsert changed cases (and the
  // upsert is idempotent on the same id). Unique realJobId conflicts are
  // rejected by the Rust API and only logged here, never silently merged.
  useEffect(() => {
    if (!hydrated) return;
    const timer = window.setTimeout(() => {
      for (const c of cases) {
        void upsertWorkbenchCase(c).catch((err) => {
          console.warn('[workbench] 保存问题单注册表失败', err);
        });
      }
    }, 180);
    return () => window.clearTimeout(timer);
  }, [hydrated, cases]);

  // App-process real inspection scheduler. Enabled routines whose nextRunAt is
  // due submit a real manual diagnosis to the engine and create a pending
  // candidate linked to that real JOB. Plans/candidates persist in workbench
  // state; this runs while the desktop app is open (not an OS background service).
  useEffect(() => {
    if (!hydrated) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      const due = routines.find(
        (r) => r.enabled && (r.intervalSecs ?? 0) > 0 && (r.nextRunAt ?? Number.MAX_SAFE_INTEGER) <= now,
      );
      if (!due) return;
      const intervalSecs = due.intervalSecs ?? 3600;
      setRoutines((prev) =>
        prev.map((r) =>
          r.id === due.id
            ? { ...r, nextRunAt: now + intervalSecs * 1000, last: '刚刚', hits: r.hits + 1 }
            : r,
        ),
      );
      const candidateId = `auto-${now}-${due.id}`;
      setCandidates((prev) => [
        {
          id: candidateId,
          title: `巡检自动：${due.name}`,
          device: '自动巡检',
          routineId: due.id,
          hits: 1,
          status: 'pending',
          last: '刚刚',
          silenced: false,
          evidence: [`计划：${due.schedule}`, `范围：${due.scope}`, `检测器：${due.detector}`],
        },
        ...prev,
      ]);
      void submitManualDiagnosis(
        `主动巡检定时执行：${due.name}。范围：${due.scope}；检测器：${due.detector}。请核查设备启动超时与配置读取日志。`,
      )
        .then((res) => {
          setCandidates((prev) =>
            prev.map((c) => (c.id === candidateId ? { ...c, realJobId: res.id } : c)),
          );
        })
        .catch((err) => {
          console.warn('[workbench] 自动巡检真实任务提交失败', err);
        });
    }, 3000);
    return () => window.clearInterval(timer);
  }, [hydrated, routines]);

  const nextCaseId = (): string => `AD-${seq.current.caseNo++}`;

  const newConversation = () => {
    const id = `conv-${seq.current.conv++}`;
    setAgent((prev) => ({
      ...prev,
      activeId: id,
      conversations: [
        { id, title: '新对话', updatedAt: Date.now(), messages: [] },
        ...prev.conversations,
      ],
    }));
  };

  const selectConversation = (id: string) => {
    setAgent((prev) => ({ ...prev, activeId: id }));
  };

  const toggleCap = (key: CapKey) => {
    setAgent((prev) => ({ ...prev, caps: { ...prev.caps, [key]: !prev.caps[key] } }));
  };

  const attachRealJob = (messageId: string, jobId: string) => {
    const localMessage = agent.conversations
      .flatMap((c) => c.messages)
      .find((m) => m.id === messageId);
    const localCaseId = localMessage && localMessage.role === 'agent' ? localMessage.caseId : undefined;
    setAgent((prev) => ({
      ...prev,
      conversations: prev.conversations.map((c) => ({
        ...c,
        messages: c.messages.map((m) =>
          m.id === messageId && m.role === 'agent' && m.kind === 'diagnosis'
            ? { ...m, realJobId: jobId }
            : m,
        ),
      })),
    }));
    if (localCaseId) {
      setCases((prev) => prev.map((c) => (c.id === localCaseId ? { ...c, realJobId: jobId } : c)));
    }
  };

  const applyRealJobResult = (
    messageId: string,
    result: { state: string; verdict?: string | null; severity?: string | null },
  ) => {
    const localMessage = agent.conversations
      .flatMap((c) => c.messages)
      .find((m) => m.id === messageId);
    const localCaseId = localMessage && localMessage.role === 'agent' ? localMessage.caseId : undefined;
    setAgent((prev) => {
      let changed = false;
      const conversations = prev.conversations.map((c) => ({
        ...c,
        messages: c.messages.map((m) => {
          if (m.id !== messageId || m.role !== 'agent' || m.kind !== 'diagnosis') return m;
          const verdict = result.verdict ?? undefined;
          const severity = result.severity ?? undefined;
          if (m.realState === result.state && m.realVerdict === verdict && m.realSeverity === severity) {
            return m;
          }
          changed = true;
          return { ...m, realState: result.state, realVerdict: verdict, realSeverity: severity };
        }),
      }));
      return changed ? { ...prev, conversations } : prev;
    });
    if (localCaseId && ['done', 'failed', 'blocked', 'canceled'].includes(result.state)) {
      setCases((prev) =>
        prev.map((c) => {
          if (c.id !== localCaseId) return c;
          const status =
            result.state === 'done'
              ? 'done'
              : result.state === 'canceled'
                ? 'blocked'
                : result.state === 'failed' || result.state === 'blocked'
                  ? 'blocked'
                  : c.status;
          return {
            ...c,
            status,
            hypothesis: result.verdict || c.hypothesis,
            confidence: result.verdict ? 0.9 : c.confidence,
          };
        }),
      );
    }
  };

  const sendAgentMessage = (text: string, files: AgentFile[]) => {
    const trimmed = text.trim();
    if (!trimmed && files.length === 0) {
      return { userMessageId: '', agentMessageId: '', isDiagnosis: false };
    }
    const now = Date.now();
    const activeId = agent.activeId;
    const caps = agent.caps;
    const userMsg: AgentUserMessage = {
      id: `user-${now}-${Math.random().toString(36).slice(2, 6)}`,
      role: 'user',
      text: trimmed,
      files,
      at: now,
    };
    const reply = buildAgentReply(trimmed, files, caps, nextCaseId);
    if (reply.newCase) {
      const newCase = reply.newCase;
      setCases((prev) => [newCase, ...prev]);
    }
    setAgent((prev) => ({
      ...prev,
      conversations: prev.conversations.map((c) => {
        if (c.id !== activeId) return c;
        const firstUser = c.messages.every((m) => m.role !== 'user');
        const title = firstUser ? (trimmed || files[0]?.name || '新对话').slice(0, 22) : c.title;
        return { ...c, title, updatedAt: now, messages: [...c.messages, userMsg, reply.message] };
      }),
    }));
    return {
      userMessageId: userMsg.id,
      agentMessageId: reply.message.id,
      caseId: reply.message.kind === 'diagnosis' ? reply.message.caseId : undefined,
      isDiagnosis: reply.message.kind === 'diagnosis',
    };
  };

  const createWorkbenchCase = (
    input: Partial<WorkbenchCase> & { title: string; symptom: string },
  ): string => {
    const id = input.id ?? nextCaseId();
    const newCase: WorkbenchCase = {
      id,
      title: input.title,
      realJobId: input.realJobId,
      status: input.status ?? 'running',
      source: input.source ?? '手工',
      device: input.device ?? '—',
      symptom: input.symptom,
      hypothesis: input.hypothesis ?? '待分析',
      confidence: input.confidence ?? null,
      timeline: input.timeline ?? [{ time: '刚刚', text: '创建问题单' }],
      knowledge: input.knowledge ?? [],
      createdAt: input.createdAt ?? Date.now(),
    };
    setCases((prev) => [newCase, ...prev]);
    return id;
  };

  const toggleRoutine = (id: string) =>
    setRoutines((prev) => prev.map((r) => (r.id === id ? { ...r, enabled: !r.enabled } : r)));

  const trialRun = (routineId: string) => {
    const id = `pc-${seq.current.candidate++}`;
    const candidate: InspectionCandidate = {
      id,
      title: '试跑：A04 启动超时',
      device: 'A04',
      routineId,
      hits: 1,
      status: 'pending',
      last: '刚刚',
      silenced: false,
      evidence: ['debug.log 命中 1 处', '缺少配置读取日志'],
    };
    setCandidates((prev) => [candidate, ...prev]);
    return id;
  };

  const attachCandidateRealJob = (candidateId: string, jobId: string) => {
    setCandidates((prev) => prev.map((c) => (c.id === candidateId ? { ...c, realJobId: jobId } : c)));
  };

  const addRoutine = (input: { name: string; schedule: string; scope: string; detector: string }) => {
    setRoutines((prev) => [
      {
        id: `R-${seq.current.routine++}`,
        name: input.name,
        schedule: input.schedule,
        scope: input.scope,
        detector: input.detector,
        enabled: true,
        last: '—',
        hits: 0,
        intervalSecs: 3600,
        nextRunAt: Date.now() + 3600_000,
      },
      ...prev,
    ]);
  };

  const confirmCandidate = (id: string) => {
    const candidate = candidates.find((c) => c.id === id);
    if (!candidate || candidate.status !== 'pending') return;
    const caseId = createWorkbenchCase({
      title: candidate.title,
      realJobId: candidate.realJobId,
      symptom: `巡检候选：${candidate.title}（设备 ${candidate.device}）`,
      source: '主动巡检',
      device: candidate.device,
      status: 'running',
      knowledge: [],
    });
    setCandidates((prev) => prev.map((c) => (c.id === id ? { ...c, status: 'confirmed', caseId } : c)));
  };

  const dismissCandidate = (id: string) =>
    setCandidates((prev) => prev.map((c) => (c.id === id ? { ...c, status: 'dismissed' } : c)));

  const reopenCandidate = (id: string) =>
    setCandidates((prev) => prev.map((c) => (c.id === id ? { ...c, status: 'pending' } : c)));

  const toggleSilence = (id: string) =>
    setCandidates((prev) => prev.map((c) => (c.id === id ? { ...c, silenced: !c.silenced } : c)));

  const addKnowledgeDocs = async (
    input: { fileName: string; content: string }[],
  ): Promise<KnowledgeDoc[]> => {
    const added: KnowledgeDoc[] = [];
    for (const { fileName, content } of input) {
      try {
        const result = await importWorkbenchKnowledge({ fileName, content, source: '导入文件' });
        added.push(result.doc as KnowledgeDoc);
      } catch (err) {
        console.warn('[workbench] 导入知识文档失败', err);
      }
    }
    if (added.length) setKnowledgeDocs((prev) => [...added, ...prev]);
    return added;
  };

  const removeKnowledgeDoc = async (id: string) => {
    await deleteWorkbenchKnowledge(id);
    setKnowledgeDocs((prev) => prev.filter((d) => d.id !== id));
  };

  const value = useMemo<WorkbenchContextValue>(
    () => ({
      agent,
      cases,
      routines,
      candidates,
      knowledgeDocs,
      persistence,
      savedAt,
      newConversation,
      selectConversation,
      toggleCap,
      sendAgentMessage,
      attachRealJob,
      applyRealJobResult,
      createWorkbenchCase,
      toggleRoutine,
      trialRun,
      attachCandidateRealJob,
      addRoutine,
      confirmCandidate,
      dismissCandidate,
      reopenCandidate,
      toggleSilence,
      addKnowledgeDocs,
      removeKnowledgeDoc,
    }),
    [agent, cases, routines, candidates, knowledgeDocs, persistence, savedAt],
  );

  return <WorkbenchContext.Provider value={value}>{children}</WorkbenchContext.Provider>;
}

export function useWorkbench(): WorkbenchContextValue {
  const ctx = useContext(WorkbenchContext);
  if (!ctx) throw new Error('useWorkbench must be used inside WorkbenchProvider');
  return ctx;
}

export { CITATION_LABELS };
