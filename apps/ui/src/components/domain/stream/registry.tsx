/**
 * Stream renderer registry.
 *
 * `EventStream` used to own a 12-branch switch, so adding one event type meant
 * editing the renderer, the union type, and nothing else told you it was
 * possible. Now each event type registers itself here; the stream is a dumb
 * loop over `getStreamRenderer(type)`.
 *
 * Adding an event type:
 *   1. add it to `JobEvent` in `lib/types.ts`
 *   2. `registerStreamRenderer('my_type', ...)` in this file (or in a feature)
 * Nothing else changes.
 */
import type { ReactNode } from 'react';
import type { Job, JobEvent } from '@/lib/types';
import { Icon } from '@/components/ui/Icon';
import { ToolCallCard } from '../ToolCallCard';
import { PolicyVerdictCard } from '../PolicyVerdictCard';
import { ResultCard } from '../ResultCard';
import { RichText } from '../RichText';
import { FileFactsCard, KnowledgeCard, ConversationCard, SkillCard, ThoughtBlock } from '../StreamParts';
import { formatClock } from '@/lib/format';

type ToolResult = Extract<JobEvent, { type: 'tool_result' }>;

export interface StreamContext {
  job: Job;
  results: Map<string, ToolResult>;
  callIds: Set<string>;
}

export type StreamRenderer = (ev: JobEvent, ctx: StreamContext) => ReactNode;

const registry = new Map<string, StreamRenderer>();

export function registerStreamRenderer(type: string, renderer: StreamRenderer): void {
  registry.set(type, renderer);
}

export function getStreamRenderer(type: string): StreamRenderer | undefined {
  return registry.get(type);
}

export function registeredTypes(): string[] {
  return [...registry.keys()];
}

/* ─────────────────────────── built-in renderers ──────────────────── */

function Avatar({ kind, label }: { kind: 'u' | 'a'; label?: string }) {
  return kind === 'a' ? (
    <div className="av av--a">
      <Icon name="pulse" size={14} strokeWidth={2.2} />
    </div>
  ) : (
    <div className="av av--u">{label}</div>
  );
}

registerStreamRenderer('trigger', (ev) => {
  if (ev.type !== 'trigger') return null;
  return (
    <div className="msg">
      <Avatar kind="u" label={ev.message.author.name.slice(0, 1)} />
      <div className="mbody">
        <div className="mhead">
          <b>{ev.message.author.name}</b>
          <span className="ch">{ev.message.channel}</span>
          <span className="t">{formatClock(ev.at)}</span>
          {ev.message.attachments?.length ? (
            <span className="tag">
              <Icon name="file" size={10} />
              {ev.message.attachments.length} 个附件
            </span>
          ) : null}
        </div>
        <div className="bubble">
          <RichText text={ev.message.text} />
        </div>
      </div>
    </div>
  );
});

registerStreamRenderer('context', (ev) => {
  if (ev.type !== 'context') return null;
  return (
    <div className="ctx">
      <span className="ctx__label">上下文装配</span>
      {ev.items.map((it) => (
        <span className={`ctx__item${it.count === 0 ? ' ctx__item--zero' : ''}`} key={it.kind}>
          <Icon name="layers" size={11} />
          {it.label} <b>{it.count}</b>
        </span>
      ))}
    </div>
  );
});

registerStreamRenderer('assistant_text', (ev) => {
  if (ev.type !== 'assistant_text') return null;
  return (
    <div className="msg">
      <Avatar kind="a" />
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
});

registerStreamRenderer('agent_thought', (ev) =>
  ev.type === 'agent_thought' ? <ThoughtBlock text={ev.text} /> : null,
);

registerStreamRenderer('conversation', (ev) =>
  ev.type === 'conversation' ? (
    <ConversationCard messages={ev.messages} windowMs={ev.windowMs} />
  ) : null,
);

registerStreamRenderer('knowledge', (ev) =>
  ev.type === 'knowledge' ? (
    <KnowledgeCard reason={ev.reason} citations={ev.citations} />
  ) : null,
);

registerStreamRenderer('file', (ev) =>
  ev.type === 'file' ? <FileFactsCard file={ev.file} /> : null,
);

registerStreamRenderer('skill', (ev) =>
  ev.type === 'skill' ? (
    <SkillCard
      name={ev.name}
      description={ev.description}
      reason={ev.reason}
      findings={ev.findings}
      steps={ev.steps}
    />
  ) : null,
);

registerStreamRenderer('tool_call', (ev, ctx) =>
  ev.type === 'tool_call' ? (
    <ToolCallCard call={ev} result={ctx.results.get(ev.callId)} />
  ) : null,
);

registerStreamRenderer('tool_result', (ev, ctx) => {
  if (ev.type !== 'tool_result') return null;
  // folded into the originating call card; only orphan results render standalone
  if (ctx.callIds.has(ev.callId)) return null;
  return (
    <div className="tool">
      <div className="tool__h">
        <span className="tool__ic">
          <Icon name="terminal" size={11} />
        </span>
        <span className="tool__name">{ev.callId}</span>
        <span className="tool__arg">（无对应请求）</span>
      </div>
      <div className="tool__b">
        <pre>{ev.output}</pre>
      </div>
    </div>
  );
});

registerStreamRenderer('policy_decision', (ev) =>
  ev.type === 'policy_decision' ? <PolicyVerdictCard ev={ev} /> : null,
);

registerStreamRenderer('notice', (ev) =>
  ev.type === 'notice' ? (
    <div className={`notice${ev.level === 'info' ? ' notice--info' : ''}`}>
      <Icon name={ev.level === 'redirect' ? 'arrowRight' : 'message'} size={13} />
      <span>
        <RichText text={ev.text} />
      </span>
    </div>
  ) : null,
);

registerStreamRenderer('result', (ev) =>
  ev.type === 'result' ? <ResultCard ev={ev} /> : null,
);

// `state` is structural (drives the header/badge), never rendered inline.
registerStreamRenderer('state', () => null);
