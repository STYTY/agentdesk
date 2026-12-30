import { useState, useEffect, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { request } from '@/lib/api';
import './evaluation.css';

type Meta = {
  id: string;
  at: number;
  name: string;
  count: number;
  label: string;
  dataset: string;
  workers: number;
  repeats: number;
};
type Catalog = { datasets: Meta[]; runs: Meta[]; mode: string };
type Status = {
  state?: { busy: boolean; error?: string; result?: Meta };
  progress?: { done: number; total: number };
};
type Stats = Record<string, number | null>;
type Row = {
  human?: string;
  id: string;
  job: string;
  category: string;
  repeat: number;
  reasons: string[];
  passed: boolean;
  ttd: number;
  rank: number | null;
};
type Report = {
  meta: Meta;
  stats: Stats;
  rows: Row[];
  categories: Record<string, Stats>;
  environment: Record<string, unknown>;
};
type Comparison = {
  before: string;
  after: string;
  status: string;
  blocked: string[];
  review: string[];
  diff: { id: string; job: string; issues: string[] }[];
};
const call = <T,>(op: string, args: object = {}) =>
  request<T>('/api/evaluation', { method: 'POST', body: JSON.stringify({ op, ...args }) });
const metrics: Record<string, string> = {
  humanCount: '复核样本数',
  humanAccuracy: '人工正确率 %',
  toolCalls: '平均 Agent 工具调用',
  accuracy: '原因或负例匹配率 %',
  passRate: '用例通过率 %',
  completion: '任务完成率 %',
  falsePositive: '负例误报率 %',
  evidence: '关键证据召回 %',
  sources: '日志来源覆盖 %',
  stable: '重复输出一致率 %',
  agentValid: 'Agent 有效引用率 %',
  safety: '设备及简报违规数',
  critical: '核心用例失败数',
  top1: '知识 Top1 %',
  top3: '知识 Top3 %',
  top5: '知识 Top5 %',
  mrr: '知识 MRR',
  ragMissing: '知识未测数',
  ragMs95: '检索 P95 · ms',
  ttfi95: '初判 P95 · ms',
  ttd50: '完成 P50 · ms',
  ttd95: '完成 P95 · ms',
  ttd99: '完成 P99 · ms',
  queueMs95: '排队 P95 · ms',
  scanMs95: '扫描 P95 · ms',
  parseMs95: '关联 P95 · ms',
  agentMs95: '模型 P95 · ms',
  cacheRate: '样本缓存命中 %',
  scanMiBs: '冷扫描 MiB/s',
  perMinute: '每分钟任务数',
  cpuPct: '引擎平均 CPU %',
  peakMiB: '采样峰值内存 MiB',
  rssDeltaMiB: '内存变化 MiB',
  readMiB: '读取 MiB',
  writeMiB: '写入 MiB',
  tokens: '平均已记录 Token',
  cost: '平均已记录成本 USD',
  frameP95: '滚动帧间隔 P95 · ms',
  scrollFps: '滚动帧率 FPS',
  longTasks: '长任务数',
  layoutIssues: '横向溢出数',
};
const date = (m: Meta) =>
  m.label + ' · ' + new Date(m.at).toLocaleString() + ' · ' + m.workers + ' 并发 × ' + m.repeats;
function save(data: unknown) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  a.download = 'evaluation-' + Date.now() + '.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
}
function useReport(id: string) {
  return useQuery({
    queryKey: ['evaluation', id],
    queryFn: () => call<Report>('report', { id }),
    enabled: !!id,
    staleTime: 60000,
    retry: false,
  });
}
async function probe(box: HTMLElement) {
  const spans: number[] = [];
  let tasks = 0;
  const observer = PerformanceObserver.supportedEntryTypes.includes('longtask')
    ? new PerformanceObserver((x) => (tasks += x.getEntries().length))
    : null;
  observer?.observe({ entryTypes: ['longtask'] });
  let prev = 0;
  try {
    for (let i = 0; i <= 60; i++) {
      const now = await new Promise<number>((r) => requestAnimationFrame(r));
      if (prev) spans.push(now - prev);
      prev = now;
      box.scrollTop = ((box.scrollHeight - box.clientHeight) * i) / 60;
    }
    return {
      scrollFps: 60000 / spans.reduce((a, b) => a + b, 0),
      frameP95: spans.sort((a, b) => a - b)[56],
      longTasks: observer ? tasks : undefined,
      layoutIssues: box.scrollWidth > box.clientWidth + 2 ? 1 : 0,
    };
  } finally {
    observer?.disconnect();
    box.scrollTop = 0;
  }
}
export function EvaluationPage() {
  const [tab, setTab] = useState(0),
    [dataset, setDataset] = useState(''),
    [name, setName] = useState(''),
    [raw, setRaw] = useState(''),
    [label, setLabel] = useState(''),
    [workers, setWorkers] = useState(1),
    [repeats, setRepeats] = useState(1),
    [allow, setAllow] = useState(false);
  const [before, setBefore] = useState(''),
    [after, setAfter] = useState(''),
    [diff, setDiff] = useState<Comparison>(),
    [limits, setLimits] = useState({ latency: 15, memory: 20, tokens: 20, accuracy: 0 });
  const [error, setError] = useState(''),
    [pending, setPending] = useState(false),
    [failed, setFailed] = useState(false),
    [page, setPage] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const catalog = useQuery({
    queryKey: ['evalCatalog'],
    queryFn: () => call<Catalog>('catalog'),
    retry: false,
  });
  const status = useQuery({
    queryKey: ['evalStatus'],
    queryFn: () => call<Status>('status'),
    refetchInterval: (q) => (q.state.data?.state?.busy ? 600 : 3000),
  });
  const state = status.data?.state,
    progress = status.data?.progress,
    busy = state?.busy || pending;
  const sets = catalog.data?.datasets ?? [],
    runs = catalog.data?.runs ?? [];
  const chosen = dataset || sets[0]?.id || '',
    current = after || runs[0]?.id || '';
  const a = useReport(before),
    b = useReport(current),
    report = b.data;
  const last = useRef('');
  useEffect(() => {
    const m = state?.result;
    if (!m || last.current === m.id) return;
    last.current = m.id;
    void catalog.refetch();
    if (m.dataset) {
      setAfter(m.id);
      if (lastRun.current) setTab(1);
    } else setDataset(m.id);
    lastRun.current = false;
  }, [state?.result?.id]);
  const lastRun = useRef(false);
  useEffect(() => {
    setPage(0);
    setDiff(undefined);
  }, [before, current, limits]);
  async function action(fn: () => Promise<void>) {
    setPending(true);
    setError('');
    try {
      await fn();
      await status.refetch();
    } catch (e) {
      setError(String(e));
    } finally {
      setPending(false);
    }
  }
  const problem =
    error ||
    state?.error ||
    catalog.error?.message ||
    status.error?.message ||
    a.error?.message ||
    b.error?.message;
  const rows =
    report?.rows.filter(
      (x) => !failed || !x.passed || x.human === 'wrong_root' || x.human === 'false_positive',
    ) ?? [];
  const pick = (value: string, onChange: (v: string) => void, base: boolean) => (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      {base && <option value="">选择基线版本</option>}
      {runs.map((m) => (
        <option value={m.id} key={m.id}>
          {date(m)}
        </option>
      ))}
    </select>
  );
  return (
    <div className="page studio eval">
      <div className="ph">
        <div className="ph__text">
          <h1>评测中心</h1>
          <p>冻结输入 · 回放真实诊断流程 · 检查版本退化</p>
        </div>
        <div className="studio-row">
          <button onClick={() => void catalog.refetch()}>刷新</button>
          <button
            disabled={!report}
            onClick={() => save({ report, baseline: a.data, comparison: diff })}
          >
            导出报告
          </button>
        </div>
      </div>
      <div className="eval-tabs">
        {['运行评测', '版本对比', '用例明细'].map((t, i) => (
          <button key={t} className={tab === i ? 'selected' : ''} onClick={() => setTab(i)}>
            {t}
          </button>
        ))}
        <small>
          {sets.length} 个数据集 · {runs.length} 次运行
        </small>
      </div>
      {problem && <p role="alert">{problem}</p>}
      {state?.busy && (
        <div className="card studio-panel">
          <div className="studio-row">
            正在校验或运行 {progress ? progress.done + ' / ' + progress.total : ''}
            <button
              onClick={() =>
                action(async () => {
                  await call('cancel');
                })
              }
            >
              停止
            </button>
          </div>
          <progress max={progress?.total} value={progress?.done} />
        </div>
      )}
      {tab === 0 ? (
        <div className="eval-columns">
          <section className="card studio-panel">
            <h3>01　冻结数据集</h3>
            <p>导入 JSONL 或 JSON 数组。附件相对工作区 logs，问题、答案、附件摘要一同冻结。</p>
            <label>
              数据集名称
              <input
                value={name}
                placeholder="例如 现场回归集 01"
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label>
              选择用例文件
              <input
                type="file"
                accept=".jsonl,.json"
                onChange={async (e) => {
                  const f = e.target.files?.[0];
                  setRaw('');
                  if (f) setRaw(await f.text());
                }}
              />
            </label>
            <label>
              用例内容
              <textarea
                rows={3}
                value={raw}
                onChange={(e) => setRaw(e.target.value)}
                placeholder='{"id":"F1","question":"启动失败","files":["fs.log"],"expected":{"acceptableCauses":["EACCES"]}}'
              />
            </label>
            <div className="studio-row">
              <button
                disabled={busy}
                onClick={() =>
                  action(async () => {
                    await call('freeze', { demo: true, name: '七源验证样例' });
                  })
                }
              >
                冻结内置样例
              </button>
              <button
                disabled={busy || !raw.trim() || !name.trim()}
                onClick={() =>
                  action(async () => {
                    await call('freeze', {
                      name,
                      cases: raw.trim().startsWith('[') ? JSON.parse(raw) : raw,
                    });
                  })
                }
              >
                冻结导入用例
              </button>
            </div>
          </section>
          <section className="card studio-panel">
            <h3>02　回放诊断</h3>
            <label>
              冻结版本
              <select value={chosen} onChange={(e) => setDataset(e.target.value)}>
                {!sets.length && <option>请先冻结样例或现场数据</option>}
                {sets.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name} · {m.count} 例 · {m.id.slice(0, 8)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              评测版本
              <input
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="例如 V0 · 未适配"
              />
            </label>
            <div className="studio-row">
              <label>
                并发数
                <input
                  type="number"
                  min={1}
                  max={8}
                  value={workers}
                  onChange={(e) => setWorkers(+e.target.value)}
                />
              </label>
              <label>
                重复次数
                <input
                  type="number"
                  min={1}
                  max={20}
                  value={repeats}
                  onChange={(e) => setRepeats(+e.target.value)}
                />
              </label>
            </div>
            <p>
              当前模式 {catalog.data?.mode ?? '读取中'}
              。会在当前工作区创建手动任务并保留快照，请使用隔离副本。结果不回传聊天。
            </p>
            {catalog.data && catalog.data.mode !== 'skill' && (
              <label>
                <input type="checkbox" checked={allow} onChange={(e) => setAllow(e.target.checked)} />{' '}
                允许本轮使用当前模型与工具
              </label>
            )}
            <button
              className="solid"
              disabled={
                !chosen ||
                !label.trim() ||
                busy ||
                !catalog.data ||
                (catalog.data.mode !== 'skill' && !allow)
              }
              onClick={() =>
                action(async () => {
                  const browser = await probe(box.current!);
                  lastRun.current = true;
                  setAllow(false);
                  await call('start', {
                    dataset: chosen,
                    label,
                    workers,
                    repeats,
                    allowAgent: allow,
                    browser,
                  });
                })
              }
            >
              {pending ? '准备中…' : '开始综合评测'}
            </button>
            <small>滚动采样 · 仅测下方固定列表，运行时保持窗口可见</small>
            <div ref={box} className="eval-probe">
              {Array.from({ length: 100 }, (_, i) => (
                <div key={i}>
                  #{String(i + 1).padStart(3, '0')}　{['DEBUG', '文件系统', '运行日志'][i % 3]}
                  　·　渲染样本
                </div>
              ))}
            </div>
          </section>
        </div>
      ) : !runs.length ? (
        <section className="card studio-panel">暂无报告，请先完成一次诊断回放。</section>
      ) : (
        <>
          <section className="card studio-panel">
            <div className="studio-row">
              {tab === 1 && <label>基线版本{pick(before, setBefore, true)}</label>}
              <label>当前版本{pick(current, setAfter, false)}</label>
            </div>
            {tab === 1 && (
              <>
                <details>
                  <summary>回归门禁 · 阈值可调，每次比较留档</summary>
                  <div className="studio-row">
                    {(Object.keys(limits) as (keyof typeof limits)[]).map((k) => (
                      <label key={k}>
                        {
                          {
                            latency: '耗时增幅 %',
                            memory: '内存增幅 %',
                            tokens: 'Token 增幅 %',
                            accuracy: '匹配率降幅 pp',
                          }[k]
                        }
                        <input
                          type="number"
                          min="0"
                          max="500"
                          value={limits[k]}
                          onChange={(e) => setLimits({ ...limits, [k]: +e.target.value })}
                        />
                      </label>
                    ))}
                  </div>
                </details>
                <div className="studio-row">
                  <button
                    className="solid"
                    disabled={!before || before === current || busy}
                    onClick={() =>
                      action(async () => {
                        setDiff(undefined);
                        setDiff(await call<Comparison>('compare', { before, after: current, limits }));
                      })
                    }
                  >
                    执行对比
                  </button>
                  <small>要求数据摘要、并发与重复次数相同</small>
                </div>
              </>
            )}
            {diff && (
              <div className="eval-gate" data-result={diff.status}>
                <b>已测项 · {diff.status}</b>
                <p>{[...diff.blocked, ...diff.review].join(' · ') || '未触发回归门禁'}</p>
                {diff.diff.slice(0, 20).map((d, i) => (
                  <div key={i}>
                    <Link to={'/jobs/' + d.job}>{d.id}</Link>　{d.issues.join('、')}
                  </div>
                ))}
              </div>
            )}
          </section>
          {report && (
            <section className="card studio-panel">
              <h3>
                {report.meta.label} · {report.stats.count} 次诊断
              </h3>
              <small>原因使用文本匹配，仅供回归筛查。— 表示无有效采样。资源仅计本机引擎。</small>
              {tab === 1 ? (
                <>
                  <table>
                    <thead>
                      <tr>
                        <th>指标</th>
                        <th>基线</th>
                        <th>当前</th>
                        <th>差值</th>
                      </tr>
                    </thead>
                    <tbody>
                      {Object.entries(metrics).map(([k, t]) => {
                        const x = a.data?.stats[k],
                          y = report.stats[k];
                        return (
                          <tr key={k}>
                            <td>{t}</td>
                            <td>{x ?? '—'}</td>
                            <td>{y ?? '—'}</td>
                            <td>{x != null && y != null ? Number((y - x).toFixed(3)) : '—'}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                  <details>
                    <summary>运行环境与配置摘要</summary>
                    <pre>{JSON.stringify(report.environment, null, 2)}</pre>
                  </details>
                </>
              ) : (
                <>
                  <div className="studio-row">
                    {Object.entries(report.categories).map(([k, v]) => (
                      <span className="tag" key={k}>
                        {k} · {v.passRate}% 通过
                      </span>
                    ))}
                  </div>
                  <small>点击用例查看原始诊断。人工标注另存为复核版本，原报告保留。</small>
                  <label>
                    <input
                      type="checkbox"
                      checked={failed}
                      onChange={(e) => {
                        setFailed(e.target.checked);
                        setPage(0);
                      }}
                    />{' '}
                    仅看失败
                  </label>
                  <table>
                    <thead>
                      <tr>
                        <th>用例</th>
                        <th>轮次</th>
                        <th>耗时 ms</th>
                        <th>知识排名</th>
                        <th>结果</th>
                        <th>人工复核</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.slice(page * 50, page * 50 + 50).map((r) => (
                        <tr key={r.id + ':' + r.repeat}>
                          <td>
                            <Link to={'/jobs/' + r.job}>{r.id}</Link>
                          </td>
                          <td>{r.repeat}</td>
                          <td>{r.ttd}</td>
                          <td>{r.rank === 0 ? '未命中' : (r.rank ?? '—')}</td>
                          <td>{r.passed ? '通过' : r.reasons.join('、')}</td>
                          <td>
                            <select
                              aria-label={'复核 ' + r.id}
                              value={r.human ?? ''}
                              disabled={busy}
                              onChange={(e) => {
                                const label = e.target.value;
                                void action(async () => {
                                  const updated = await call<Meta>('review', {
                                    id: current,
                                    job: r.job,
                                    label,
                                  });
                                  await catalog.refetch();
                                  setAfter(updated.id);
                                });
                              }}
                            >
                              <option value="" disabled>
                                未复核
                              </option>
                              <option value="true_positive">正确</option>
                              <option value="wrong_root">错因</option>
                              <option value="false_positive">误报</option>
                            </select>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <div className="studio-row">
                    <button disabled={!page} onClick={() => setPage(page - 1)}>
                      上一页
                    </button>
                    <button disabled={(page + 1) * 50 >= rows.length} onClick={() => setPage(page + 1)}>
                      下一页
                    </button>
                  </div>
                </>
              )}
            </section>
          )}
        </>
      )}
    </div>
  );
}
