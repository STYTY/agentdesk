import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { submitManualDiagnosis } from '@/lib/api';
import { useToast } from '@/store/toast';
import { useWorkbench, type CandidateStatus } from '@/store/workbench';
import { formatClock } from '@/lib/format';

type TabKey = 'pending' | 'confirmed' | 'dismissed' | 'all';

const TABS: { key: TabKey; label: string }[] = [
  { key: 'pending', label: '待确认' },
  { key: 'confirmed', label: '已确认' },
  { key: 'dismissed', label: '已忽略' },
  { key: 'all', label: '全部' },
];

const STATUS_LABEL: Record<CandidateStatus, string> = {
  pending: '待确认',
  confirmed: '已确认',
  dismissed: '已忽略',
};

const STATUS_CLASS: Record<CandidateStatus, string> = {
  pending: 'tag--keyword',
  confirmed: 'tag--mention',
  dismissed: '',
};

export function ProactivePage() {
  const wb = useWorkbench();
  const toast = useToast();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const prefillParam = params.get('prefill');
  const [prefill, setPrefill] = useState<string | null>(prefillParam);
  const [selectedRoutineId, setSelectedRoutineId] = useState(wb.routines[0]?.id ?? '');
  const [tab, setTab] = useState<TabKey>('pending');
  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(null);
  const [showNew, setShowNew] = useState(false);
  const [name, setName] = useState('');
  const [schedule, setSchedule] = useState('每天 09:00');
  const [scope, setScope] = useState('全部设备 / 启动日志');
  const [detector, setDetector] = useState('技能：启动超时');
  const [formError, setFormError] = useState('');

  useEffect(() => {
    if (prefillParam) setPrefill(prefillParam);
  }, [prefillParam]);

  const routineById = (id: string) => wb.routines.find((r) => r.id === id);
  const routineName = (id: string) => routineById(id)?.name ?? '—';
  const lists = useMemo(
    () => wb.candidates.filter((c) => tab === 'all' || c.status === tab),
    [wb.candidates, tab],
  );
  const selectedCandidate =
    wb.candidates.find((c) => c.id === selectedCandidateId) ?? lists[0] ?? null;
  const selectedRoutine = routineById(selectedRoutineId) ?? wb.routines[0] ?? null;

  const switchTab = (next: TabKey) => {
    setTab(next);
    const first = wb.candidates.find((c) => next === 'all' || c.status === next);
    setSelectedCandidateId(first?.id ?? null);
  };

  const submitNewRoutine = () => {
    if (!name.trim()) {
      setFormError('请填写计划名称');
      return;
    }
    wb.addRoutine({
      name: name.trim(),
      schedule: schedule.trim() || '每天 09:00',
      scope: scope.trim() || '全部设备',
      detector: detector.trim() || '技能：默认',
    });
    setShowNew(false);
    setFormError('');
    setName('');
    toast.push('ok', `已创建巡检计划「${name.trim()}」`);
  };

  const commitPrefill = () => {
    if (!prefill) return;
    const id = wb.createWorkbenchCase({
      title: prefill.length > 24 ? `${prefill.slice(0, 24)}…` : prefill,
      symptom: prefill,
      source: '主动诊断带入',
      status: 'running',
      device: '—',
      hypothesis: '待分析',
    });
    setPrefill(null);
    navigate(`/ask?q=${encodeURIComponent(id)}`);
  };

  return (
    <div className="wb-page wb-pro">
      <div className="wb-head wb-head--compact">
        <div>
          <h1>主动诊断</h1>
          <p>巡检计划只产生候选；确认成单前不会创建问题单或对外发送</p>
        </div>
        <div className="wb-head__actions">
          <span className="wb-chip wb-chip--static">
            <Icon name="layers" size={13} />
            {wb.persistence === 'offline' ? '引擎未连接 · 状态仅本会话' : '本地持久化 · 巡检执行为演示'}
          </span>
          <span className="wb-chip wb-chip--static">
            <Icon name="clock" size={13} />
            待确认 {wb.candidates.filter((c) => c.status === 'pending').length}
          </span>
          <Link to="/workbench" className="wb-chip">
            <Icon name="chevronLeft" size={13} />
            命令中心
          </Link>
        </div>
      </div>

      {prefill && (
        <div className="wb-prefill">
          <Icon name="refresh" size={14} />
          <span>
            <b>带来的预填（未提交）</b> · {prefill}
          </span>
          <Button size="sm" variant="primary" icon="play" onClick={commitPrefill}>
            开始定位
          </Button>
          <Button size="sm" onClick={() => setPrefill(null)}>
            清除
          </Button>
        </div>
      )}

      <div className="wb-pro-grid">
        <aside className="wb-col wb-pro-routines">
          <div className="wb-col__h">
            <b>巡检计划</b>
            <span className="wb-col__h-note">{wb.routines.filter((r) => r.enabled).length} 启用</span>
          </div>
          <div className="wb-pro-routines__body">
            {wb.routines.map((r) => (
              <div
                key={r.id}
                className={`wb-routine ${selectedRoutine?.id === r.id ? 'is-active' : ''}`}
                onClick={() => setSelectedRoutineId(r.id)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') setSelectedRoutineId(r.id);
                }}
              >
                <div className="wb-routine__title">
                  <b>{r.name}</b>
                  <span className={`tag ${r.enabled ? 'tag--mention' : ''}`}>{r.enabled ? '启用' : '暂停'}</span>
                </div>
                <p>
                  {r.schedule} · 每 {Math.max(1, Math.round((r.intervalSecs ?? 3600) / 60))} 分钟 · {r.scope}
                  <br />
                  {r.detector} · 上次 {r.last}
                </p>
                <div className="wb-routine__actions">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={r.enabled}
                    aria-label={`${r.enabled ? '暂停' : '启用'} ${r.name}`}
                    className={`wb-switch ${r.enabled ? 'is-on' : ''}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      wb.toggleRoutine(r.id);
                      toast.push('info', `${r.name} 已${r.enabled ? '暂停' : '启用'}`);
                    }}
                  />
                  <Button
                    size="sm"
                    icon="play"
                    onClick={async (e) => {
                      e.stopPropagation();
                      const id = wb.trialRun(r.id);
                      setTab('pending');
                      setSelectedCandidateId(id);
                      toast.push('info', `巡检「${r.name}」试跑：新增候选，正在提交真实诊断…`);
                      try {
                        const res = await submitManualDiagnosis(
                          `主动巡检试跑：${r.name}。范围：${r.scope}；检测器：${r.detector}。请核查设备启动超时与配置读取日志。`,
                        );
                        wb.attachCandidateRealJob(id, res.id);
                        toast.push('ok', `巡检试跑已提交真实诊断 ${res.id}`);
                      } catch (err) {
                        toast.push('err', err instanceof Error ? err.message : '真实巡检试跑提交失败');
                      }
                    }}
                  >
                    试跑
                  </Button>
                </div>
              </div>
            ))}
          </div>
          <div className="wb-col__foot">
            {showNew ? (
              <div className="wb-formcard">
                <b>新建巡检计划</b>
                <p className="wb-muted">巡检只产生候选，不会直接创建问题单或发送消息。</p>
                {formError && <div className="wb-formerror">{formError}</div>}
                <label>
                  计划名称 *
                  <input value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：启动超时巡检" />
                </label>
                <label>
                  触发时间
                  <input value={schedule} onChange={(e) => setSchedule(e.target.value)} />
                </label>
                <label>
                  范围
                  <input value={scope} onChange={(e) => setScope(e.target.value)} />
                </label>
                <label>
                  检测器
                  <input value={detector} onChange={(e) => setDetector(e.target.value)} />
                </label>
                <div className="wb-formcard__actions">
                  <Button size="sm" onClick={() => { setShowNew(false); setFormError(''); }}>
                    取消
                  </Button>
                  <Button size="sm" variant="primary" onClick={submitNewRoutine}>
                    保存计划
                  </Button>
                </div>
              </div>
            ) : (
              <Button size="sm" icon="plus" onClick={() => setShowNew(true)}>
                新建巡检
              </Button>
            )}
          </div>
        </aside>

        <section className="wb-col wb-pro-cands">
          <div className="wb-col__h">
            <b>候选队列</b>
            <div className="wb-tabs wb-tabs--right">
              {TABS.map((t) => (
                <button
                  key={t.key}
                  type="button"
                  className={tab === t.key ? 'is-on' : ''}
                  onClick={() => switchTab(t.key)}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>
          <div className="wb-candlist">
            {lists.length === 0 ? (
              <div className="wb-empty wb-empty--pad">这个分组还没有候选。</div>
            ) : (
              lists.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={`wb-cand ${selectedCandidate?.id === c.id ? 'is-active' : ''}`}
                  onClick={() => setSelectedCandidateId(c.id)}
                >
                  <span className="wb-cand__ic">
                    <Icon name="zap" size={14} />
                  </span>
                  <span className="wb-cand__main">
                    <b>
                      {c.title}
                      <em className={`tag ${STATUS_CLASS[c.status]}`}>{STATUS_LABEL[c.status]}</em>
                      {c.silenced && <em className="tag">已静默</em>}
                    </b>
                    <span>
                      设备 {c.device} · {routineName(c.routineId)} · 命中 {c.hits} 次 · {c.last}
                    </span>
                  </span>
                  <span className="tag tag--keyword">主动巡检</span>
                </button>
              ))
            )}
          </div>
        </section>

        <aside className="wb-col wb-pro-detail">
          <div className="wb-col__h">
            <b>候选详情</b>
            {selectedCandidate && (
              <span className={`tag ${STATUS_CLASS[selectedCandidate.status]}`}>
                {STATUS_LABEL[selectedCandidate.status]}
              </span>
            )}
          </div>
          <div className="wb-ctxbody">
            {!selectedCandidate ? (
              <div className="wb-empty wb-empty--pad">选择一个候选查看详情。</div>
            ) : (
              <>
                <div className="wb-casecard">
                  <span className="wb-mono wb-accent">{selectedCandidate.id}</span>
                  <b>{selectedCandidate.title}</b>
                  <span className="wb-muted">
                    设备 {selectedCandidate.device} · {routineName(selectedCandidate.routineId)} · 命中{' '}
                    {selectedCandidate.hits} 次
                  </span>
                </div>
                {selectedCandidate.realJobId && (
                  <div className="wb-casecard">
                    <span className="wb-mono wb-accent">{selectedCandidate.realJobId}</span>
                    <b>巡检试跑已提交真实诊断</b>
                    <Button size="sm" variant="primary" icon="layers" onClick={() => navigate(`/jobs/${selectedCandidate.realJobId}`)}>
                      打开真实任务
                    </Button>
                  </div>
                )}
                <div className="wb-ctxsec">
                  <h4>证据</h4>
                  <div className="wb-checklist">
                    {selectedCandidate.evidence.map((e) => (
                      <div key={e}>
                        <span className="wb-ok">✓</span>
                        {e}
                      </div>
                    ))}
                  </div>
                </div>
                <div className="wb-ctxsec">
                  <h4>下一步</h4>
                  <p className="wb-muted">
                    确认后才会创建问题单；忽略后进入已忽略列表，可重新打开。当前新模块为本地演示：
                    计划、候选与本地问题单已持久化到当前工作区 SQLite，但巡检执行/证据为合成数据，尚未写入真实引擎 JOB。
                  </p>
                  <div className="wb-actionrow">
                    {selectedCandidate.status === 'pending' && (
                      <>
                        <Button
                          size="sm"
                          variant="primary"
                          onClick={() => {
                            wb.confirmCandidate(selectedCandidate.id);
                            toast.push('ok', '已确认成单，可在查询与问询查看本地问题单');
                          }}
                        >
                          确认成单
                        </Button>
                        <Button
                          size="sm"
                          onClick={() => {
                            wb.dismissCandidate(selectedCandidate.id);
                            toast.push('info', '候选已忽略');
                          }}
                        >
                          忽略
                        </Button>
                        <Button
                          size="sm"
                          onClick={() => {
                            wb.toggleSilence(selectedCandidate.id);
                            toast.push('info', selectedCandidate.silenced ? '已取消静默' : '已静默该候选 24 小时');
                          }}
                        >
                          {selectedCandidate.silenced ? '取消静默' : '静默 24 小时'}
                        </Button>
                      </>
                    )}
                    {selectedCandidate.status === 'confirmed' && (
                      <>
                        {selectedCandidate.caseId && (
                          <Button
                            size="sm"
                            variant="primary"
                            onClick={() => navigate(`/ask?q=${encodeURIComponent(selectedCandidate.caseId!)}`)}
                          >
                            打开问题 {selectedCandidate.caseId}
                          </Button>
                        )}
                        <Button
                          size="sm"
                          onClick={() => {
                            wb.reopenCandidate(selectedCandidate.id);
                            toast.push('info', '候选已重新打开');
                          }}
                        >
                          重新打开
                        </Button>
                      </>
                    )}
                    {selectedCandidate.status === 'dismissed' && (
                      <Button
                        size="sm"
                        onClick={() => {
                          wb.reopenCandidate(selectedCandidate.id);
                          toast.push('info', '候选已重新打开');
                        }}
                      >
                        重新打开
                      </Button>
                    )}
                  </div>
                </div>
                <p className="wb-muted wb-muted--small">
                  {selectedCandidate.last === '刚刚' ? `更新于 ${formatClock(Date.now())}` : `最近命中 ${selectedCandidate.last}`}
                </p>
              </>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
