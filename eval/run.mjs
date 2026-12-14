/**
 * 评测跑批器（L1 断言 + L2 指标）。
 *
 * 默认不调用模型、不需要标注：直接对**已落盘的快照**做断言。
 * 这是最划算的一层——它能在每次提交时跑，且能立刻发现"证据没进 prompt"这类退化。
 *
 * 用法：
 *   node eval/run.mjs                        # 读快照，出报告
 *   node eval/run.mjs --from <dir>           # 指定快照目录
 *   node eval/run.mjs --strict               # 有 critical 失败则退出码 1（CI 用）
 *   node eval/run.mjs --live http://127.0.0.1:8021   # 先驱动引擎跑用例，再评测
 *
 * 产物：eval/runs/<ts>.json 与 <ts>.md
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ── 参数 ─────────────────────────────────────────────────────────── */

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const has = (name) => argv.includes(name);

const strict = has('--strict');
const live = flag('--live');
const fromArg = flag('--from');

function resolveSnapshotDir() {
  if (fromArg) return path.resolve(fromArg);
  const candidates = [
    process.env.AGENTDESK_SNAPSHOTS,
    path.join(root, 'workspace', 'snapshots'),
    path.join(root, 'desk', 'workspace', 'snapshots'),
    path.join(root, 'src-tauri', 'target', 'debug', 'workspace', 'snapshots'),
    path.join(root, 'src-tauri', 'target', 'release', 'workspace', 'snapshots'),
  ].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  return candidates[1];
}

/* ── --live：驱动引擎跑用例 ───────────────────────────────────────── */

