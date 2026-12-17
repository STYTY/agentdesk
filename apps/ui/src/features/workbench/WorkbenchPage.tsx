import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Icon } from '@/components/ui/Icon';
import { JobStateBadge } from '@/components/ui/Badge';
import { useJobsQuery } from '@/features/jobs/useJobs';
import { useToast } from '@/store/toast';
import { useWorkbench } from '@/store/workbench';
import { formatHM } from '@/lib/format';

interface Suggestion {
  label: string;
  kind: string;
  run: () => void;
}

const SHORTCUTS: Record<string, string> = {
  '1': '/agent',
  '2': '/jobs',
  '3': '/proactive',
  '4': '/ask',
  '5': '/knowledge-docs',
  'Agent 对话': '/agent',
  聊天诊断: '/jobs',
  主动诊断: '/proactive',
  查询与问询: '/ask',
  知识管理: '/knowledge-docs',
};

export function WorkbenchPage() {
  const navigate = useNavigate();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [showToday, setShowToday] = useState(false);
  const toast = useToast();
  const wb = useWorkbench();
  const { data: jobsData, isError } = useJobsQuery(0, 'all', '', '');

  const counts = jobsData?.counts ?? {};
  const attention = (counts.candidate ?? 0) + (counts.running ?? 0) + (counts.queued ?? 0);
  const pendingCandidates = wb.candidates.filter((c) => c.status === 'pending').length;
  const recentJobs = jobsData?.jobs.slice(0, 5) ?? [];
  const todayCount = attention + pendingCandidates + (counts.waiting ?? 0);

  const go = (to: string) => navigate(to);

  const suggestions = useMemo<Suggestion[]>(() => {
    const t = query.trim();
    if (!t) return [];
    const out: Suggestion[] = [];
    if (SHORTCUTS[t]) out.push({ label: `打开 ${t}`, kind: '导航', run: () => go(SHORTCUTS[t]) });
    const isAsk = /为什么|怎么|原理|机制|代码|在哪|哪里|如何|解析|调度|上次|是什么|区别/.test(t);
    const isMgmt = /管理|知识文档|导入|沉淀|新建文档/.test(t);
    if (isMgmt) out.push({ label: '打开知识管理（导入 / 只读查看）', kind: '知识管理', run: () => go('/knowledge-docs') });
    if (isAsk) out.push({ label: `查询与问询：${t}`, kind: '代码仓 / 知识 / 问题 / 机制', run: () => go(`/ask?q=${encodeURIComponent(t)}`) });
    out.push({ label: `与 Agent 对话：${t}`, kind: '诊断', run: () => navigate('/agent', { state: { draft: t } }) });
    if (!isAsk) out.push({ label: `查询与问询：${t}`, kind: '只读检索', run: () => go(`/ask?q=${encodeURIComponent(t)}`) });
    out.push({
      label: `主动诊断：${t}`,
      kind: '预填表单',
      run: () => go(`/proactive?prefill=${encodeURIComponent(t)}`),
    });
    return out.slice(0, 4);
  }, [query, navigate]);

  const runCommand = () => {
    const t = query.trim();
    if (!t) {
      toast.push('info', '输入你想做的事，例如：查知识 EACCES 配置读取');
      return;
    }
    if (SHORTCUTS[t]) {
      go(SHORTCUTS[t]);
      return;
    }
    if (!suggestions.length) {
      toast.push('warn', '没有匹配的意图');
      return;
    }
    setQuery('');
    suggestions[0].run();
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing = !!target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setQuery('');
        inputRef.current?.focus();
        return;
      }
      if (!typing && SHORTCUTS[e.key]) {
        e.preventDefault();
        navigate(SHORTCUTS[e.key]);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [navigate]);

  const modules = [
    {
      n: '1',
      title: 'Agent 对话',
      desc: '直接对 Agent 说话，发消息/日志/清单/截图，调用本机能力诊断',
      icon: 'network' as const,
      badge: `${wb.agent.conversations.length} 个对话`,
      tone: 'blue',
      to: '/agent',
    },
    {
      n: '2',
      title: '聊天诊断',
      desc: '沿用现有实现：诊断任务 → 任务详情；原有工作台/观测/管理页面收进子模块',
      icon: 'message' as const,
      badge: `${attention} 条待处理`,
      tone: 'blue',
      to: '/jobs',
    },
    {
      n: '3',
      title: '主动诊断',
      desc: '巡检计划只产生候选，确认成单前不会创建问题单',
      icon: 'zap' as const,
      badge: `${pendingCandidates} 个候选`,
      tone: 'violet',
      to: '/proactive',
    },
    {
      n: '4',
      title: '查询与问询',
      desc: '合并问题/知识/机制：基于代码仓、已发布知识与历史问题统一检索',
      icon: 'search' as const,
      badge: '只读',
      tone: 'teal',
      to: '/ask',
    },
    {
      n: '5',
      title: '知识管理',
      desc: '导入 Markdown 并用 Vditor 只读查看；审核、编辑、版本与发布后续再做',
      icon: 'database' as const,
      badge: `${wb.knowledgeDocs.length} 篇`,
      tone: 'amber',
      to: '/knowledge-docs',
    },
  ];

  return (
    <div className="wb-page wb-command">
      <div className="wb-head">
        <div>
          <h1>命令中心</h1>
          <p>按 1–5 直接进入，或输入你要处理的事；自然语言先给意图候选</p>
        </div>
        <div className="wb-head__actions">
          <button type="button" className="wb-chip" onClick={() => setShowToday((v) => !v)}>
            <Icon name="clock" size={13} />
            今日待办 {todayCount}
          </button>
          <span className="wb-chip wb-chip--static">
            <Icon name="shieldCheck" size={13} />
            本地规则优先
          </span>
        </div>
      </div>

      {showToday && (
        <div className="wb-today">
          <div className="wb-today__h">
            <b>今日待办（{todayCount}）</b>
            <span>知识文档当前只读查看，不计入待办；新模块状态为本地演示。</span>
            <button type="button" className="wb-link" onClick={() => setShowToday(false)}>
              收起
            </button>
          </div>
          <div className="wb-today__row">
            <button type="button" onClick={() => go('/jobs')}>
              <span className="tag">聊天诊断</span>
              待处理 {attention} 条（候选 / 运行中 / 排队）
            </button>
            <button type="button" onClick={() => go('/proactive')}>
              <span className="tag tag--keyword">主动巡检</span>
              待确认候选 {pendingCandidates} 条
            </button>
            <button type="button" onClick={() => go('/ask')}>
              <span className="tag">问题单</span>
              待补证 {counts.waiting ?? 0} 条
            </button>
          </div>
        </div>
      )}

      <div className="wb-cmdbar-wrap">
        <div className="wb-cmdbar">
          <Icon name="search" size={18} />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                runCommand();
              } else if (e.key === 'Escape') {
                setQuery('');
                inputRef.current?.blur();
              }
            }}
            placeholder="和 Agent 对话、查询代码仓/知识/机制，或输入命令…"
            aria-label="命令栏"
            autoComplete="off"
            spellCheck={false}
          />
          <span className="kbd">Ctrl K</span>
          <button type="button" className="wb-cmdbar__go" onClick={runCommand}>
            执行
          </button>
          {query.trim() !== '' && (
            <div className="wb-cmd-sugg" role="listbox" aria-label="意图候选">
              {suggestions.length === 0 ? (
                <div className="wb-cmd-sugg__empty">按 Enter 执行；没有匹配的意图，试试“查知识 EACCES”</div>
              ) : (
                suggestions.map((s) => (
                  <button
                    key={`${s.kind}-${s.label}`}
                    type="button"
                    className="wb-cmd-sugg__item"
                    onClick={() => {
                      setQuery('');
                      s.run();
                    }}
                  >
                    <Icon name="zap" size={13} />
                    <span>{s.label}</span>
                    <em>{s.kind}</em>
                  </button>
                ))
              )}
            </div>
          )}
        </div>
        <div className="wb-quick-queries">
          <span>试试</span>
          <button type="button" onClick={() => navigate('/agent', { state: { draft: '订单库连接池打满 502' } })}>
            订单库连接池打满 502
          </button>
          <button type="button" onClick={() => go(`/ask?q=${encodeURIComponent('A17 上次怎么解决的')}`)}>
            A17 上次怎么解决的
          </button>
          <button type="button" onClick={() => go(`/ask?q=${encodeURIComponent('EACCES 配置读取失败有哪些案例')}`)}>
            EACCES 配置读取失败有哪些案例
          </button>
          <button type="button" onClick={() => go(`/ask?q=${encodeURIComponent('配置读取失败为什么会阻塞启动')}`)}>
            配置读取失败为什么会阻塞启动
          </button>
        </div>
      </div>

      <div className="wb-launchers">
        {modules.map((m) => (
          <button key={m.n} type="button" className={`wb-launch wb-launch--${m.tone}`} onClick={() => go(m.to)}>
            <span className="wb-launch__num">{m.n}</span>
            <span className="wb-launch__badge">{m.badge}</span>
            <span className="wb-launch__ic">
              <Icon name={m.icon} size={17} />
            </span>
            <b>{m.title}</b>
            <span className="wb-launch__desc">{m.desc}</span>
          </button>
        ))}
      </div>

      <div className="wb-command__bottom">
        <section className="wb-panel">
          <div className="wb-panel__h">
            <b>最近处理</b>
            <span>真实诊断任务 · /api/jobs</span>
            <Link to="/jobs" className="wb-link wb-panel__right">
              打开聊天诊断
            </Link>
          </div>
          <div className="wb-recent">
            {isError ? (
              <div className="wb-empty">无法连接引擎，最近诊断任务暂不可用。请确认本地引擎已启动。</div>
            ) : recentJobs.length === 0 ? (
              <div className="wb-empty">{jobsData ? '暂无诊断任务。' : '加载最近任务…'}</div>
            ) : (
              recentJobs.map((j) => (
                <Link key={j.id} to={`/jobs/${j.id}`} className="wb-recent__row">
                  <span className="wb-recent__id">{j.id}</span>
                  <span className="wb-recent__title">{j.question}</span>
                  <JobStateBadge state={j.state} />
                  <span className="wb-recent__time">{formatHM(j.createdAt)}</span>
                </Link>
              ))
            )}
          </div>
        </section>

        <section className="wb-panel">
          <div className="wb-panel__h">
            <b>今日快捷</b>
            <span>只读与整理</span>
          </div>
          <div className="wb-quick-list">
            <button type="button" onClick={() => go('/jobs')}>
              <span className="tag">聊天</span>
              <span>聊天诊断待处理 {attention} 条</span>
              <em>诊断任务 / 任务详情</em>
            </button>
            <button type="button" onClick={() => go('/proactive')}>
              <span className="tag tag--keyword">巡检</span>
              <span>确认 {pendingCandidates} 个候选</span>
              <em>待处理</em>
            </button>
            <button type="button" onClick={() => go('/knowledge-docs')}>
              <span className="tag tag--mention">知识</span>
              <span>查看 {wb.knowledgeDocs.length} 篇知识文档</span>
              <em>导入 / 只读</em>
            </button>
            <button type="button" onClick={() => go(`/ask?q=${encodeURIComponent('连接池超时在哪配置')}`)}>
              <span className="tag">代码仓</span>
              <span>连接池超时在哪配置</span>
              <em>查询与问询</em>
            </button>
            <button type="button" onClick={() => go(`/ask?q=${encodeURIComponent('EACCES 配置读取失败有哪些案例')}`)}>
              <span className="tag tag--keyword">知识</span>
              <span>最近查询：EACCES</span>
              <em>只读</em>
            </button>
          </div>
        </section>
      </div>
      <section className="wb-panel" style={{ marginTop: 10 }}>
        <div className="wb-panel__h">
          <b>统一问题单注册表</b>
          <span>/api/workbench/cases · {wb.cases.length} 条 · 唯一 realJobId 绑定真实 JOB</span>
          <Link to="/ask" className="wb-link wb-panel__right">
            查询与问询
          </Link>
        </div>
        <div className="wb-quick-list">
          {wb.cases.slice(0, 5).map((c) => (
            <button key={c.id} type="button" onClick={() => go(`/ask?q=${encodeURIComponent(c.id)}`)}>
              <span className={`tag ${c.status === 'done' ? 'tag--mention' : 'tag--keyword'}`}>{c.id}</span>
              <span>
                {c.title}
                {c.realJobId ? ` ↔ ${c.realJobId}` : ' · 未关联真实任务'}
              </span>
              <em>
                {c.status === 'done' ? '完成' : c.status === 'running' ? '运行中' : c.status === 'waiting' ? '待补证' : '受阻'}
                {' · '}{c.source}
              </em>
            </button>
          ))}
          {wb.cases.length === 0 && <div className="wb-empty">注册表暂无问题单。</div>}
        </div>
      </section>
      <p className="wb-footnote">
        新模块（Agent 对话 / 主动诊断 / 查询与问询 / 知识导入）状态
        {wb.persistence === 'offline' ? '暂未持久化（本会话内存）' : '已持久化到当前工作区 SQLite'}
        ；Agent 自动诊断、Ask 真实来源、巡检试跑/定时执行已接真实引擎；只读问答与部分候选证据仍含本地合成层。聊天诊断使用现有真实引擎数据与页面。
      </p>
    </div>
  );
}
