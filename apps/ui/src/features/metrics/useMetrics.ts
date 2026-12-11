import { useQuery } from '@tanstack/react-query';
import { fetchMetrics } from '@/lib/api';

export function useMetricsQuery(range = '14d') {
  return useQuery({
    queryKey: ['metrics', range],
    queryFn: () => fetchMetrics(range),
    refetchInterval: 15_000,
    staleTime: 8000,
  });
}
