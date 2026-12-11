/**
 * Dependency-free SVG charts. Two shapes only, both driven by real API data:
 * stacked daily bars (success/failure) and a donut for state distribution.
 */

import type { ReactNode } from 'react';

export interface BarDatum {
  date: string;
  total: number;
  failed: number;
}

export function BarChart({ data, height = 156 }: { data: BarDatum[]; height?: number }) {
  const W = 620;
  const H = height;
  const padTop = 14;
  const padBottom = 12;
  const n = Math.max(1, data.length);
  const max = Math.max(...data.map((d) => d.total), 1) * 1.12;
  const slot = W / n;
  const barW = Math.max(3, Math.min(22, slot - 8));
  const plotH = H - padTop - padBottom;

  return (
    <svg className="chart" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="每日触发量">
      {[0, 1, 2, 3].map((g) => {
        const y = padTop + plotH - (plotH * g) / 3;
        return (
          <g key={g}>
            <line className="grid-l" x1={0} y1={y} x2={W} y2={y} />
            <text className="lbl" x={2} y={y - 3}>
              {Math.round((max * g) / 3)}
            </text>
          </g>
        );
      })}
      {data.map((d, i) => {
        const x = i * slot + (slot - barW) / 2;
        const okH = Math.max(1, ((d.total - d.failed) / max) * plotH);
        const failH = Math.max(0, (d.failed / max) * plotH);
        const okY = padTop + plotH - okH;
        const failY = okY - failH;
        return (
          <g key={d.date}>
            <rect className="bar" x={x} y={okY} width={barW} height={okH} rx={2}>
              <title>{`${d.date} · 成功 ${d.total - d.failed}`}</title>
            </rect>
            {failH > 0.5 && (
              <rect className="bar bar--fail" x={x} y={failY} width={barW} height={failH} rx={1}>
                <title>{`${d.date} · 失败 ${d.failed}`}</title>
              </rect>
            )}
          </g>
        );
      })}
    </svg>
  );
}

export interface DonutDatum {
  label: string;
  count: number;
  color: string;
}

export function Donut({ data, total }: { data: DonutDatum[]; total: number }) {
  const R = 54;
  const C = 2 * Math.PI * R;
  const sum = data.reduce((a, d) => a + d.count, 0) || 1;
  let acc = 0;

  return (
    <div className="donut-wrap">
      <div className="donut-c">
        <svg viewBox="0 0 140 140" role="img" aria-label="任务状态分布">
          <circle cx="70" cy="70" r={R} fill="none" strokeWidth={13} stroke="var(--panel-3)" />
          <g transform="rotate(-90 70 70)">
            {data.map((d) => {
              const len = (d.count / sum) * C;
              const offset = -acc;
              acc += len;
              return (
                <circle
                  key={d.label}
                  cx="70"
                  cy="70"
                  r={R}
                  fill="none"
                  strokeWidth={13}
                  stroke={d.color}
                  strokeDasharray={`${Math.max(0.5, len - 2)} ${C}`}
                  strokeDashoffset={offset}
                >
                  <title>{`${d.label} ${d.count}`}</title>
                </circle>
              );
            })}
          </g>
        </svg>
        <div className="donut-c__ctr">
          <div>
            <b>{total}</b>
            <span>总计</span>
          </div>
        </div>
      </div>
      <div className="donut-legend">
        {data.map((d) => (
          <div className="r" key={d.label}>
            <span className="sq" style={{ background: d.color }} />
            <span className="nm">{d.label}</span>
            <span className="vl">{d.count}</span>
            <span className="pc">{Math.round((d.count / sum) * 100)}%</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function HBars({
  data,
  footer,
  tone = 'accent',
}: {
  data: { label: string; count: number; pct: number }[];
  footer?: ReactNode;
  tone?: 'accent' | 'ok' | 'warn';
}) {
  return (
    <div className="hbars">
      {data.map((d) => (
        <div className="hb" key={d.label}>
          <span className="hb__nm">{d.label}</span>
          <span className="hb__track">
            <span
              className={`hb__fill${tone === 'ok' ? ' hb__fill--ok' : tone === 'warn' ? ' hb__fill--warn' : ''}`}
              style={{ width: `${Math.max(1, d.pct)}%` }}
            />
          </span>
          <span className="hb__vl">{d.pct}%</span>
        </div>
      ))}
      {footer}
    </div>
  );
}

export function MiniBars({
  data,
}: {
  data: { day: number; count: number; bad: number }[];
}) {
  const max = Math.max(...data.map((d) => d.count), 1);
  return (
    <div className="mini-bars" aria-label="每日命中趋势">
      {data.map((d) => (
        <i
          key={d.day}
          className={d.bad > 0 ? 'bad' : undefined}
          style={{ height: `${Math.round((d.count / max) * 44)}px` }}
          title={`第 ${d.day} 天 · ${d.count} 次命中${d.bad ? ` · ${d.bad} 疑似误报` : ''}`}
        />
      ))}
    </div>
  );
}