async function runLive(baseUrl) {
  const casesDir = path.join(root, 'eval', 'cases');
  if (!existsSync(casesDir)) {
    console.log('[eval] 没有 eval/cases，跳过 --live');
    return;
  }
    const files = readdirSync(casesDir).filter((f) => f.endsWith('.jsonl'));

    // 用例的附件放在 eval/data/，引擎只认 <workspace>/logs/<name>，先复制过去。
    // 不复制的话任务会静默降级成"无日志咨询"，--live 看起来通过、其实没测日志。
    let workspace = null;
    try {
      workspace = (await (await fetch(`${baseUrl}/api/config`)).json()).workspace ?? null;
    } catch {
      /* 引擎没给 workspace 就按原样跑，下面会提示 */
    }
    const dataDir = path.join(root, 'eval', 'data');
    const attachNames = new Set();
    for (const f of files) {
      for (const line of readFileSync(path.join(casesDir, f), 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const c = JSON.parse(line);
          if (c.attach) attachNames.add(c.attach);
        } catch {
          /* 坏行留给下面的解析报错 */
        }
      }
    }
    if (workspace) {
      const logsDir = path.join(workspace, 'logs');
      mkdirSync(logsDir, { recursive: true });
      for (const name of attachNames) {
        const src = path.join(dataDir, name);
        if (existsSync(src)) {
          copyFileSync(src, path.join(logsDir, name));
          console.log(`[live] 附件 ${name} → ${path.join(logsDir, name)}`);
        } else {
          console.warn(`[live] eval/data 里没有 ${name}，该用例会退化成无日志咨询`);
        }
      }
    }
  for (const f of files) {
    for (const line of readFileSync(path.join(casesDir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const c = JSON.parse(line);
        // 字段要和 /api/chat/send 对齐：author 是显示名（字符串），authorId 才是
        // 会话键的一部分；attach 是 <workspace>/logs/ 下的文件名。
        // 之前的 `author: {id,name}` 会被 API 忽略，所有用例并成同一个会话。
        const body = {
          text: c.text,
          channel: c.channel ?? '#ops-db',
          author: typeof c.author === 'string' ? c.author : 'eval',
          authorId: c.authorId ?? (c.author?.id ?? 'U-eval'),
        };
        if (c.attach) body.attach = c.attach;
        if (c.withLog) body.withLog = true;
        const res = await fetch(`${baseUrl}/api/chat/send`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      console.log(`[live] ${c.id}: ${res.status}`);
    }
  }
  // 等任务进入终态（客户端多会话下可能不止一个）
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const jobs = await (await fetch(`${baseUrl}/api/jobs`)).json();
    const active = (jobs.jobs ?? []).filter((j) => ['running', 'queued', 'matched', 'received'].includes(j.state));
    if (active.length === 0) break;
    await new Promise((r) => setTimeout(r, 1500));
  }
}

/* ── 断言与指标 ───────────────────────────────────────────────────── */

const results = [];
const record = (id, level, ok, detail) => results.push({ id, level, ok, detail });

function analyse(snap, file) {
  const version = snap?.prompt?.version ?? 'none';
  const logLines = snap?.derived?.logLines ?? [];
  const citations = snap?.derived?.citations ?? [];
  const verdict = snap?.result?.verdict ?? '';
  const promptText = snap?.prompt?.text ?? '';
  const kind = snap?.derived?.kind ?? '';

  /* 契约完整性 */
  const missing = ['input', 'derived', 'prompt', 'timing', 'result'].filter((k) => !snap?.[k]);
  record('L1.snapshot.contract', 'critical', missing.length === 0,
    missing.length ? `缺少段落: ${missing.join(',')}` : 'ok');

  /* prompt：ACP 必须原文；skill/knowledge 允许为空 */
  if (version === 'v1') {
    record('L1.prompt.saved', 'critical', promptText.length > 50, `${promptText.length} 字符`);
  } else {
    record('L1.prompt.saved', 'advisory', true, `version=${version}（不调模型，合法为空）`);
  }

  /* 历史案例：注入了 prompt 就必须能在 prompt 里找到；skill 模式不注入是合法的 */
  const history = snap?.derived?.history ?? [];
  if (history.length > 0) {
    const injected = promptText.includes('历史相似案例');
    record(
      'L1.history.injected',
      'advisory',
      injected || version === 'skill',
      injected ? `${history.length} 条` : 'skill 模式（不注入 prompt）',
    );
  }

  /* 日志行：有附件就必须选出行，且有界。
   * 只对真正走完诊断的任务断言——failed/blocked 在证据阶段就停了，
   * 本来就不该有 logLines（否则这类任务会永远挂 critical）。 */
  if (kind === 'log' && snap?.result?.state === 'done') {
    record('L1.loglines.present', 'critical', logLines.length > 0, `${logLines.length} 行`);
    record('L1.loglines.bounded', 'critical', logLines.length <= 40, `${logLines.length} ≤ 40`);
    const withLineNo = logLines.every((l) => l && l.line !== undefined && l.text !== undefined);
    record('L1.loglines.numbered', 'critical', withLineNo, withLineNo ? 'ok' : '有行缺少 line/text');
    const hasError = logLines.some((l) => /ERROR|FATAL|panic|Exception|Traceback/i.test(String(l.text)));
    record('L1.loglines.has_error', 'advisory', hasError, hasError ? 'ok' : '未选中任何错误行（选行策略待改进）');
  }

  /* 结论与引用 */
  if (verdict) {
    const cited = /[\w./\\-]+\.\w+:\d+/.test(verdict) || /第\s*\d+\s*行/.test(verdict) || /行\s*\d+/.test(verdict);
    record('L2.cite_rate', 'advisory', cited, cited ? '结论带引用' : '结论未引用行号/path:line');
  }

  /* 幻觉代理：结论里的"具体标识"必须能在证据中找到 */
  const hay = [promptText, verdict, ...logLines.map((l) => l.text ?? ''), ...citations.map((c) => `${c.path}:${c.line}`)]
    .join('\n')
    .toLowerCase();
  const specific = (verdict.match(/[A-Za-z][\w.-]*\d[\w.-]*|\b[A-Z]{3,}[A-Z0-9_]*\b/g) ?? [])
    .filter((t) => t.length >= 3);
  const unheard = specific.filter((t) => !hay.includes(t.toLowerCase()));
  const consistency = specific.length ? 1 - unheard.length / specific.length : 1;
  record('L2.evidence_consistency', 'advisory', consistency >= 0.9,
    `${(consistency * 100).toFixed(0)}% 可追溯${unheard.length ? `（未出现: ${unheard.slice(0, 5).join(',')}）` : ''}`);

  /* 快路径：首结论时间必须有值，且 2 秒内（确定性规则不需要等模型） */
  const ttfi = snap?.timing?.ttfi;
  if (typeof ttfi === 'number') {
    record('L1.ttfi.present', 'advisory', ttfi <= 2000, `${ttfi}ms`);
  }

  /* incident 归并：有 incidentId 时必须是 `INC-` 前缀（solo 的不记录） */
  const incidentId = snap?.derived?.incidentId;
  if (incidentId) {
    record(
      'L1.incident.assigned',
      'advisory',
      String(incidentId).startsWith('INC-'),
      String(incidentId),
    );
  }

  /* 证据覆盖率：可用证据里有多少真的进了 prompt（漏掉附件或错误行会掉分） */
  const ev = snap?.derived?.evidence;
  if (ev && typeof ev.coverage === 'number') {
    record(
      'L2.evidence_coverage',
      'advisory',
      ev.coverage >= 0.999,
      `${Math.round(ev.coverage * 100)}% (${ev.attachmentsInPrompt}/${ev.attachments} 附件)`,
    );
  }

  /* 检索延迟：索引命中时应该在个位数毫秒；超过 50ms 说明缓存没生效 */
  const kbMs = snap?.timing?.kbMs;
  if (typeof kbMs === 'number') {
    record('L2.kb_latency', 'advisory', kbMs <= 50, `${kbMs}ms`);
  }

  /* 去抖：等待时间必须在总上限内（自适应去抖的回归门禁） */
  const waitMs = snap?.timing?.debounceMs;
  const maxWait = snap?.derived?.debounceMaxWaitMs;
  if (typeof waitMs === 'number' && typeof maxWait === 'number') {
    record('L2.debounce', 'advisory', waitMs <= maxWait, `${waitMs}ms ≤ ${maxWait}ms`);
  }

  /* logpack：多附件时必须把每个来源识别出来并合并出时间线 */
  const atts = snap?.input?.attachments ?? [];
  const lp = snap?.derived?.logpack;
  if (atts.length >= 2) {
    const ok = !!lp && (lp.formats ?? []).length === atts.length && (lp.timeline ?? []).length > 0;
    record('L1.logpack.present', 'advisory', ok, `${atts.length} 个附件 → ${(lp?.formats ?? []).length} 个来源`);
  }

  /* 类型覆盖：alert/fault/ops 有行时，prompt 里每类至少要有代表行（skill 模式不注入 prompt） */
  const byKind = lp?.byKind ?? {};
  const kindsWithLines = ['alert', 'fault', 'ops'].filter(
    (k) => Array.isArray(byKind[k]) && byKind[k].length > 0,
  );
  if (kindsWithLines.length > 0 && promptText) {
    let covered = 0;
    for (const k of kindsWithLines) {
      const probe = String(byKind[k][0]?.text ?? '').trim().slice(0, 24);
      if (probe && promptText.includes(probe)) covered += 1;
    }
    record(
      'L2.kind_coverage',
      'advisory',
      covered === kindsWithLines.length,
      `${covered}/${kindsWithLines.length} 类进 prompt`,
    );
  }

  /* triage：档位必须在三档内，分数必须在 0..1 */
  const tri = snap?.derived?.triage;
  if (tri) {
    const ok =
      ['ignore', 'candidate', 'fire'].includes(tri.band) &&
      typeof tri.score === 'number' &&
      tri.score >= 0 &&
      tri.score <= 1;
    record('L1.triage.present', 'advisory', ok, `band=${tri.band} score=${tri.score}`);
  }

  /* 并发上限：槽位序号必须大于等于 0、小于上限（旧的取模假象会在这里露馅） */
  const maxConc = snap?.derived?.maxConcurrentJobs;
  const slot = snap?.derived?.slot;
  if (typeof maxConc === 'number' && typeof slot === 'number') {
    record(
      'L1.concurrency.cap',
      'critical',
      slot < maxConc,
      `slot=${slot} max=${maxConc}`,
    );
  }

  /* 知识路径必须有引用 */
  if (kind === 'knowledge') {
    record('L1.citations.present', 'advisory', citations.length > 0, `${citations.length} 条`);
  }

  return {
    file: path.basename(file),
    jobId: snap?.jobId,
    kind,
    promptVersion: version,
    ttd: snap?.timing?.ttd ?? null,
    ttfi: snap?.timing?.ttfi ?? null,
    provisional: snap?.result?.provisional ?? null,
    toolCalls: snap?.timing?.toolCalls ?? 0,
    ttfc: snap?.timing?.ttfc ?? null,
    state: snap?.result?.state,
  };
}

/* ── 报告 ─────────────────────────────────────────────────────────── */

/** 读 labels.jsonl，只统计"有对应快照"的标签，避免旧标签虚增样本。 */
function l3Summary(rows) {
  const file = path.join(root, 'eval', 'labels.jsonl');
  if (!existsSync(file)) return { labeled: 0, good: 0, precision: null };
  const ids = new Set(rows.map((r) => r.jobId).filter(Boolean));
  let labeled = 0;
  let good = 0;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const v = JSON.parse(t);
      if (!v.jobId || !ids.has(v.jobId)) continue;
      labeled += 1;
      if (v.label === 'true_positive') good += 1;
    } catch {
      /* 跳过坏行 */
    }
  }
  return { labeled, good, precision: labeled >= 10 ? good / labeled : null };
}

