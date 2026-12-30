import { useState, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { request, patchConfig, fetchConfig } from '@/lib/api';
import type { Skill, Job } from '@/lib/types';
import { useToast } from '@/store/toast';

type Entry = { skill: Skill; enabled: boolean };
type Review = { id: string; symptom: string; conclusion: string; state: string; jobId?: string };
type Catalog = {
  skills: Entry[];
  reviews: Review[];
  profile: { name: string; workers: number; timeoutSeconds: number; sources: Record<string, string> };
  count: number;
};
type Hit = { id: string; symptom: string; conclusion: string; score: number };
type Evidence = {
  file: string;
  line: number;
  source: string;
  ts: number | null;
  device: string;
  request: string;
  text: string;
  abnormal: boolean;
};
type Report = {
  findings?: unknown[];
  links?: number[][];
  summary?: string;
  evidence: Evidence[];
  packages?: { id: string; parserVersion: string; status: string; count: number }[];
  performance?: {
    files: number;
    cacheHits: number;
    bytes: number;
    scanMs: number;
    parseMs: number;
    agentMs?: number;
  };
  truncated: string[];
  largeLogs?: { file: string; lines: number; selected: number; clipped: number }[];
  unreadable: string[];
  history?: Hit[];
  agent?: string;
  skill?: string;
};
const post = <T,>(path: string, b: unknown) =>
  request<T>(path, { method: 'POST', body: JSON.stringify(b) });
const studio = <T,>(op: string, b: object = {}) => post<T>('/api/studio', { op, ...b });
const labels: Record<string, string> = {
  debug: 'DEBUG',
  ops: '操作',
  filesystem: '文件系统',
  fault: '故障',
  blackbox: '黑匣子',
  runtime: '运行',
  alert: '告警',
  json: 'JSON',
  unknown: '未分类',
};
const blankStep = () => ({ id: 'step-1', title: '', severity: 'medium', pattern: '', message: '' });
const blank = (): Entry => ({
  enabled: true,
  skill: { id: '', name: '', description: '', matches: [], prompt: '', steps: [blankStep()] },
});
function useAction() {
  const toast = useToast(),
    qc = useQueryClient();
  return async (fn: () => Promise<unknown>, message = '已保存') => {
    try {
      await fn();
      await qc.invalidateQueries({ queryKey: ['studio'] });
      await qc.invalidateQueries({ queryKey: ['config'] });
      toast.push('ok', message);
    } catch (e) {
      toast.push('err', String(e));
    }
  };
}
function useStudio() {
  return useQuery({ queryKey: ['studio'], queryFn: () => studio<Catalog>('catalog') });
}
export function SkillsPage() {
  const { data, error } = useStudio(),
    act = useAction();
  const [entry, set] = useState(blank),
    [original, choose] = useState(''),
    [sample, input] = useState(''),
    [hits, result] = useState<string | null>(null);
  const s = entry.skill;
  function load(v: Entry) {
    choose(v.skill.id);
    set(v);
    result(null);
  }
  function edit(p: Partial<Skill>) {
    set({ ...entry, skill: { ...s, ...p } });
    result(null);
  }
  return (
    <div className="page studio">
      <div className="ph">
        <div>
          <h1>诊断技能</h1>
          <p>先由关键词与规则选取技能，命中行作为证据。Agent 负责复核，规则命中仍需确认。</p>
        </div>
        <button onClick={() => load(blank())}>＋ 新建 SKILL</button>
      </div>
      {error && <p>{String(error)}</p>}
      <div className="studio-grid">
        <div className="card studio-panel skill-directory">
          <h3>技能目录 · {data?.skills.length}</h3>
          {data?.skills.map((v) => (
            <button
              key={v.skill.id}
              className={original === v.skill.id ? 'selected' : ''}
              onClick={() => load(v)}
            >
              {v.skill.name}
              <small>
                {v.enabled ? '启用' : '停用'} · {v.skill.steps.length} 步
              </small>
            </button>
          ))}
          <button
            onClick={() =>
              void act(async () => {
                await studio('undo');
                load(blank());
              }, '已还原上一次保存前的技能目录')
            }
          >
            撤回最近一次保存
          </button>
        </div>
        <div className="card studio-panel">
          <div className="studio-row">
            <label>
              技能 ID
              <input
                value={s.id}
                disabled={!!original}
                placeholder="device-startup"
                onChange={(e) => edit({ id: e.target.value })}
              />
            </label>
            <label>
              技能名称
              <input value={s.name} onChange={(e) => edit({ name: e.target.value })} />
            </label>
          </div>
          <label>
            适用范围
            <textarea
              rows={2}
              value={s.description}
              onChange={(e) => edit({ description: e.target.value })}
            />
          </label>
          <label>
            路由关键词 · 逗号分隔
            <textarea
              rows={2}
              value={s.matches.join(',')}
              onChange={(e) => edit({ matches: e.target.value.split(/[,，]/) })}
            />
          </label>
          {s.steps.map((st, i) => {
            const update = (k: string, v: string) =>
              edit({ steps: s.steps.map((a, j) => (j === i ? { ...a, [k]: v } : a)) });
            return (
              <details key={i} className="step-editor" open={!st.title || i === 0}>
                <summary>
                  规则 {i + 1}　{st.title || '新步骤'}　·　{st.severity}
                </summary>
                <fieldset>
                  <div className="studio-row">
                    <label>
                      编号
                      <input value={st.id} onChange={(e) => update('id', e.target.value)} />
                    </label>
                    <label>
                      标题
                      <input
                        title={st.title}
                        value={st.title}
                        onChange={(e) => update('title', e.target.value)}
                      />
                    </label>
                    <label>
                      级别
                      <select value={st.severity} onChange={(e) => update('severity', e.target.value)}>
                        {['low', 'medium', 'high', 'critical'].map((k) => (
                          <option key={k}>{k}</option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <label>
                    逐行正则表达式
                    <textarea
                      rows={2}
                      value={st.pattern}
                      placeholder="(?i)EACCES|permission denied"
                      onChange={(e) => update('pattern', e.target.value)}
                    />
                  </label>
                  <label>
                    命中提示 · 支持捕获组 {'{1}'}
                    <textarea
                      rows={2}
                      value={st.message}
                      onChange={(e) => update('message', e.target.value)}
                    />
                  </label>
                  <button
                    disabled={s.steps.length === 1}
                    onClick={() => edit({ steps: s.steps.filter((_, j) => j !== i) })}
                  >
                    移除步骤
                  </button>
                </fieldset>
              </details>
            );
          })}
          <button
            onClick={() =>
              edit({ steps: [...s.steps, { ...blankStep(), id: 'step-' + (s.steps.length + 1) }] })
            }
          >
            ＋ 添加证据规则
          </button>
          <label>
            Agent 复核指引
            <textarea value={s.prompt} onChange={(e) => edit({ prompt: e.target.value })} />
          </label>
          <label>
            试跑日志 · 仅本地执行，不保存样本
            <textarea
              value={sample}
              onChange={(e) => {
                input(e.target.value);
                result(null);
              }}
            />
          </label>
          {hits !== null && <pre>{hits}</pre>}
          <div className="studio-row">
            <label>
              <input
                type="checkbox"
                checked={entry.enabled}
                onChange={(e) => set({ ...entry, enabled: e.target.checked })}
              />{' '}
              启用技能
            </label>
            <button
              onClick={() =>
                void act(async () => {
                  const r = await studio<{ findings: unknown[] }>('test', { entry, text: sample });
                  result(
                    r.findings.length
                      ? JSON.stringify(r.findings, null, 2)
                      : '没有命中，请检查正则表达式。',
                  );
                }, '试跑完成')
              }
            >
              试跑规则
            </button>
            <button
              className="solid"
              onClick={() =>
                void act(async () => {
                  if (!original && data?.skills.some((v) => v.skill.id === s.id))
                    throw Error('技能 ID 已使用');
                  const updated = {
                    ...entry,
                    skill: { ...s, matches: s.matches.map((x) => x.trim()).filter(Boolean) },
                  };
                  await studio('save', { entry: updated });
                  load(updated);
                }, '技能已发布，对下一次诊断生效')
              }
            >
              保存并应用
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
export function KnowledgePage() {
  const { data, error } = useStudio(),
    act = useAction();
  const cfg = useQuery({ queryKey: ['config'], queryFn: fetchConfig });
  const [q, set] = useState(''),
    [hits, show] = useState<Hit[] | null>(null),
    [symptom, describe] = useState(''),
    [conclusion, cause] = useState('');
  const mode = (cfg.data?.config as { historyMode?: string })?.historyMode || 'off';
  const navigate = useNavigate();
  return (
    <div className="page studio">
      <div className="ph">
        <div>
          <h1>案例知识库</h1>
          <p>
            已加载 {data?.count ?? 0} 条 · 待审核{' '}
            {data?.reviews.filter((x) => x.state === 'pending').length ?? 0} 条
          </p>
        </div>
      </div>
      {error && <p>{String(error)}</p>}
      <div className="card studio-panel">
        <h3>检索范围</h3>
        <div className="studio-row">
          {['off', 'shadow', 'on'].map((m, i) => (
            <button
              className={mode === m ? 'selected' : ''}
              key={m}
              onClick={() =>
                void act(async () => {
                  await patchConfig({ historyMode: m });
                  try {
                    await post('/api/history/reload', {});
                  } catch (e) {
                    await patchConfig({ historyMode: mode });
                    await post('/api/history/reload', {});
                    throw e;
                  }
                  show(null);
                }, '已切换检索模式')
              }
            >
              {['关闭', '仅观察', '参与诊断'][i]}
            </button>
          ))}
          <button onClick={() => void act(() => post('/api/history/reload', {}), '已重载案例')}>
            重载索引
          </button>
        </div>
        <p>
          审核通过的案例与工作区 history.jsonl
          合并。先审核首条案例或导入文件，再开启检索。仅观察模式记录命中，不改变技能排名。
        </p>
        <div className="studio-row">
          <input placeholder="输入现象，查看相似原因" value={q} onChange={(e) => set(e.target.value)} />
          <button
            onClick={() =>
              void act(
                async () => show((await studio<{ hits: Hit[] }>('search', { text: q })).hits),
                '检索完成',
              )
            }
          >
            检索
          </button>
        </div>
        {hits?.length === 0 && <p>无匹配，请确认知识库已加载。</p>}
        {hits?.map((h) => (
          <div className="review" key={h.id}>
            <b>{h.conclusion}</b>
            <p>
              {h.symptom} · {h.id} · 排序分 {h.score}
            </p>
          </div>
        ))}
      </div>
      <div className="card studio-panel">
        <h3>提交经验</h3>
        <div className="studio-row">
          <input placeholder="故障现象" value={symptom} onChange={(e) => describe(e.target.value)} />
          <input placeholder="实际原因" value={conclusion} onChange={(e) => cause(e.target.value)} />
          <button
            className="solid"
            onClick={() =>
              void act(async () => {
                await studio('submit', { symptom, conclusion });
                describe('');
                cause('');
              }, '已进入审核队列')
            }
          >
            提交审核
          </button>
        </div>
      </div>
      <div className="card studio-panel">
        <h3>复核记录</h3>
        {data?.reviews.length === 0 && <p>暂无反馈，可从已结束的任务详情提交。</p>}
        {data?.reviews
          .slice()
          .reverse()
          .map((r) => (
            <div className="review" key={r.id}>
              <b>{r.symptom}</b>
              <p>{r.conclusion}</p>
              <div className="studio-row">
                <small>
                  {r.state === 'pending' ? '待审核' : r.state === 'approved' ? '已通过' : '已撤下'}
                </small>
                {r.jobId && <button onClick={() => navigate('/jobs/' + r.jobId)}>查看 {r.jobId}</button>}
                {r.state !== 'approved' && (
                  <button onClick={() => void act(() => studio('approve', { id: r.id }))}>
                    审核通过
                  </button>
                )}
                {r.state !== 'rejected' && (
                  <button onClick={() => void act(() => studio('reject', { id: r.id }))}>撤下</button>
                )}
              </div>
            </div>
          ))}
      </div>
    </div>
  );
}
export function ConnectPage() {
  const { data } = useStudio(),
    act = useAction();
  const { data: cfg } = useQuery({ queryKey: ['config'], queryFn: fetchConfig });
  const [raw, set] = useState<string | null>(null);
  const c = cfg?.config as { mcpServers?: unknown[]; agentMode?: string } | undefined;
  const value = raw ?? JSON.stringify(c?.mcpServers ?? [], null, 2);
  return (
    <div className="page studio">
      <div className="ph">
        <div>
          <h1>Agent 与 MCP</h1>
          <p>技能负责识别故障特征，MCP 为 Agent 补充经授权的外部证据。</p>
        </div>
      </div>
      <div className="card studio-panel">
        <h3>运行环境 · {data?.profile.name}</h3>
        <p>
          本地解析 {data?.profile.workers} 路 · Agent 推理上限 {data?.profile.timeoutSeconds} 秒 · 已配置{' '}
          {c?.mcpServers?.length ?? 0} 个 MCP 服务
        </p>
        <div className="studio-row">
          {['skill', 'opencode', 'gateway'].map((m, i) => (
            <button
              key={m}
              className={c?.agentMode === m ? 'selected' : ''}
              onClick={() => void act(() => patchConfig({ agentMode: m }))}
            >
              {['本地规则', 'OpenCode · ACP', 'Gateway · 文本'][i]}
            </button>
          ))}
        </div>
        <p>
          未显式指定时由引擎选择模式。仅 OpenCode 会话传递 MCP 服务列表。Gateway 需配置程序路径与访问令牌。保存配置不代表已连接，请在任务会话流核对实际工具调用与返回。
        </p>
      </div>
      <div className="card studio-panel">
        <h3>会话工具 · MCP</h3>
        <p>
          仅配置可信的只读服务，例如设备手册或故障案例查询。保留空数组可关闭客户端注入。不要在配置里填写密钥。
        </p>
        <label>
          ACP 服务列表
          <textarea rows={10} value={value} onChange={(e) => set(e.target.value)} />
        </label>
        <div className="studio-row">
          <button
            onClick={() =>
              void act(
                async () =>
                  set(
                    JSON.stringify(
                      [...JSON.parse(value), { name: 'site-docs', command: '', args: [], env: [] }],
                      null,
                      2,
                    ),
                  ),
                '请填写实际命令',
              )
            }
          >
            添加本地服务模板
          </button>
          <button onClick={() => set(null)}>放弃编辑</button>
          <button
            className="solid"
            disabled={!cfg}
            onClick={() =>
              void act(async () => {
                const list: unknown = JSON.parse(value);
                if (
                  !Array.isArray(list) ||
                  list.some(
                    (x) => !x || typeof x.name !== 'string' || !x.name.trim() || (!x.command && !x.url),
                  ) ||
                  new Set(list.map((x) => x.name)).size !== list.length
                )
                  throw Error('每个服务需要唯一名称和命令或 URL');
                await patchConfig({ mcpServers: list });
                set(null);
              }, '设置已保存，新会话生效')
            }
          >
            保存配置
          </button>
        </div>
      </div>
      <div className="card studio-panel">
        <h3>现场日志映射</h3>
        {Object.entries(data?.profile.sources ?? {}).map(([k, v]) => (
          <div className="studio-row" key={k}>
            <b>{labels[k] ?? k}</b>
            <code>{v}</code>
          </div>
        ))}
      </div>
    </div>
  );
}

export function Manual() {
  const dlg = useRef<HTMLDialogElement>(null),
    navigate = useNavigate(),
    toast = useToast();
  const [text, set] = useState(''),
    [paths, edit] = useState(''),
    [busy, wait] = useState(false),
    [files, pick] = useState<File[]>([]);
  async function send() {
    wait(true);
    try {
      const names = paths
        .split(/\r?\n/)
        .map((x) => x.trim())
        .filter(Boolean);
      if (files.length + names.length > 16 || files.some((x) => x.size > 1024 * 1024 * 1024))
        throw Error('最多 16 个附件，单文件上传上限 1 GiB，更大文件请放到工作区 logs 目录');
      for (const f of files) {
        const r = await request<{ name: string }>(
          '/api/manual/file?name=' + encodeURIComponent(f.name),
          { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: f },
        );
        names.push(r.name);
      }
      const r = await post<{ id: string }>('/api/manual', { text, files: names });
      dlg.current?.close();
      navigate('/jobs/' + r.id);
    } catch (e) {
      toast.push('err', String(e));
      if (dlg.current) dlg.current.querySelector('output')!.textContent = String(e);
    } finally {
      wait(false);
    }
  }
  return (
    <>
      <button className="btn btn--primary" onClick={() => dlg.current?.showModal()}>
        ＋ 手动诊断
      </button>
      <dialog className="studio studio-panel" ref={dlg}>
        <h2>手动诊断</h2>
        <p>不回传聊天。无附件时检索代码、文档和已启用的知识库。</p>
        <label>
          问题描述
          <textarea
            rows={4}
            value={text}
            onChange={(e) => set(e.target.value)}
            placeholder="描述现象、时间、设备或请求，例如 device=A17"
          />
        </label>
        <label>
          选择日志文件
          <input type="file" multiple onChange={(e) => pick(Array.from(e.target.files ?? []))} />
        </label>
        <small>
          最多 16 个文件，每个可上传 1 GiB。更大文件请用下方工作区路径。
          <br />
          附件副本保存在工作区，使用外部模型前请确认数据范围。
        </small>
        <label>
          工作区 logs 下的日志或解析清单，每行一个
          <textarea
            value={paths}
            onChange={(e) => edit(e.target.value)}
            placeholder="例如 batch01/index.agentdesk.json 或 debug.log"
          />
        </label>
        <output />
        <div className="studio-row">
          <button disabled={busy} onClick={() => dlg.current?.close()}>
            取消
          </button>
          <button className="solid" disabled={busy || !text.trim()} onClick={() => void send()}>
            {busy ? '正在提交…' : '开始诊断'}
          </button>
        </div>
      </dialog>
    </>
  );
}
export function EvidencePanel({ job }: { job: Job }) {
  const go = useNavigate();
  const r = (job as Job & { report?: Report }).report;
  const [filter, choose] = useState(''),
    [reason, set] = useState(''),
    act = useAction();
  const rows = r?.evidence ?? [];
  const [visible, show] = useState(10);
  const filtered = rows.map((e, i) => ({ e, i })).filter(({ e }) => !filter || filter === e.source);
  const selectSource = (value: string) => {
    choose(value);
    show(10);
  };
  const kinds = [...new Set([...Object.keys(labels).slice(0, 7), ...rows.map((x) => x.source)])];
  return (
    <div className="studio card studio-panel diagnosis">
      <h3>
        {job.provisional
          ? '本地初判 · Agent 复核中'
          : job.state === 'done'
            ? '内部诊断 · 待人工核对'
            : '诊断进度'}
        <span className="tag" style={{ marginLeft: 10 }}>
          {r?.findings?.length ? r.skill : '通用取证'}
        </span>
      </h3>
      <div style={{ whiteSpace: 'pre-wrap' }}>
        {job.verdict?.replace(/upload-\d+-\d+\//g, '') || '正在提取本地证据…'}
      </div>
      {r && (
        <>
          <div className="studio-row">
            <button className={!filter ? 'selected' : ''} onClick={() => selectSource('')}>
              全部 {rows.length}
            </button>
            {kinds.map((k) => {
              const count = rows.filter((e) => e.source === k).length;
              return (
                <button
                  key={k}
                  disabled={!count}
                  className={filter === k ? 'selected' : ''}
                  onClick={() => selectSource(k)}
                >
                  {labels[k] ?? k} {count || '无'}
                </button>
              );
            })}
          </div>
          {r.packages?.map((pkg, i) => (
            <p key={i}>
              日志包 {pkg.id} · 解析器 {pkg.parserVersion} · {pkg.count} 个产物 ·{' '}
              {pkg.status === 'ready' ? '解析完成' : '部分解析'}
            </p>
          ))}
          {r.performance && (
            <p>
              已读 {r.performance.files} 个文件 · 缓存命中 {r.performance.cacheHits} · 扫描{' '}
              {r.performance.scanMs} ms · 关联 {r.performance.parseMs} ms
              {r.performance.agentMs ? ' · Agent ' + r.performance.agentMs + ' ms' : ''}
            </p>
          )}
          {r.largeLogs?.slice(0, 5).map((log) => (
            <p key={log.file} style={{ overflowWrap: 'anywhere' }}>
              <strong>{log.file.split('/').pop()}</strong> · 全文扫描 {log.lines.toLocaleString()} 行 ·
              选取 {log.selected.toLocaleString()} 行分析 · 引用原始行号
              {log.clipped > 0 && <span> · {log.clipped} 行过长，已裁剪</span>}
            </p>
          ))}
          {r.largeLogs && r.largeLogs.length > 5 && (
            <small>仅展示前 5 个分块扫描文件，共 {r.largeLogs.length} 个。</small>
          )}
          {(r.truncated.length > 0 || r.unreadable.length > 0) && (
            <p>
              {r.truncated.length > 0 && '旧版尾段相对行号 · ' + r.truncated.join('、') + ' · '}未读取{' '}
              {r.unreadable.slice(0, 5).join('、') || '无'}
              {r.unreadable.length > 5 ? ' 等 ' + r.unreadable.length + ' 项' : ''}
            </p>
          )}
          <div className="ev-list">
            {filtered.slice(0, visible).map(({ e, i }) => (
              <details key={i}>
                <summary>
                  <code>
                    E{i + 1}　{e.file.split('/').pop()}:{e.line}
                  </code>
                  　{e.text.slice(0, 100)}
                </summary>
                <pre>
                  {e.file}:{e.line}
                  {'\n'}
                  {e.text}
                </pre>
                <small>
                  {e.device}　{e.request}　候选关联{' '}
                  {r.links?.[i]?.map((n) => 'E' + n).join(' · ') || '无'}
                </small>
              </details>
            ))}
          </div>
          {filtered.length > 10 && (
            <div className="studio-row">
              {visible < filtered.length && (
                <button onClick={() => show(visible + 10)}>
                  再显示 {Math.min(10, filtered.length - visible)} 条
                </button>
              )}
              {visible > 10 && (
                <button
                  onClick={() => {
                    show(10);
                    document.querySelector('.diagnosis')?.scrollIntoView({ block: 'start' });
                  }}
                >
                  收起证据
                </button>
              )}
              <small>
                已显示 {Math.min(visible, filtered.length)} / {filtered.length}
              </small>
            </div>
          )}
          {r.history?.map((h) => (
            <p key={h.id}>
              相似案例 {h.id}　{h.symptom} → {h.conclusion}
            </p>
          ))}
        </>
      )}
      {job.state === 'done' && (
        <div className="studio-row">
          <input
            aria-label="实际原因"
            value={reason}
            onChange={(e) => set(e.target.value)}
            placeholder="填写已确认的实际原因，选择知识审核或诊断复盘"
          />
          <button
            disabled={!reason.trim()}
            onClick={() =>
              void act(async () => {
                await studio('submit', { jobId: job.id, symptom: job.question, conclusion: reason });
                set('');
              }, '已提交知识库审核')
            }
          >
            提交复核
          </button>
          <button
            className="solid"
            disabled={!reason.trim() || !rows.length}
            onClick={() =>
              void act(async () => {
                const d = await request<{ id: string }>('/api/evolution', {
                  method: 'POST',
                  body: JSON.stringify({ op: 'create', jobId: job.id, truth: reason }),
                });
                set('');
                go('/evolution?id=' + d.id);
              }, '已生成复盘草稿')
            }
          >
            生成复盘草稿
          </button>
        </div>
      )}
    </div>
  );
}
