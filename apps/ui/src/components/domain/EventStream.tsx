import { useEffect, useRef } from 'react';
import type { Job, JobEvent } from '@/lib/types';
import { Icon } from '@/components/ui/Icon';
import { ToolCallCard } from './ToolCallCard';
import { PolicyVerdictCard } from './PolicyVerdictCard';
import { ResultCard } from './ResultCard';
import { RichText } from './RichText';
import { FileFactsCard, SkillCard, ThoughtBlock } from './StreamParts';
import { formatClock } from '@/lib/format';

type ToolResult = Extract<JobEvent, { type: 'tool_result' }>;

/**
 * Renders the ACP turn as a conversation: trigger message → context → assistant
 * text → tool calls with results → policy verdicts → final result card.
 *
 * Tool results are folded back into their originating call card, so the stream
 * reads as a timeline of intents rather than interleaved request/response noise.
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

  const nodes = events.map((ev) => {
    switch (ev.type) {
      case 'state':
        return null;

      case 'trigger': {
        const initial = ev.message.author.name.slice(0, 1);
        return (
          <div className="msg" key={ev.seq}>
            <div className="av av--u">{initial}</div>
            <div className="mbody">
              <div className="mhead">
                <b>{ev.message.author.name}</b>
                <span className="ch">{ev.message.channel}</span>
                <span className="t">{formatClock(ev.at)}</span>
              </div>
              <div className="bubble">
                <RichText text={ev.message.text} />
              </div>
            </div>
          </div>
        );
      }

      case 'context':
        return (
          <div className="ctx" key={ev.seq}>
            <span className="ctx__label">上下文装配</span>
            {ev.items.map((it) => (
              <span
                className={`ctx__item${it.count === 0 ? ' ctx__item--zero' : ''}`}
                key={it.kind}
              >
                <Icon name="layers" size={11} />
                {it.label} <b>{it.count}</b>
              </span>
            ))}
          </div>
        );

      case 'assistant_text':
        return (
          <div className="msg" key={ev.seq}>
            <div className="av av--a">
              <Icon name="pulse" size={14} strokeWidth={2.2} />
            </div>
            <div className="mbody">
              <div className="mhead">
                <b>AgentDesk</b>
                <span className="t">{formatClock(ev.at)}</span>
              </div>
              <div className="a-txt">
                <RichText text={ev.text} />
              </div>
            </div>
          </div>
        );

      case 'tool_call':
        return <ToolCallCard key={ev.seq} call={ev} result={results.get(ev.callId)} />;

      case 'tool_result':
        return callIds.has(ev.callId) ? null : (
          <div className="tool" key={ev.seq}>
            <div className="tool__h">
              <span className="tool__ic">
                <Icon name="terminal" size={11} />
              </span>
              <span className="tool__name">{ev.callId}</span>
              <span className="tool__arg">（无对应请求）</span>
            </div>
          </div>
        );

      case 'policy_decision':
        return <PolicyVerdictCard key={ev.seq} ev={ev} />;

      case 'agent_thought':
        return <ThoughtBlock key={ev.seq} text={ev.text} />;

      case 'file':
        return <FileFactsCard key={ev.seq} file={ev.file} />;

      case 'skill':
        return (
          <SkillCard
            key={ev.seq}
            name={ev.name}
            description={ev.description}
            reason={ev.reason}
            findings={ev.findings}
            steps={ev.steps}
          />
        );

      case 'notice':
        return (
          <div className={`notice${ev.level === 'info' ? ' notice--info' : ''}`} key={ev.seq}>
            <Icon name={ev.level === 'redirect' ? 'arrowRight' : 'message'} size={13} />
            <span>
              <RichText text={ev.text} />
            </span>
          </div>
        );

      case 'result':
        return <ResultCard key={ev.seq} ev={ev} />;

      default:
        return null;
    }
  });

  const running = job.state === 'running' || job.state === 'queued';

  return (
    <div className="stream" ref={scroller} onScroll={onScroll}>
      {nodes}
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
