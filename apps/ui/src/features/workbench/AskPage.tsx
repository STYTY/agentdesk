import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { fetchJobs, searchKnowledge } from '@/lib/api';
import { useToast } from '@/store/toast';
import { useWorkbench, type WorkbenchCase } from '@/store/workbench';

type Scope = 'auto' | 'code' | 'knowledge' | 'case' | 'mechanism';
type SourceCat = Exclude<Scope, 'auto'>;

interface AskSource {
  cat: SourceCat;
  repo?: string;
  title: string;
  path: string;
  snippet: string;
  cited: boolean;
}

interface AskResult {
  title: string;
  sections: { h: string; p: string }[];
  sources: AskSource[];
}

interface Preset {
  match: string[];
  result: AskResult;
}

const DEFAULT_QUERY = '订单库连接池打满 502';

const PRESETS: Preset[] = [
  {
    match: ['连接池', '502', 'pool', '打满'],
    result: {
      title: '连接池耗尽：代码中的 30s 超时、历史案例与知识文档指向同一方向。',
      sections: [
        { h: '结论', p: '订单库连接池被长事务占用；接口等待连接超过 30 秒后返回 502。配置读取失败不是直接原因，但可能影响重启后的恢复。' },
        { h: '代码位置', p: 'order-api 的 Hikari 连接超时为 30s、连接池上限 200；对应源码与配置见右侧来源。' },
        { h: '历史问题', p: 'AD-2280 同类连接池耗尽，根因是长事务；AD-2418 仍在进行中。' },
        { h: '机制', p: '本地规则先命中连接池耗尽；慢 Agent 只在需要复核时调用。' },
      ],
      sources: [
        { cat: 'code', repo: 'order-api', title: 'HikariPool 超时日志', path: 'services/order-api/src/db/pool.rs:214', snippet: 'Connection is not available, request timed out after 30000ms', cited: true },
        { cat: 'code', repo: 'order-api', title: '连接池配置', path: 'services/order-api/config/application.yaml:42', snippet: 'hikari:\n  maximumPoolSize: 200\n  connectionTimeout: 30000', cited: true },
        { cat: 'case', title: 'AD-2280 · 连接池耗尽', path: '问题单 · 已审核', snippet: '连接数上限 200，长事务占用连接；无配置读取失败。', cited: true },
        { cat: 'case', title: 'AD-2418 · 订单库连接池打满 502', path: '问题单 · 进行中', snippet: '订单库从 10:38 开始连接池打满，接口大面积 502。', cited: true },
        { cat: 'knowledge', title: '连接池排查手册', path: 'knowledge/connection-pool.md', snippet: '先查连接占用来源，再查长事务；不要先重启。', cited: true },
        { cat: 'mechanism', title: '本地规则先出结果', path: 'docs/integration/diagnosis-scheduler.md', snippet: '本地规则命中后先给可读结果，慢 Agent 只在需要时复核。', cited: false },
      ],
    },
  },
  {
    match: ['eacces', '配置读取', 'profile', '权限'],
    result: {
      title: '配置读取失败会中止启动；旧版本存在缓存回退，v1.9.3 已移除。',
      sections: [
        { h: '结论', p: 'EACCES 表示读取 profile.json 被拒绝；AgentDesk 在初始化前读取配置，失败则启动中止。' },
        { h: '代码位置', p: 'src-tauri/src/engine/config.rs:152 —— parse_profile() 返回 Err 后直接退出初始化流程。' },
        { h: '历史问题', p: 'AD-2311（A17 配置读取失败）与 AD-2411（A17 启动超时）根因一致。' },
        { h: '机制', p: 'v1.8.2 存在缓存回退，v1.9.3 移除，因此判断旧故障时需先看版本。' },
      ],
      sources: [
        { cat: 'code', repo: 'agentdesk-engine', title: 'engine/config.rs', path: 'src-tauri/src/engine/config.rs:152', snippet: 'parse_profile() 返回 Err 后，调用方直接退出初始化流程。', cited: true },
        { cat: 'knowledge', title: 'EACCES 配置读取失败', path: 'knowledge/EACCES-config-read.md', snippet: '启动时读取 profile.json 被拒绝，启动流程中止。', cited: true },
        { cat: 'case', title: 'AD-2311 · 配置读取失败导致启动失败', path: '问题单 · 已审核', snippet: 'A17 上 profile.json 权限不足，启动时读取被拒绝。', cited: true },
        { cat: 'case', title: 'AD-2411 · A17 设备启动超时', path: '问题单 · 已完成', snippet: '启动超过 60 秒未就绪，根因为配置读取权限不足。', cited: true },
        { cat: 'mechanism', title: '配置加载流程 · v1.9.3', path: 'docs/profile-spec.md · 第 12 页', snippet: '启动时读取 profile.json；失败即中止初始化并记录错误码。', cited: true },
        { cat: 'knowledge', title: '权限排查手册', path: 'knowledge/permission.md', snippet: '只覆盖文件系统权限检查，不涉及启动流程。', cited: false },
      ],
    },
  },
  {
    match: ['七类', '解析', '清单', 'parser', 'bundle'],
    result: {
      title: '七类日志由 manifest 描述；解析器只发布完成后的清单。',
      sections: [
        { h: '原理', p: '现场解析器先完成解包与解码，按七类来源发布 index.agentdesk.json。' },
        { h: '代码位置', p: 'bundle.rs 读取清单并校验相对路径、文件数量与大小上限。' },
        { h: '边界', p: '清单文件名必须以 .agentdesk.json 结尾；部分解析（partial）仍可诊断；失败产物必须写入 errors。' },
      ],
      sources: [
        { cat: 'code', repo: 'agentdesk-engine', title: 'bundle.rs', path: 'src-tauri/src/engine/bundle.rs:40', snippet: '读取清单并校验相对路径、文件数量与大小上限。', cited: true },
        { cat: 'knowledge', title: '七类日志与清单规范', path: 'docs/parser-spec.md', snippet: 'manifest 描述 packageId、parserVersion、status、files 与 errors。', cited: true },
        { cat: 'mechanism', title: '解析器与清单发布', path: 'docs/parser-spec.md', snippet: '解析器完成解包后发布清单；AgentDesk 从完成的清单开始。', cited: true },
        { cat: 'knowledge', title: '字段及时间配置', path: 'docs/profile-spec.md', snippet: '按文件名与字段匹配来源；时钟偏移按来源配置。', cited: false },
      ],
    },
  },
  {
    match: ['调度', 'scheduler', '慢', '模型', '触发'],
    result: {
      title: '本地规则先出结果；慢 Agent 只在需要复核时调用。',
      sections: [
        { h: '原理', p: '聊天或手工输入先经本地规则与证据解析；慢模型按预算、置信度与证据冲突决定是否复核。' },
        { h: '代码位置', p: 'scheduler.rs 在本地规则命中后标记可复核；超预算时回退本地结果。' },
        { h: '现状', p: '智能调度完整策略仍在实验台验证；当前交付以本地规则 + 手动复核为主。' },
      ],
      sources: [
        { cat: 'code', repo: 'agentdesk-engine', title: 'scheduler 模块', path: 'src-tauri/src/engine/scheduler.rs', snippet: '本地规则命中后标记可复核；超预算时回退本地结果。', cited: true },
        { cat: 'mechanism', title: '智能调度器设计', path: 'docs/integration/diagnosis-scheduler.md', snippet: '按优先级、证据完整度与预算决定何时调用慢模型。', cited: true },
        { cat: 'mechanism', title: '聊天轮询、触发与去重', path: 'docs/integration/chat-trigger-policy.md', snippet: '消息轮询、触发条件与去重窗口。', cited: false },
      ],
    },
  },
  {
    match: ['支付', '回调', '504'],
    result: {
      title: '支付回调 504：下游网关响应慢，不是连接池问题。',
      sections: [
        { h: '结论', p: '支付回调等待下游网关超过 30 秒返回 504；与订单库连接池不是同一类问题。' },
        { h: '历史问题', p: 'AD-2309 已完成，根因为下游网关响应慢。' },
        { h: '知识', p: '按《支付回调超时排查手册》先查网关耗时与重试策略，再决定是否降级。' },
      ],
      sources: [
        { cat: 'code', repo: 'order-api', title: 'gateway client timeout', path: 'services/order-api/src/clients/gateway.rs:88', snippet: 'request timeout after 30000ms', cited: true },
        { cat: 'case', title: 'AD-2309 · 支付回调 504 超时', path: '问题单 · 已审核', snippet: '回调接口等待下游网关超过 30 秒，返回 504。', cited: true },
        { cat: 'knowledge', title: '支付回调超时排查手册', path: 'knowledge/pay-callback-timeout.md', snippet: '先确认下游网关耗时与重试策略，再决定是否降级。', cited: true },
      ],
    },
  },
];