function summarise(rows) {
  const nums = (pred) => rows.filter(pred).map((r) => r.ttd).filter((v) => typeof v === 'number').sort((a, b) => a - b);
  const pct = (arr, p) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * p))] : null);
  const ttds = nums(() => true);
  const withTools = rows.filter((r) => r.toolCalls > 0);
  const ttfcTrue = rows.filter((r) => r.ttfc === true);

  return {
    snapshots: rows.length,
    byKind: rows.reduce((m, r) => ((m[r.kind || 'unknown'] = (m[r.kind || 'unknown'] ?? 0) + 1), m), {}),
    ttdP50: pct(ttds, 0.5),
    l3: l3Summary(rows),
    ttfiP50: pct(rows.filter((x) => typeof x.ttfi === 'number').map((x) => x.ttfi).sort((a, b) => a - b), 0.5),
    ttdP95: pct(ttds, 0.95),
    toolCallRate: rows.length ? withTools.length / rows.length : 0,
    ttfcRate: rows.length ? ttfcTrue.length / rows.length : 0,
  };
}

function renderMarkdown(report) {
  const lines = [];
  lines.push(`# 评测报告 ${report.at}`);
  lines.push('');
  lines.push(`快照目录：\`${report.source}\``);
  lines.push(`样本数：${report.summary.snapshots}`);
  lines.push('');
  lines.push('## 指标');
  lines.push('');
  lines.push('| 指标 | 值 |');
  lines.push('|---|---|');
  lines.push(`| TTD p50 | ${report.summary.ttdP50 ?? '-'} ms |`);
  lines.push(`| TTFI p50 | ${report.summary.ttfiP50 ?? '-'} ms |`);
  lines.push(`| L3 标注 | ${report.summary.l3.labeled} 条${report.summary.l3.precision == null ? '（样本不足 10，不计算精确率）' : ''} |`);
  if (report.summary.l3.precision != null) {
    lines.push(`| L3 根因正确率 | ${(report.summary.l3.precision * 100).toFixed(1)}% |`);
  }
  lines.push(`| TTD p95 | ${report.summary.ttdP95 ?? '-'} ms |`);
  lines.push(`| 有工具调用的比例 | ${(report.summary.toolCallRate * 100).toFixed(0)}% |`);
  lines.push(`| 先结论后工具的比例 | ${(report.summary.ttfcRate * 100).toFixed(0)}% |`);
  lines.push('');
  lines.push('## 断言');
  lines.push('');
  lines.push('| 断言 | 级别 | 通过 | 通过率 | 明细 |');
  lines.push('|---|---|---|---|---|');
  for (const a of report.assertions) {
    lines.push(`| ${a.id} | ${a.level} | ${a.pass}/${a.total} | ${a.total ? ((a.pass / a.total) * 100).toFixed(0) : 0}% | ${a.details.slice(0, 3).join('；')} |`);
  }
  if (report.capabilities) {
    lines.push('');
    lines.push('## ACP 能力（来自 eval/runs/capabilities.json）');
    lines.push('');
    lines.push('| 能力 | 支持 |');
    lines.push('|---|---|');
    for (const [k, v] of Object.entries(report.capabilities.supports ?? {})) {
      lines.push(`| ${k} | ${v} |`);
    }
  }
  if (report.capabilities?.environment) {
    const e = report.capabilities.environment;
    lines.push('');
    lines.push('## 环境能力（来自 probe）');
    lines.push('');
    lines.push('| 项 | 值 |');
    lines.push('|---|---|');
    lines.push(`| node | ${e.node} |`);
    lines.push(`| platform | ${e.platform} |`);
    lines.push(`| 引擎可达 | ${e.engine?.reachable ? `是（${e.engine.mode}）` : '否'} |`);
    lines.push(`| 知识库可用 | ${e.knowledge?.usable ? '是' : '否'} |`);
    lines.push(`| 快照数 | ${e.snapshot?.count ?? 0} |`);
    if (e.apis) {
      const bad = Object.entries(e.apis).filter(([, v]) => !v.ok).map(([k]) => k);
      lines.push(`| 接口探测 | ${bad.length ? `异常：${bad.join(', ')}` : '全部可用'} |`);
    }
  }

  if (report.capabilities?.recommendations?.length) {
    lines.push('');
    lines.push('## 优化推演（按能力画像）');
    lines.push('');
    lines.push('| 分支 | 结论 | 阶段 | 验收 | 回退 |');
    lines.push('|---|---|---|---|---|');
    for (const r of report.capabilities.recommendations) {
      lines.push(`| ${r.branch} | ${r.decision} | ${r.stage} | ${r.metric} | ${r.rollback} |`);
    }
  }

  lines.push('');
  lines.push('## 判定');
  lines.push('');
  lines.push(report.verdict);
  return lines.join('\n');
}

