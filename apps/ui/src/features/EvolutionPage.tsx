import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { request } from '@/lib/api';
import './evolution.css';

const labels = {
  draft: '待对照',
  tested: '已对照',
  published: '已发布',
  rolledBack: '已撤回',
  rejected: '已驳回',
};
type Review = {
  id: string;
  jobId: string;
  rev: number;
  state: keyof typeof labels;
  created: number;
  method: string;
  analysis: string;
  refs?: number[];
  source: { truth: string; question: string; previous: string; skill: string; durationMs: number };
  draft: { symptom: string; feature: string; guidance: string };
  kind?: string;
  samples?: unknown[];
  test?: {
    pass: boolean;
    before: number;
    after: number;
    count: number;
    rows: {
      id: string;
      positive: boolean;
      before: boolean;
      after: boolean;
      ok: boolean;
      from: string;
      to: string;
    }[];
  };
  audit: { at: number; action: string; revision: number }[];
};
type Catalog = { items: Review[]; history: string; mode: string };
const api = <T,>(op: string, params: object = {}) =>
  request<T>('/api/evolution', { method: 'POST', body: JSON.stringify({ op, ...params }) });
const json = (s: unknown) => JSON.stringify(s, null, 2);
const status = (d: Review) =>
  d.state === 'tested' ? (d.test?.pass ? '待审批' : '未通过') : labels[d.state];
