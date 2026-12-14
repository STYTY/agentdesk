import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card, CardHeader } from '@/components/ui/Card';
import { Pill } from '@/components/ui/Badge';
import { StatCard } from '@/components/domain/StatCard';
import { BarChart, Donut, HBars, type DonutDatum } from '@/components/domain/Charts';
import { Empty, SkeletonRows } from '@/components/ui/Empty';
import { useMetricsQuery } from './useMetrics';
import { formatDuration, formatNumber } from '@/lib/format';

const STATE_COLOR: Record<string, string> = {
  done: 'var(--ok)',
  failed: 'var(--err)',
  blocked: 'var(--violet)',
  running: 'var(--accent)',
  canceled: 'var(--text-3)',
  queued: 'var(--panel-4)',
};

export function MetricsPage() {
  const [range, setRange] = useState<'7d' | '14d' | '30d'>('14d');
  const { data, isLoading, isError, refetch, isFetching } = useMetricsQuery(range);

  if (isLoading) {
    return (
      <div className="page">
        <div className="ph">
          <div className="ph__text">
            <h1>指标看板</h1>
          </div>
        </div>
        <SkeletonRows rows={4} height={90} />
      </div>
    );
  }

  if (isError || !data) {
    return (
      <div className="page">
        <div className="card">
          <Empty icon="alert" title="指标不可用" hint="引擎未连接" />
        </div>
      </div>
    );
  }

  const donutData: DonutDatum[] = data.states.map((s) => ({
    label: s.label,
    count: s.count,
    color: STATE_COLOR[s.key] ?? 'var(--text-3)',
  }));
  const donutTotal = data.states.reduce((a, s) => a + s.count, 0);

  const bucketTotal = data.durationBuckets.reduce((a, b) => a + b.count, 0) || 1;
  const bucketPct = data.durationBuckets.map((b) => ({
    label: b.label,
    count: b.count,
    pct: Math.round((b.count / bucketTotal) * 100),
  }));

  return (
    <div className="page">
      <div className="ph">
        <div className="ph__text">
          <h1>指标看板</h1>
          <p>触发质量、执行健康度、策略效果与成本</p>
        </div>
        <div className="ph__actions">
          <div className="chips">
            {(['7d', '14d', '30d'] as const).map((r) => (
              <button
                key={r}
                className={`chip${range === r ? ' chip--on' : ''}`}
                onClick={() => setRange(r)}
              >
                {r}
              </button>
            ))}
          </div>
          <Button icon="refresh" onClick={() => void refetch()} disabled={isFetching}>
            刷新
          </Button>
        </div>
      </div>

      <div className="stats">
        <StatCard
          label="触发总数"
          value={formatNumber(data.totals.triggers)}
          detail={<span>近 {range} 累计</span>}
          tone="accent"
          icon="zap"
        />
        <StatCard
          label="终态任务完成率"
          value={data.totals.successRate.toFixed(1)}
          unit="%"
          detail={<span>P95 {formatDuration(data.totals.p95)}</span>}
          tone="ok"
          icon="chart"
        />
        <StatCard
          label="策略拦截率"
          value={data.totals.blockRate.toFixed(1)}
          unit="%"
          detail={
            <span>
              改道恢复 <b style={{ color: 'var(--ok)' }}>{data.policy.recoveryRate.toFixed(0)}%</b>
            </span>
          }
          tone="violet"
          icon="shield"
        />
        <StatCard
          label={'近 ' + range + ' 已记录成本'}
          value={`$${data.totals.costUsd.toFixed(1)}`}
          detail={<span>均 ${data.totals.costPerRun.toFixed(3)} / 次</span>}
          tone="warn"
          icon="database"
        />
      </div>

      {data.scanner && (
        <Card>
          <CardHeader title="日志扫描与缓存" sub="当前引擎 · 随看板刷新" />
          <div className="card__b studio-row">
            <span>读取中 {data.scanner.reading} / 4</span>
            <span>等待读取 {data.scanner.waiting}</span>
            <span>缓存 {data.scanner.cached} 份</span>
            <span>样本占用 {(data.scanner.cacheBytes / 1048576).toFixed(1)} / 32 MiB</span>
          </div>
        </Card>
      )}
      <div className="m-grid m-grid--2">
        <Card>
          <CardHeader title="每日触发量" sub="按北京时间统计" />
          <div className="chart-wrap">
            <BarChart data={data.series} />
          </div>
          <div className="legend">
            <span className="legend__it">
              <span className="legend__sq" style={{ background: 'var(--accent)', opacity: 0.75 }} />
              非失败任务
            </span>
            <span className="legend__it">
              <span className="legend__sq" style={{ background: 'var(--err)', opacity: 0.72 }} />
              失败
            </span>
            <span className="legend__it" style={{ marginLeft: 'auto' }}>
              峰值 {formatNumber(Math.max(...data.series.map((s) => s.total)))}
            </span>
          </div>
        </Card>

        <Card>
          <CardHeader title="当前任务快照" sub="所选周期 · 含策略拦截" />
          {donutData.length === 0 ? (
            <Empty icon="chart" title="暂无数据" />
          ) : (
            <Donut data={donutData} total={donutTotal} />
          )}
        </Card>
      </div>

      <div className="m-grid m-grid--2">
        <Card>
          <CardHeader title="耗时分布" sub="P50 / P95" />
          <HBars
            data={bucketPct}
            footer={
              <div className="footer-stats">
                <span>
                  P50 <b>{formatDuration(data.totals.p50)}</b>
                </span>
                <span>
                  P95 <b>{formatDuration(data.totals.p95)}</b>
                </span>
                <span>
                  均值 <b>{formatDuration(data.totals.avgDurationMs)}</b>
                </span>
              </div>
            }
          />
        </Card>

        <Card>
          <CardHeader
            title="成本 Top 频道"
            right={<Pill tone="neutral">{data.costByChannel.length} 个</Pill>}
          />
          <table className="tbl cost-table">
            <thead>
              <tr>
                <th>频道</th>
                <th style={{ textAlign: 'right', width: 66 }}>任务</th>
                <th style={{ textAlign: 'right', width: 76 }}>Tokens</th>
                <th style={{ textAlign: 'right', width: 70 }}>成本</th>
              </tr>
            </thead>
            <tbody>
              {data.costByChannel.map((c) => (
                <tr key={c.channel}>
                  <td className="mono">{c.channel}</td>
                  <td className="num">{c.jobs}</td>
                  <td className="num">{formatNumber(c.tokens)}</td>
                  <td className="num">${c.cost.toFixed(2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </div>

      <Card>
        <CardHeader
          title="策略引擎效果"
          sub="never-ask 下的自动化质量"
          right={
            <Pill tone="violet" icon="shieldCheck">
              {data.policy.mode}
            </Pill>
          }
        />
        <div className="hbars">
          <div className="hb">
            <span className="hb__nm">放行</span>
            <span className="hb__track">
              <span
                className="hb__fill hb__fill--ok"
                style={{
                  width: `${Math.max(1, (data.policy.allow / Math.max(1, data.policy.total)) * 100)}%`,
                }}
              />
            </span>
            <span className="hb__vl">{data.policy.allow}</span>
          </div>
          <div className="hb">
            <span className="hb__nm">改道</span>
            <span className="hb__track">
              <span
                className="hb__fill hb__fill--warn"
                style={{
                  width: `${Math.max(1, (data.policy.redirect / Math.max(1, data.policy.total)) * 100)}%`,
                }}
              />
            </span>
            <span className="hb__vl">{data.policy.redirect}</span>
          </div>
          <div className="hb">
            <span className="hb__nm">拒绝</span>
            <span className="hb__track">
              <span
                className="hb__fill"
                style={{
                  width: `${Math.max(1, (data.policy.deny / Math.max(1, data.policy.total)) * 100)}%`,
                  background: 'var(--err)',
                }}
              />
            </span>
            <span className="hb__vl">{data.policy.deny}</span>
          </div>
          <div className="footer-stats">
            <span>
              累计裁决 <b>{data.policy.total}</b>
            </span>
            <span>
              中位耗时 <b>{data.policy.medianDecidedMs.toFixed(2)}ms</b>
            </span>
            <span>
              改道恢复率 <b>{data.policy.recoveryRate.toFixed(1)}%</b>
            </span>
            <span>
              人工介入 <b>0</b>
            </span>
          </div>
        </div>
      </Card>
    </div>
  );
}
