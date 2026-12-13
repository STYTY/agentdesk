/**
 * 诊断流程（带分支版）。
 *
 * 真实流程不是一条直线，关键分叉有四处：
 *   1) triage：fire / candidate（停泊）/ ignore（丢弃）
 *   2) 证据：附件读不出来 → 任务失败，后续不执行
 *   3) 技能路由：单技能 / 歧义（top-2 注入）/ 未命中（Blocked）
 *   4) Agent：ACP 可用 / 不可用（回退确定性结论）
 *
 * 图里主链 + 分支都画出来；**实际走过的路径高亮**，没走的分支是灰色虚线。
 * 数据来自 job + 事件流 + 快照，不新增接口。
 */
import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { fetchJobSnapshot } from '@/lib/api';
import type { Job, JobEvent, JobSnapshot } from '@/lib/types';

type Status = 'done' | 'warn' | 'err' | 'skip' | 'wait' | 'cur';

interface Stage {
  key: string;
  label: string;
  status: Status;
  hint?: string;
}

interface BranchDef {
  id: string;
  at: number;
  x: number;
  y: number;
  w: number;
  label: string;
  taken: boolean;
  status: Status;
}

const TERMINAL = new Set(['done', 'failed', 'blocked', 'canceled']);

// 横向主链的几何参数（viewBox 1120×200）
const NODE_W = 80;
const NODE_H = 30;
const STEP = 86;
const NODE_Y = 20;
const START_X = 10;

const ICON: Record<Status, string> = {
  done: '✓',
  warn: '!',
  err: '✕',
  skip: '·',
  wait: '○',
  cur: '▶',
};

const TONE: Record<Status, { stroke: string; fill: string; text: string }> = {
  done: { stroke: 'var(--ok-line)', fill: 'var(--ok-soft)', text: 'var(--ok)' },
  warn: { stroke: 'var(--warn-line)', fill: 'var(--warn-soft)', text: 'var(--warn)' },
  err: { stroke: 'var(--err-line)', fill: 'var(--err-soft)', text: 'var(--err)' },
  skip: { stroke: 'var(--border)', fill: 'var(--panel)', text: 'var(--text-4)' },
  wait: { stroke: 'var(--border-2)', fill: 'var(--panel)', text: 'var(--text-3)' },
  cur: { stroke: 'var(--accent)', fill: 'var(--accent-soft)', text: 'var(--accent)' },
};

const nodeX = (i: number) => START_X + i * STEP;
const nodeCX = (i: number) => nodeX(i) + NODE_W / 2;

