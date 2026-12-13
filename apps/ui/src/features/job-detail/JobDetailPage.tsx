import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { JobStateBadge, Pill, RiskBadge, TriggerTag, VerdictPill } from '@/components/ui/Badge';
import { Empty, Skeleton } from '@/components/ui/Empty';
import { EventStream } from '@/components/domain/EventStream';
import { useJobStream } from './useJobStream';
import { EvidenceCard } from './EvidenceCard';
import { DiagnosisFlow } from './DiagnosisFlow';
import { cancelJob, dismissCandidate, promoteCandidate, retryJob } from '@/lib/api';
import { notifyDesktop } from '@/lib/notify';
import { useToast } from '@/store/toast';
import {
  formatClock,
  formatDecisionTime,
  formatDuration,
  formatMoney,
  formatTokens,
} from '@/lib/format';
import type { Job, JobEvent } from '@/lib/types';

type Tab = 'stream' | 'decisions' | 'raw';

interface TimelineItem {
  label: string;
  at: number;
  tone: 'done' | 'warn' | 'cur' | 'blocked' | 'pending';
}

function buildTimeline(job: Job, events: JobEvent[]): TimelineItem[] {
  const items: TimelineItem[] = [];
  const find = <T extends JobEvent['type']>(type: T) =>
    events.find((e) => e.type === type) as Extract<JobEvent, { type: T }> | undefined;

  const trigger = find('trigger');
  if (trigger) items.push({ label: '消息命中 · 创建任务', at: trigger.at, tone: 'done' });

  const ctx = find('context');
  if (ctx) items.push({ label: '上下文装配完成', at: ctx.at, tone: 'done' });

  const firstDecision = find('policy_decision');
  if (firstDecision) {
    items.push({
      label: 'ACP 会话建立 · 首次策略裁决',
      at: firstDecision.at,
      tone: 'done',
    });
  }

  const denials = events.filter(
    (e): e is Extract<JobEvent, { type: 'policy_decision' }> =>
      e.type === 'policy_decision' && e.verdict !== 'allow',
  );
  for (const d of denials.slice(0, 3)) {
    items.push({ label: `策略拒绝 · ${d.ruleLabel}`, at: d.at, tone: 'warn' });
  }

  const result = find('result');
  if (result) {
    items.push({
      label: job.state === 'blocked' ? '部分完成 · 移交人工' : '诊断完成',
      at: result.at,
      tone: job.state === 'blocked' ? 'blocked' : 'done',
    });
  }

  if (job.state === 'blocked' && !result) {
    items.push({
      label: '被策略拦截 · 无只读路径可用',
      at: job.finishedAt ?? Date.now(),
      tone: 'blocked',
    });
  }

  if (job.state === 'failed') {
    items.push({ label: '执行失败', at: job.finishedAt ?? Date.now(), tone: 'warn' });
  }

  if (job.state === 'running' || job.state === 'queued') {
    items.push({ label: '运行中', at: Date.now(), tone: 'cur' });
  }

  if (items.length === 0) {
    items.push({ label: '等待接入', at: job.createdAt, tone: 'pending' });
  }

  return items;
}

