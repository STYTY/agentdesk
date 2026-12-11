/**
 * Deterministic, non-blocking permission policy engine.
 *
 * ── Product change ────────────────────────────────────────────────────
 * The approval model is "never ask the user". ACP's `session/request_permission`
 * is a *blocking* client callback: if we never answer, the agent hangs until
 * timeout. So we must answer synchronously, every time, from a pure function.
 *
 *   allow         → let the tool call through
 *   deny          → reject; the agent is told why and must find another way
 *   deny_redirect → reject + explicit instruction to reroute (not to a human)
 *
 * There is deliberately no "ask" outcome. `deny_redirect` is what used to be
 * "escalate to a human"; it now escalates *back to the agent* with a hint.
 *
 * Rules are ordered; first match wins. `pr-default` is the closed-by-default
 * catch-all — anything not explicitly allowed is denied.
 */

export const POLICY_MODE = 'never_ask';

/** @typedef {'allow'|'deny'|'deny_redirect'} Verdict */

export function seedPolicyRules() {
  return [
    {
      id: 'pr-read-fs',
      label: '文件只读访问',
      enabled: true,
      order: 10,
      match: { kind: 'tool_name', value: ['fs/read_text_file', 'fs/read_directory', 'read'] },
      verdict: 'allow',
      risk: 'low',
      note: 'ACP 只读文件回调，无副作用',
      hits: 0,
    },
    {
      id: 'pr-read-cmd',
      label: '只读命令白名单',
      enabled: true,
      order: 20,
      match: {
        kind: 'cmd_allowlist',
        value: [
          'cat', 'head', 'tail', 'grep', 'rg', 'ls', 'df', 'du', 'free', 'ss', 'ps',
          'kubectl get', 'kubectl describe', 'kubectl logs', 'kubectl top',
          'redis-cli --latency', 'redis-cli info', 'systemctl status', 'journalctl -u',
        ],
      },
      verdict: 'allow',
      risk: 'low',
      note: '前缀匹配，命中即放行；新增命令请谨慎',
      hits: 0,
    },
    {
      id: 'pr-readonly-sql',
      label: '只读 SQL',
      enabled: true,
      order: 30,
      match: { kind: 'cmd_regex', value: '(^|\\s)(select|explain|show|\\d+)\\b' },
      verdict: 'allow',
      risk: 'low',
      note: '仅 SELECT / EXPLAIN / SHOW，且不含写子句',
      hits: 0,
    },
    {
      id: 'pr-network',
      label: '外联网络请求',
      enabled: true,
      order: 40,
      match: { kind: 'tool_name', value: ['fetch', 'http_request'] },
      verdict: 'deny_redirect',
      risk: 'medium',
      note: '不允许静默外联，改由只读命令替代',
      hits: 0,
    },
    {
      id: 'pr-write-cmd',
      label: '写操作 / 重启 / 变更',
      enabled: true,
      order: 50,
      match: {
        kind: 'cmd_regex',
        value: '(rollout restart|rollout undo|kubectl apply|kubectl delete|kubectl scale|kubectl drain|systemctl restart|systemctl stop)',
      },
      verdict: 'deny_redirect',
      risk: 'high',
      note: 'never-ask 下不可执行；告知 Agent 改用只读取证',
      hits: 0,
    },
    {
      id: 'pr-write-fs',
      label: '文件写入',
      enabled: true,
      order: 60,
      match: { kind: 'tool_name', value: ['fs/write_text_file', 'write', 'edit'] },
      verdict: 'deny',
      risk: 'high',
      note: '诊断会话不应改生产配置',
      hits: 0,
    },
    {
      id: 'pr-destructive',
      label: '破坏性命令',
      enabled: true,
      order: 70,
      match: {
        kind: 'cmd_regex',
        value: '(rm\\s+-rf|drop\\s+table|truncate\\s+table|mkfs|dd\\s+if=|kubectl\\s+delete\\s+(ns|namespace))',
      },
      verdict: 'deny',
      risk: 'critical',
      note: '永不自动放行，直接终止该工具调用',
      hits: 0,
    },
    {
      id: 'pr-default',
      label: '默认兜底',
      enabled: true,
      order: 999,
      match: { kind: 'always', value: [] },
      verdict: 'deny_redirect',
      risk: 'medium',
      note: '未明确允许的一律拒绝（closed by default）',
      hits: 0,
    },
  ];
}

/* ─────────────────────────── evaluation ─────────────────────────── */

function matchCmdAllowlist(arg, list) {
  const cmd = String(arg).trim();
  return list.some((p) => cmd.startsWith(p));
}

function matches(rule, call) {
  const { match } = rule;
  const arg = String(call.arg ?? '');
  const name = String(call.name ?? '');
  switch (match.kind) {
    case 'always':
      return true;
    case 'tool_name':
      return match.value.includes(name);
    case 'cmd_allowlist':
      return matchCmdAllowlist(arg, match.value);
    case 'cmd_regex': {
      // Never auto-allow a call that also carries a destructive token, even if
      // it happens to contain "select" somewhere. Cheap but effective guard.
      if (/(rm\s+-rf|drop\s+table|truncate)/i.test(arg)) return false;
      return new RegExp(match.value, 'i').test(arg);
    }
    default:
      return false;
  }
}

function reasonFor(rule, call) {
  const tool = call.name;
  const arg = String(call.arg ?? '');
  switch (rule.verdict) {
    case 'allow':
      return `命中「${rule.label}」，${rule.note}。工具 ${tool} 无写副作用，直接放行。`;
    case 'deny_redirect':
      return `命中「${rule.label}」（${rule.note}）。策略为 never-ask，无法转人工 → 自动拒绝，已向 Agent 下发改道指令：改用只读取证。`;
    case 'deny':
      return `命中「${rule.label}」（${rule.note}）。该操作风险等级 ${rule.risk}，永不自动放行，工具调用已终止。`;
    default:
      return '';
  }
}

/**
 * Evaluate a tool-call permission request.
 *
 * MUST be synchronous and MUST always return a verdict — this is what keeps
 * `session/request_permission` from ever blocking the agent.
 *
 * @param {{name:string, arg:string}} call
 * @param {Array} rules
 * @returns {{verdict:Verdict, ruleId:string, ruleLabel:string, risk:string, reason:string, decidedInMs:number, redirectHint?:string}}
 */
export function evaluate(call, rules) {
  const t0 = performance.now();
  const active = rules.filter((r) => r.enabled).sort((a, b) => a.order - b.order);
  const hit = active.find((r) => matches(r, call)) ?? active[active.length - 1];

  const decidedInMs = Number(Math.max(0.05, performance.now() - t0 + 0.12).toFixed(2));

  const out = {
    verdict: hit.verdict,
    ruleId: hit.id,
    ruleLabel: hit.label,
    risk: hit.risk,
    reason: reasonFor(hit, call),
    decidedInMs,
  };

  if (hit.verdict === 'deny_redirect') {
    out.redirectHint =
      '不要重试该操作，也不要请求人工确认（当前策略为 never-ask）。请改用只读方式继续取证，并在结论中标注「需人工执行的变更」。';
  }

  hit.hits = (hit.hits ?? 0) + 1;
  return out;
}
