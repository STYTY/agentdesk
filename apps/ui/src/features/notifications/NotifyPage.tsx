/**
 * 通知窗口的内容页（/notify）。
 *
 * 只在 Tauri 的独立通知窗口里加载；浏览器里打开会进入 demo 模式，方便截图。
 */
import { useEffect, useState } from 'react';
import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { Icon, type IconName } from '@/components/ui/Icon';
import { isTauri } from '@/lib/notify';
import type { NotifyPayload } from './types';

const TONE_ICON: Record<NotifyPayload['tone'], IconName> = {
  ok: 'check',
  warn: 'alert',
  err: 'x',
  info: 'message',
};

const DEMO: NotifyPayload = {
  id: 'demo',
  tone: 'ok',
  title: 'JOB-2528 诊断完成',
  description: '连接池耗尽：长事务占用连接 · 2 条证据',
  actionLabel: '查看',
  jobId: 'JOB-2528',
};

export function NotifyPage() {
  const [queue, setQueue] = useState<NotifyPayload[]>([]);
  const [current, setCurrent] = useState<NotifyPayload | null>(null);
  const [paused, setPaused] = useState(false);
  const tauri = isTauri();

  // 透明窗口：去掉页面与 body 的背景
  useEffect(() => {
    if (!tauri) return;
    const html = document.documentElement;
    const body = document.body;
    const prevHtml = html.style.background;
    const prevBody = body.style.background;
    html.style.background = 'transparent';
    body.style.background = 'transparent';
    // 窗口底层由 Rust 的 Acrylic 效果提供模糊灰底；页面保持透明，
    // 让卡片自己的半透明灰叠在模糊层上。
    void getCurrentWebviewWindow()
      .setBackgroundColor([0, 0, 0, 0])
      .catch(() => {});
    return () => {
      html.style.background = prevHtml;
      body.style.background = prevBody;
    };
  }, [tauri]);

  useEffect(() => {
    if (!tauri) {
      setQueue([DEMO]);
      return;
    }
    let un: UnlistenFn | undefined;
    void listen<NotifyPayload>('notify:push', (e) => {
      setQueue((q) => [...q, e.payload]);
    }).then((u) => {
      un = u;
    });
    void emit('notify:ready');
    return () => un?.();
  }, [tauri]);

  useEffect(() => {
    if (current || queue.length === 0) return;
    setCurrent(queue[0]);
    setQueue((q) => q.slice(1));
  }, [current, queue]);

  useEffect(() => {
    if (!current || paused) return;
    const id = window.setTimeout(() => {
      setCurrent(null);
      if (queue.length === 0 && tauri) void getCurrentWindow().hide();
    }, 6000);
    return () => window.clearTimeout(id);
  }, [current, paused, queue.length, tauri]);

  const open = async () => {
    if (!current) return;
    if (tauri) {
      if (current.jobId) await emit('notify:open', { jobId: current.jobId });
      if(queue.length===0) await getCurrentWindow().hide();
    }
    setPaused(false);
    setCurrent(null);
  };

  if (!current) return <div className="notify-page" />;

  return (
    <div className="notify-page">
      <div
        className={`notify-card notify-card--${current.tone}`}
        onMouseEnter={() => setPaused(true)}
        onMouseLeave={() => setPaused(false)}
        onClick={() => void open()}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.target===e.currentTarget && e.key === 'Enter') void open();
        }}
      >
        <span className="notify-card__i">
          <Icon name={TONE_ICON[current.tone]} size={15} />
        </span>
        <div className="notify-card__b">
          <div className="notify-kicker">AgentDesk　·　{current.jobId??"工作台"}{queue.length>0?"　+"+queue.length:""}</div>
          <div className="notify-card__t">{current.title}</div>
          {current.description && (
            <div className="notify-card__d">{current.description}</div>
          )}
          <div className="notify-card__a">{current.actionLabel ?? '查看'} →</div>
        </div>
        <button
          className="notify-card__x"
          aria-label="关闭"
          onClick={(e) => {
            e.stopPropagation();
            setCurrent(null);
            setPaused(false);
            if (tauri && queue.length===0) void getCurrentWindow().hide();
          }}
        >
          ×
        </button>
      </div>
    </div>
  );
}
