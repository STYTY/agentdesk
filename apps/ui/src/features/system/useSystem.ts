import { useQuery } from '@tanstack/react-query';
import { fetchSystem } from '@/lib/api';

export function useSystemQuery() {
  return useQuery({
    queryKey: ['system'],
    queryFn: fetchSystem,
    refetchInterval: 5000,
    staleTime: 2000,
    retry: 1,
  });
}