function buildStages(
  job: Job,
  events: JobEvent[],
  snapshot: JobSnapshot | null | undefined,
): Stage[] {
  const notices = events
    .filter((e): e is Extract<JobEvent, { type: 'notice' }> => e.type === 'notice')
    .map((e) => e.text);
  const files = events.filter((e) => e.type === 'file');
  const skillEv = events.find((e) => e.type === 'skill') as
    | Extract<JobEvent, { type: 'skill' }>
    | undefined;
  const knowledgeEv = events.find((e) => e.type === 'knowledge') as
    | Extract<JobEvent, { type: 'knowledge' }>
    | undefined;
  const logpack = snapshot?.derived?.logpack ?? null;
  const unreadable = notices.some((t) => t.includes('无法读取') || t.includes('被拒绝'));
  const acpFallback = notices.some((t) => t.includes('ACP') && t.includes('回退'));

  const band = job.triage?.band;
  const stoppedByTriage = band === 'candidate' || band === 'ignore';
  const acp = job.acpSessionId && job.acpSessionId !== '-' ? job.acpSessionId : '';

  const s: Stage[] = [];
  s.push({ key: 'received', label: '接收', status: 'done', hint: '消息进入引擎' });
  s.push(
    job.messageCount > 1
      ? { key: 'merge', label: '合并', status: 'done', hint: `合并 ${job.messageCount} 条消息` }
      : { key: 'merge', label: '合并', status: 'skip', hint: '单条消息，无需合并' },
  );
  s.push({ key: 'trigger', label: '触发', status: 'done', hint: job.trigger?.label ?? '触发规则' });

  if (!job.triage) {
    s.push({ key: 'triage', label: 'triage', status: 'skip', hint: '未启用（off）' });
  } else if (band === 'candidate') {
    // 候选但任务继续跑了：说明后来被放行（或 triage 只记录未拦截），不能标成"停泊"
    s.push(
      job.state === 'candidate'
        ? { key: 'triage', label: 'triage', status: 'warn', hint: `候选 ${job.triage.score.toFixed(2)}·停泊` }
        : { key: 'triage', label: 'triage', status: 'done', hint: `候选 ${job.triage.score.toFixed(2)}·已放行` },
    );
  } else if (band === 'ignore') {
    s.push({ key: 'triage', label: 'triage', status: 'skip', hint: '判为忽略' });
  } else {
    s.push({ key: 'triage', label: 'triage', status: 'done', hint: `fire ${job.triage.score.toFixed(2)}` });
  }

  s.push(
    stoppedByTriage
      ? { key: 'queue', label: '策略队列', status: 'skip', hint: '未进入执行' }
      : {
          key: 'queue',
          label: '策略队列',
          status: 'done',
          hint: job.slot >= 0 ? `槽位 #${job.slot}` : '已过策略与队列',
        },
  );

  if (unreadable) {
    s.push({ key: 'evidence', label: '证据', status: 'err', hint: '附件无法读取' });
  } else if (files.length > 0) {
    s.push({ key: 'evidence', label: '证据', status: 'done', hint: `${files.length} 个附件` });
  } else {
    s.push({ key: 'evidence', label: '证据', status: 'skip', hint: '无附件（咨询）' });
  }

  if (skillEv) {
    s.push({
      key: 'routing',
      label: '技能路由',
      status: 'done',
      hint: `${skillEv.name} · ${skillEv.findings.length} 条命中`,
    });
    // 路由歧义（后端 skillRouting.ambiguous）时把状态改成 warn，并在提示里点名候选
    const routing = snapshot?.derived?.skillRouting;
    if (routing?.ambiguous) {
      const last = s[s.length - 1];
      s[s.length - 1] = {
        ...last,
        status: 'warn',
        hint: `歧义：${routing.candidates
          .slice(0, 2)
          .map((c) => `${c.skillId}(${c.score})`)
          .join(' / ')}`,
      };
    }
  } else if (job.state === 'blocked' && !job.skillId) {
    s.push({ key: 'routing', label: '技能路由', status: 'err', hint: '没有技能命中' });
  } else {
    s.push({ key: 'routing', label: '技能路由', status: 'skip', hint: '本任务不需要技能' });
  }

  if (snapshot === undefined) {
    s.push({ key: 'logpack', label: '日志解析', status: 'wait', hint: '快照未加载' });
  } else if (snapshot === null) {
    s.push({ key: 'logpack', label: '日志解析', status: 'skip', hint: '没有快照' });
  } else if (logpack) {
    s.push({
      key: 'logpack',
      label: '日志解析',
      status: 'done',
      hint: `${logpack.formats.length} 类格式 · ${logpack.timeline.length} 条`,
    });
  } else {
    s.push({ key: 'logpack', label: '日志解析', status: 'skip', hint: '单日志或已关闭' });
  }

  if (knowledgeEv || (job.citations?.length ?? 0) > 0) {
    s.push({
      key: 'knowledge',
      label: '知识检索',
      status: 'done',
      hint: `${job.citations?.length ?? knowledgeEv?.count ?? 0} 条引用`,
    });
  } else {
    s.push({ key: 'knowledge', label: '知识检索', status: 'skip', hint: '没有引用' });
  }

  if (snapshot?.prompt) {
    s.push({
      key: 'context',
      label: '上下文',
      status: 'done',
      hint: `prompt ${snapshot.prompt.chars ?? 0} 字`,
    });
  } else {
    s.push({
      key: 'context',
      label: '上下文',
      status: snapshot === undefined ? 'wait' : 'skip',
      hint: snapshot === undefined ? '快照未加载' : '无 prompt 记录',
    });
  }

  if (job.ttfiMs != null) {
    s.push({ key: 'fastpath', label: '快路径', status: 'done', hint: `首结论 ${job.ttfiMs}ms` });
  } else if (job.agent === 'skill') {
    s.push({ key: 'fastpath', label: '快路径', status: 'skip', hint: '确定性模式' });
  } else {
    s.push({ key: 'fastpath', label: '快路径', status: 'skip', hint: '未启用' });
  }

  if (acp) {
    s.push({
      key: 'agent',
      label: 'Agent',
      status: acpFallback ? 'warn' : 'done',
      hint: acpFallback ? 'ACP 不可用，已回退' : `会话 ${acp.slice(0, 12)}…`,
    });
  } else if (job.agent === 'skill') {
    s.push({ key: 'agent', label: 'Agent', status: 'skip', hint: '确定性 skill 产出' });
  } else {
    s.push({ key: 'agent', label: 'Agent', status: 'skip', hint: '未启用 ACP' });
  }

  const state = job.state;
  if (state === 'done') {
    s.push({ key: 'verdict', label: '结论', status: 'done', hint: job.severity ? `严重度 ${job.severity}` : '已出结论' });
  } else if (state === 'failed') {
    s.push({ key: 'verdict', label: '结论', status: 'err', hint: '任务失败' });
  } else if (state === 'blocked') {
    s.push({ key: 'verdict', label: '结论', status: 'err', hint: '被拦截' });
  } else if (state === 'candidate') {
    s.push({ key: 'verdict', label: '结论', status: 'warn', hint: '等待人工确认' });
  } else if (state === 'running') {
    s.push({ key: 'verdict', label: '结论', status: 'cur', hint: '生成中' });
  } else {
    s.push({ key: 'verdict', label: '结论', status: 'wait', hint: '等待执行' });
  }

  if (snapshot) {
    s.push({ key: 'snapshot', label: '回写快照', status: 'done', hint: '快照已写' });
  } else {
    s.push({
      key: 'snapshot',
      label: '回写快照',
      status: snapshot === undefined ? 'wait' : 'skip',
      hint: snapshot === undefined ? '快照未加载' : '尚未写入',
    });
  }

  // 失败点之后的阶段没有执行，不能因为快照凑巧存在就标成完成
  const errIdx = s.findIndex((x) => x.status === 'err');
  if (errIdx >= 0) {
    for (let i = errIdx + 1; i < s.length; i += 1) {
      if (s[i].key === 'verdict' || s[i].key === 'snapshot') continue;
      if (s[i].status === 'done') s[i] = { ...s[i], status: 'skip', hint: '前序失败，未执行' };
    }
  }

  // triage 停泊：后面全部未执行
  if (stoppedByTriage) {
    for (let i = 4; i < s.length; i += 1) {
      if (s[i].key === 'verdict') continue;
      s[i] = { ...s[i], status: 'skip', hint: '等待确认，未执行' };
    }
  }

  return s;
}

