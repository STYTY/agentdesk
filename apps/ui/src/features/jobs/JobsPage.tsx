import { Manual } from '@/features/studio/Studio';
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { Chips, type ChipItem } from '@/components/ui/Chips';
import { JobStateBadge, TriggerTag } from '@/components/ui/Badge';
import { StatCard } from '@/components/domain/StatCard';
import { SkeletonRows, Empty } from '@/components/ui/Empty';
import { useJobsQuery } from './useJobs';
import { useMetricsQuery } from '@/features/metrics/useMetrics';
import { useSendDemo } from '@/features/agent/useAgent';
import { formatDuration, formatHM, formatNumber } from '@/lib/format';
import type { Job, JobState } from '@/lib/types';

type Filter = 'all' | JobState;

const FILTERS: { value: Filter; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'running', label: '运行中' },
  { value: 'queued', label: '排队' },
  { value: 'candidate', label: '候选' },
  { value: 'done', label: '完成' },
  { value: 'blocked', label: '策略拦截' },
  { value: 'failed', label: '失败' },
];

export function JobsPage() {
  const navigate = useNavigate();
  const [filter, setFilter] = useState<Filter>('all');
  const [term, setTerm] = useState('');
  const [params, setParams] = useSearchParams();
  const incident = params.get('incident');

  const { data, isLoading, isError, refetch, isFetching } = useJobsQuery();
  const { data: metrics } = useMetricsQuery();
  const sendDemo = useSendDemo();

  const jobs = data?.jobs ?? [];

  const counts = useMemo(() => {
    const acc: Record<string, number> = { all: jobs.length };
    for (const j of jobs) acc[j.state] = (acc[j.state] ?? 0) + 1;
    return acc;
  }, [jobs]);

  const chips: ChipItem[] = FILTERS.map((f) => ({
    value: f.value,
    label: f.label,
    count: counts[f.value] ?? 0,
  }));

  const rows = useMemo(() => {
    const q = term.trim().toLowerCase();
    return jobs.filter((j) => {
      if (incident && j.incidentId !== incident) return false;
      if (filter !== 'all' && j.state !== filter) return false;
      if (!q) return true;
      return [j.id, j.question, j.channel, j.requester.name, j.trigger.label]
        .join(' ')
        .toLowerCase()
        .includes(q);
    });
  }, [jobs, filter, term, incident]);

  const [page,setPage]=useState(0);
  useEffect(()=>setPage(0),[filter,term,incident]);
  const current=Math.min(page,Math.max(0,Math.ceil(rows.length/50)-1));
  const runningCount = jobs.filter((j) => j.state === 'running').length;
  const blockedCount = jobs.filter((j) => j.state === 'blocked').length;

  return (
    <div className="page">
      <div className="ph">
        <div className="ph__text">
          <h1>诊断任务</h1>
          <p>
            自动接收聊天请求，也可直接提交问题和日志
            <span className="tag tag--mention">审批策略 never-ask</span>
          </p>
        </div>
        <div className="ph__actions">
          <Button icon="refresh" onClick={() => void refetch()} disabled={isFetching}>
            刷新
          </Button>
          <Button
            icon="message"
            onClick={() => sendDemo.mutate()}
            disabled={sendDemo.isPending}
            title="模拟聊天软件发一条带日志附件的诊断请求"
          >
            {sendDemo.isPending ? '发送中…' : '模拟消息'}
          </Button>
          <Manual/>
        </div>
      </div>

      <div className="stats">
        <StatCard
          label="今日触发"
          value={formatNumber(metrics?.series.at(-1)?.total ?? 0)}
          detail={<span>过去 14 天 {formatNumber(metrics?.totals.triggers ?? 0)} 次</span>}
          tone="accent"
          icon="zap"
        />
        <StatCard
          label="进行中"
          value={runningCount}
          unit={`/ ${metrics?.capacity??"—"} 槽位`}
          detail={<span>队列 {counts.queued ?? 0} 个等待</span>}
          tone="ok"
          icon="cpu"
        />
        <StatCard
          label="完成率 · 14 天"
          value={metrics ? metrics.totals.successRate.toFixed(1) : '—'}
          unit="%"
          detail={<span>P95 {formatDuration(metrics?.totals.p95 ?? 0)}</span>}
          tone="warn"
          icon="chart"
        />
        <StatCard
          label="策略拦截 · 全部"
          value={blockedCount}
          unit="个任务"
          detail={
            <span>
              14 天恢复率{' '}
              <b style={{ color: 'var(--ok)' }}>
                {metrics ? `${metrics.policy.recoveryRate.toFixed(0)}%` : '—'}
              </b>
            </span>
          }
          tone="violet"
          icon="shield"
        />
      </div>

      <div className="toolbar">
        <Chips
          items={chips}
          value={filter}
          onChange={(v) => setFilter(v as Filter)}
          ariaLabel="按状态筛选"
        />
        <div className="search">
          <Icon name="search" size={13} />
          <input
            placeholder="搜索任务 / 问题 / 频道…"
            value={term}
            onChange={(e) => setTerm(e.target.value)}
            aria-label="搜索任务"
          />
        </div>
      </div>

      {incident && (
        <div className="toolbar" style={{ marginTop: -4 }}>
          <span className="meta-sm">只看归并组</span>
          <span className="tag" style={{ color: 'var(--accent)' }}>
            {incident}
          </span>
          <button
            className="btn btn--sm btn--ghost"
            onClick={() => {
              const next = new URLSearchParams(params);
              next.delete('incident');
              setParams(next, { replace: true });
            }}
          >
            清除
          </button>
        </div>
      )}

      <div className="table-wrap">
        {isLoading ? (
          <SkeletonRows rows={7} height={36} />
        ) : isError ? (
          <Empty icon="alert" title="无法连接引擎" hint="检查诊断引擎 是否在 8021 端口运行" />
        ) : rows.length === 0 ? (
          <Empty icon="search" title="没有匹配的任务" hint="换个筛选条件或清空搜索词" />
        ) : (
          <table className="tbl">
            <thead>
              <tr>
                <th style={{ width: 92 }}>任务</th>
                <th style={{ width: 120 }}>来源</th>
                <th style={{ width: 112 }}>触发</th>
                <th>问题摘要</th>
                <th style={{ width: 110 }}>状态</th>
                <th style={{ width: 96 }}>策略裁决</th>
                <th style={{ width: 72 }}>耗时</th>
                <th style={{ width: 60 }}>时间</th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(current*50,current*50+50).map((j: Job) => (
                <tr
                  key={j.id}
                  className="is-clickable"
                  onClick={() => navigate(`/jobs/${j.id}`)}
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') navigate(`/jobs/${j.id}`);
                  }}
                >
                  <td className="jid">{j.id}</td>
                  <td>
                    <div className="src">
                      <b>{j.channel}</b>
                      <span>{j.requester.name}</span>
                    </div>
                  </td>
                  <td>
                    <TriggerTag kind={j.trigger.kind} label={j.trigger.label} />
                  </td>
                  <td className="q-cell" title={j.question}>
                    {j.kind === 'knowledge' && (
                      <span className="tag tag--keyword" style={{ marginRight: 6 }}>
                        咨询
                      </span>
                    )}
                    {j.visibility !== 'channel' && (
                      <span className="tag tag--manual" style={{ marginRight: 6 }} title="结论仅发送给提问者">
                        仅提问者
                      </span>
                    )}
                    {j.messageCount > 1 && (
                      <span
                        className="tag"
                        style={{ marginRight: 6 }}
                        title={`合并了 ${j.messageCount} 条消息`}
                      >
                        ⊕{j.messageCount}
                      </span>
                    )}
                    {j.question}
                  </td>
                  <td>
                    <JobStateBadge state={j.state} />
                  </td>
                  <td>
                    <PolicyCell job={j} />
                  </td>
                  <td className="meta-sm">{formatDuration(j.durationMs)}</td>
                  <td className="meta-sm">{formatHM(j.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {rows.length>50&&<div className="toolbar" style={{marginTop:12}}>
        <Button disabled={!current} onClick={()=>setPage(current-1)}>上一页</Button>
        {current+1} / {Math.ceil(rows.length/50)} · 共 {rows.length} 条
        <Button disabled={(current+1)*50>=rows.length} onClick={()=>setPage(current+1)}>下一页</Button>
      </div>}
    </div>
  );
}

/** Compact allow/redirect/deny tally — the never-ask policy, per job. */
function PolicyCell({ job }: { job: Job }) {
  const { allow, deny, redirect } = job.policy;
  if (allow + deny + redirect === 0) return <span className="meta-sm">—</span>;

  return (
    <span
      className="row"
      style={{ gap: 6, fontFamily: 'var(--font-mono)', fontSize: 12.5, whiteSpace: 'nowrap' }}
      title={`自动放行 ${allow} · 拒绝并改道 ${redirect} · 自动拒绝 ${deny}`}
    >
      <span style={{ color: 'var(--ok)' }}>放{allow}</span>
      {redirect > 0 && <span style={{ color: 'var(--warn)' }}>改{redirect}</span>}
      {deny > 0 && <span style={{ color: 'var(--err)' }}>拒{deny}</span>}
    </span>
  );
}



