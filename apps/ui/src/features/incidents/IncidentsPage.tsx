/**
 * 故障归并：把同一 incident 下的任务放在一起看。
 *
 * 后端在投递时就算好了 incidentId（实体交集 + 时间窗，见 handbook §2.16），
 * 这个页面只负责展示，不做任何归并判断——避免"界面和引擎各算一套"。
 */
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Card, CardHeader } from '@/components/ui/Card';
import { Pill } from '@/components/ui/Badge';
import { Chips, type ChipItem } from '@/components/ui/Chips';
import { Empty, SkeletonRows } from '@/components/ui/Empty';
import { StatCard } from '@/components/domain/StatCard';
import { fetchIncidents } from '@/lib/api';
import { formatClock } from '@/lib/format';
import type { Severity } from '@/lib/types';

const SEVERITY_TONE: Record<Severity, 'err' | 'warn' | 'accent'> = {
  critical: 'err',
  high: 'err',
  medium: 'warn',
  low: 'accent',
};

export function IncidentsPage() {
  const [showAll, setShowAll] = useState(false);
  const { data, isLoading, isError, refetch, isFetching } = useQuery({
    queryKey: ['incidents'],
    queryFn: fetchIncidents,
    refetchInterval: 10_000,
    staleTime: 3_000,
  });

  const incidents = data?.incidents ?? [];
  const merged = useMemo(() => incidents.filter((i) => i.merged), [incidents]);
  const jobsMerged = useMemo(
    () => merged.reduce((n, i) => n + i.jobs, 0),
    [merged],
  );
  const visible = showAll ? incidents : merged;

  const chips: ChipItem[] = [
    { value: 'merged', label: '已归并', count: merged.length },
    { value: 'all', label: '全部', count: incidents.length },
  ];

  return (
    <div className="page">
      <div className="ph">
        <div className="ph__text">
          <h1>故障归并</h1>
          <p>
            同一实体的多个任务归成一个 incident；归并规则在投递时计算
            <span className="tag">实体交集 + 时间窗</span>
          </p>
        </div>
      </div>

      <div className="stats" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }}>
        <StatCard
          label="已归并"
          value={String(merged.length)}
          detail={`覆盖 ${jobsMerged} 个任务`}
          icon="pulse"
          tone="ok"
        />
        <StatCard
          label="独立任务"
          value={String(incidents.length - merged.length)}
          detail={`共 ${incidents.length} 条`}
          icon="file"
        />
      </div>

      <Card>
        <CardHeader
          title="归并结果"
          sub={showAll ? '含独立任务' : '仅显示命中同组实体的任务'}
          right={
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <Chips
                items={chips}
                value={showAll ? 'all' : 'merged'}
                onChange={(v) => setShowAll(v === 'all')}
                ariaLabel="筛选归并结果"
              />
              <button
                className="btn btn--sm"
                onClick={() => void refetch()}
                disabled={isFetching}
              >
                刷新
              </button>
            </div>
          }
        />
        {isLoading ? (
          <SkeletonRows rows={4} />
        ) : isError ? (
          <Empty title="读取失败" hint="引擎未启动或接口不可达" />
        ) : visible.length === 0 ? (
          <Empty
            title={showAll ? '还没有任何任务' : '还没有归并记录'}
            hint="incidentMerge 为 off 时这是正常的；改成 shadow/on 后新任务才会带 incidentId"
          />
        ) : (
          <div className="table-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  <th>incident</th>
                  <th>状态</th>
                  <th>任务</th>
                  <th>实体</th>
                  <th>严重度</th>
                  <th>时间范围</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((inc) => (
                  <tr key={inc.id}>
                    <td className="mono">{inc.id}</td>
                    <td>
                      {inc.merged ? (
                        <Pill tone="ok">已归并</Pill>
                      ) : (
                        <Pill tone="neutral">独立</Pill>
                      )}
                    </td>
                    <td>
                      <div className="chips" style={{ gap: 4 }}>
                        {inc.jobIds.slice(0, 4).map((id) => (
                          <Link key={id} className="tag" to={`/jobs/${id}`}>
                            {id}
                          </Link>
                        ))}
                        {inc.jobIds.length > 4 && (
                          <span className="meta-sm">+{inc.jobIds.length - 4}</span>
                        )}
                      </div>
                    </td>
                    <td>
                      {inc.entities.length === 0 ? (
                        <span className="meta-sm">—</span>
                      ) : (
                        <div className="chips" style={{ gap: 4 }}>
                          {inc.entities.slice(0, 3).map((e) => (
                            <span className="tag" key={e}>
                              {e}
                            </span>
                          ))}
                        </div>
                      )}
                    </td>
                    <td>
                      {inc.severity ? (
                        <Pill tone={SEVERITY_TONE[inc.severity]}>{inc.severity}</Pill>
                      ) : (
                        <span className="meta-sm">—</span>
                      )}
                    </td>
                    <td className="mono meta-sm">
                      {formatClock(inc.firstAt)} → {formatClock(inc.lastAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