export function JobDetailPage() {
  const { id } = useParams<{ id: string }>();
  const toast = useToast();
  const qc = useQueryClient();
  const [tab, setTab] = useState<Tab>('stream');

  const { data, events, isLoading, isError, streamStatus } = useJobStream(id);
  const job = data?.job;
  const decisions = data?.decisions ?? [];

  const cancelMut = useMutation({
    mutationFn: () => cancelJob(id as string),
    onSuccess: () => {
      toast.push('warn', '已向 ACP 会话发送 cancel');
      void qc.invalidateQueries({ queryKey: ['job', id] });
      void qc.invalidateQueries({ queryKey: ['jobs'] });
    },
    onError: (e: Error) => toast.push('err', e.message),
  });

  const retryMut = useMutation({
    mutationFn: () => retryJob(id as string),
    onSuccess: () => {
      toast.push('ok', '任务已重新排队');
      void qc.invalidateQueries({ queryKey: ['job', id] });
      void qc.invalidateQueries({ queryKey: ['jobs'] });
    },
    onError: (e: Error) => toast.push('err', e.message),
  });

  const promoteMut = useMutation({
    mutationFn: () => promoteCandidate(id as string),
    onSuccess: () => {
      toast.push('ok', '已确认开工，任务重新排队');
      void qc.invalidateQueries({ queryKey: ['job', id] });
      void qc.invalidateQueries({ queryKey: ['jobs'] });
      void qc.invalidateQueries({ queryKey: ['candidates'] });
    },
    onError: (e: Error) => toast.push('err', e.message),
  });

  const dismissMut = useMutation({
    mutationFn: () => dismissCandidate(id as string),
    onSuccess: () => {
      toast.push('warn', '已标记为误报（用于调 triage 阈值）');
      void qc.invalidateQueries({ queryKey: ['job', id] });
      void qc.invalidateQueries({ queryKey: ['jobs'] });
      void qc.invalidateQueries({ queryKey: ['candidates'] });
    },
    onError: (e: Error) => toast.push('err', e.message),
  });
  const timeline = useMemo(() => (job ? buildTimeline(job, events) : []), [job, events]);

  // Desktop-only: raise an OS notification when a job lands in a state the
  // operator must look at. The webview keeps running while hidden in the tray.
  const notifiedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!job) return;
    const key = `${job.id}:${job.state}`;
    if (notifiedFor.current === key) return;
    if (job.state === 'blocked') {
      notifiedFor.current = key;
      void notifyDesktop(
        `${job.id} 被策略拦截`,
        job.verdict ?? '只读路径已用尽，需人工接手',
      );
    } else if (job.state === 'done') {
      notifiedFor.current = key;
      void notifyDesktop(`${job.id} 诊断完成`, job.verdict ?? '根因已定位');
    }
  }, [job]);

  if (isLoading) {
    return (
      <div className="page">
        <Skeleton width={200} height={14} />
        <div style={{ height: 16 }} />
        <Skeleton height={400} radius={13} />
      </div>
    );
  }

  if (isError || !job) {
    return (
      <div className="page">
        <div className="card">
          <Empty icon="alert" title="任务不存在或引擎不可达" hint={`任务 ID：${id}`} />
        </div>
      </div>
    );
  }

  const live = streamStatus === 'live';
  const running = job.state === 'running' || job.state === 'queued';

  return (
    <div className="page">
      <div className="crumb">
        <Link to="/jobs" className="back">
          <Icon name="chevronLeft" size={13} />
          诊断任务
        </Link>
        <span className="crumb__sep">/</span>
        <b>{job.id}</b>
        <span className="crumb__sep">·</span>
        <span>{job.channel}</span>
      </div>

      {job.perception && job.perception.risks.length > 0 && (
        <div className="notice notice--warn" style={{ marginBottom: 12 }}>
          <Icon name="alert" size={14} />
          <div>
            <b>输入关联有风险（结论可信度下降）</b>
            <ul style={{ margin: '6px 0 0 16px', padding: 0 }}>
              {job.perception.risks.map((r, i) => (
                <li key={i}>{r}</li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {job.perception && job.perception.attachments.length > 0 && (
        <div className="toolbar" style={{ marginBottom: 12 }}>
          <span className="meta-sm">识别到的日志</span>
          {job.perception.attachments.map((a) => (
            <span
              className="tag"
              key={a.name}
              title={`${a.lines} 行 · ${a.errors} 条错误 · 问题词命中 ${Math.round(
                (job.perception?.entityOverlap ?? 0) * 100,
              )}%`}
            >
              {a.name} · {a.kind}
            </span>
          ))}
        </div>
      )}

      {job.citations.length > 0 && (
        <div className="toolbar" style={{ marginBottom: 12, flexWrap: 'wrap' }}>
          <span className="meta-sm">参考资料</span>
          {job.citations.slice(0, 6).map((c) => (
            <span className="tag" key={`${c.path}:${c.line}`} title={c.snippet}>
              {c.path}:{c.line}
            </span>
          ))}
        </div>
      )}

      <div className="ph" style={{ marginBottom: 14 }}>
        <div className="ph__text">
          <h1 style={{ fontSize: 16 }}>
            {job.question}
          </h1>
          <p>
            <JobStateBadge state={job.state} />
            <TriggerTag kind={job.trigger.kind} label={job.trigger.label} />
            <span className="mono">{job.requester.name}</span>
            <span className="mono" style={{ color: 'var(--text-4)' }}>
              {formatClock(job.createdAt)}
            </span>
            <span
              className="row"
              style={{ gap: 5, fontSize: 13, color: live ? 'var(--ok)' : 'var(--text-4)' }}
            >
              <span className={live ? 'led' : 'led led--idle'} />
              {live ? '事件流已连接' : streamStatus === 'reconnecting' ? '重连中…' : '未连接'}
            </span>
          </p>
        </div>
        <div className="ph__actions">
          <Button
            icon="copy"
            onClick={() => {
              const last = [...events].reverse().find((e) => e.type === 'result');
              const text =
                last && last.type === 'result'
                  ? `${last.title}\n\n根因：${last.rootCause}`
                  : job.question;
              void navigator.clipboard?.writeText(text);
              toast.push('ok', '诊断结果已复制');
            }}
          >
            复制结果
          </Button>
          {running ? (
            <Button
              variant="danger"
              icon="stop"
              onClick={() => cancelMut.mutate()}
              disabled={cancelMut.isPending}
            >
              取消任务
            </Button>
          ) : (
            <Button
              variant="primary"
              icon="refresh"
              onClick={() => retryMut.mutate()}
              disabled={retryMut.isPending}
            >
              重跑诊断
            </Button>
          )}
        </div>
      </div>

      {job.triage && (
        <div className="toolbar" style={{ marginBottom: 12, flexWrap: 'wrap' }}>
          <span className="meta-sm">triage</span>
          <span className="tag" title={job.triage.reasons.join('；')}>
            {job.triage.band} · {job.triage.score.toFixed(2)}
          </span>
          {job.triage.entities.map((e) => (
            <span className="tag" key={e}>
              {e}
            </span>
          ))}
          <span className="meta-sm" style={{ color: 'var(--text-4)' }}>
            {job.triage.reasons.join('；')}
          </span>
        </div>
      )}

      {job.state === 'candidate' && (
        <div className="toolbar" style={{ marginBottom: 12 }}>
          <span className="meta-sm">triage 判为「可能是问题」，需要人工确认后才开工</span>
          <Button
            disabled={promoteMut.isPending || dismissMut.isPending}
            onClick={() => promoteMut.mutate()}
          >
            确认开工
          </Button>
          <Button
            disabled={promoteMut.isPending || dismissMut.isPending}
            onClick={() => dismissMut.mutate()}
          >
            标记误报
          </Button>
        </div>
      )}

      {job.state === 'blocked' && (
        <div className="banner banner--warn" style={{ borderColor: 'var(--violet-line)', background: 'var(--violet-soft)' }}>
          <Icon name="shieldAlert" size={16} style={{ color: 'var(--violet)' }} />
          <div className="banner__b">
            {events.some((e) => e.type === 'notice' && e.text.includes('skill')) ? (
              <>
                <b>没有匹配的技能。</b>当前上下文没有命中任何诊断技能，引擎只返回了原始证据。
                可在 <code>skills/</code> 里补充规则，或换一种更具体的描述。
              </>
            ) : (
              <>
                <b>该任务被策略拦截。</b>Agent 已用尽只读路径，所需证据必须通过写操作获得，而
                <code>never-ask</code> 策略不允许自动放行，也无法转人工确认。已在结论中标注需人工执行的变更。
              </>
            )}
          </div>
        </div>
      )}

      {job.incidentId && (
        <div className="toolbar" style={{ marginBottom: 12 }}>
          <span className="meta-sm">归并组</span>
          <Link
            className="tag"
            to={`/jobs?incident=${encodeURIComponent(job.incidentId)}`}
            title="在任务列表里只看同组任务"
          >
            {job.incidentId}
          </Link>
          <span className="meta-sm" style={{ color: 'var(--text-4)' }}>
            同实体的其他任务已归到一起
          </span>
        </div>
      )}

      <DiagnosisFlow job={job} events={events} />

      {job.state !== 'candidate' && (
        <div style={{ marginBottom: 12 }}>
          <EvidenceCard jobId={job.id} />
        </div>
      )}

      <div className="detail">
        <div className="stream-card">
          <div className="tabs">
            <button
              className={`tab${tab === 'stream' ? ' tab--on' : ''}`}
              onClick={() => setTab('stream')}
            >
              会话流
            </button>
            <button
              className={`tab${tab === 'decisions' ? ' tab--on' : ''}`}
              onClick={() => setTab('decisions')}
            >
              策略裁决 {decisions.length > 0 && `(${decisions.length})`}
            </button>
            <button
              className={`tab${tab === 'raw' ? ' tab--on' : ''}`}
              onClick={() => setTab('raw')}
            >
              事件 JSON
            </button>
            <div className="tabs__right">
              <span className="meta-sm">{events.length} 事件</span>
            </div>
          </div>

          {tab === 'stream' && <EventStream events={events} job={job} />}

          {tab === 'decisions' && (
            <div style={{ maxHeight: 'calc(100vh - 232px)', overflowY: 'auto' }}>
              {decisions.length === 0 ? (
                <Empty icon="shield" title="本任务尚无策略裁决记录" />
              ) : (
                <table className="tbl">
                  <thead>
                    <tr>
                      <th style={{ width: 64 }}>时间</th>
                      <th style={{ width: 96 }}>裁决</th>
                      <th style={{ width: 130 }}>命中规则</th>
                      <th>命令</th>
                      <th style={{ width: 62 }}>耗时</th>
                    </tr>
                  </thead>
                  <tbody>
                    {decisions.map((d) => (
                      <tr key={d.id}>
                        <td className="meta-sm">{formatClock(d.at)}</td>
                        <td>
                          <VerdictPill verdict={d.verdict} />
                        </td>
                        <td>
                          <span className="tag">{d.ruleLabel}</span>
                        </td>
                        <td>
                          <div className="decision-arg" title={d.arg}>
                            {d.arg}
                          </div>
                        </td>
                        <td className="meta-sm">{formatDecisionTime(d.decidedInMs)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {tab === 'raw' && (
            <pre
              style={{
                margin: 0,
                padding: 14,
                fontFamily: 'var(--font-mono)',
                fontSize: 12.5,
                lineHeight: 1.75,
                color: 'var(--text-2)',
                background: 'var(--code-bg)',
                maxHeight: 'calc(100vh - 232px)',
                overflow: 'auto',
              }}
            >
              {JSON.stringify(events, null, 2)}
            </pre>
          )}
        </div>

        <aside className="rail">
          <div className="card">
            <div className="card__h">
              <h2>任务信息</h2>
            </div>
            <div className="kv">
              <div className="row">
                <span className="k">任务 ID</span>
                <span className="v mono">{job.id}</span>
              </div>
              <div className="row">
                <span className="k">状态</span>
                <span className="v">
                  <JobStateBadge state={job.state} />
                </span>
              </div>
              <div className="row">
                <span className="k">触发规则</span>
                <span className="v">{job.trigger.label}</span>
              </div>
              <div className="row">
                <span className="k">类型</span>
                <span className="v">
                  {job.kind === 'knowledge' ? '咨询（代码/文档）' : '日志诊断'}
                  {job.messageCount > 1 && ` · 合并 ${job.messageCount} 条消息`}
                </span>
              </div>
              <div className="row">
                <span className="k">可见性</span>
                <span className="v">
                  {job.visibility === 'channel'
                    ? '频道公开'
                    : job.visibility === 'private'
                      ? '仅提问者'
                      : '受限（仅提问者）'}
                  {job.redacted && ' · 已脱敏'}
                </span>
              </div>
              <div className="row">
                <span className="k">频道</span>
                <span className="v mono">{job.channel}</span>
              </div>
              <div className="row">
                <span className="k">提问者</span>
                <span className="v">
                  {job.requester.name} · {job.requester.id}
                </span>
              </div>
              <div className="row">
                <span className="k">ACP 会话</span>
                <span className="v mono">{job.acpSessionId}</span>
              </div>
              <div className="row">
                <span className="k">Agent</span>
                <span className="v mono">
                  {job.agent} · 槽位 {job.slot}
                </span>
              </div>
              <div className="row">
                <span className="k">Tokens</span>
                <span className="v mono">{formatTokens(job.tokens)}</span>
              </div>
              <div className="row">
                <span className="k">成本</span>
                <span className="v mono">{formatMoney(job.costUsd)}</span>
              </div>
              <div className="row">
                <span className="k">耗时</span>
                <span className="v mono">{formatDuration(job.durationMs)}</span>
              </div>
              <div className="row">
                <span className="k">策略裁决</span>
                <span className="v row" style={{ gap: 6 }}>
                  <Pill tone="ok">放行 {job.policy.allow}</Pill>
                  <Pill tone="warn">改道 {job.policy.redirect}</Pill>
                  <Pill tone="err">拒绝 {job.policy.deny}</Pill>
                </span>
              </div>
            </div>
          </div>

          {job.verdict && (
            <div className="card">
              <div className="card__h">
                <h2>结论摘要</h2>
                {job.severity && <RiskBadge risk={job.severity} />}
              </div>
              <div className="card__b" style={{ fontSize: 13.5, lineHeight: 1.7, color: 'var(--text-2)' }}>
                {job.verdict}
              </div>
            </div>
          )}

          <div className="card">
            <div className="card__h">
              <h2>事件时间线</h2>
            </div>
            <div className="timeline">
              {timeline.map((t, i) => (
                <div
                  className={`tl${t.tone === 'pending' ? ' tl--pending' : ''}`}
                  key={`${t.label}-${i}`}
                >
                  <div className={`tl__dot tl__dot--${t.tone}`} />
                  <div className="tl__c">
                    <b>{t.label}</b>
                    <span>{formatClock(t.at)}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}


