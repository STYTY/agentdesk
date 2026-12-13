/**
 * 任务完成通知（方案 E）。
 *
 * 只对"本次会话里发生的状态迁移"弹通知：第一次拿到 jobs 列表时只记基线，
 * 之后 running/queued → done/failed/blocked 才提醒。这样刷新页面不会回放历史任务。
 *
 * 窗口可见且聚焦 → 应用内右下浮层；
 * 窗口失焦/隐藏（托盘）→ 主显示器左下角的自绘通知窗口，失败则退化为浮层。
 */
import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useToast } from '@/store/toast';
import { useNotifications } from '@/store/notifications';
import { isTauri } from '@/lib/notify';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { pushDetachedNotification } from './notifyWindow';
import type { NotifyPayload } from './types';
import type { Job } from '@/lib/types';

const TERMINAL = new Set(['done', 'failed', 'blocked']);

const SUMMARY: Record<string, string> = {
  done: '诊断完成',
  failed: '诊断失败',
  blocked: '需要人工确认',
};

/**
 * 是否应该走"失焦通知窗口"。
 *
 * document.hasFocus() 在 WebView2 里不可靠（窗口被隐藏时仍可能报 true），
 * 以 Tauri 的 isFocused/isVisible 为准；浏览器里退化为 document 状态。
 */
async function shouldDetach(): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const w = getCurrentWindow();
    const [focused, visible] = await Promise.all([w.isFocused(), w.isVisible()]);
    return !focused || !visible;
  } catch {
    return !document.hasFocus() || document.hidden;
  }
}

export function useJobNotifications(jobs: Job[]) {
  const toast = useToast();
  const notifications = useNotifications();
  const navigate = useNavigate();
  const prev = useRef<Map<string, string> | null>(null);

  useEffect(() => {
    const current = new Map(jobs.map((j) => [j.id, j.state]));

    if (!prev.current) {
      // 首次加载时 queries 可能先是空数组，等真正的列表到了再记基线，
      // 否则历史任务会被当成"新完成"一次性刷满通知。
      if (jobs.length === 0) return;
      prev.current = current;
      return;
    }

    const transitions: Job[] = [];
    for (const job of jobs) {
      const was = prev.current.get(job.id);
      // 新出现的任务：如果轮询间隔内已经跑完，也要提醒（否则快速任务会被漏掉）
      if (was === undefined) {
        if (TERMINAL.has(job.state)) transitions.push(job);
        continue;
      }
      if (was === job.state) continue;
      if (TERMINAL.has(job.state) && !TERMINAL.has(was)) transitions.push(job);
    }
    prev.current = current;

    if (transitions.length === 0) return;

    let detached = false;

    const deliver = async (payload: NotifyPayload, addToCenter = true) => {
      if (addToCenter) {
        notifications.add({
          id: payload.id,
          jobId: payload.jobId,
          title: payload.title,
          description: payload.description,
          tone: payload.tone,
        });
      }
      if (detached) {
        const ok = await pushDetachedNotification(payload);
        if (ok) return;
      }
      toast.push({
        tone: payload.tone,
        title: payload.title,
        description: payload.description,
        action: {
          label: payload.actionLabel ?? '查看',
          onClick: () =>
            navigate(payload.jobId ? `/jobs/${payload.jobId}` : '/jobs'),
        },
        duration: payload.tone === 'ok' ? 4000 : 8000,
        key: payload.id,
      });
    };

    void (async () => {
      detached = await shouldDetach();
      // 一次轮询里完成太多：合并成一条，避免刷屏
      if (transitions.length > 2) {
        for (const job of transitions) {
          notifications.add({
            id: `job-${job.id}`,
            jobId: job.id,
            title: `${job.id} ${SUMMARY[job.state] ?? '状态更新'}`,
            description: (job.verdict ?? '').trim().slice(0, 80) || '点击查看诊断结果',
            tone: job.state === 'failed' ? 'err' : job.state === 'blocked' ? 'warn' : 'ok',
          });
        }
        // 通知中心保留逐个任务；浮层只弹一条汇总，避免刷屏
        await deliver(
          {
            id: 'jobs-batch',
            tone: 'ok',
            title: `${transitions.length} 个诊断完成`,
            description: '点击查看任务列表',
            actionLabel: '查看',
          },
          false,
        );
        return;
      }

      for (const job of transitions) {
        const failed = job.state === 'failed';
        const blocked = job.state === 'blocked';
        await deliver({
          id: `job-${job.id}`,
          tone: failed ? 'err' : blocked ? 'warn' : 'ok',
          title: `${job.id} ${SUMMARY[job.state] ?? '状态更新'}`,
          description:
            (job.verdict ?? '').trim().slice(0, 80) ||
            (failed ? '任务失败，请查看详情' : '点击查看诊断结果'),
          actionLabel: '查看',
          jobId: job.id,
        });
      }
    })();
  }, [jobs, navigate, toast, notifications]);
}