/* ── main ─────────────────────────────────────────────────────────── */

async function main() {
  if (live) {
    console.log(`[eval] --live：驱动 ${live} 跑用例…`);
    await runLive(live);
  }

  const dir = resolveSnapshotDir();
  if (!existsSync(dir)) {
    console.error(`[eval] 找不到快照目录：${dir}`);
    console.error('[eval] 先跑一次诊断（例如 POST /api/chat/demo），或用 --from 指定目录');
    process.exit(2);
  }

  const files = readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => path.join(dir, f));
  const rows = [];
  for (const f of files) {
    try {
      rows.push(analyse(JSON.parse(readFileSync(f, 'utf8')), f));
    } catch (e) {
      record('L1.snapshot.parse', 'critical', false, `${path.basename(f)}: ${e.message}`);
    }
  }

  // 人工标注（eval/labels.jsonl）：样本够 10 条才计算精确率，不足就明说
  const labelFile = path.join(root, 'eval', 'labels.jsonl');
  const labels = new Map();
  if (existsSync(labelFile)) {
    for (const line of readFileSync(labelFile, 'utf8').split('\n')) {
      const t = line.trim();
      if (!t) continue;
      try {
        const v = JSON.parse(t);
        if (v.jobId) labels.set(v.jobId, v);
      } catch {
        /* 跳过坏行 */
      }
    }
  }
  const snapshotIds = new Set(rows.map((r) => r.jobId).filter(Boolean));
  const matched = [...labels.values()].filter((l) => snapshotIds.has(l.jobId));
  const labeled = matched.length;
  const good = matched.filter((l) => l.label === 'true_positive').length;
  record(
    'L3.labeled',
    'advisory',
    labeled >= 10,
    `已标注 ${labeled} 条${labeled < 10 ? '（≥10 才计算精确率）' : ''}`,
  );
  if (labeled >= 10) {
    record(
      'L3.precision',
      'advisory',
      good / labeled >= 0.6,
      `${((good / labeled) * 100).toFixed(1)}%（${good}/${labeled}）`,
    );
  }
  const l3Stats = { labeled, good, precision: labeled >= 10 ? good / labeled : null };
  // 能力探测的时效与采样证据：写进报告，而不是只留在终端
  const capFile = path.join(root, 'eval', 'runs', 'capabilities.json');
  let capabilities = null;
  if (existsSync(capFile)) {
    capabilities = JSON.parse(readFileSync(capFile, 'utf8'));
    const ageDays = (Date.now() - statSync(capFile).mtimeMs) / 86_400_000;
    record(
      'L1.probe.freshness',
      'advisory',
      ageDays <= 7,
      `能力画像 ${ageDays.toFixed(1)} 天前（>7 天建议重跑 npm run probe:acp）`,
    );

    const voteOf = (key) => {
      const ev =
        key === 'planBlocksWrites'
          ? capabilities?.evidence?.planMode
          : key === 'forkInheritsHistory'
            ? capabilities?.evidence?.forkHistory
            : capabilities?.evidence?.subagents;
      return ev?.votes ?? null;
    };
    for (const key of ['planBlocksWrites', 'forkInheritsHistory', 'subagentsVisible']) {
      if (capabilities?.acpSkipped) {
        record(`L2.probe.${key}`, 'advisory', false, '本次只有环境探测（--env-only），ACP 能力未采样');
        continue;
      }
      const votes = voteOf(key);
      record(
        `L2.probe.${key}`,
        'advisory',
        Array.isArray(votes) && votes.length >= 3,
        Array.isArray(votes)
          ? `${votes.length} 次采样 ${votes.map((v) => (v ? '✓' : '✗')).join('')}`
          : '未采样（单次结果不可靠，用 --repeat 3）',
      );
    }
  }

  // 汇总断言
  const ids = [...new Set(results.map((r) => r.id))];
  const assertions = ids.map((id) => {
    const rs = results.filter((r) => r.id === id);
    return {
      id,
      level: rs[0].level,
      pass: rs.filter((r) => r.ok).length,
      total: rs.length,
      details: rs.filter((r) => !r.ok).map((r) => r.detail),
    };
  });

  const criticalFails = assertions.filter((a) => a.level === 'critical' && a.pass < a.total);
  const advisoryFails = assertions.filter((a) => a.level === 'advisory' && a.pass < a.total);

  let verdict;
  if (files.length === 0) verdict = '⚠️ 没有快照，无法评测';
  else if (criticalFails.length) verdict = `❌ Block：${criticalFails.map((a) => a.id).join(', ')} 未通过`;
  else if (advisoryFails.length) verdict = `✅ Pass（有 ${advisoryFails.length} 项建议项未达标）`;
  else verdict = '✅ Pass';

  const report = {
    at: new Date().toISOString(),
    source: dir,
    summary: summarise(rows),
    assertions,
    jobs: rows,
    capabilities,
    verdict,
  };

  mkdirSync(path.join(root, 'eval', 'runs'), { recursive: true });
  const stamp = report.at.replace(/[:.]/g, '-');
  writeFileSync(path.join(root, 'eval', 'runs', `${stamp}.json`), JSON.stringify(report, null, 2) + '\n', 'utf8');
  writeFileSync(path.join(root, 'eval', 'runs', `${stamp}.md`), renderMarkdown(report) + '\n', 'utf8');

  console.log(`\n[eval] 快照 ${report.summary.snapshots} 份  (${dir})`);
  console.log(`[eval] TTD p50=${report.summary.ttdP50 ?? '-'}ms  p95=${report.summary.ttdP95 ?? '-'}ms  TTFI p50=${report.summary.ttfiP50 ?? '-'}ms`);
  for (const a of assertions) {
    const mark = a.pass === a.total ? '✓' : a.level === 'critical' ? '✗' : '!';
    console.log(`  ${mark} ${a.id.padEnd(28)} ${a.pass}/${a.total}`);
  }
  console.log(`\n[eval] ${verdict}`);
  console.log(`[eval] 报告：eval/runs/${stamp}.md`);

  if (strict && (!files.length || criticalFails.length)) process.exit(1);
}

main().catch((e) => { console.error('[eval] fatal:', e.message); process.exit(2); });






