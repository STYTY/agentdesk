/**
 * 失焦/托盘时的自绘通知窗口（方案 E 二期）。
 *
 * 不依赖 Windows 原生通知：创建一个无边框、透明、置顶、不进任务栏的
 * WebviewWindow，放在主显示器左下角，窗口内用 NotifyPage 渲染。
 *
 * 首次推送在窗口挂载完成前会先排队，等 `notify:ready` 再从主窗口补发。
 */
import { emit } from '@tauri-apps/api/event';
import { PhysicalPosition } from '@tauri-apps/api/dpi';
import { primaryMonitor } from '@tauri-apps/api/window';
import { WebviewWindow } from '@tauri-apps/api/webviewWindow';
import { isTauri } from '@/lib/notify';
import type { NotifyPayload } from './types';

const W = 380;
const H = 170;

let win: WebviewWindow | null = null;
let creating: Promise<WebviewWindow> | null = null;
let ready = false;
const pending: NotifyPayload[] = [];

async function ensureWindow(): Promise<WebviewWindow> {
  if (win) return win;
  if (creating) return creating;

  creating = (async () => {
    const w = new WebviewWindow('notify', {
      url: 'index.html#/notify',
      width: W,
      height: H,
      minWidth: W,
      maxWidth: W,
      minHeight: 120,
      maxHeight: 420,
      decorations: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      focus: false,
      resizable: false,
      visible: false,
      shadow: false,
    });

    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(
        () => reject(new Error('notify window create timeout')),
        4000,
      );
      void w.once('tauri://created', () => {
        window.clearTimeout(timer);
        resolve();
      });
      void w.once('tauri://error', (e) => {
        window.clearTimeout(timer);
        reject(new Error(String((e as { payload?: unknown }).payload ?? 'window error')));
      });
    });

    win = w;
    return w;
  })();

  try {
    return await creating;
  } finally {
    creating = null;
  }
}

/** 主显示器左下角；用物理坐标，避免 DPI 缩放偏差。 */
async function placeAtPrimaryBottomLeft(w: WebviewWindow) {
  const mon = await primaryMonitor();
  if (!mon) return;
  const s = mon.scaleFactor || 1;
  const ph = Math.round(H * s);
  const margin = Math.round(24 * s);
  const taskbar = Math.round(48 * s);
  const x = mon.position.x + margin;
  const y = mon.position.y + mon.size.height - ph - margin - taskbar;
  await w.setPosition(new PhysicalPosition(x, y));
}

/**
 * 推送一条通知。返回 false 表示不适用（浏览器）或失败，调用方应退化为应用内浮层。
 */
export async function pushDetachedNotification(p: NotifyPayload): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const w = await ensureWindow();
    await placeAtPrimaryBottomLeft(w);
    if (!(await w.isVisible())) await w.show();
    if (ready) {
      await emit('notify:push', p);
    } else {
      pending.push(p);
    }
    return true;
  } catch {
    return false;
  }
}

/** 通知窗口挂载完成后由主窗口调用：补发排队中的通知。 */
export async function flushPendingNotifications(): Promise<void> {
  ready = true;
  while (pending.length > 0) {
    const p = pending.shift();
    if (!p) break;
    try {
      await emit('notify:push', p);
    } catch {
      /* 窗口刚被创建，丢掉这一条比阻塞后续通知好 */
    }
  }
}
