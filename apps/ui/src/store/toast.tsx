/**
 * Toast queue — a tiny global store. Toasts are the only cross-page ephemeral
 * UI state we need, so a context + reducer is enough; no state library.
 *
 * Two call styles:
 *   push('ok', '已保存')
 *   push({ tone: 'ok', title: 'JOB-2528 诊断完成', description, action, duration })
 *
 * Cards own their dismiss timer so hover-pause is local to the card; the store
 * only keeps at most 4 items and replaces an existing item with the same key.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useState,
  type ReactNode,
} from 'react';
import { Icon, type IconName } from '@/components/ui/Icon';

export type ToastTone = 'ok' | 'warn' | 'err' | 'info';

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastOptions {
  tone?: ToastTone;
  title: string;
  description?: string;
  action?: ToastAction;
  /** ms; defaults to 4000 (8000 for err/warn) */
  duration?: number;
  /** same key replaces the previous toast instead of stacking */
  key?: string;
}

interface ToastItem {
  id: number;
  tone: ToastTone;
  title: string;
  description?: string;
  action?: ToastAction;
  duration: number;
  key?: string;
}

type Action =
  | { type: 'push'; item: ToastItem }
  | { type: 'drop'; id: number };

function reducer(state: ToastItem[], action: Action): ToastItem[] {
  switch (action.type) {
    case 'push': {
      const rest = action.item.key
        ? state.filter((t) => t.key !== action.item.key)
        : state;
      return [...rest.slice(-3), action.item];
    }
    case 'drop':
      return state.filter((t) => t.id !== action.id);
    default:
      return state;
  }
}

const TONE_ICON: Record<ToastTone, IconName> = {
  ok: 'check',
  warn: 'alert',
  err: 'x',
  info: 'message',
};

function defaultDuration(tone: ToastTone): number {
  if (tone === 'err' || tone === 'warn') return 8000;
  return 4000;
}

interface ToastContextValue {
  push: {
    (tone: ToastTone, text: string, extra?: Partial<Omit<ToastOptions, 'tone' | 'title'>>): void;
    (opts: ToastOptions): void;
  };
}

const ToastContext = createContext<ToastContextValue | null>(null);

let nextId = 1;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, dispatch] = useReducer(reducer, []);

  const push = useCallback((...args: unknown[]) => {
    let item: ToastItem;
    if (typeof args[0] === 'string') {
      const tone = args[0] as ToastTone;
      const text = String(args[1] ?? '');
      const extra = (args[2] ?? {}) as Partial<Omit<ToastOptions, 'tone' | 'title'>>;
      item = {
        id: nextId++,
        tone,
        title: text,
        description: extra.description,
        action: extra.action,
        duration: extra.duration ?? defaultDuration(tone),
        key: extra.key,
      };
    } else {
      const opts = args[0] as ToastOptions;
      const tone = opts.tone ?? 'info';
      item = {
        id: nextId++,
        tone,
        title: opts.title,
        description: opts.description,
        action: opts.action,
        duration: opts.duration ?? defaultDuration(tone),
        key: opts.key,
      };
    }
    dispatch({ type: 'push', item });
  }, []) as ToastContextValue['push'];

  const value = useMemo(() => ({ push }), [push]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toasts" aria-live="polite" aria-atomic="false">
        {toasts.map((t) => (
          <ToastCard
            key={t.id}
            toast={t}
            onClose={() => dispatch({ type: 'drop', id: t.id })}
          />
        ))}
      </div>
    </ToastContext.Provider>
  );
}

function ToastCard({ toast, onClose }: { toast: ToastItem; onClose: () => void }) {
  const [paused, setPaused] = useState(false);
  const clickable = Boolean(toast.action);

  useEffect(() => {
    if (paused) return;
    const id = window.setTimeout(onClose, toast.duration);
    return () => window.clearTimeout(id);
  }, [paused, toast.duration, onClose]);

  const run = () => {
    toast.action?.onClick();
    onClose();
  };

  return (
    <div
      className={`toast toast--${toast.tone}${clickable ? ' toast--click' : ''}`}
      role={clickable ? 'button' : 'status'}
      tabIndex={clickable ? 0 : undefined}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onClick={clickable ? run : undefined}
      onKeyDown={(e) => {
        if (!clickable) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          run();
        }
      }}
    >
      <span className="toast__i">
        <Icon name={TONE_ICON[toast.tone]} size={14} />
      </span>
      <div className="toast__b">
        <div className="toast__title">{toast.title}</div>
        {toast.description && <div className="toast__desc">{toast.description}</div>}
        {toast.action && (
          <button
            className="toast__act"
            onClick={(e) => {
              e.stopPropagation();
              run();
            }}
          >
            {toast.action.label} →
          </button>
        )}
      </div>
      <button
        className="toast__x"
        aria-label="关闭通知"
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
      >
        ×
      </button>
    </div>
  );
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used inside <ToastProvider>');
  return ctx;
}