const demo = [
  { id: 'p1', question: '配置读取失败 device=A18', log: 'WARN device=A18 EACCES', positive: true },
  { id: 'n1', question: '服务正常', log: 'INFO open ok', positive: false },
];
export function EvolutionPage() {
  const q = useQuery({ queryKey: ['evolution'], queryFn: () => api<Catalog>('list') });
  const [params, select] = useSearchParams();
  const items = q.data?.items ?? [];
  const selected = items.find((d) => d.id === params.get('id')) ?? items[0];
  return (
    <div className="page studio evo">
      <div className="ph">
        <div className="ph__text">
          <h1>诊断进化</h1>
          <p>从人工确认的原因生成候选，用独立正反例验证后再发布。</p>
        </div>
        <div className="studio-row">
          <Link to="/evaluation">评测中心</Link>
          <button onClick={() => void q.refetch()}>刷新</button>
        </div>
      </div>
      {q.error ? (
        <p role="alert">{q.error.message}</p>
      ) : !q.data ? (
        <p>读取复盘记录…</p>
      ) : !selected ? (
        <div className="card studio-panel">
          <h3>从一次有证据的诊断开始</h3>
          <p>在已完成任务的证据区填写实际原因，点击「生成复盘草稿」。草稿默认只在本地生成。</p>
          <Link to="/jobs">选择诊断任务 →</Link>
        </div>
      ) : (
        <div className="studio-grid">
          <aside className="card studio-panel">
            <h3>复盘记录 · {items.length}</h3>
            {items.map((d) => (
              <button
                key={d.id}
                className={selected.id === d.id ? 'selected' : ''}
                onClick={() => select({ id: d.id })}
              >
                {d.source.question}
                <small>
                  {status(d)} · {new Date(d.created).toLocaleDateString()} · v{d.rev}
                </small>
              </button>
            ))}
          </aside>
          <ReviewPanel key={selected.id + ':' + selected.rev} d={selected} catalog={q.data} />
        </div>
      )}
    </div>
  );
}
function ReviewPanel({ d, catalog }: { d: Review; catalog: Catalog }) {
  const qc = useQueryClient();
  const [kind, choose] = useState(d.kind ?? 'skill');
  const [draft, edit] = useState(d.draft);
  const [samples, setSamples] = useState(d.samples ? json(d.samples) : '');
  const [consent, authorize] = useState(false);
  const [confirmed, confirm] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, fail] = useState('');
  const live = d.state === 'published';
  const pending = d.state === 'draft' || d.state === 'tested';
  const dirty = kind !== d.kind || json(draft) !== json(d.draft) || samples !== json(d.samples);
  const kb = kind === 'knowledge';
  const blocked = kb && catalog.history === 'off';
  const canPublish = pending && d.test?.pass && !dirty && !blocked;
  const run = async (op: string) => {
    setBusy(op);
    fail('');
    try {
      const params =
        op === 'test'
          ? { draft, kind, samples: JSON.parse(samples) }
          : op === 'reflect'
            ? { consent }
            : { confirm: confirmed };
      const next = await api<Review>(op, { id: d.id, rev: d.rev, ...params });
      qc.setQueryData<Catalog>(
        ['evolution'],
        (old) => old && { ...old, items: old.items.map((row) => (row.id === next.id ? next : row)) },
      );
      await Promise.all(
        ['studio', 'evolution', 'config'].map((key) => qc.invalidateQueries({ queryKey: [key] })),
      );
    } catch (e) {
      fail(
        e instanceof SyntaxError
          ? '请检查留出样本是否为合法 JSON 数组。'
          : e instanceof Error
            ? e.message
            : '操作失败',
      );
    } finally {
      setBusy('');
    }
  };
  const result = d.test;
  return (
    <section className="card studio-panel">
      <div className="studio-row">
        <h3>
          {status(d)} · {d.source.truth}
        </h3>
        <Link to={'/jobs/' + d.jobId}>查看原任务</Link>
      </div>
      <p>
        {d.source.question} · {d.source.skill || '通用诊断'} · {d.source.durationMs} ms
      </p>
      <details>
        <summary>原结论与复盘材料预览</summary>
        <pre>{json(d.source)}</pre>
      </details>
      <div className="evo-note">
        <strong>{d.method === 'ACP' ? 'Agent 复盘' : '本地初筛'}</strong>　{d.analysis}
        {d.refs && <p>引用证据 #{d.refs.join('、#')}</p>}
      </div>
      {pending &&
        (catalog.mode === 'opencode' ? (
          <div className="studio-row">
            <label>
              <input type="checkbox" checked={consent} onChange={(e) => authorize(e.target.checked)} />{' '}
              已检查预览，获准向配置的 Agent 发送材料并替换当前草稿
            </label>
            <button disabled={!consent || !!busy} onClick={() => void run('reflect')}>
              Agent 复盘
            </button>
          </div>
        ) : (
          <small>本地模式 · 可在接入获准的 ACP Agent 后手动发起复盘。</small>
        ))}
      <fieldset disabled={!pending || !!busy} onChange={() => confirm(false)}>
        <legend>候选内容</legend>
        <div className="studio-row">
          <label>
            改进方式
            <select value={kind} onChange={(e) => choose(e.target.value)}>
              <option value="skill">新增 SKILL</option>
              <option value="knowledge">新增知识</option>
            </select>
          </label>
          <label>
            适用现象
            <input value={draft.symptom} onChange={(e) => edit({ ...draft, symptom: e.target.value })} />
          </label>
        </div>
        {kb ? (
          <p>
            {blocked
              ? '请先在案例知识库开启「仅观察」。'
              : '检索命中后将提供人工确认的原因。仅观察模式不会影响诊断。'}
          </p>
        ) : (
          <>
            <label>
              原文特征 · 至少 3 个字符
              <input
                value={draft.feature}
                onChange={(e) => edit({ ...draft, feature: e.target.value })}
              />
            </label>
            <label>
              Agent 核验指引
              <textarea
                rows={2}
                value={draft.guidance}
                onChange={(e) => edit({ ...draft, guidance: e.target.value })}
              />
            </label>
          </>
        )}
      </fieldset>
      <fieldset disabled={!pending || !!busy} onChange={() => confirm(false)}>
        <legend>隔离对照</legend>
        <p>
          {kb ? '检查目标原因是否进入检索结果。' : '检查技能路由与规则命中，反例不得改变路由。'}
          仅测本地组件，完整诊断请在评测中心验证。
        </p>
        <label>
          留出样本 JSON · 2 至 100 条，至少各一条正反例
          <textarea
            rows={5}
            value={samples}
            spellCheck={false}
            onChange={(e) => setSamples(e.target.value)}
            placeholder='[{"id":"p1","question":"独立故障","log":"WARN …","positive":true}, …]'
          />
        </label>
        {pending && (
          <div className="studio-row">
            <button onClick={() => setSamples(json(demo))}>载入合成样例</button>
            <small>仅供 EACCES 演练</small>
            <button
              className="solid"
              disabled={blocked || !samples.trim()}
              onClick={() => void run('test')}
            >
              运行隔离对照
            </button>
          </div>
        )}
      </fieldset>
      {result && (
        <>
          <h3>
            {dirty ? '内容已修改，请重新对照' : result.pass ? '对照通过' : '对照未通过'} ·{' '}
            {result.before} / {result.count} → {result.after} / {result.count}
          </h3>
          <p>须全部符合标注，且正确数严格提升。下表显示目标原因是否命中。</p>
          <table>
            <thead>
              <tr>
                <th>样本</th>
                <th>预期</th>
                <th>原版</th>
                <th>候选</th>
                <th>检查</th>
              </tr>
            </thead>
            <tbody>
              {result.rows.map((r) => (
                <tr key={r.id}>
                  <td>{r.id}</td>
                  <td>{r.positive ? '正例' : '反例'}</td>
                  <td>
                    {r.before ? '命中' : '未命中'}
                    <small>{r.from || '—'}</small>
                  </td>
                  <td>
                    {r.after ? '命中' : '未命中'}
                    <small>{r.to || '—'}</small>
                  </td>
                  <td>{r.ok ? '通过' : '失败'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {busy && <p role="status">{busy === 'reflect' ? '等待 Agent 复盘…' : '正在处理…'}</p>}
      {error && <p role="alert">{error}</p>}
      <div className="studio-row">
        {(live || canPublish) && (
          <>
            <label>
              <input type="checkbox" checked={confirmed} onChange={(e) => confirm(e.target.checked)} />{' '}
              {live ? '确认仅撤回本次新增内容' : '已审核证据、样本与候选，确认发布到当前工作区'}
            </label>
            <button
              className="solid"
              disabled={!confirmed || !!busy}
              onClick={() => void run(live ? 'rollback' : 'publish')}
            >
              {live ? '撤回发布' : '发布候选'}
            </button>
          </>
        )}
        {pending && (
          <button disabled={!!busy} onClick={() => void run('reject')}>
            驳回草稿
          </button>
        )}
      </div>
      <details>
        <summary>操作记录 · {d.id}</summary>
        {d.audit.map((a) => (
          <p key={a.revision}>
            v{a.revision} · {new Date(a.at).toLocaleString()} · {a.action}
          </p>
        ))}
      </details>
    </section>
  );
}
