/**
 * Toast queue — a tiny global store. Toasts are the only cross-page ephemeral
 * UI state we need, so a context + reducer is enough; no state library.
 */
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useReducer,
  type ReactNode,
} from 'react';
import { Icon, type IconName } from '@/components/ui/Icon';

export type ToastTone = 'ok' | 'warn' | 'err' | 'info';

interface ToastItem {
  id: number;
  tone: ToastTone;
  text: string;
}

type Action = { type: 'push'; item: ToastItem } | { type: 'drop'; id: number };

function reducer(state: ToastItem[], action: Action): ToastItem[] {
  switch (action.type) {
    case 'push':
      return [...state.slice(-3), action.item];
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

interface ToastContextValue {
  push: (tone: ToastTone, text: string) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

let nextId = 1;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, dispatch] = useReducer(reducer, []);

  const push = useCallback((tone: ToastTone, text: string) => {
    const id = nextId++;
    dispatch({ type: 'push', item: { id, tone, text } });
    window.setTimeout(() => dispatch({ type: 'drop', id }), 2800);
  }, []);

  const value = useMemo(() => ({ push }), [push]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toasts" aria-live="polite" aria-atomic="false">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast--${t.tone}`}>
            <Icon name={TONE_ICON[t.tone]} size={14} />
            <span>{t.text}</span>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used inside <ToastProvider>');
  return ctx;
}
