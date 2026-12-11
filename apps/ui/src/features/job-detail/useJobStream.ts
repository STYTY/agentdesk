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
export function useJobStream(jobId: string | undefined) {
  const query = useQuery({
    queryKey: ['job', jobId],
    queryFn: () => fetchJob(jobId as string),
    enabled: !!jobId,
    refetchInterval: 10_000,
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

    const handle = subscribeJobStream(jobId, {
      onEvent: (ev) => {
        if (seen.current.has(ev.seq)) return;
        seen.current.add(ev.seq);
        setLive((prev) => [...prev, ev]);
      },
      onStatus: setStatus,
    });

    return () => handle.close();
  }, [jobId]);

  const events = useMemo<JobEvent[]>(() => {
    const merged = new Map<number, JobEvent>();
    for (const ev of query.data?.events ?? []) merged.set(ev.seq, ev);
    for (const ev of live) merged.set(ev.seq, ev);
    return [...merged.values()].sort((a, b) => a.seq - b.seq);
  }, [query.data?.events, live]);

  return { ...query, events, streamStatus: status };
}
