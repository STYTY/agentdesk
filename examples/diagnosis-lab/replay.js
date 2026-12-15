// Pure, offline replay. One scope is a trusted adapter's tenant/environment/room mapping.
(function (lab) {
  const policy = {
    lookback: 120,
    wait: 300,
    quiet: 5,
    batch: 10,
    autoFiles: true,
    bot: 'desk',
    rooms: { work: 'mention', ops: 'auto', dm: 'private', other: 'mention' },
    users: ['u1', 'u2'],
    staff: ['u2'],
  };
  const enums = ['mention', 'auto', 'private', 'off', 'observe'];
  const validId = (s) => typeof s === 'string' && /^[\w.-]{1,96}$/.test(s);
  function check(ok, msg) {
    if (!ok) throw Error(msg);
  }
  function number(x, min, max, key) {
    check(Number.isSafeInteger(x) && x >= min && x <= max, '参数越界 ' + key);
  }
  function fingerprint(obj) {
    if (Array.isArray(obj)) return '[' + obj.map(fingerprint).join(',') + ']';
    if (obj && typeof obj === 'object')
      return (
        '{' +
        Object.keys(obj)
          .sort()
          .map((k) => JSON.stringify(k) + ':' + fingerprint(obj[k]))
          .join(',') +
        '}'
      );
    return JSON.stringify(obj);
  }
  function replay(input, settings = {}, until = Infinity, initial = []) {
    const cfg = { ...policy, ...settings };
    for (const k of ['lookback', 'wait', 'quiet', 'batch']) number(cfg[k], 1, 86400, k);
    check(
      typeof cfg.autoFiles === 'boolean' &&
        validId(cfg.bot) &&
        Array.isArray(cfg.users) &&
        Array.isArray(cfg.staff) &&
        cfg.rooms &&
        Object.values(cfg.rooms).every((v) => enums.includes(v)),
      '检查群与人员策略',
    );
    check(Array.isArray(input) && input.length <= 5000, '需要至多 5000 个事件');
    const trace = [],
      cases = [],
      tasks = [],
      archive = [],
      seen = new Map(),
      links = new Map();
    const key = (m) => JSON.stringify([m.room, m.id]);
    function log(at, m, action, reason, c) {
      trace.push({
        at,
        id: m.id || '-',
        room: m.room,
        user: m.user,
        text: m.text || '',
        action,
        reason,
        caseId: c?.id || '',
        device: c?.device || m.device || '',
      });
    }
    // A poll batch is materialized before timers fire. Old versions cannot revive a deleted message.
    const groups = new Map();
    for (const event of input) {
      const m = { text: '', kind: 'message', rev: 1, files: [], mentions: [], ...event };
      number(m.at, 0, 1e10, 'at');
      number(m.rev, 1, 1e9, 'rev');
      if (m.at > until) continue;
      check(
        validId(m.room) &&
          validId(m.user) &&
          typeof m.text === 'string' &&
          m.text.length <= 4096 &&
          Array.isArray(m.files) &&
          m.files.length <= 16 &&
          Array.isArray(m.mentions),
        '无效消息',
      );
      for (const k of ['device', 'request', 'ref', 'topic', 'thread'])
        if (m[k] != null) check(validId(m[k]), '无效字段 ' + k);
      for (const k of [
        'authorized',
        'operator',
        'privateApproved',
        'bot',
        'bootstrap',
        'denied',
        'clockSkew',
        'partial',
        'paused',
        'stale',
        'complete',
        'forwarded',
        'correction',
      ])
        check(m[k] == null || typeof m[k] === 'boolean', '无效布尔值 ' + k);
      if (m.sent != null) number(m.sent, 0, 1e10, 'sent');
      check(['message', 'other', 'note', 'delete', 'recover'].includes(m.kind), '未知消息类型');
      if (m.work)
        check(
          typeof m.work === 'object' &&
            Object.keys(m.work).every((k) =>
              [
                'priority',
                'agentSec',
                'tokens',
                'tools',
                'ruleHit',
                'historyHit',
                'missing',
                'conflict',
                'needsTool',
                'canTool',
                'badRef',
                'failed',
              ].includes(k),
            ),
          '无效调度字段',
        );
      for (const f of m.files)
        check(
          validId(f.hash) &&
            [f.abnormal, f.relevant].every((v) => v == null || typeof v === 'boolean') &&
            (!f.device || validId(f.device)) &&
            ['ready', 'pending', 'failed', undefined].includes(f.state),
          '附件需要合法 hash、device 和状态',
        );
      if (!groups.has(m.at)) groups.set(m.at, []);
      groups.get(m.at).push(m);
    }
    const attach = (c, m) => {
      if (!c.people.includes(m.user)) c.people.push(m.user);
      links.set(key(m), c);
      c.messages.push(m.id);
    };
    for (const init of initial) {
      const m = init.origin;
      const c = {
        id: 'C' + (cases.length + 1),
        room: m.room,
        owner: m.user,
        device: m.device,
        request: m.request,
        origin: m,
        open: 0,
        version: 1,
        people: [],
        messages: [],
        hashes: ['h1'],
        pending: [],
        due: Infinity,
        ...init,
      };
      cases.push(c);
      attach(c, m);
    }
    function submit(c, at, action) {
      c.version++;
      c.state = 'active';
      c.due = Infinity;
      const job = {
        ...c.work,
        at,
        id: c.id,
        scope: c.room,
        device: c.device,
        version: c.version,
        files: [...c.hashes],
        source: c.origin.id,
      };
      tasks.push(job);
      c.lastJob = job;
      log(
        at,
        c.origin,
        action,
        '证据版本 ' + c.version + ' · ' + c.hashes.length + ' 份材料' + (c.partial ? ' · 部分缺失' : ''),
        c,
      );
    }
    function flush(t, inclusive) {
      for (const c of cases
        .filter((c) => Number.isFinite(c.due) && (inclusive ? c.due <= t : c.due < t))
        .sort((a, b) => a.due - b.due)) {
        if (c.state === 'waiting' || (c.state === 'updating' && c.pending.length)) {
          log(c.due, c.origin, 'ASK', '等包到期，请补充材料', c);
          c.state = c.version ? 'active' : 'expired';
          c.due = Infinity;
        } else if (c.state === 'ready') submit(c, c.due, 'RUN');
        else if (c.state === 'updating') submit(c, c.due, 'UPDATE');
      }
    }
    function invalidate(c, at) {
      for (const job of tasks) if (job.id === c.id) job.cancelAt = at;
      c.state = 'canceled';
      c.due = Infinity;
    }
    function processMessage(m) {
      const { at, text, room, user, device, request } = m;
      const mode = cfg.rooms[room];
      const out = (action, why, c) => log(at, m, action, why, c);
      if (m.kind === 'recover') return out('RECOVER', '已有执行或投递记录，仅核对状态');
      if (m.bootstrap) return out('IGNORE', '首次建立水位，不补单');
      if (m.stale || m.paused || m.clockSkew) return out('HOLD', '积压、暂停或时钟待确认');
      if (m.kind === 'other' || m.forwarded) return out('IGNORE', '转发或非诊断附件');
      if (text.startsWith('/detail'))
        return out(
          mode === 'private' && cfg.staff.includes(user) && m.privateApproved === true ? 'STATUS' : 'DENY',
          '专用私信授权检查',
        );
      if (text.startsWith('/')) return out(text === '/help' ? 'HELP' : 'DENY', '命令独立处理');
      const mention = m.mentions.includes(cfg.bot);
      if (m.mentions.length && !mention) return out('IGNORE', '只提及其他人员');
      if (/如何导出|语法|怎么用/.test(text)) return out('HELP', '使用咨询');
      const candidates = cases.filter((c) => c.room === room && (c.thread || '') === (m.thread || ''));
      const replied = m.ref ? links.get(key({ ...m, id: m.ref })) : null;
      if (replied && !candidates.includes(replied)) return out('HOLD', '引用不在当前线程');
      if (replied && user !== replied.owner && !m.authorized) return out('DENY', '无跨人员案件权限');
      const same = (c) => !device || device === c.device;
      const filesDevice =
        m.files.length && m.files.every((f) => f.device === m.files[0].device) ? m.files[0].device : null;
      let target = candidates.filter(
        (c) =>
          same(c) &&
          (!request || request === c.request) &&
          (!m.topic || m.topic === c.topic) &&
          (c.owner === user ||
            (m.authorized === true && device && request && m.topic && m.window && m.window === c.window)) &&
          (!m.window || !c.window || m.window === c.window) &&
          !['expired', 'canceled'].includes(c.state),
      );
      if (filesDevice && target.length > 1) target = target.filter((c) => c.device === filesDevice);
      let c = replied || (!m.ref && target.length === 1 ? target[0] : null);
      if (
        !replied &&
        c &&
        m.files.length &&
        !device &&
        m.files.every((f) => f.device && f.device !== c.device) &&
        c.state !== 'waiting'
      )
        c = null;
      if (c && m.correction) {
        if (user !== c.owner && !m.operator) return out('DENY', '无权更改目标');
        invalidate(c, at);
        return out('ASK', '修正设备，旧结果停止发布', c);
      }
      if (c && (!same(c) || (request && c.request && request !== c.request)))
        return out('ASK', '关联对象冲突', c);
      if (!/复盘|未解决|没解决/.test(text) && /取消|不用查|已恢复|已解决|先别查/.test(text)) {
        if (!c) return out('IGNORE', '已恢复、暂缓或未指定有效案件');
        if (c.owner !== user && !m.operator) return out('DENY', '无权停止');
        invalidate(c, at);
        return c.version
          ? out('CANCEL', '停止待执行任务及外发', c)
          : out('IGNORE', '受理前已经恢复或取消', c);
      }
      if (c?.state === 'canceled') return out('HOLD', '已取消，不自动复活', c);
      if (/进度|怎么样了|上次结果/.test(text) || (c && /为什么/.test(text) && !m.files.length))
        return out(
          c ? (/上次结果/.test(text) && c.state === 'done' ? 'REUSE' : 'STATUS') : 'HOLD',
          '仅查询，不重跑',
          c,
        );
      if (/强制重算/.test(text)) {
        if (!c || !m.operator || c.state !== 'done') return out('DENY', '校验重算授权和原案');
        attach(c, m);
        submit(c, at, 'RERUN');
        return;
      }
      if (m.kind === 'note' && c) {
        if (c.state === 'ready' && !c.hashes.length) c.due = Math.min(c.open + 30, at + cfg.quiet);
        return out('MERGE', '补充说明', c);
      }
      if (!c && target.length > 1 && !m.ref) return out('ASK', '存在多个归属，请明确回复');
      const intent = mention || (['auto', 'private'].includes(mode) && /请查|定位|请分析/.test(text));
      let files = m.files;
      const old = archive.filter(
        (x) =>
          x.room === room &&
          x.thread === m.thread &&
          (m.ref
            ? x.id === m.ref && (x.user === user || m.authorized)
            : x.user === user &&
              (m.sent ?? at) >= (x.sent ?? x.at) &&
              (m.sent ?? at) - (x.sent ?? x.at) <= cfg.lookback) &&
          (!device || x.files.some((f) => f.device === device)),
      );
      if (!c && !files.length && intent && old.length) {
        if (old.length !== 1) return out('ASK', '多个候选包，需指定引用');
        files = old[0].files;
      }
      if (c && !files.length && !intent && !/发完了/.test(text)) return out('IGNORE', '无新增故障意图');
      if (m.ref && !replied && !old.length) return out('HOLD', '引用无效或待授权');
      if (!c && !intent && files.length) {
        if (/暂缓|不要分析/.test(text)) return out('IGNORE', '用户要求暂缓');
        archive.push(m);
        if (
          mode !== 'auto' ||
          !cfg.autoFiles ||
          !files.some((f) => f.abnormal && f.window && f.device && (!f.state || f.state === 'ready'))
        )
          return out('HOLD', '仅暂存附件，等待明确求助');
      } else if (!c && !intent)
        return out(/@|失败|超时|查|继续/.test(text) ? 'HOLD' : 'IGNORE', '无有效请求');
      if (mode === 'observe') return out('HOLD', '观察模式');
      const devices = [...new Set(files.map((f) => f.device).filter(Boolean))];
      if (files.length && !device && !c && devices.length > 1) return out('ASK', '多设备包需确认目标');
      const d = device || c?.device || (devices.length === 1 ? devices[0] : null);
      if (!d || (!files.length && !c && !/失败|卡住|停滞|超时|异常|报错|告警/.test(text)))
        return out('ASK', '请补充设备、时间、现象或引用日志');
      if (files.length && !files.every((f) => f.device === d))
        return out('ASK', '设备不符或附件范围不清', c);
      if (files.some((f) => f.state === 'failed') && !m.partial) {
        if (c) {
          c.state = c.version ? 'active' : 'expired';
          c.due = Infinity;
        }
        return out('ASK', '解析失败，需重新上传', c);
      }
      if (!c && files.length && files.every((f) => f.relevant === false || f.state === 'failed'))
        return out('ASK', '无可用材料');
      if (!c) {
        c = {
          id: 'C' + (cases.length + 1),
          room,
          thread: m.thread,
          owner: user,
          device: d,
          request,
          topic: m.topic,
          window: m.window,
          messages: [],
          people: [],
          hashes: [],
          pending: [],
          state: 'new',
          open: at,
          version: 0,
          origin: m,
          work: m.work || {},
        };
        cases.push(c);
        if (archive.at(-1) === m) archive.pop();
        if (!m.files.length && old.length === 1) {
          attach(c, old[0]);
          archive.splice(archive.indexOf(old[0]), 1);
        }
      }
      attach(c, m);
      if (m.partial) c.partial = true;
      const fresh = files.filter(
        (f) =>
          f.state !== 'pending' &&
          f.state !== 'failed' &&
          f.relevant !== false &&
          !c.hashes.includes(f.hash),
      );
      c.hashes = [...new Set([...c.hashes, ...fresh.map((f) => f.hash)])];
      for (const f of files) {
        c.pending = c.pending.filter((x) => x !== f.hash);
        if (f.state === 'pending') c.pending.push(f.hash);
      }
      if (['active', 'done', 'queued', 'updating'].includes(c.state)) {
        if (c.pending.length) {
          c.state = 'updating';
          c.due = at + cfg.wait;
          return out('WAIT', '增量材料未就绪', c);
        }
        if (!fresh.length)
          return out(files.length || c.state === 'done' ? 'REUSE' : 'STATUS', '无有效增量', c);
        if (c.state === 'queued') return out('MERGE', '领取前合并快照', c);
        c.state = 'updating';
        c.due = Math.max(at + 30, c.busyUntil || 0);
        return out('MERGE', '新证据进入唯一待复核版本', c);
      }
      if (
        c.pending.length ||
        (!c.hashes.length && (/稍后|等包|发包/.test(text) || c.state === 'waiting'))
      ) {
        c.state = 'waiting';
        c.due = Math.max(at, c.open + cfg.wait);
        return out('WAIT', '等待承诺的文件或解析完成', c);
      }
      const wasReady = c.state === 'ready';
      c.state = 'ready';
      c.due = at + (m.complete || /发完了/.test(text) ? 0 : files.length ? cfg.batch : cfg.quiet);
      if (wasReady && !c.hashes.length) c.due = Math.min(c.due, c.open + 30);
      out('WAIT', '等待静默或同批材料', c);
    }

    for (const [at, page] of [...groups].sort(([a], [b]) => a - b)) {
      flush(at, false);
      const accepted = new Map();
      for (const m of page) {
        const say = (a, r) => log(at, m, a, r);
        if (!validId(m.id)) {
          say('HOLD', '缺少稳定消息 ID');
          continue;
        }
        if (m.bot || m.user === cfg.bot) {
          say('IGNORE', '机器人回显');
          continue;
        }
        if (
          !Object.hasOwn(cfg.rooms, m.room) ||
          cfg.rooms[m.room] === 'off' ||
          !cfg.users.includes(m.user) ||
          m.denied
        ) {
          say('DENY', '人员或群未获授权');
          continue;
        }
        const k = key(m),
          old = seen.get(k);
        const copy = { ...m };
        delete copy.at;
        delete copy.rev;
        delete copy.sent;
        const sig = fingerprint(copy);
        if (old && old.user !== m.user) {
          say('DENY', '同一消息发送人不符');
          continue;
        }
        if (old && (old.deleted || m.rev < old.rev || (m.rev === old.rev && sig === old.sig))) {
          say('IGNORE', '重复、旧版本或已撤回');
          continue;
        }
        if (old && m.rev > old.rev && old.sig === sig) {
          old.rev = m.rev;
          say('IGNORE', '修订后有效输入未变化');
          continue;
        }
        const previous = links.get(k);
        if (old && old.rev === m.rev && m.kind !== 'delete') {
          accepted.delete(k);
          if (previous) invalidate(previous, at);
          const index = archive.findIndex((x) => key(x) === k);
          if (index !== -1) archive.splice(index, 1);
          say('HOLD', '同版本内容冲突');
          continue;
        }
        seen.set(k, { sig, rev: m.rev, user: m.user, deleted: m.kind === 'delete' });
        if (old) {
          const i = archive.findIndex((x) => key(x) === k);
          if (i !== -1) archive.splice(i, 1);
          if (previous) invalidate(previous, at);
        }
        if (m.kind === 'delete') {
          accepted.delete(k);
          say('IGNORE', '已撤回');
          continue;
        }
        accepted.set(k, m);
      }
      for (const m of [...accepted.values()].sort((a, b) => (a.sent ?? at) - (b.sent ?? at)))
        processMessage(m);
      flush(at, true);
    }
    flush(until, true);
    return { trace, tasks, cases: cases.map(({ lastJob, origin, work, ...c }) => c) };
  }
  Object.assign(lab, { policy, replay, number, validId, check });
})((globalThis.DiagnosisLab ??= {}));
