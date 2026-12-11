import type { ReactNode } from 'react';
import { Icon, type IconName } from '@/components/ui/Icon';
import { cx } from '@/lib/cn';

export function StatCard({
  label,
  value,
  unit,
  detail,
  tone = 'accent',
  icon,
}: {
  label: string;
  value: ReactNode;
  unit?: string;
  detail?: ReactNode;
  tone?: 'accent' | 'ok' | 'warn' | 'err' | 'violet';
  icon?: IconName;
}) {
  return (
    <div className={cx('stat', `stat--${tone}`)}>
      <div className="stat__k">
        {icon ? <Icon name={icon} size={12} /> : null}
        {label}
      </div>
      <div className="stat__v">
        {value}
        {unit ? <small>{unit}</small> : null}
      </div>
      {detail ? <div className="stat__d">{detail}</div> : null}
    </div>
  );
}
