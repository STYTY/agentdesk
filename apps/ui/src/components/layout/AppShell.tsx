import { Outlet } from 'react-router-dom';
import { TitleBar } from './TitleBar';
import { Sidebar } from './Sidebar';
import { StatusBar } from './StatusBar';
import { useJobsQuery } from '@/features/jobs/useJobs';
import { useSystemQuery } from '@/features/system/useSystem';

/**
 * App shell: titlebar / sidebar / outlet / statusbar.
 *
 * Shell-level data (pool occupancy, blocked count) is fetched once here and
 * shared through React Query's cache — pages re-use the same keys.
 */
export function AppShell() {
  const { data: system, isError } = useSystemQuery();
  const { data: jobsData } = useJobsQuery();

  const jobs = jobsData?.jobs ?? [];
  const blockedCount = jobs.filter((j) => j.state === 'blocked').length;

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
        <Sidebar
          blockedCount={blockedCount}
          poolBusy={poolBusy}
          poolCapacity={poolCapacity}
        />
        <main className="app__main">
          <Outlet />
        </main>
      </div>
      <StatusBar
        engineOk={engineOk}
        poolBusy={poolBusy}
        poolCapacity={poolCapacity}
        queueDepth={queueDepth}
        cliLatency={cliLatency}
      />
    </div>
  );
}
