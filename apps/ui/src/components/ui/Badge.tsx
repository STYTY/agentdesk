import type { ReactNode } from 'react';
import { cx } from '@/lib/cn';
import { Icon, type IconName } from './Icon';
import type { JobState, PolicyVerdict, Risk, TriggerKind } from '@/lib/types';

/* ── job state ─────────────────────────────────────────────────── */

const STATE_META: Record<JobState, { label: string; cls: string }> = {
  received: { label: '已接收', cls: 'badge--queued' },
  matched: { label: '已匹配', cls: 'badge--queued' },
  queued: { label: '排队中', cls: 'badge--queued' },
  running: { label: '运行中', cls: 'badge--run' },
  done: { label: '完成', cls: 'badge--done' },
  failed: { label: '失败', cls: 'badge--fail' },
  blocked: { label: '策略拦截', cls: 'badge--blocked' },
  canceled: { label: '已取消', cls: 'badge--cancel' },
  candidate: { label: '候选 · 待确认', cls: 'badge--blocked' },
};

export function stateLabel(state: JobState): string {
  return STATE_META[state]?.label ?? state;
}

export function JobStateBadge({ state }: { state: JobState }) {
  const meta = STATE_META[state] ?? { label: state, cls: 'badge--queued' };
  return (
    <span className={cx('badge', meta.cls)}>
      {state === 'blocked' ? (
        <Icon name="shieldAlert" size={11} />
      ) : (
        <span className="badge__dot" />
      )}
      {meta.label}
    </span>
  );
}

/* ── policy verdict ────────────────────────────────────────────── */

const VERDICT_META: Record<
  PolicyVerdict,
  { label: string; cls: string; icon: IconName }
> = {
  allow: { label: '自动放行', cls: 'vpill--allow', icon: 'shieldCheck' },
  deny: { label: '自动拒绝', cls: 'vpill--deny', icon: 'shieldX' },
  deny_redirect: { label: '拒绝并改道', cls: 'vpill--deny_redirect', icon: 'shieldAlert' },
};

export function verdictLabel(v: PolicyVerdict): string {
  return VERDICT_META[v]?.label ?? v;
}

export function VerdictPill({ verdict }: { verdict: PolicyVerdict }) {
  const meta = VERDICT_META[verdict] ?? VERDICT_META.deny;
  return (
    <span className={cx('vpill', meta.cls)}>
      <Icon name={meta.icon} size={10} />
      {meta.label}
    </span>
  );
}

/* ── risk ──────────────────────────────────────────────────────── */

const RISK_LABEL: Record<Risk, string> = {
  low: 'LOW',
  medium: 'MED',
  high: 'HIGH',
  critical: 'CRIT',
};

export function RiskBadge({ risk }: { risk: Risk }) {
  return <span className={cx('risk', `risk--${risk}`)}>{RISK_LABEL[risk] ?? risk}</span>;
}

/* ── trigger tag ───────────────────────────────────────────────── */

export function TriggerTag({ kind, label }: { kind: TriggerKind; label: string }) {
  return <span className={cx('tag', `tag--${kind}`)}>{label}</span>;
}

/* ── generic pill (used for counts, statuses in headers) ───────── */

export function Pill({
  children,
  tone = 'neutral',
  icon,
}: {
  children: ReactNode;
  tone?: 'neutral' | 'ok' | 'warn' | 'err' | 'accent' | 'violet';
  icon?: IconName;
}) {
  const map = {
    neutral: 'badge--queued',
    ok: 'badge--done',
    warn: 'badge--warn',
    err: 'badge--fail',
    accent: 'badge--run',
    violet: 'badge--blocked',
  } as const;
  return (
    <span className={cx('badge', map[tone])}>
      {icon ? <Icon name={icon} size={11} /> : null}
      {children}
    </span>
  );
}

