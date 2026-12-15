const lab = globalThis.DiagnosisLab;
const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const names = {
  RUN: '启动',
  UPDATE: '增量',
  ASK: '追问',
  DENY: '拒绝',
  WAIT: '等待',
  MERGE: '合并',
  STATUS: '进度',
  REUSE: '复用',
  HELP: '帮助',
  IGNORE: '忽略',
  HOLD: '候选',
  CANCEL: '取消',
  RECOVER: '恢复',
  RERUN: '重算',
  done: '完成',
  running: '运行',
  fallback: '降级',
  waiting: '待材料',
  duplicate: '重复',
  queued: '排队',
  canceled: '取消',
};
const badge = (k) =>
  '<span class="tag ' +
  (['RUN', 'UPDATE', 'done'].includes(k)
    ? 'good'
    : ['ASK', 'WAIT', 'waiting', 'queued'].includes(k)
      ? 'warn'
      : ['DENY', 'fallback', 'CANCEL', 'canceled'].includes(k)
        ? 'bad'
        : ['MERGE', 'running', 'REUSE'].includes(k)
          ? 'blue'
          : '') +
  '">' +
  esc(names[k] || k) +
  '</span>';
const grid = (headers, rows, pick) =>
  '<table><thead><tr>' +
  headers.map((h) => '<th>' + h + '</th>').join('') +
  '</tr></thead><tbody>' +
  rows
    .map(
      (r, i) =>
        '<tr tabindex="0" data-row="' +
        i +
        '" class="' +
        (pick === i ? 'picked' : '') +
        '">' +
        r.map((c, j) => '<td class="' + (j === 3 ? 'wrap' : '') + '">' + c + '</td>').join('') +
        '</tr>',
    )
    .join('') +
  '</tbody></table>';
const fields = [
  {
    lookback: '附件回看 / 秒',
    wait: '等待材料 / 秒',
    quiet: '文本静默 / 秒',
    batch: '文件静默 / 秒',
    autoFiles: '专用群自动接单',
  },
  {
    slots: '模型并发上限',
    timeout: '模型超时 / 秒',
    queue: '排队上限 / 秒',
    age: '优先级提升 / 秒',
    tokenBudget: '总 Token 预算',
    tools: '每任务工具上限',
    agent: '允许模拟 Agent',
  },
];
let tab = 0,
  feed = lab.messages,
  customTasks = null,
  source = 'linked',
  customChat = false,
  inputs,
  result,
  rows,
  stats,
  selected = -1,
  end = 0,
  start = 0,
  now = 0,
  timer = 0,
  dates = [];
const config = [{ ...lab.policy }, { ...lab.limits }],
  baselines = [null, null];
