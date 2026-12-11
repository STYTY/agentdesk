import { useQuery } from '@tanstack/react-query';
import { fetchJobs } from '@/lib/api';

/**
 * Shared jobs query. The shell (for the blocked badge) and the jobs page use
 * the same cache entry, so filtering in the page costs zero extra requests.
 * A 4s poll keeps the list honest without an SSE connection per page.
 */
export function useJobsQuery() {
  return useQuery({
    queryKey: ['jobs'],
    queryFn: () => fetchJobs(),
    refetchInterval: 4000,
    staleTime: 1500,
  });
}
