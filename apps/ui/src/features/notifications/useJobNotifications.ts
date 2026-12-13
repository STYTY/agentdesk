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
import { isTauri } from '@/lib/notify';
import { pushDetachedNotification } from './notifyWindow';
import type { NotifyPayload } from './types';
import type { Job } from '@/lib/types';

const TERMINAL = new Set(['done', 'failed', 'blocked']);

const SUMMARY: Record<string, string> = {
  done: '诊断完成',
  failed: '诊断失败',
  blocked: '需要人工确认',
};

export function useJobNotifications(jobs: Job[]) {
  const toast = useToast();
  const navigate = useNavigate();
  const prev = useRef<Map<string, string> | null>(null);

  useEffect(() => {
    const current = new Map(jobs.map((j) => [j.id, j.state]));

    if (!prev.current) {
      prev.current = current;
      return;
    }

    const transitions: Job[] = [];
    for (const job of jobs) {
      const was = prev.current.get(job.id);
      if (!was || was === job.state) continue;
      if (TERMINAL.has(job.state) && !TERMINAL.has(was)) transitions.push(job);
    }
    prev.current = current;

    if (transitions.length === 0) return;

    const detached = isTauri() && (!document.hasFocus() || document.hidden);

    const deliver = async (payload: NotifyPayload) => {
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
      // 一次轮询里完成太多：合并成一条，避免刷屏
      if (transitions.length > 2) {
        await deliver({
          id: 'jobs-batch',
          tone: 'ok',
          title: `${transitions.length} 个诊断完成`,
          description: '点击查看任务列表',
          actionLabel: '查看',
        });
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
  }, [jobs, navigate, toast]);
}
