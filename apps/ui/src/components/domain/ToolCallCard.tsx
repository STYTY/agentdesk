import type { ComponentProps } from 'react';
import { useState } from 'react';
import { cx } from '@/lib/cn';
import { Icon } from '@/components/ui/Icon';
import { formatDuration } from '@/lib/format';
import type { JobEvent } from '@/lib/types';

type ToolCall = Extract<JobEvent, { type: 'tool_call' }>;
type ToolResult = Extract<JobEvent, { type: 'tool_result' }>;

const TOOL_ICON: Record<ToolCall['toolClass'], ComponentProps<typeof Icon>['name']> = {
  read: 'file',
  write: 'external',
  network: 'network',
  exec: 'terminal',
};

export function ToolCallCard({ call, result }: { call: ToolCall; result?: ToolResult }) {
  const [open, setOpen] = useState(false);

  return (
    <div className={cx('tool', open && 'is-open')}>
      <button
        className="tool__h"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={`工具调用 ${call.name}`}
      >
        <span className="tool__ic">
          <Icon name={TOOL_ICON[call.toolClass] ?? 'terminal'} size={11} />
        </span>
        <span className="tool__name">{call.name}</span>
        <span className="tool__arg">{call.arg}</span>
        <span className="tool__meta">
          {result ? (
            <>
              <span className="ok-dot" />
              {result.exitCode === 0 ? '0' : `exit ${result.exitCode}`} ·{' '}
              {formatDuration(result.durationMs)}
            </>
          ) : (
            '运行中…'
          )}
        </span>
        <Icon name="chevronRight" size={11} className="tool__chev" />
      </button>
      <div className="tool__b">
        <pre>{result ? result.output : '等待输出…'}</pre>
      </div>
    </div>
  );
}
