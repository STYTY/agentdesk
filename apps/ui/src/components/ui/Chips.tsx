import { cx } from '@/lib/cn';

export interface ChipItem {
  value: string;
  label: string;
  count?: number;
}

export function Chips({
  items,
  value,
  onChange,
  ariaLabel,
}: {
  items: ChipItem[];
  value: string;
  onChange: (next: string) => void;
  ariaLabel?: string;
}) {
  return (
    <div className="chips" role="tablist" aria-label={ariaLabel}>
      {items.map((it) => (
        <button
          key={it.value}
          role="tab"
          aria-selected={value === it.value}
          className={cx('chip', value === it.value && 'chip--on')}
          onClick={() => onChange(it.value)}
        >
          {it.label}
          {it.count != null && <span className="chip__n">{it.count}</span>}
        </button>
      ))}
    </div>
  );
}
