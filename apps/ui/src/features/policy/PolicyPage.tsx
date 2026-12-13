import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { Chips, type ChipItem } from '@/components/ui/Chips';
import { Pill, RiskBadge, VerdictPill } from '@/components/ui/Badge';
import { Card, CardHeader } from '@/components/ui/Card';
import { Switch } from '@/components/ui/Switch';
import { StatCard } from '@/components/domain/StatCard';
import { Empty, SkeletonRows } from '@/components/ui/Empty';
import { useDecisions, useFlagDecision, usePolicyRules, useTogglePolicyRule } from './usePolicy';
import { useToast } from '@/store/toast';
import { formatClock, formatDecisionTime, relativeTime } from '@/lib/format';
import type { DecisionOutcome, PolicyVerdict } from '@/lib/types';

const OUTCOME_LABEL: Record<DecisionOutcome, string> = {
  recovered: '已改道恢复',
  blocked: '导致拦截',
  pending: '进行中',
};

export function PolicyPage() {
  const [verdict, setVerdict] = useState<PolicyVerdict | 'all'>('all');
  const toast = useToast();

  const decisionsQuery = useDecisions(verdict);
  const rulesQuery = usePolicyRules();
  const toggle = useTogglePolicyRule();
  const flag = useFlagDecision();

  const data = decisionsQuery.data;
  const stats = data?.stats;
  const decisions = data?.decisions ?? [];
  const rules = rulesQuery.data?.rules ?? [];

  const chips: ChipItem[] = [
    { value: 'all', label: '全部', count: data?.total ?? 0 },
    { value: 'allow', label: '放行', count: stats?.allow ?? 0 },
    { value: 'deny_redirect', label: '改道', count: stats?.redirect ?? 0 },
    { value: 'deny', label: '拒绝', count: stats?.deny ?? 0 },
  ];

  return (
    <div className="page">
      <div className="ph">
        <div className="ph__text">
          <h1>
            策略执行
            <Pill tone="violet" icon="shieldCheck">
              never-ask
            </Pill>
          </h1>
          <p>ACP 权限请求由确定性策略引擎即时裁决，人工不在环路内 —— 此页是唯一的审计入口</p>
        </div>
        <div className="ph__actions">
          <Button
            icon="refresh"
            onClick={() => void decisionsQuery.refetch()}
            disabled={decisionsQuery.isFetching}
          >
            刷新
          </Button>
        </div>
      </div>

      <div className="banner">
        <Icon name="shieldAlert" size={16} />
        <div className="banner__b">
          <b>审批策略已切换为「从不询问人工」。</b>
          每一次 <code>session/request_permission</code> 都由策略引擎同步裁决并立刻返回，
          Agent 不会被阻塞。被拒绝的操作会附带改道指令，让 Agent 改用只读取证；
          若只读路径耗尽，任务标记为 <b>策略拦截</b> 并移交人工。
          <b> 人工介入次数：0</b>。
        </div>
      </div>

      <div className="stats">
        <StatCard
          label="累计裁决"
          value={stats?.total ?? 0}
          detail={<span>中位耗时 {formatDecisionTime(stats?.medianDecidedMs ?? 0)}</span>}
          tone="accent"
          icon="zap"
        />
        <StatCard
          label="自动放行"
          value={stats?.allow ?? 0}
          detail={<span>只读工具与白名单命令</span>}
          tone="ok"
          icon="shieldCheck"
        />
        <StatCard
          label="拒绝并改道"
          value={stats?.redirect ?? 0}
          detail={<span>写操作 / 外联 / 未分类</span>}
          tone="warn"
          icon="shieldAlert"
        />
        <StatCard
          label="拦截后恢复率"
          value={stats ? stats.recoveryRate.toFixed(0) : '—'}
          unit="%"
          detail={<span>改道后仍拿到根因的比例</span>}
          tone="violet"
          icon="chart"
        />
      </div>

      <div className="policy-grid">
        <div>
          <div className="toolbar">
            <Chips
              items={chips}
              value={verdict}
              onChange={(v) => setVerdict(v as PolicyVerdict | 'all')}
              ariaLabel="按裁决筛选"
            />
          </div>

          <div className="table-wrap">
            {decisionsQuery.isLoading ? (
              <SkeletonRows rows={8} height={34} />
            ) : decisions.length === 0 ? (
              <Empty icon="shield" title="没有匹配的裁决记录" />
            ) : (
              <table className="tbl tbl--fixed">
                <thead>
                  <tr>
                    <th style={{ width: 62 }}>时间</th>
                    <th style={{ width: 100 }}>任务</th>
                    <th style={{ width: 104 }}>裁决</th>
                    <th style={{ width: 118 }}>命中规则</th>
                    <th>命令 / 参数</th>
                    <th style={{ width: 60 }}>风险</th>
                    <th style={{ width: 60 }}>耗时</th>
                    <th style={{ width: 88 }}>结果</th>
                    <th style={{ width: 34 }} />
                  </tr>
                </thead>
                <tbody>
                  {decisions.map((d) => (
                    <tr key={d.id}>
                      <td className="meta-sm">{formatClock(d.at)}</td>
                      <td>
                        <Link
                          to={`/jobs/${d.jobId}`}
                          className="mono"
                          style={{ color: 'var(--accent)', whiteSpace: 'nowrap' }}
                        >
                          {d.jobId}
                        </Link>
                      </td>
                      <td>
                        <VerdictPill verdict={d.verdict} />
                      </td>
                      <td>
                        <span className="tag" title={d.ruleId}>
                          {d.ruleLabel}
                        </span>
                      </td>
                      <td>
                        <div className="decision-arg" title={d.arg}>
                          {d.arg}
                        </div>
                      </td>
                      <td>
                        <RiskBadge risk={d.risk} />
                      </td>
                      <td className="meta-sm">{formatDecisionTime(d.decidedInMs)}</td>
                      <td>
                        <span className={`outcome outcome--${d.outcome}`}>
                          {d.outcome === 'recovered' && <Icon name="check" size={10} />}
                          {d.outcome === 'blocked' && <Icon name="ban" size={10} />}
                          {OUTCOME_LABEL[d.outcome]}
                        </span>
                      </td>
                      <td>
                        <button
                          className="icon-btn"
                          style={{ width: 24, height: 24 }}
                          title={d.flagged ? '取消误判标记' : '标记为误判'}
                          onClick={() => {
                            flag.mutate(d.id);
                            toast.push(
                              'warn',
                              d.flagged ? '已取消误判标记' : '已标记为误判，可用于调整规则',
                            );
                          }}
                        >
                          <Icon
                            name="flag"
                            size={12}
                            style={{ color: d.flagged ? 'var(--err)' : 'var(--text-4)' }}
                          />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>

        <Card>
          <CardHeader
            title="策略优先序"
            sub="首个命中生效"
            right={<Pill tone="neutral">{rules.length} 条</Pill>}
          />
          <div className="rule-order">
            {rulesQuery.isLoading
              ? Array.from({ length: 6 }, (_, i) => (
                  <div key={i} style={{ padding: '10px 14px' }}>
                    <div className="skel" style={{ height: 30, borderRadius: 6 }} />
                  </div>
                ))
              : rules.map((r, i) => (
                  <div className="rule-row" key={r.id}>
                    <span className="rule-row__n">{i + 1}</span>
                    <div className="rule-row__c">
                      <div className="rule-row__t">
                        <b>{r.label}</b>
                        <span className="rule-row__id">{r.id}</span>
                        <RiskBadge risk={r.risk} />
                      </div>
                      <div className="rule-row__note">{r.note}</div>
                    </div>
                    <span className="rule-row__hits" title="命中次数">
                      {r.hits} 次
                    </span>
                    <Switch
                      checked={r.enabled}
                      disabled={r.id === 'pr-default' || toggle.isPending}
                      label={`启用 ${r.label}`}
                      onChange={() => {
                        toggle.mutate(r.id);
                        toast.push(
                          r.enabled ? 'warn' : 'ok',
                          `${r.label} 已${r.enabled ? '关闭' : '开启'}，立即生效`,
                        );
                      }}
                    />
                  </div>
                ))}
          </div>
          <div
            style={{
              padding: '10px 14px',
              borderTop: '1px solid var(--border)',
              fontSize: 12.5,
              color: 'var(--text-3)',
              lineHeight: 1.65,
            }}
          >
            兜底规则 <span className="mono">pr-default</span> 不可关闭 —— never-ask
            下必须存在一个确定性的拒绝出口，否则权限请求会静默阻塞 Agent。
            <div style={{ marginTop: 6, color: 'var(--text-4)' }}>
              最后更新 {relativeTime(rulesQuery.dataUpdatedAt)}
            </div>
          </div>
        </Card>
      </div>
    </div>
  );
}


