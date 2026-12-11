import { Fragment, useEffect, useRef } from 'react';
import type { Job, JobEvent } from '@/lib/types';
import { getStreamRenderer, type StreamContext } from './stream/registry';

type ToolResult = Extract<JobEvent, { type: 'tool_result' }>;

/**
 * Renders the ACP turn as a conversation.
 *
 * This component only does two things: build the render context and loop. Every
 * event type maps to a renderer through the registry in `stream/registry.tsx`,
 * so new event kinds never require touching this file.
 */
export function EventStream({ events, job }: { events: JobEvent[]; job: Job }) {
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    const el = scroller.current;
    if (!el || !stick.current) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, [events.length]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  if (events.length === 0) {
    return (
      <div className="stream stream--empty">
        <div className="typing" style={{ paddingLeft: 0, justifyContent: 'center' }}>
          <span className="typing__dots">
            <i />
            <i />
            <i />
          </span>
          {job.state === 'queued' ? '等待空闲 Agent 槽位…' : '正在建立 ACP 会话…'}
        </div>
      </div>
    );
  }

  const results = new Map<string, ToolResult>();
  const callIds = new Set<string>();
  for (const ev of events) {
    if (ev.type === 'tool_result') results.set(ev.callId, ev);
    if (ev.type === 'tool_call') callIds.add(ev.callId);
  }
  const ctx: StreamContext = { job, results, callIds };

  const running = job.state === 'running' || job.state === 'queued';

  return (
    <div className="stream" ref={scroller} onScroll={onScroll}>
      {events.map((ev) => {
        const render = getStreamRenderer(ev.type);
        if (!render) return null;
        const node = render(ev, ctx);
        return node ? <Fragment key={ev.seq}>{node}</Fragment> : null;
      })}

      {running && (
        <div className="typing">
          <span className="typing__dots">
            <i />
            <i />
            <i />
          </span>
          Agent 处理中 · 策略持续自动裁决（不询问人工）
        </div>
      )}
    </div>
  );
}
