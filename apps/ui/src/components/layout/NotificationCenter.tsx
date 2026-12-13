/** 通知中心抽屉：最近 50 条，未读角标来自 TitleBar。 */
import { useNavigate } from 'react-router-dom';
import { Icon, type IconName } from '@/components/ui/Icon';
import { relativeTime } from '@/lib/format';
import { useNotifications, type NotifyItem } from '@/store/notifications';
import type { ToastTone } from '@/store/toast';

const ICON: Record<ToastTone, IconName> = {
  ok: 'check',
  warn: 'alert',
  err: 'x',
  info: 'message',
};

export function NotificationCenter() {
  const { items, open, setOpen, markRead, markAllRead, unread } = useNotifications();
  const navigate = useNavigate();

  if (!open) return null;

  const openItem = (n: NotifyItem) => {
    markRead(n.id);
    setOpen(false);
    navigate(n.jobId ? `/jobs/${n.jobId}` : '/jobs');
  };

  return (
    <>
      <div className="nc-backdrop" onClick={() => setOpen(false)} />
      <aside className="nc" aria-label="通知中心">
        <div className="nc__h">
          <b>通知</b>
          {unread > 0 && <span className="meta-sm">{unread} 条未读</span>}
          <button className="nc__all" onClick={markAllRead} disabled={unread === 0}>
            全部已读
          </button>
          <button className="nc__x" aria-label="关闭通知中心" onClick={() => setOpen(false)}>
            ×
          </button>
        </div>

        <div className="nc__list">
          {items.length === 0 ? (
            <div className="nc__empty">还没有通知。任务完成后会出现在这里。</div>
          ) : (
            items.map((n) => (
              <button
                key={n.id}
                className={`nc__item${n.read ? '' : ' nc__item--unread'}`}
                onClick={() => openItem(n)}
              >
                <span className={`nc__i nc__i--${n.tone}`}>
                  <Icon name={ICON[n.tone]} size={13} />
                </span>
                <span className="nc__b">
                  <span className="nc__t">
                    {!n.read && <span className="nc__dot" />}
                    {n.title}
                  </span>
                  {n.description && <span className="nc__d">{n.description}</span>}
                  <span className="nc__m">{relativeTime(n.at)}</span>
                </span>
              </button>
            ))
          )}
        </div>

        <div className="nc__f">只保留最近 50 条 · 点击条目打开任务</div>
      </aside>
    </>
  );
}
