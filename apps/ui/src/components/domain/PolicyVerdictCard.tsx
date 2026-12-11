import { Icon } from '@/components/ui/Icon';
import { RiskBadge } from '@/components/ui/Badge';
import { formatDecisionTime } from '@/lib/format';
import type { JobEvent } from '@/lib/types';

type DecisionEvent = Extract<JobEvent, { type: 'policy_decision' }>;

const VARIANT: Record<string, { cls: string; icon: 'shieldCheck' | 'shieldX' | 'shieldAlert'; title: string }> = {
  allow: { cls: 'vcard--allow', icon: 'shieldCheck', title: '策略自动放行' },
  deny: { cls: 'vcard--deny', icon: 'shieldX', title: '策略自动拒绝' },
  deny_redirect: { cls: 'vcard--redirect', icon: 'shieldAlert', title: '策略拒绝并令其改道' },
};

/**
 * Inline verdict card. This replaces the old blocking "waiting for approval"
 * card: it appears the instant the engine decides, and the turn keeps moving.
 */
export function PolicyVerdictCard({ ev }: { ev: DecisionEvent }) {
  const v = VARIANT[ev.verdict] ?? VARIANT.deny;

  return (
    <div className={`vcard ${v.cls}`}>
      <div className="vcard__h">
        <Icon name={v.icon} size={14} />
        {v.title}
        <span className="vcard__rule">{ev.ruleLabel}</span>
        <span className="vcard__ms" title="策略裁决耗时">
          <Icon name="clock" size={10} />
          {formatDecisionTime(ev.decidedInMs)}
        </span>
      </div>
      <div className="vcard__b">
        <div className="vcard__cmd">{ev.arg}</div>
        {ev.reason}
        {ev.redirectHint ? <div className="vcard__hint">{ev.redirectHint}</div> : null}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            marginTop: 9,
            flexWrap: 'wrap',
          }}
        >
          <RiskBadge risk={ev.risk} />
          <span className="meta-sm">0 次人工确认 · 未阻塞</span>
        </div>
      </div>
    </div>
  );
}