const SCOPE_LABELS: Record<Scope, string> = {
  auto: '自动',
  code: '代码',
  knowledge: '知识',
  case: '问题',
  mechanism: '机制',
};

const CAT_LABELS: Record<SourceCat, string> = {
  code: '代码',
  knowledge: '知识',
  case: '问题',
  mechanism: '机制',
};

const REPOS: { id: string; name: string; version: string }[] = [
  { id: 'order-api', name: 'order-api', version: 'v2.4.1' },
  { id: 'agentdesk-engine', name: 'agentdesk-engine', version: 'v1.9.3' },
  { id: 'docs-site', name: 'docs-site', version: '已同步' },
];

const INITIAL_HISTORY = [
  'EACCES 配置读取失败',
  '七类日志如何解析？',
  '调度器什么时候调用慢模型',
];

function resultForCase(c: WorkbenchCase): AskResult {
  const sources: AskSource[] = [
    {
      cat: 'case',
      title: `${c.id} · ${c.title}`,
      path: '本地演示问题单',
      snippet: `${c.symptom} ${c.hypothesis}`,
      cited: true,
    },
  ];
  c.knowledge.forEach((k) =>
    sources.push({ cat: 'knowledge', title: k, path: '知识文档 · 本地演示', snippet: '相关已发布知识。', cited: true }),
  );
  if (c.realJobId) {
    sources.push({
      cat: 'case',
      title: `真实任务 ${c.realJobId}`,
      path: '真实引擎 /api/jobs',
      snippet: '本地问题单已关联真实引擎任务；状态与当前判断同步真实 verdict。',
      cited: true,
    });
  }
  return {
    title: `${c.id} · ${c.title}`,
    sections: [
      { h: '状态', p: `${c.status === 'running' ? '进行中' : c.status === 'waiting' ? '待补证' : c.status === 'done' ? '已完成' : '受阻'} · ${c.source} · 设备 ${c.device}` },
      { h: '问题描述', p: c.symptom },
      { h: '当前判断', p: c.hypothesis },
      { h: '近期时间线', p: c.timeline.map((t) => `${t.time} ${t.text}`).join('；') },
      ...(c.realJobId
        ? [{ h: '真实任务关联', p: `本地演示单 ${c.id} ↔ 真实引擎 ${c.realJobId}；状态/当前判断已同步真实诊断结果。` }]
        : []),
    ],
    sources,
  };
}

