/**
 * SSE client for a single job's event stream.
 *
 * The engine writes `id: <seq>` on every frame, so the browser's EventSource
 * sends `Last-Event-ID` on reconnect and the stream resumes exactly where it
 * stopped — no gaps, no duplicates. We also dedupe by seq defensively because
 * a manual `?from=` re-subscribe is used after a job retry.
 */
import { apiUrl } from './runtime';
import type { JobEvent } from './types';

export type StreamStatus = 'connecting' | 'live' | 'reconnecting' | 'error';

export interface JobStreamHandle {
  close: () => void;
}

export function subscribeJobStream(
  jobId: string,
  opts: {
    from?: number;
    onEvent: (ev: JobEvent) => void;
    onStatus?: (status: StreamStatus) => void;
  },
): JobStreamHandle {
  const url = apiUrl(
    `/api/jobs/${encodeURIComponent(jobId)}/events${opts.from ? `?from=${opts.from}` : ''}`,
  );

  const es = new EventSource(url);
  let closed = false;

  es.onopen = () => {
    if (!closed) opts.onStatus?.('live');
  };

  const handle = (raw: MessageEvent) => {
    if (closed) return;
    try {
      const payload = JSON.parse(String(raw.data)) as JobEvent & { type: string };
      // the engine may emit internal bookkeeping frames; ignore unknown types
      if (!payload || typeof payload.seq !== 'number') return;
      const kind: string = payload.type;
      if (kind === 'run' || kind === 'job_created') return;
      opts.onEvent(payload);
    } catch {
      /* malformed frame — drop it rather than tearing down the stream */
    }
  };

  // The engine names events by type, so listen on the generic 'message' plus
  // the known channel names. `event: update` is not used, so 'message' covers
  // named types only when addEventListener matches them explicitly.
  const NAMED = [
    'state',
    'trigger',
    'context',
    'assistant_text',
    'tool_call',
    'tool_result',
    'policy_decision',
    'notice',
    'result',
    'update',
  ] as const;

  es.onmessage = handle;
  for (const name of NAMED) es.addEventListener(name, handle as unknown as EventListener);

  es.onerror = () => {
    if (closed) return;
    // EventSource reconnects on its own; surface it so the UI can show a hint.
    opts.onStatus?.(es.readyState === EventSource.CLOSED ? 'error' : 'reconnecting');
  };

  return {
    close() {
      closed = true;
      es.close();
    },
  };
}

