import { useEffect } from 'react';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { Card, CardHeader } from '@/components/ui/Card';
import { Switch } from '@/components/ui/Switch';
import { Pill } from '@/components/ui/Badge';
import { MiniBars } from '@/components/domain/Charts';
import { Empty, SkeletonRows } from '@/components/ui/Empty';
import { useDryRun, usePatchTriggerRule, useTriggerRules } from './useRules';
import { useToast } from '@/store/toast';

const KIND_LABEL: Record<string, string> = {
  mention: 'mention',
  keyword: 'keyword',
  schedule: 'schedule',
};

export function RulesPage() {
  const toast = useToast();
  const rulesQuery = useTriggerRules();
  const patch = usePatchTriggerRule();
  const dryRun = useDryRun();

  const rules = rulesQuery.data?.rules ?? [];
  const enabledIds = rules.filter((r) => r.enabled).map((r) => r.id);

  // First dry-run: once rules arrive, plus whenever the enabled set changes.
  useEffect(() => {
    if (rulesQuery.data && !dryRun.isPending) {
      dryRun.mutate(enabledIds);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rulesQuery.dataUpdatedAt]);

  const result = dryRun.data;

  return (
    <div className="page">
      <div className="ph">
        <div className="ph__text">
          <h1>触发规则</h1>
          <p>命中即创建诊断任务；改动热生效，无需重启引擎</p>
        </div>
        <div className="ph__actions">
          <Button
            icon="chart"
            onClick={() => dryRun.mutate(enabledIds)}
            disabled={dryRun.isPending}
          >
            {dryRun.isPending ? '计算中…' : '重新 Dry-run'}
          </Button>
          <Button variant="primary" icon="check" onClick={() => toast.push('ok', '规则已保存并热生效')}>
            保存并生效
          </Button>
        </div>
      </div>

      <div className="rules-grid">
        <div>
          {rulesQuery.isLoading ? (
            <SkeletonRows rows={4} height={90} />
          ) : rules.length === 0 ? (
            <Card>
              <Empty icon="sliders" title="还没有触发规则" />
            </Card>
          ) : (
            <div className="rule-list">
              {rules.map((r) => (
                <div className={`rule${r.enabled ? '' : ' rule--dim'}`} key={r.id}>
                  <div className="rule__t">
                    <b>{r.label}</b>
                    <span className="tag">{KIND_LABEL[r.kind] ?? r.kind}</span>
                    <div className="rule__right">
                      <span className="meta-sm">命中 {r.hits7d} / 7d</span>
                      <Switch
                        checked={r.enabled}
                        disabled={patch.isPending}
                        label={`启用 ${r.label}`}
                        onChange={(next) => {
                          patch.mutate({ id: r.id, patch: { enabled: next } });
                          toast.push(next ? 'ok' : 'warn', `${r.label} 已${next ? '启用' : '停用'}`);
                        }}
                      />
                    </div>
                  </div>
                  <div className="rule__d">{r.detail}</div>

                  {(r.keywords.length > 0 || r.negative.length > 0) && (
                    <div className="rule__m">
                      {r.keywords.map((k) => (
                        <span className="kw" key={k}>
                          {k}
                        </span>
                      ))}
                      {r.negative.map((k) => (
                        <span className="kw kw--neg" key={k}>
                          {k}
                        </span>
                      ))}
                    </div>
                  )}

                  {r.channels.length > 0 && (
                    <div className="rule__m">
                      {r.channels.map((c) => (
                        <span className="tag" key={c}>
                          <Icon name="hash" size={10} />
                          {c}
                        </span>
                      ))}
                    </div>
                  )}

                  {r.kind === 'keyword' && (
                    <div
                      className="meta-sm"
                      style={{ marginTop: 7, display: 'flex', gap: 12, flexWrap: 'wrap' }}
                    >
                      <span>权重阈值 {r.weight}</span>
                      <span>冷却 {r.cooldownSec}s</span>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        <Card>
          <CardHeader
            title="Dry-run 预览"
            sub={`过去 ${result?.windowDays ?? 14} 天`}
            right={
              <Pill tone={dryRun.isPending ? 'neutral' : 'accent'} icon="zap">
                {dryRun.isPending ? '计算中' : '已计算'}
              </Pill>
            }
          />
          {dryRun.isError ? (
            <Empty icon="alert" title="Dry-run 失败" hint="引擎不可达" />
          ) : !result ? (
            <SkeletonRows rows={3} height={40} />
          ) : (
            <>
              <div className="card__b">
                <div className="dryrun__sum">
                  <div className="dryrun__cell">
                    <div className="dryrun__n" style={{ color: 'var(--accent)' }}>
                      {result.wouldTrigger}
                    </div>
                    <div className="dryrun__l">会触发</div>
                  </div>
                  <div className="dryrun__cell">
                    <div className="dryrun__n" style={{ color: 'var(--err)' }}>
                      {result.suspectedFalsePositives}
                    </div>
                    <div className="dryrun__l">疑似误报</div>
                  </div>
                  <div className="dryrun__cell">
                    <div className="dryrun__n">{result.precision.toFixed(1)}</div>
                    <div className="dryrun__l">精确率 %</div>
                  </div>
                </div>

                <div style={{ fontSize: 12.5, color: 'var(--text-3)', marginBottom: 6 }}>
                  每日命中趋势
                </div>
                <MiniBars data={result.series} />
              </div>

              <div className="samples">
                <div
                  style={{
                    padding: '8px 14px 4px',
                    fontSize: 12.5,
                    color: 'var(--text-3)',
                  }}
                >
                  最近匹配样本
                </div>
                {result.samples.map((s) => (
                  <div className="sample" key={s.text}>
                    <span
                      className={`verdict-mini ${s.hit ? 'verdict-mini--hit' : 'verdict-mini--miss'}`}
                    >
                      {s.hit ? '✓' : '✕'}
                    </span>
                    <span className="sample__q" title={s.text}>
                      {s.text}
                    </span>
                    <span className="meta-sm">{s.channel}</span>
                  </div>
                ))}
              </div>
            </>
          )}
        </Card>
      </div>
    </div>
  );
}


