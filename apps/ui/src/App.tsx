import { useState } from 'react';
import { HashRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from '@/store/theme';
import { ToastProvider } from '@/store/toast';
import { NotificationProvider } from '@/store/notifications';
import { AppRoutes } from '@/app/routes';

/**
 * Hash routing (not browser history): the packaged app is loaded from a custom
 * protocol, where path-based routing would 404 on refresh.
 */
export function App() {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            retry: 1,
            refetchOnWindowFocus: false,
            staleTime: 2000,
          },
        },
      }),
  );

  return (
    <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <ToastProvider>
            <NotificationProvider>
              <HashRouter>
                <AppRoutes />
              </HashRouter>
            </NotificationProvider>
          </ToastProvider>
        </ThemeProvider>
    </QueryClientProvider>
  );
}
