import type { ReactNode } from 'react';
import { Icon, type IconName } from './Icon';

export function Empty({
  icon = 'layers',
  title,
  hint,
}: {
  icon?: IconName;
  title: ReactNode;
  hint?: ReactNode;
}) {
  return (
    <div className="empty">
      <div className="empty__icon">
        <Icon name={icon} size={16} />
      </div>
      <div>{title}</div>
      {hint ? (
        <div style={{ marginTop: 4, fontSize: 13, color: 'var(--text-4)' }}>{hint}</div>
      ) : null}
    </div>
  );
}

export function Skeleton({
  width = '100%',
  height = 12,
  radius = 4,
}: {
  width?: number | string;
  height?: number | string;
  radius?: number;
}) {
  return (
    <div
      className="skel"
      style={{ width, height, borderRadius: radius }}
      aria-hidden="true"
    />
  );
}

export function SkeletonRows({ rows = 5, height = 34 }: { rows?: number; height?: number }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 13 }}>
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} height={height} />
      ))}
    </div>
  );
}


