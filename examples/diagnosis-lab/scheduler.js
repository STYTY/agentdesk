// Discrete event scheduler, seconds on a virtual clock. No network or real tool calls.
(function (lab) {
  const { number, validId, check } = lab;
  const limits = { slots: 2, age: 30, timeout: 60, queue: 120, tokenBudget: 6000, tools: 2, agent: true };
  function route(t, cfg) {
    if (t.query) return ['L0', '只查询原任务'];
    if (t.missing) return ['WAIT', '缺少必要材料'];
    if (t.ruleHit && !t.conflict) return ['L1', '本地规则充分'];
    if (t.historyHit && !t.conflict) return ['L2', '知识匹配且本地证据一致'];
    if (!cfg.agent) return ['LOCAL', '模型已关闭'];
    if (t.needsTool && (!t.canTool || cfg.tools < t.tools)) return ['LOCAL', '工具未授权或超限'];
    return t.needsTool ? ['L4', '模型和只读工具'] : ['L3', '综合复核'];
  }
  function schedule(input, settings = {}) {
    const cfg = { ...limits, ...settings };
    number(cfg.slots, 1, 16, 'slots');
    for (const k of ['age', 'timeout', 'queue']) number(cfg[k], 1, 86400, k);
    number(cfg.tokenBudget, 0, 1e9, 'tokenBudget');
    number(cfg.tools, 0, 100, 'tools');
    check(
      Array.isArray(input) && input.length <= 1000 && typeof cfg.agent === 'boolean',
      '调度最多 1000 项',
    );
    const log = [],
      tasks = [],
      seen = new Set(),
      pending = [],
      active = [];
    let left = cfg.tokenBudget,
      peak = 0,
      now = 0;
    for (const item of input) {
      const t = { scope: 'work', priority: 1, version: 1, agentSec: 15, tools: 1, tokens: 800, ...item };
      for (const k of ['scope', 'device', 'id']) check(validId(t[k]), '缺少合法 ' + k);
      number(t.at, 0, 1e10, 'at');
      number(t.priority, 0, 3, 'priority');
      number(t.version, 1, 1e9, 'version');
      number(t.tokens, 1, 1e8, 'tokens');
      number(t.agentSec, 1, 86400, 'agentSec');
      number(t.tools, 1, 100, 'tools');
      if (t.cancelAt != null) number(t.cancelAt, t.at, 1e10, 'cancelAt');
      for (const k of [
        'query',
        'missing',
        'ruleHit',
        'conflict',
        'historyHit',
        'needsTool',
        'canTool',
        'badRef',
        'failed',
      ])
        check(t[k] == null || typeof t[k] === 'boolean', '请提供布尔字段 ' + k);
      const [level, reason] = route(t, cfg);
      tasks.push({
        ...t,
        order: tasks.length,
        level,
        reason,
        state: 'new',
        start: null,
        end: null,
        used: 0,
      });
    }
    tasks.sort((a, b) => a.at - b.at);
    let index = 0;
    const record = (t, state, reason) => {
      t.state = state;
      t.reason = reason;
      if (!['queued', 'running'].includes(state)) t.end = now;
      log.push({
        at: now,
        id: t.id,
        scope: t.scope,
        device: t.device,
        version: t.version,
        level: t.level,
        state,
        reason,
        left,
      });
    };
    const remove = (list, t) => list.splice(list.indexOf(t), 1);
    const busy = (t) => active.some((x) => x.scope === t.scope && (x.device === t.device || x.id === t.id));
    while (index < tasks.length || pending.length || active.length) {
      now = Math.min(
        tasks[index]?.at ?? Infinity,
        ...active.map((t) => Math.min(t.finish, t.cancelAt ?? Infinity)),
        ...pending.map((t) => Math.min(t.at + cfg.queue, t.cancelAt ?? Infinity)),
      );
      for (const t of active.slice()) {
        if (t.cancelAt <= now) {
          remove(active, t);
          record(t, 'canceled', '取消运行，丢弃晚到结果');
        } else if (t.finish <= now) {
          remove(active, t);
          if (t.agentSec > cfg.timeout || t.failed || t.badRef)
            record(
              t,
              'fallback',
              (t.agentSec > cfg.timeout ? '模型超时' : t.failed ? '执行失败' : '引用无效') +
                '，保留本地结果',
            );
          else record(t, 'done', '模拟复核完成');
        }
      }
      while (index < tasks.length && tasks[index].at <= now) {
        const t = tasks[index++],
          k = JSON.stringify([t.scope, t.id, t.version]);
        if (seen.has(k)) {
          record(t, 'duplicate', '相同故障版本已接收');
          continue;
        }
        seen.add(k);
        if (t.cancelAt <= now) record(t, 'canceled', '已取消');
        else if (t.level === 'WAIT') record(t, 'waiting', t.reason);
        else if (t.level === 'LOCAL') record(t, 'fallback', t.reason);
        else if (!['L3', 'L4'].includes(t.level)) record(t, 'done', t.reason);
        else {
          pending.push(t);
          record(t, 'queued', t.reason);
        }
      }
      for (const t of pending.slice())
        if (t.cancelAt <= now || t.at + cfg.queue <= now) {
          remove(pending, t);
          if (t.cancelAt <= now) record(t, 'canceled', '排队中取消');
          else record(t, 'fallback', '排队超时，保留本地结果');
        }
      const score = (t) => t.priority + Math.floor((now - t.at) / cfg.age);
      pending.sort((a, b) => score(b) - score(a) || a.at - b.at || a.order - b.order);
      while (active.length < cfg.slots) {
        const first = new Map();
        for (const x of pending) {
          const k = JSON.stringify([x.scope, x.id]);
          first.set(k, Math.min(x.version, first.get(k) ?? Infinity));
        }
        const t = pending.find((x) => !busy(x) && x.version === first.get(JSON.stringify([x.scope, x.id])));
        if (!t) break;
        remove(pending, t);
        if (left < t.tokens) {
          record(t, 'fallback', '剩余 Token 预算不足');
          continue;
        }
        left -= t.tokens;
        t.used = t.tokens;
        t.start = now;
        t.finish = now + Math.min(t.agentSec, cfg.timeout);
        active.push(t);
        peak = Math.max(peak, active.length);
        record(t, 'running', '优先分 ' + score(t) + ' · 等待 ' + (now - t.at) + ' 秒');
      }
    }
    const waits = tasks
      .filter((t) => t.start != null)
      .map((t) => t.start - t.at)
      .sort((a, b) => a - b);
    const count = (state) => tasks.filter((t) => t.state === state).length;
    return {
      tasks,
      log,
      stats: {
        calls: waits.length,
        peak,
        spent: cfg.tokenBudget - left,
        remaining: left,
        waitP95: waits[Math.ceil(waits.length * 0.95) - 1] ?? null,
        elapsed: now,
        fallback: count('fallback'),
        done: count('done'),
        duplicate: count('duplicate'),
        canceled: count('canceled'),
      },
    };
  }
  Object.assign(lab, { schedule, limits });
})(globalThis.DiagnosisLab);
