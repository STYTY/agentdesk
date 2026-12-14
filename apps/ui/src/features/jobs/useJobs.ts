import { useQuery } from '@tanstack/react-query';
import { fetchJobs } from '@/lib/api';

export function useJobsQuery(page=0,state='all',q='',incident='') {
  return useQuery({
    queryKey: ['jobs',page,state,q,incident],
    queryFn: () => fetchJobs({page,state,q,incident}),
    refetchInterval: 4000,
    staleTime: 1500,
  });
}