/** 分支位置是手工排的：既要贴住分叉节点，又不能在横向上互相压住 */
function branchLayout(
  job: Job,
  events: JobEvent[],
  snapshot: JobSnapshot | null | undefined,
): BranchDef[] {
  const notices = events
    .filter((e): e is Extract<JobEvent, { type: 'notice' }> => e.type === 'notice')
    .map((e) => e.text);
  const unreadable = notices.some((t) => t.includes('无法读取') || t.includes('被拒绝'));
  const acpFallback = notices.some((t) => t.includes('ACP') && t.includes('回退'));
  const band = job.triage?.band;
  const routing = (snapshot?.derived as { skillRouting?: { ambiguous?: boolean } } | undefined)
    ?.skillRouting;

  return [
    { id: 'triage-candidate', at: 3, x: 200, y: 108, w: 156, label: '候选 → 停泊等待人工', taken: band === 'candidate' && job.state === 'candidate', status: 'warn' },
    { id: 'triage-ignore', at: 3, x: 200, y: 148, w: 156, label: '忽略 → 直接丢弃', taken: band === 'ignore', status: 'skip' },
    { id: 'evidence-fail', at: 5, x: 360, y: 108, w: 156, label: '附件无法读取 → 任务失败', taken: unreadable, status: 'err' },
    { id: 'routing-ambiguous', at: 6, x: 524, y: 108, w: 156, label: '歧义 → top-2 注入', taken: Boolean(routing?.ambiguous), status: 'warn' },
    { id: 'routing-none', at: 6, x: 524, y: 148, w: 156, label: '未命中 → Blocked', taken: job.state === 'blocked' && !job.skillId, status: 'err' },
    { id: 'agent-fallback', at: 11, x: 826, y: 108, w: 180, label: 'ACP 不可用 → 回退确定性', taken: acpFallback, status: 'warn' },
  ];
}

