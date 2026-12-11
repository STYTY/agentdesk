import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { cx } from '@/lib/cn';
import { Icon, type IconName } from './Icon';

type Variant = 'default' | 'primary' | 'ok' | 'danger' | 'ghost';
type Size = 'md' | 'sm';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  icon?: IconName;
  iconRight?: IconName;
  iconOnly?: boolean;
  children?: ReactNode;
}

const VARIANT: Record<Variant, string> = {
  default: '',
  primary: 'btn--primary',
  ok: 'btn--ok',
  danger: 'btn--danger',
  ghost: 'btn--ghost',
};

export function Button({
  variant = 'default',
  size = 'md',
  icon,
  iconRight,
  iconOnly = false,
  className,
  children,
  type = 'button',
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cx(
        'btn',
        VARIANT[variant],
        size === 'sm' && 'btn--sm',
        iconOnly && 'btn--icon',
        className,
      )}
      {...rest}
    >
      {icon && <Icon name={icon} size={size === 'sm' ? 12 : 13} />}
      {!iconOnly && children}
      {iconRight && <Icon name={iconRight} size={size === 'sm' ? 12 : 13} />}
    </button>
  );
}
