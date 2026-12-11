import { Navigate, Route, Routes } from 'react-router-dom';
import { AppShell } from '@/components/layout/AppShell';
import { JobsPage } from '@/features/jobs/JobsPage';
import { JobDetailPage } from '@/features/job-detail/JobDetailPage';
import { PolicyPage } from '@/features/policy/PolicyPage';
import { RulesPage } from '@/features/rules/RulesPage';
import { MetricsPage } from '@/features/metrics/MetricsPage';
import { SystemPage } from '@/features/system/SystemPage';

export function AppRoutes() {
  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route index element={<Navigate to="/jobs" replace />} />
        <Route path="/jobs" element={<JobsPage />} />
        <Route path="/jobs/:id" element={<JobDetailPage />} />
        <Route path="/policy" element={<PolicyPage />} />
        <Route path="/rules" element={<RulesPage />} />
        <Route path="/metrics" element={<MetricsPage />} />
        <Route path="/system" element={<SystemPage />} />
        <Route path="*" element={<Navigate to="/jobs" replace />} />
      </Route>
    </Routes>
  );
}
