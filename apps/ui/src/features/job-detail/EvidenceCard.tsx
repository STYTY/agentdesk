/**
 * 日志证据：把快照里的 logpack 视图摊开给用户看。
 *
 * 之前这些信息只存在于磁盘上的 snapshots/<id>.json，界面看不到——异地 agent
 * 加了新 parser 之后无法确认"到底解析出了什么"。这里按需拉
 * GET /api/jobs/{id}/snapshot，不改变任务执行路径。
 */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Card, CardHeader } from '@/components/ui/Card';
import { Empty, SkeletonRows } from '@/components/ui/Empty';
import { ApiError, fetchJobSnapshot } from '@/lib/api';
import { formatClock } from '@/lib/format';
import type { JobSnapshot, LogpackLine } from '@/lib/types';

const LEVEL_TONE: Record<string, string> = {
  error: 'var(--err)',
  warn: 'var(--warn)',
  info: 'var(--text-2)',
  debug: 'var(--text-3)',
};

function lineTime(line: LogpackLine): string {
  return line.ts ? formatClock(line.ts) : '—';
}

export function EvidenceCard({ jobId }: { jobId: string }) {
  const [open, setOpen] = useState(false);
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['job-snapshot', jobId],
    queryFn: () => fetchJobSnapshot(jobId),
    enabled: open,
    retry: false,
    staleTime: 60_000,
  });

  const snapshot = data as JobSnapshot | undefined;
  const logpack = snapshot?.derived?.logpack ?? null;
  const evidence = snapshot?.derived?.evidence;
  const history = snapshot?.derived?.history ?? [];
  const routing = snapshot?.derived?.skillRouting;
  const notFound = isError && error instanceof ApiError && error.status === 404;

  return (
    <Card className="card--evidence">
      <CardHeader
        title="日志证据"
        sub="来自任务快照，只读"
        right={
          <button className="btn btn--sm" onClick={() => setOpen((v) => !v)}>
            {open ? '收起' : '查看证据'}
          </button>
        }
      />

      {open && isLoading && <SkeletonRows rows={3} height={18} />}

      {open && notFound && (
        <Empty
          title="快照尚未生成"
          hint="任务还没结束，或 snapshotEnabled 被关掉了"
        />
      )}

      {open && isError && !notFound && (
        <Empty title="读取快照失败" hint="检查引擎是否在运行" />
      )}

      {open && snapshot && !logpack && history.length === 0 && !notFound && (
        <Empty title="没有多日志证据" hint="单附件或 logpackEnabled=false 时这是正常的" />
      )}

      {open && routing && (
        <div className="card__b" style={{ padding: '0 14px 6px' }}>
          <div className="meta-sm">
            技能路由：{routing.chosen ?? '未选中'}
            {routing.ambiguous ? ` · 歧义（分差 ${routing.margin}）` : ''}
            {routing.candidates.length > 1
              ? ` · 候选 ${routing.candidates
                  .slice(0, 2)
                  .map((c) => `${c.skillId}(${c.score})`)
                  .join(' / ')}`
              : ''}
          </div>
        </div>
      )}

      {open && history.length > 0 && (
        <div className="card__b" style={{ display: 'grid', gap: 6, paddingTop: 0 }}>
          <div className="meta-sm">历史相似案例（仅供参考，需用本次日志验证）</div>
          {history.map((c) => (
            <div
              key={c.id}
              className="mono"
              style={{ fontSize: 12.5, color: 'var(--text-2)', display: 'flex', gap: 8 }}
            >
              <span className="tag" style={{ flex: 'none' }}>
                {c.category ?? '未分类'}
              </span>
              <span style={{ wordBreak: 'break-all' }}>
                {c.symptom} → {c.conclusion}
              </span>
              <span style={{ color: 'var(--text-4)', flex: 'none' }}>
                #{c.id} · {c.score}
              </span>
            </div>
          ))}
        </div>
      )}

      {open && logpack && (
        <div className="card__b" style={{ display: 'grid', gap: 10 }}>
          <div className="toolbar" style={{ flexWrap: 'wrap', marginBottom: 0 }}>
            <span className="meta-sm">格式</span>
            {logpack.formats.length === 0 && <span className="meta-sm">—</span>}
            {logpack.formats.map(([name, format]) => (
              <span className="tag" key={`${name}-${format}`}>
                {name} · {format}
              </span>
            ))}
            {logpack.unstructured > 0 && (
              <span className="tag" style={{ color: 'var(--warn)' }}>
                {logpack.unstructured} 行未结构化
              </span>
            )}
          </div>

          {evidence && (
            <div className="meta-sm">
              证据覆盖 {Math.round(evidence.coverage * 100)}% ·
              附件 {evidence.attachmentsInPrompt}/{evidence.attachments} 进了 prompt ·
              {evidence.errorLineSelected ? ' 错误行已选中' : ' 未选中错误行'}
            </div>
          )}

          {logpack.timeline.length > 0 && (
            <div>
              <div className="meta-sm" style={{ marginBottom: 4 }}>
                合并时间线（{logpack.timeline.length} 条，按时间排序）
              </div>
              <div style={{ display: 'grid', gap: 3, maxHeight: 260, overflow: 'auto' }}>
                {logpack.timeline.slice(0, 30).map((line, i) => (
                  <div
                    key={`${line.src}-${line.line}-${i}`}
                    className="mono"
                    style={{ fontSize: 13, display: 'flex', gap: 8 }}
                  >
                    <span style={{ color: 'var(--text-4)', flex: 'none' }}>
                      {lineTime(line)}
                    </span>
                    <span
                      style={{
                        color: LEVEL_TONE[line.level ?? ''] ?? 'var(--text-3)',
                        flex: 'none',
                        width: 34,
                      }}
                    >
                      {line.level ?? '—'}
                    </span>
                    <span style={{ color: 'var(--text-2)', wordBreak: 'break-all' }}>
                      {line.text}
                    </span>
                    <span style={{ color: 'var(--text-4)', flex: 'none' }}>
                      {line.src}:{line.line}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {logpack.correlation.length > 0 && (
            <div>
              <div className="meta-sm" style={{ marginBottom: 4 }}>
                关联键（重复出现）
              </div>
              <div className="chips" style={{ gap: 4 }}>
                {logpack.correlation.slice(0, 8).map(([key, n]) => (
                  <span className="tag" key={key}>
                    {key} ×{n}
                  </span>
                ))}
              </div>
            </div>
          )}

          {logpack.blackboxDiff.length > 0 && (
            <div>
              <div className="meta-sm" style={{ marginBottom: 4 }}>
                黑匣子差异
              </div>
              <div className="table-wrap">
                <table className="tbl">
                  <thead>
                    <tr>
                      <th>key</th>
                      <th>前</th>
                      <th>后</th>
                    </tr>
                  </thead>
                  <tbody>
                    {logpack.blackboxDiff.map(([key, before, after]) => (
                      <tr key={key}>
                        <td className="mono">{key}</td>
                        <td className="mono meta-sm">{before}</td>
                        <td className="mono meta-sm">{after}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

