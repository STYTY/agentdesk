/**
 * 通知中心（方案 E 三期）。
 *
 * 任务终态通知同时进这里：最近 50 条、未读计数、已读状态。
 * 数据只存在 localStorage，不新增后端表；页面刷新后仍可回看。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type { ToastTone } from './toast';

export interface NotifyItem {
  id: string;
  jobId?: string;
  title: string;
  description?: string;
  tone: ToastTone;
  at: number;
  read: boolean;
}

interface NotificationContextValue {
  items: NotifyItem[];
  unread: number;
  open: boolean;
  add: (item: Omit<NotifyItem, 'at' | 'read'>) => void;
  markRead: (id: string) => void;
  markAllRead: () => void;
  setOpen: (open: boolean) => void;
}

const KEY = 'agentdesk.notify.items';
const MAX = 50;

function load(): NotifyItem[] {
  try {
    const raw = localStorage.getItem(KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.slice(0, MAX) : [];
  } catch {
    return [];
  }
}

const NotificationContext = createContext<NotificationContextValue | null>(null);

export function NotificationProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<NotifyItem[]>(load);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify(items.slice(0, MAX)));
    } catch {
      /* localStorage 不可用：本次会话内仍然可见 */
    }
  }, [items]);

  const add = useCallback((item: Omit<NotifyItem, 'at' | 'read'>) => {
    setItems((prev) => [
      { ...item, at: Date.now(), read: false },
      ...prev.filter((x) => x.id !== item.id),
    ].slice(0, MAX));
  }, []);

  const markRead = useCallback((id: string) => {
    setItems((prev) => prev.map((x) => (x.id === id ? { ...x, read: true } : x)));
  }, []);

  const markAllRead = useCallback(() => {
    setItems((prev) => prev.map((x) => (x.read ? x : { ...x, read: true })));
  }, []);

  const value = useMemo(
    () => ({
      items,
      unread: items.filter((x) => !x.read).length,
      open,
      add,
      markRead,
      markAllRead,
      setOpen,
    }),
    [items, open, add, markRead, markAllRead],
  );

  return (
    <NotificationContext.Provider value={value}>
      {children}
    </NotificationContext.Provider>
  );
}

export function useNotifications(): NotificationContextValue {
  const ctx = useContext(NotificationContext);
  if (!ctx) throw new Error('useNotifications must be used inside <NotificationProvider>');
  return ctx;
}
