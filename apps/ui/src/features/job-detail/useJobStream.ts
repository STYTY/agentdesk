import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { fetchJob } from '@/lib/api';
import { subscribeJobStream, type StreamStatus } from '@/lib/sse';
import type { JobEvent } from '@/lib/types';

/**
 * Live job detail: REST for the authoritative snapshot, SSE for the tail.
 *
 * Events are merged by `seq`, so a refetch that already contains an event we
 * received over SSE does not duplicate it. The stream is re-subscribed from
 * `seq+1` whenever the job id changes.
 */
export function useJobStream(jobId: string | undefined, pollMs = 5000) {
  const query = useQuery({
    queryKey: ['job', jobId],
    queryFn: () => fetchJob(jobId as string),
    enabled: !!jobId,
    refetchInterval: q => ['done','blocked','failed','canceled'].includes(q.state.data?.job.state??'') ? false : pollMs,
    staleTime: 3000,
  });

  const [live, setLive] = useState<JobEvent[]>([]);
  const [status, setStatus] = useState<StreamStatus>('connecting');
  const seen = useRef<Set<number>>(new Set());

  useEffect(() => {
    if (!jobId) return;
    setLive([]);
    seen.current = new Set();
    setStatus('connecting');

    let pending: JobEvent[] = [];
    let timer: number | undefined;
    const flush = () => { const batch=pending;pending=[];timer=undefined;setLive(prev=>prev.concat(batch)); };
    const handle = subscribeJobStream(jobId, {
      onEvent: (ev) => {
        if (seen.current.has(ev.seq)) return;
        seen.current.add(ev.seq);
        pending.push(ev); if(timer===undefined)timer=window.setTimeout(flush,60);
      },
      onStatus: setStatus,
    });

    return () => {window.clearTimeout(timer);handle.close()};
  }, [jobId]);

  const events = useMemo<JobEvent[]>(() => {
    const merged = new Map<number, JobEvent>();
    for (const ev of query.data?.events ?? []) merged.set(ev.seq, ev);
    for (const ev of live) merged.set(ev.seq, ev);
    return [...merged.values()].sort((a, b) => a.seq - b.seq);
  }, [query.data?.events, live]);

  return { ...query, events, streamStatus: status };
}
