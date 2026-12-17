import { lazy } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { AppShell } from '@/components/layout/AppShell';
import { NotifyPage } from '@/features/notifications/NotifyPage';
import { PAGES } from './pages';

const WORKBENCH_PATH = '/workbench';
const WorkbenchPage = lazy(() =>
  import('@/features/workbench/WorkbenchPage').then((m) => ({ default: m.WorkbenchPage })),
);
const AgentChatPage = lazy(() =>
  import('@/features/workbench/AgentChatPage').then((m) => ({ default: m.AgentChatPage })),
);
const ProactivePage = lazy(() =>
  import('@/features/workbench/ProactivePage').then((m) => ({ default: m.ProactivePage })),
);
const AskPage = lazy(() =>
  import('@/features/workbench/AskPage').then((m) => ({ default: m.AskPage })),
);
const KnowledgeDocsPage = lazy(() =>
  import('@/features/workbench/KnowledgeDocsPage').then((m) => ({ default: m.KnowledgeDocsPage })),
);

/**
 * Routes are derived from the page manifest — adding a screen never touches this
 * file.
 */
export function AppRoutes() {
    return (
      <Routes>
        <Route path="/notify" element={<NotifyPage />} />
        <Route element={<AppShell />}>
        <Route index element={<Navigate to={WORKBENCH_PATH} replace />} />
        <Route path={WORKBENCH_PATH} element={<WorkbenchPage />} />
        <Route path="/agent" element={<AgentChatPage />} />
        <Route path="/proactive" element={<ProactivePage />} />
        <Route path="/ask" element={<AskPage />} />
        <Route path="/knowledge-docs" element={<KnowledgeDocsPage />} />
        {PAGES.map((p) => (
          <Route key={p.id} path={p.path} element={<p.Component />} />
        ))}
        <Route path="*" element={<Navigate to={WORKBENCH_PATH} replace />} />
      </Route>
    </Routes>
  );
}
