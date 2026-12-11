import type { ReactNode } from 'react';
import { cx } from '@/lib/cn';

export function Card({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return <section className={cx('card', className)}>{children}</section>;
}

export function CardHeader({
  title,
  sub,
  right,
}: {
  title: ReactNode;
  sub?: ReactNode;
  right?: ReactNode;
}) {
  return (
    <header className="card__h">
      <h2>{title}</h2>
      {sub ? <span className="sub">{sub}</span> : null}
      {right ? <div className="card__h-right">{right}</div> : null}
    </header>
  );
}

export function CardBody({ children }: { children: ReactNode }) {
  return <div className="card__b">{children}</div>;
}
