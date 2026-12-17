import { Suspense, useEffect } from 'react';
import { Outlet, useNavigate } from 'react-router-dom';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { TitleBar } from './TitleBar';
import { WorkbenchSidebar } from './WorkbenchSidebar';
import { StatusBar } from './StatusBar';
import { NotificationCenter } from './NotificationCenter';
import { useJobsQuery } from '@/features/jobs/useJobs';
import { useSystemQuery } from '@/features/system/useSystem';
import { useJobNotifications } from '@/features/notifications/useJobNotifications';
import { flushPendingNotifications } from '@/features/notifications/notifyWindow';
import { isTauri } from '@/lib/notify';

/**
 * App shell: titlebar / sidebar / outlet / statusbar.
 *
 * Shell-level data (pool occupancy, blocked count) is fetched once here and
 * shared through React Query's cache — pages re-use the same keys.
 */
export function AppShell() {
  const navigate = useNavigate();
  const { data: system, isError } = useSystemQuery();
  const { data: jobsData } = useJobsQuery();

  const jobs = jobsData?.jobs ?? [];
  useJobNotifications(jobs);

  // 通知窗口发来的“打开任务”，以及它就绪后补发排队的通知
  useEffect(() => {
    if (!isTauri()) return;
    let unOpen: UnlistenFn | undefined;
    let unReady: UnlistenFn | undefined;
    void listen<{ jobId?: string }>('notify:open', (e) => {
      const w = getCurrentWindow();
      void w.show();
      void w.unminimize();
      void w.setFocus();
      if (e.payload?.jobId) navigate(`/jobs/${e.payload.jobId}`);
    }).then((u) => {
      unOpen = u;
    });
    void listen('notify:ready', () => {
      void flushPendingNotifications();
    }).then((u) => {
      unReady = u;
    });
    return () => {
      unOpen?.();
      unReady?.();
    };
  }, [navigate]);
  const blockedCount = jobsData?.counts.blocked ?? 0;

  const poolBusy = system?.pool.filter((s) => s.state === 'busy').length ?? 0;
  const poolCapacity = system?.pool.length ?? 4;
  const queueDepth = system?.queue.depth ?? 0;
  const cliLatency = system?.cli.latencyMs ?? 0;
  const engineOk = !isError && !!system;
  const policyMode = system?.policy.mode ?? 'never_ask';

  return (
    <div className="app">
      <TitleBar engineOk={engineOk} policyMode={policyMode} />
      <div className="app__body">
        <WorkbenchSidebar
          blockedCount={blockedCount}
          poolBusy={poolBusy}
          poolCapacity={poolCapacity}
        />
        <main className="app__main">
          <Suspense
            fallback={
              <div className="page">
                <div className="card">
                  <div className="card__b">加载工作台…</div>
                </div>
              </div>
            }
          >
            <Outlet />
          </Suspense>
        </main>
      </div>
        <StatusBar
        engineOk={engineOk}
        poolBusy={poolBusy}
        poolCapacity={poolCapacity}
        queueDepth={queueDepth}
          cliLatency={cliLatency}
        />
        <NotificationCenter />
      </div>
  );
}