function branchPath(b: BranchDef): string {
  const cx = nodeCX(b.at);
  const y0 = NODE_Y + NODE_H;
  const by = b.y + 13;
  const center = b.x + b.w / 2;

  // 同一列：第一行直下；第二行要绕到右侧，否则会穿过第一行的盒子
  if (Math.abs(center - cx) < 4) {
    if (b.y <= 120) return `M${cx},${y0} V${b.y}`;
    const lane = b.x + b.w + 10;
    return `M${cx},${y0} H${lane} V${by} H${b.x + b.w}`;
  }
  // 分支在节点右侧：从左侧车道下去，再向右进入盒子
  if (b.x > cx) {
    const lane = b.x - 8;
    return `M${cx},${y0} H${lane} V${by} H${b.x}`;
  }
  // 分支在节点左侧：从盒子左边车道下去，再向右进入
  const lane = b.x - 10;
  return `M${cx},${y0} H${lane} V${by} H${b.x}`;
}

export function DiagnosisFlow({ job, events }: { job: Job; events: JobEvent[] }) {
  const terminal = TERMINAL.has(job.state);
  const candidate = job.state === 'candidate';
  const { data, isError } = useQuery({
    queryKey: ['job-snapshot', job.id],
    queryFn: () => fetchJobSnapshot(job.id),
    enabled: terminal,
    retry: false,
    staleTime: 60_000,
  });

  const snapshot = candidate ? null : terminal ? (isError ? null : data) : undefined;

  const stages = useMemo(() => buildStages(job, events, snapshot), [job, events, snapshot]);
  const branches = useMemo(() => branchLayout(job, events, snapshot), [job, events, snapshot]);

  const done = stages.filter((s) => s.status === 'done').length;
  const skipped = stages.filter((s) => s.status === 'skip').length;
  const currentLabel = terminal
    ? job.state === 'done'
      ? '已完成'
      : job.state === 'failed'
        ? '失败'
        : job.state === 'blocked'
          ? '被拦截'
          : '已取消'
    : candidate
      ? '等待人工确认'
      : (stages.find((s) => s.status === 'cur')?.label ?? '诊断中');

  const height = 196;

  return (
    <section className="card flow-card">
      <header className="flow-card__h">
        <h2>诊断流程</h2>
        <span className="meta-sm">
          {done}/{stages.length} 步完成
          {skipped > 0 ? ` · ${skipped} 步不适用` : ''}
        </span>
        <span className="flow-card__cur">
          当前：<b>{currentLabel}</b>
        </span>
      </header>

      <div className="flow-card__body">
        <svg
          viewBox={`0 0 1240 ${height}`}
          className="flow-svg"
          role="img"
          aria-label={`诊断流程，当前阶段：${currentLabel}`}
        >
          {/* 主链 */}
          {stages.slice(0, -1).map((s, i) => {
            const next = stages[i + 1];
            const active = s.status === 'done' || s.status === 'warn' || s.status === 'err';
            return (
              <line
                key={`edge-${s.key}`}
                x1={nodeX(i) + NODE_W}
                y1={NODE_Y + NODE_H / 2}
                x2={nodeX(i + 1)}
                y2={NODE_Y + NODE_H / 2}
                stroke={next.status === 'skip' || next.status === 'wait' ? 'var(--border)' : 'var(--border-2)'}
                strokeWidth={1.4}
                strokeDasharray={active ? undefined : '4 4'}
              />
            );
          })}

          {/* 分支连线 */}
          {branches.map((b) => {
            const color = b.taken
              ? b.status === 'err'
                ? 'var(--err)'
                : b.status === 'warn'
                  ? 'var(--warn)'
                  : 'var(--ok)'
              : 'var(--border-2)';
            return (
              <path
                key={`bedge-${b.id}`}
                d={branchPath(b)}
                fill="none"
                stroke={color}
                strokeWidth={1.3}
                strokeDasharray={b.taken ? undefined : '4 4'}
              />
            );
          })}

          {/* 主链节点 */}
          {stages.map((s, i) => {
            const tone = TONE[s.status];
            const x = nodeX(i);
            return (
              <g key={s.key}>
                <title>{`${s.label}${s.hint ? ` — ${s.hint}` : ''}`}</title>
                <rect
                  x={x}
                  y={NODE_Y}
                  width={NODE_W}
                  height={NODE_H}
                  rx={7}
                  fill={tone.fill}
                  stroke={tone.stroke}
                  strokeWidth={1.3}
                  strokeDasharray={s.status === 'wait' ? '4 3' : undefined}
                  opacity={s.status === 'skip' ? 0.6 : 1}
                />
                <circle cx={x + 13} cy={NODE_Y + NODE_H / 2} r={7.5} fill="var(--panel)" stroke={tone.stroke} strokeWidth={1.2} />
                <text x={x + 13} y={NODE_Y + NODE_H / 2 + 3.5} fontSize={12} textAnchor="middle" fill={tone.text} fontWeight={600}>
                  {ICON[s.status]}
                </text>
                <text x={x + 26} y={NODE_Y + NODE_H / 2 + 3.5} fontSize={13} fill={s.status === 'skip' ? 'var(--text-3)' : 'var(--text)'} fontWeight={600}>
                  {s.label}
                </text>
              </g>
            );
          })}

          {/* 分支节点 */}
          {branches.map((b) => {
            const tone = TONE[b.status];
            const active = b.taken;
            return (
              <g key={b.id}>
                <title>{b.label}</title>
                <rect
                  x={b.x}
                  y={b.y}
                  width={b.w}
                  height={26}
                  rx={6}
                  fill={active ? tone.fill : 'var(--panel)'}
                  stroke={active ? tone.stroke : 'var(--border-2)'}
                  strokeWidth={1}
                  strokeDasharray={active ? undefined : '4 3'}
                  opacity={active ? 1 : 0.55}
                />
                <text x={b.x + 9} y={b.y + 17} fontSize={13} fill={active ? tone.text : 'var(--text-3)'} fontWeight={active ? 600 : 400}>
                  {b.label}
                </text>
              </g>
            );
          })}
        </svg>

        {stages.some((s) => s.key === 'evidence' && s.status === 'err') && (
          <div className="flow-card__note flow-card__note--err">
            附件无法读取：任务已按失败处理，后续阶段不再执行。
          </div>
        )}
      </div>
    </section>
  );
}


