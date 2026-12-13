/**
 * 失焦/托盘时的自绘通知窗口（方案 E 二期）。
 *
 * 窗口在 Tauri setup 阶段预创建并隐藏（运行时建窗会卡主线程），位置由 Rust
 * 按主显示器左下角算好；这里只负责显示窗口 + 推送载荷。
 */
import { invoke } from '@tauri-apps/api/core';
import { emit } from '@tauri-apps/api/event';
import { isTauri } from '@/lib/notify';
import type { NotifyPayload } from './types';

/**
 * 推送一条通知。返回 false 表示不适用（浏览器）或失败，调用方应退化为应用内浮层。
 */
export async function pushDetachedNotification(p: NotifyPayload): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    await invoke('show_notify_window');
    await emit('notify:push', p);
    return true;
  } catch {
    return false;
  }
}

/**
 * 兼容旧调用：窗口预创建后不再排队，保留空实现。
 */
export async function flushPendingNotifications(): Promise<void> {}