function data() {
  return tab
    ? source === 'load'
      ? lab.load
      : source === 'import'
        ? customTasks
        : lab.replay(feed, config[0]).tasks
    : feed;
}
function metrics(r, at) {
  if (!tab) {
    const log = r.trace.filter((e) => e.at <= at);
    return {
      接收消息: inputs.filter((e) => e.at <= at).length,
      新增故障: log.filter((e) => e.action === 'RUN').length,
      诊断版本: r.tasks.filter((e) => e.at <= at).length,
      '忽略 / 复用': log.filter((e) => ['IGNORE', 'REUSE', 'STATUS'].includes(e.action)).length,
      '追问 / 拒绝': log.filter((e) => ['DENY', 'ASK'].includes(e.action)).length,
    };
  }
  const jobs = r.tasks.filter((t) => t.at <= at);
  return {
    任务输入: jobs.length,
    模型调用: jobs.filter((t) => t.start != null && t.start <= at).length,
    运行中: jobs.filter((t) => t.start != null && t.start <= at && t.end > at).length,
    降级: jobs.filter((t) => t.end <= at && t.state === 'fallback').length,
    '已预留 Token': jobs.reduce((s, t) => s + (t.start != null && t.start <= at ? t.used : 0), 0),
  };
}
function detail(i) {
  selected = i;
  const e = rows[i];
  $('table')
    .querySelectorAll('tbody tr')
    .forEach((tr, j) => tr.classList.toggle('picked', i === j));
  $('detail').innerHTML = e
    ? '<b>' +
      esc(tab ? e.id + ' / ' + e.device : e.id + ' · ' + e.room + ' / ' + e.user) +
      '</b>　' +
      badge(tab ? e.state : e.action) +
      '<p>' +
      esc(e.reason) +
      (tab
        ? ' · ' + esc(e.level) + ' · 剩余预算 ' + e.left
        : ' · ' + esc(e.caseId || '未绑定故障') + ' ' + esc(e.device)) +
      '</p>'
    : '暂无事件，点击单步或播放。';
}
function draw() {
  $('clock').value = now;
  $('tick').textContent = now - start + ' / ' + (end - start) + 's';
  stats = metrics(result, now);
  $('metrics').innerHTML = Object.entries(stats)
    .map(([k, v]) => '<div class="stat">' + k + '<b>' + v + '</b></div>')
    .join('');
  rows = (tab ? result.log : result.trace).filter((x) => x.at <= now).slice(-300);
  const headers = tab
    ? ['时间', '任务', '设备', '调度原因', '级别', '状态']
    : ['时间', '人员', '故障', '消息 / 到期动作', '设备', '决策'];
  const tableRows = rows.map((e) =>
    tab
      ? [
          e.at - start + 's',
          esc(e.id) + ' v' + e.version,
          esc(e.device),
          esc(e.reason),
          esc(e.level),
          badge(e.state),
        ]
      : [
          e.at - start + 's',
          esc(e.user),
          esc(e.caseId || '—'),
          esc(['RUN', 'UPDATE'].includes(e.action) ? e.reason : e.text || e.reason),
          esc(e.device || '—'),
          badge(e.action),
        ],
  );
  $('table').innerHTML = grid(headers, tableRows, rows.length - 1);
  const table = $('table');
  table.scrollTop = table.scrollHeight;
  detail(rows.length - 1);
  $('timeline').innerHTML = '';
  if (tab) {
    const lanes = [];
    for (const t of result.tasks
      .filter((t) => t.start != null && t.start <= now)
      .sort((a, b) => a.start - b.start)) {
      let lane = lanes.find((l) => l.end <= t.start);
      if (!lane) {
        lane = { end: 0, html: '' };
        lanes.push(lane);
      }
      lane.end = t.end;
      const scale = 100 / Math.max(1, end - start);
      lane.html +=
        '<i class="' +
        (t.state === 'fallback' && t.end <= now ? 'slow' : '') +
        '" title="' +
        esc(t.id) +
        ' · ' +
        (Math.min(now, t.end) - t.start) +
        's" style="left:' +
        (t.start - start) * scale +
        '%;width:' +
        (Math.min(now, t.end) - t.start) * scale +
        '%"></i>';
    }
    $('timeline').innerHTML = lanes
      .map(
        (l, i) => '<div class="track">模型槽 ' + (i + 1) + '<div class="rail">' + l.html + '</div></div>',
      )
      .join('');
  }
  $('step').disabled = now >= end;
}
function stop() {
  clearInterval(timer);
  timer = 0;
  $('play').textContent = '播放';
}
function summary(r) {
  const m = metrics(r, Infinity);
  if (tab) {
    delete m['运行中'];
    m['等待 P95 / 秒'] = r.stats.waitP95 ?? '—';
    m['并发峰值'] = r.stats.peak;
  }
  return m;
}
function diff() {
  const old = baselines[tab];
  const values = summary(result);
  const list = Object.entries(values)
    .map(
      ([k, v]) => '<div class="pair">' + k + '<b>' + (old ? old.summary[k] + ' → ' : '') + v + '</b></div>',
    )
    .join('');
  $('diff').innerHTML =
    '<p>' + (old ? '基线 → 当前 · 完整回放' : '完整回放 · 先固定再调参') + '</p>' + list;
}
function load() {
  stop();
  $('error').hidden = true;
  const next = data();
  const r = tab ? lab.schedule(next, config[1]) : lab.replay(next, config[0]);
  if (!tab) lab.schedule(r.tasks, config[1]);
  inputs = next;
  result = r;
  dates = [...new Set((tab ? r.log : r.trace).map((e) => e.at))];
  start = dates[0] ?? 0;
  end = dates.at(-1) ?? 0;
  now = end;
  $('clock').min = start;
  $('clock').max = end;
  $('source').textContent = tab ? '执行时间线' : '事件时间线';
  $('sample').innerHTML = tab
    ? '<option value="linked">来自消息回放</option><option value="load">混合负载样例</option>' +
      (customTasks ? '<option value="import">导入任务</option>' : '')
    : '<option value="default">多群协作样例</option>' +
      (customChat ? '<option value="import">导入消息</option>' : '');
  $('sample').value = tab ? source : feed === lab.messages ? 'default' : 'import';
  draw();
  diff();
}
function controls() {
  $('controls').innerHTML = Object.entries(fields[tab])
    .map(([key, name]) => {
      const value = config[tab][key];
      return (
        '<label>' +
        name +
        '<input id="cfg-' +
        key +
        '" type="' +
        (typeof value === 'boolean'
          ? 'checkbox" ' + (value ? 'checked' : '')
          : 'number" required value="' + value + '"') +
        '></label>'
      );
    })
    .join('');
}
function show(index) {
  tab = index;
  $('title').textContent = tab ? '智能诊断调度器' : '聊天消息感知与回放';
  $('hint').textContent = tab
    ? '按证据选择 L0–L4 路径，观察同设备串行、超时和预算降级。'
    : '检查每次触发的依据，点击事件查看规则判断。时间线显示最近 300 条。';
  $('chat').classList.toggle('on', !tab);
  $('schedule').classList.toggle('on', !!tab);
  $('next').textContent = tab ? '← 返回回放' : '查看调度 →';
  controls();
  load();
}
function fail(e) {
  $('error').textContent = e.message;
  $('error').hidden = false;
  stop();
}
$('controls').onsubmit = (e) => {
  e.preventDefault();
  $('apply').click();
};
$('apply').onclick = () => {
  const prior = config[tab];
  config[tab] = { ...prior };
  try {
    for (const key of Object.keys(fields[tab])) {
      const el = $('cfg-' + key);
      config[tab][key] = el.type === 'checkbox' ? el.checked : el.valueAsNumber;
    }
    load();
    if (!tab) baselines[1] = null;
  } catch (e) {
    config[tab] = prior;
    fail(e);
  }
};
$('restore').onclick = () => {
  config[tab] = { ...(tab ? lab.limits : lab.policy) };
  controls();
  load();
  if (!tab) baselines[1] = null;
};
$('baseline').onclick = () => {
  baselines[tab] = { settings: { ...config[tab] }, summary: summary(result), result };
  diff();
};
$('chat').onclick = () => show(0);
$('schedule').onclick = () => show(1);
$('next').onclick = () => {
  if (!tab && source !== 'linked') {
    source = 'linked';
    baselines[1] = null;
  }
  show(1);
};
$('sample').onchange = (e) => {
  if (tab) {
    source = e.target.value;
    baselines[1] = null;
  } else {
    feed = e.target.value === 'default' ? lab.messages : customChat;
    baselines.fill(null);
  }
  load();
};
$('clock').oninput = (e) => {
  stop();
  now = Number(e.target.value);
  draw();
};
$('step').onclick = () => {
  stop();
  now = dates.find((t) => t > now) ?? end;
  draw();
};
$('reset').onclick = () => {
  stop();
  now = start;
  draw();
};
$('play').onclick = () => {
  if (timer) {
    stop();
    return;
  }
  if (now >= end) now = start;
  draw();
  $('play').textContent = '暂停';
  let last = performance.now(),
    fraction = 0;
  timer = setInterval(() => {
    const t = performance.now();
    fraction += ((t - last) * parseInt($('speed').value)) / 1000;
    last = t;
    if (fraction >= 1) {
      now = Math.min(end, now + Math.floor(fraction));
      fraction %= 1;
      draw();
    }
    if (now >= end) stop();
  }, 100);
};
$('table').onclick = (e) => {
  const tr = e.target.closest('[data-row]');
  if (tr) detail(Number(tr.dataset.row));
};
$('table').onkeydown = (e) => {
  if (e.key === 'Enter') e.target.click();
};
$('import').onclick = () => $('file').click();
$('file').onchange = async (e) => {
  try {
    const file = e.target.files[0];
    if (!file) return;
    if (file.size > 4 * 1024 * 1024) throw Error('文件超过 4 MiB，请先分批脱敏');
    const current = tab;
    const text = (await file.text()).trim();
    if (tab !== current) throw Error('页面已切换，请重新导入');
    const items = text.startsWith('[')
      ? JSON.parse(text)
      : text
          .split(/\r?\n/)
          .filter((s) => s.trim())
          .map((s) => JSON.parse(s));
    if (!items.length) throw Error('没有输入');
    if (tab) {
      lab.schedule(items, config[1]);
      customTasks = items;
      source = 'import';
      baselines[1] = null;
    } else {
      const check = lab.replay(items, config[0]);
      lab.schedule(check.tasks, config[1]);
      feed = customChat = items;
      baselines.fill(null);
    }
    load();
  } catch (err) {
    fail(err);
  } finally {
    e.target.value = '';
  }
};
$('export').onclick = () => {
  const report = {
    type: tab ? 'scheduler' : 'chat',
    schema: 1,
    input: inputs,
    settings: config[tab],
    summary: summary(result),
    baseline: baselines[tab],
    result,
  };
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
  a.download = report.type + '-' + Date.now() + '.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
show(0);
