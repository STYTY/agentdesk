import { Navigate, Route, Routes } from 'react-router-dom';
import { AppShell } from '@/components/layout/AppShell';
import { NotifyPage } from '@/features/notifications/NotifyPage';
import { HOME_PATH, PAGES } from './pages';

/**
 * Routes are derived from the page manifest — adding a screen never touches this
 * file.
 */
export function AppRoutes() {
    return (
      <Routes>
        <Route path="/notify" element={<NotifyPage />} />
        <Route element={<AppShell />}>
        <Route index element={<Navigate to={HOME_PATH} replace />} />
        {PAGES.map((p) => (
          <Route key={p.id} path={p.path} element={<p.Component />} />
        ))}
        <Route path="*" element={<Navigate to={HOME_PATH} replace />} />
      </Route>
    </Routes>
  );
}