export function AskPage() {
  const wb = useWorkbench();
  const navigate = useNavigate();
  const toast = useToast();
  const [params] = useSearchParams();
  const paramQ = params.get('q') ?? '';
  const inputRef = useRef<HTMLInputElement>(null);

  const compute = (text: string): AskResult | null => {
    const q = text.trim();
    if (!q) return null;
    const lower = q.toLowerCase();
    const caseMatch = /AD-\d{4}/i.exec(q);
    if (caseMatch) {
      const c = wb.cases.find((x) => x.id.toUpperCase() === caseMatch[0].toUpperCase());
      if (c) return resultForCase(c);
    }
    if (/a17/i.test(q) && !/eacces|启动|连接池/.test(q)) {
      const list = wb.cases.filter((c) => c.device.includes('A17') || c.title.includes('A17'));
      if (list.length) {
        return {
          title: '设备 A17 的相关问题',
          sections: [{ h: '结论', p: `共找到 ${list.length} 个相关问题，点击右侧问题单可看时间线。` }],
          sources: list.map((c) => ({
            cat: 'case' as const,
            title: `${c.id} · ${c.title}`,
            path: '本地演示问题单',
            snippet: c.hypothesis,
            cited: true,
          })),
        };
      }
    }
    const preset = PRESETS.find((p) => p.match.some((m) => lower.includes(m.toLowerCase())));
    return preset ? preset.result : null;
  };

  const initial = paramQ || DEFAULT_QUERY;
  const [query, setQuery] = useState(initial);
  const [result, setResult] = useState<AskResult | null>(() => compute(initial));
  const [searched, setSearched] = useState(true);
  const [qAsked, setQAsked] = useState(initial);
  const [scope, setScope] = useState<Scope>('auto');
  const [sourceTab, setSourceTab] = useState<'cited' | 'uncited'>('cited');
  const [repos, setRepos] = useState<Record<string, boolean>>({
    'order-api': true,
    'agentdesk-engine': true,
    'docs-site': true,
  });
  const [history, setHistory] = useState<string[]>(() =>
    INITIAL_HISTORY.includes(initial) ? INITIAL_HISTORY : [initial, ...INITIAL_HISTORY],
  );
  const [selectedSource, setSelectedSource] = useState<AskSource | null>(null);
  const [feedback, setFeedback] = useState<'up' | 'down' | null>(null);
  const [cited, setCited] = useState(false);
  const [realSources, setRealSources] = useState<AskSource[]>([]);
  const [realLoading, setRealLoading] = useState(false);
  const [realNotice, setRealNotice] = useState('');
  const realSeq = useRef(0);

  // Real engine lookup: knowledge search + history job search. Local preset
  // result stays as the explanatory layer; real hits are added to sources.
  const loadRealSources = async (q: string) => {
    const seq = ++realSeq.current;
    setRealSources([]);
    setRealNotice('');
    if (!q) {
      setRealLoading(false);
      return;
    }
    setRealLoading(true);
    const [kb, jobs] = await Promise.allSettled([
      searchKnowledge(q, 5),
      fetchJobs({ q, state: 'all' }),
    ]);
    if (seq !== realSeq.current) return;
    const next: AskSource[] = [];
    if (kb.status === 'fulfilled') {
      for (const c of kb.value.citations) {
        // The knowledge search endpoint labels docs hits as source "docs";
        // configured code repositories use their repository name.
        const isCode = c.source !== 'docs' && c.source !== '';
        const fileName = c.path.split(/[\\/]/).pop() || c.source || '来源';
        next.push({
          cat: isCode ? 'code' : 'knowledge',
          ...(isCode ? { repo: c.source } : {}),
          title: fileName,
          path: `${c.path}${c.line ? `:${c.line}` : ''}`,
          snippet: c.snippet,
          cited: true,
        });
      }
    }
    if (jobs.status === 'fulfilled') {
      for (const j of jobs.value.jobs.slice(0, 5)) {
        const qtext = j.question.length > 90 ? `${j.question.slice(0, 90)}…` : j.question;
        next.push({
          cat: 'case',
          title: `${j.id} · ${qtext}`,
          path: `真实诊断任务 · ${j.state}`,
          snippet: j.verdict || j.question,
          cited: true,
        });
      }
    }
    setRealSources(next);
    if (kb.status === 'rejected' || jobs.status === 'rejected') {
      setRealNotice('真实引擎检索部分不可用，以下包含本地合成演示来源');
    }
    setRealLoading(false);
  };

  const runSearch = (text: string) => {
    const q = text.trim();
    setQuery(q);
    setQAsked(q);
    setSearched(true);
    setResult(compute(q));
    setFeedback(null);
    setCited(false);
    setSourceTab('cited');
    if (!q) {
      realSeq.current += 1;
      setRealSources([]);
      setRealLoading(false);
      setRealNotice('');
      return;
    }
    setHistory((prev) => (prev[0] === q ? prev : [q, ...prev.filter((x) => x !== q)].slice(0, 8)));
    void loadRealSources(q);
  };

  useEffect(() => {
    if (paramQ) runSearch(paramQ);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paramQ]);

  const handleQuery = (text = query) => runSearch(text);

  const effectiveResult: AskResult | null =
    result ??
    (realLoading
      ? { title: '正在查询真实引擎…', sections: [{ h: '检索', p: '正在读取本机知识与历史诊断任务。' }], sources: [] }
      : realSources.length
        ? {
            title: `真实引擎返回 ${realSources.length} 条相关来源`,
            sections: [{ h: '说明', p: '本地合成答案未命中预置场景；以下是真实引擎返回的知识文档或历史诊断任务，仅供只读查看。' }],
            sources: [],
          }
        : null);
  const answerSections = effectiveResult
    ? [
        ...effectiveResult.sections,
        ...(realSources.length
          ? [{
              h: '真实引擎检索',
              p: `已读取真实知识索引与诊断任务：返回 ${realSources.length} 条来源（知识/历史任务）。本地合成演示来源仍保留在右侧，已用分类标签区分。`,
            }]
          : []),
      ]
    : [];
  const base = effectiveResult
    ? [...realSources, ...effectiveResult.sources].filter(
        (s) =>
          (scope === 'auto' || s.cat === scope) &&
          (s.cat !== 'code' || !s.repo || repos[s.repo] !== false),
      )
    : [];
  const citedCount = base.filter((s) => s.cited).length;
  const uncitedCount = base.filter((s) => !s.cited).length;
  const visibleSources = base.filter((s) => (sourceTab === 'cited' ? s.cited : !s.cited));

  const askToAgent = () => {
    const q = qAsked || query;
    if (!q) return;
    const active = wb.agent.conversations.find((c) => c.id === wb.agent.activeId);
    if (!active || active.messages.length > 0) wb.newConversation();
    navigate('/agent', { state: { draft: q } });
    toast.push('info', '已把问题带入 Agent 对话（未发送）');
  };

  return (
    <div className="wb-page wb-ask">
      <div className="wb-head wb-head--compact">
        <div>
          <h1>查询与问询</h1>
          <p>问题查询、知识查询、机制问询合并为一个工作区：基于代码仓、已发布知识与历史问题统一检索</p>
        </div>
        <div className="wb-head__actions">
          <span className="wb-chip wb-chip--static">
            <Icon name="shieldCheck" size={13} />
            只读 · 不建单
          </span>
          <span className="wb-chip wb-chip--static">
            <Icon name="layers" size={13} />
            {wb.persistence === 'offline' ? '引擎未连接 · 仅会话内存' : '本地持久化 · 检索为合成演示'}
          </span>
          <Link to="/workbench" className="wb-chip">
            <Icon name="chevronLeft" size={13} />
            命令中心
          </Link>
        </div>
      </div>

      <div className="wb-qbar">
        <span className="wb-qbar__ic">
          <Icon name="search" size={16} />
        </span>
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              handleQuery();
            }
          }}
          placeholder="问代码仓、知识、历史问题或机制… 例如：连接池超时在哪配置？"
          aria-label="查询与问询"
        />
        <div className="wb-seg2" role="group" aria-label="查询范围">
          {(Object.keys(SCOPE_LABELS) as Scope[]).map((s) => (
            <button key={s} type="button" className={scope === s ? 'is-on' : ''} onClick={() => setScope(s)}>
              {SCOPE_LABELS[s]}
            </button>
          ))}
        </div>
        <Button variant="primary" size="sm" onClick={() => handleQuery()}>
          查询
        </Button>
      </div>
      <div className="wb-ask-sugg">
        <span>试试</span>
        {[
          '连接池超时在哪配置',
          'EACCES 配置读取失败有哪些案例',
          '配置读取失败为什么会阻塞启动',
          '七类日志如何解析',
          'AD-2418',
        ].map((q) => (
          <button key={q} type="button" onClick={() => handleQuery(q)}>
            {q}
          </button>
        ))}
      </div>

      <div className="wb-ask-grid">
        <aside className="wb-col wb-ask-scope">
          <div className="wb-col__h">
            <b>查询范围</b>
            <span className="wb-col__h-note">3 个代码仓</span>
          </div>
          <div className="wb-ctxbody">
            <div className="wb-ctxsec">
              <h4>代码仓</h4>
              {REPOS.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  role="checkbox"
                  aria-checked={repos[r.id] !== false}
                  className={`wb-repo ${repos[r.id] !== false ? 'is-on' : ''}`}
                  onClick={() => setRepos((prev) => ({ ...prev, [r.id]: !(prev[r.id] !== false) }))}
                >
                  <span className="wb-repo__box">{repos[r.id] !== false ? '✓' : ''}</span>
                  <span>{r.name}</span>
                  <em>{r.version}</em>
                </button>
              ))}
              <p className="wb-muted wb-muted--small">只影响代码来源；问题单、知识与机制始终参与。</p>
            </div>
            <div className="wb-ctxsec">
              <h4>最近查询</h4>
              <div className="wb-history">
                {history.map((q) => (
                  <button key={q} type="button" onClick={() => handleQuery(q)} title={q}>
                    {q}
                  </button>
                ))}
              </div>
            </div>
            <div className="wb-ctxsec">
              <h4>检索边界</h4>
              <p className="wb-muted wb-muted--small">
                只读：不创建问题单，不修改代码、知识或配置。知识管理当前仅做导入与只读查看，导入的 MD
                文档暂不进入查询与问询的检索来源。本页当前为本地合成演示数据；问题单与知识状态已持久化到当前工作区。
              </p>
            </div>
          </div>
        </aside>

        <section className="wb-col wb-ask-center">
          {!searched || !effectiveResult ? (
            <div className="wb-answer wb-answer--empty">
              <Icon name="search" size={26} />
              <b>没有找到依据</b>
              <p>
                没有在代码仓、已发布知识或历史问题中找到与「{qAsked || query}」匹配的内容。可以换个问法，或把问题带入
                Agent 对话做诊断。
              </p>
              <div className="wb-actionrow">
                <Button size="sm" onClick={() => inputRef.current?.focus()}>
                  换个问法
                </Button>
                <Button size="sm" variant="primary" onClick={askToAgent}>
                  带入 Agent 对话
                </Button>
              </div>
            </div>
          ) : (
            <div className="wb-answer">
              <div className="wb-answer__eyebrow">
                <span>查询与问询 · 只读</span>
                <span>·</span>
                <span>范围 {SCOPE_LABELS[scope]}</span>
                {realLoading && <span>· 正在查询真实引擎…</span>}
                {!realLoading && realSources.length > 0 && <span>· 真实引擎来源 {realSources.length} 条</span>}
                {feedback && <span>· {feedback === 'up' ? '已标记有帮助' : '已标记没用'}</span>}
              </div>
              <h2>{effectiveResult.title}</h2>
              {answerSections.map((s) => (
                <div key={s.h} className="wb-answer__sec">
                  <b>{s.h}</b>
                  <p>{s.p}</p>
                </div>
              ))}
              <p className="wb-answer__footnote">
                检索范围：{scope === 'auto' ? '代码仓 + 已发布知识 + 历史问题 + 机制文档' : SCOPE_LABELS[scope]} ·
                代码仓 {Object.values(repos).filter(Boolean).length}/3 可用 · 引用不等于确认根因。
                {realNotice && ` · ${realNotice}`}
              </p>
              <div className="wb-answer__actions">
                <Button size="sm" variant="primary" onClick={askToAgent}>
                  带入 Agent 对话
                </Button>
                <Button
                  size="sm"
                  onClick={() => {
                    setCited(true);
                    toast.push('ok', '已引用到当前问题 AD-2418（不确认根因）');
                  }}
                >
                  引用到 AD-2418
                </Button>
                <Button size="sm" onClick={() => { setFeedback('up'); toast.push('info', '已记录：有帮助'); }}>
                  有帮助
                </Button>
                <Button size="sm" onClick={() => { setFeedback('down'); toast.push('info', '已记录：没用'); }}>
                  没用
                </Button>
                {cited && <span className="tag tag--mention">已引用到 AD-2418</span>}
                <span className="wb-answer__note">只读 · 不创建问题单</span>
              </div>
            </div>
          )}
        </section>

        <aside className="wb-col wb-ask-sources">
          <div className="wb-col__h">
            <b>来源</b>
            <div className="wb-tabs wb-tabs--right">
              <button type="button" className={sourceTab === 'cited' ? 'is-on' : ''} onClick={() => setSourceTab('cited')}>
                已引用 {citedCount}
              </button>
              <button type="button" className={sourceTab === 'uncited' ? 'is-on' : ''} onClick={() => setSourceTab('uncited')}>
                未引用 {uncitedCount}
              </button>
            </div>
          </div>
          <div className="wb-srcbody">
            {visibleSources.length === 0 ? (
              <div className="wb-empty wb-empty--pad">当前范围/仓库筛选下没有来源。</div>
            ) : (
              visibleSources.map((s) => (
                <button
                  key={`${s.cat}-${s.path}-${s.title}`}
                  type="button"
                  className="wb-source"
                  onClick={() => setSelectedSource(s)}
                >
                  <span className={`wb-source__ic wb-source__ic--${s.cat}`}>
                    <Icon name={s.cat === 'code' ? 'terminal' : s.cat === 'case' ? 'layers' : s.cat === 'mechanism' ? 'zap' : 'database'} size={13} />
                  </span>
                  <span className="wb-source__main">
                    <b>
                      {s.title}
                      <em>{CAT_LABELS[s.cat]}</em>
                      {s.repo && <em>{s.repo}</em>}
                    </b>
                    <span className="wb-source__snippet">{s.snippet}</span>
                    <code>{s.path}</code>
                  </span>
                </button>
              ))
            )}
          </div>
          <p className="wb-muted wb-muted--small wb-srcfoot">
            机制文档、代码行与知识文档都可点开看原文；草稿不参与正式检索。
          </p>
        </aside>
      </div>

      {selectedSource && (
        <div className="wb-modal-mask" onClick={() => setSelectedSource(null)}>
          <div className="wb-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
            <div className="wb-modal__h">
              <b>{selectedSource.title}</b>
              <button type="button" className="icon-btn" onClick={() => setSelectedSource(null)} aria-label="关闭">
                <Icon name="close" size={13} />
              </button>
            </div>
            <div className="wb-modal__meta">
              <span className="tag">{CAT_LABELS[selectedSource.cat]}</span>
              {selectedSource.repo && <span className="tag tag--mention">{selectedSource.repo}</span>}
              <span className="wb-mono">{selectedSource.path}</span>
            </div>
            <pre className="wb-snippet">{selectedSource.snippet}</pre>
            <div className="wb-modal__actions">
              <Button
                size="sm"
                icon="copy"
                onClick={() => {
                  void navigator.clipboard?.writeText(selectedSource.path).catch(() => undefined);
                  toast.push('ok', '路径已复制');
                }}
              >
                复制路径
              </Button>
              <Button size="sm" variant="primary" onClick={() => setSelectedSource(null)}>
                关闭
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
