/**
 * 通知方案示意注入脚本（仅用于截图，不是产品代码）。
 *
 * 用法：把 __MODE__ 替换为 A / B / C / E，作为 SHOT_JS 传给 screenshot.mjs，
 * 在真实的任务列表页上注入通知样式，然后截图。
 */
(function () {
  var mode = '__MODE__';

  var style = document.createElement('style');
  style.textContent = [
    '.mock-toasts{position:fixed;right:16px;bottom:38px;width:380px;display:flex;flex-direction:column;gap:8px;z-index:95}',
    '.mock-toast{position:relative;display:flex;gap:10px;padding:12px 14px;background:var(--panel);border:1px solid var(--border-2);border-radius:12px;box-shadow:var(--shadow);animation:toast-in 200ms var(--ease)}',
    '.mock-toast__i{width:24px;height:24px;border-radius:8px;display:grid;place-items:center;flex:none}',
    '.mock-toast__b{flex:1;min-width:0}',
    '.mock-toast__t{font-size:13.5px;font-weight:600;color:var(--text);line-height:1.35;display:flex;align-items:center;gap:8px}',
    '.mock-toast__d{font-size:12.5px;color:var(--text-3);margin-top:3px;line-height:1.5;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}',
    '.mock-toast__a{font-size:12.5px;color:var(--accent);margin-top:6px;font-weight:600}',
    '.mock-toast__x{position:absolute;top:8px;right:10px;color:var(--text-4);font-size:14px;line-height:1}',
    '.mock-badge{position:absolute;top:2px;right:2px;min-width:15px;height:15px;border-radius:99px;background:var(--err);color:#fff;font-size:9px;display:grid;place-items:center;padding:0 3px;font-weight:700}',
    '.mock-backdrop{position:fixed;inset:0;background:rgba(20,26,40,.18);z-index:80}',
    '.mock-drawer{position:fixed;top:46px;right:0;bottom:30px;width:392px;background:var(--panel);border-left:1px solid var(--border-2);box-shadow:var(--shadow-lg);z-index:85;display:flex;flex-direction:column}',
    '.mock-drawer__h{display:flex;align-items:center;gap:10px;padding:14px 16px;border-bottom:1px solid var(--border)}',
    '.mock-drawer__h b{font-size:15px}',
    '.mock-drawer__h .mock-link{margin-left:auto;font-size:12.5px;color:var(--accent)}',
    '.mock-drawer__l{flex:1;overflow:auto}',
    '.mock-item{display:flex;gap:10px;padding:12px 16px;border-bottom:1px solid var(--border)}',
    '.mock-item__i{width:22px;height:22px;border-radius:7px;display:grid;place-items:center;flex:none;margin-top:2px}',
    '.mock-item__b{flex:1;min-width:0}',
    '.mock-item__t{font-size:13px;color:var(--text);font-weight:600;display:flex;gap:8px;align-items:center}',
    '.mock-item__d{font-size:12px;color:var(--text-3);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.mock-item__m{font-size:11.5px;color:var(--text-4);margin-top:4px;font-family:var(--font-mono)}',
    '.mock-dot{width:7px;height:7px;border-radius:99px;background:var(--accent);flex:none}',
    '.mock-drawer__f{padding:10px 16px;border-top:1px solid var(--border);font-size:11.5px;color:var(--text-4)}',
    '.mock-banner{margin:14px 26px 0;display:flex;gap:10px;align-items:flex-start;padding:11px 14px;border-radius:10px;border:1px solid var(--err-line);background:var(--err-soft)}',
    '.mock-banner__b{flex:1;font-size:13px;color:var(--text-2);line-height:1.55}',
    '.mock-banner__b b{color:var(--err)}',
    '.mock-banner__a{display:flex;gap:8px;flex:none}',
    '.mock-btn{height:26px;padding:0 10px;border-radius:6px;border:1px solid var(--border-2);background:var(--panel);font-size:12px;color:var(--text-2);display:inline-flex;align-items:center}',
    '.mock-btn--p{border-color:var(--accent);background:var(--accent);color:#fff}',
    '.mock-lbl{font-size:10px;color:var(--text-4);font-weight:600;letter-spacing:.4px}',
  ].join('\n');
  document.head.appendChild(style);

  function icon(kind, color, size) {
    var s = size || 13;
    var p = {
      ok: 'M20 6L9 17l-5-5',
      err: 'M6 6l12 12M18 6L6 18',
      warn: 'M12 9v4M12 17h.01M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z',
      info: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
    }[kind];
    return (
      '<svg width="' + s + '" height="' + s + '" viewBox="0 0 24 24" fill="none" stroke="' +
      color + '" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="' + p + '"/></svg>'
    );
  }
  function tone(kind) {
    return kind === 'ok' ? 'var(--ok)' : kind === 'err' ? 'var(--err)' : kind === 'warn' ? 'var(--warn)' : 'var(--accent)';
  }
  function soft(kind) {
    return kind === 'ok' ? 'var(--ok-soft)' : kind === 'err' ? 'var(--err-soft)' : kind === 'warn' ? 'var(--warn-soft)' : 'var(--accent-soft)';
  }

  var host = document.createElement('div');
  host.className = 'mock-toasts';
  document.body.appendChild(host);

  function toast(kind, title, desc, action, meta) {
    var el = document.createElement('div');
    el.className = 'mock-toast';
    el.innerHTML =
      '<div class="mock-toast__i" style="background:' + soft(kind) + '">' + icon(kind, tone(kind), 14) + '</div>' +
      '<div class="mock-toast__b">' +
      '<div class="mock-toast__t">' + title + (meta ? '<span class="mock-lbl">' + meta + '</span>' : '') + '</div>' +
      (desc ? '<div class="mock-toast__d">' + desc + '</div>' : '') +
      (action ? '<div class="mock-toast__a">' + action + ' →</div>' : '') +
      '</div>' +
      '<span class="mock-toast__x">×</span>';
    host.appendChild(el);
  }

  function bellBadge(n) {
    var btn = document.querySelector('button[aria-label="通知"]');
    if (!btn) return;
    btn.style.position = 'relative';
    var b = document.createElement('span');
    b.className = 'mock-badge';
    b.textContent = String(n);
    btn.appendChild(b);
  }

  function banner() {
    var main = document.querySelector('.app__main');
    if (!main) return;
    var el = document.createElement('div');
    el.className = 'mock-banner';
    el.innerHTML =
      '<div class="mock-toast__i" style="background:var(--err-soft);width:22px;height:22px">' + icon('err', 'var(--err)', 13) + '</div>' +
      '<div class="mock-banner__b"><b>1 个任务的结论没有送达频道</b>　原因：回写权限不足，重试 2 次仍失败。' +
      '<div class="mock-item__m">JOB-2521 · #dev-pay · 12:07:25</div></div>' +
      '<div class="mock-banner__a"><span class="mock-btn">查看</span><span class="mock-btn mock-btn--p">重试回写</span></div>';
    main.insertBefore(el, main.firstChild);
  }

  function drawer() {
    var items = [
      ['ok', 'JOB-2528 诊断完成', '连接池耗尽：长事务占用连接 · 2 条证据', '12:13:02', true],
      ['err', 'JOB-2521 诊断失败', '附件无法读取：编码不受支持', '12:07:25', true],
      ['warn', 'JOB-2514 候选待确认', 'triage 判为「可能是问题」，等待人工确认', '11:22:32', true],
      ['ok', 'JOB-2515 诊断完成', '长事务占用连接，连接池耗尽', '11:22:43', false],
    ];
    var html = items
      .map(function (it) {
        return (
          '<div class="mock-item">' +
          '<div class="mock-item__i" style="background:' + soft(it[0]) + '">' + icon(it[0], tone(it[0]), 13) + '</div>' +
          '<div class="mock-item__b"><div class="mock-item__t">' + (it[4] ? '<span class="mock-dot"></span>' : '') + it[1] + '</div>' +
          '<div class="mock-item__d">' + it[2] + '</div>' +
          '<div class="mock-item__m">' + it[3] + '</div></div></div>'
        );
      })
      .join('');
    var back = document.createElement('div');
    back.className = 'mock-backdrop';
    var d = document.createElement('div');
    d.className = 'mock-drawer';
    d.innerHTML =
      '<div class="mock-drawer__h"><b>通知</b><span class="mock-lbl">3 条未读</span><span class="mock-link">全部已读</span></div>' +
      '<div class="mock-drawer__l">' + html + '</div>' +
      '<div class="mock-drawer__f">只保留最近 50 条；点击条目打开对应任务</div>';
    document.body.appendChild(back);
    document.body.appendChild(d);
  }

  if (mode === 'A') {
    toast('ok', 'JOB-2528 诊断完成', '连接池耗尽：长事务占用连接 · 2 条证据', '查看结果');
    toast('err', 'JOB-2521 诊断失败', '附件无法读取：不是 UTF-8/UTF-16，也无法按 GBK 解码', '查看详情');
  }
  if (mode === 'B') {
    toast('ok', 'JOB-2528 诊断完成', '连接池耗尽：长事务占用连接 · 2 条证据', '查看结果');
    bellBadge(3);
    drawer();
  }
  if (mode === 'C') {
    banner();
    toast('err', 'JOB-2521 诊断失败', '附件无法读取：编码不受支持', '查看详情');
  }
  if (mode === 'E') {
    banner();
    toast('ok', 'JOB-2528 诊断完成', '连接池耗尽：长事务占用连接', '查看结果');
    toast('warn', 'ACP 不可用，已回退确定性结论', 'JOB-2529 · 额度耗尽，结果来自规则', '查看差异');
    bellBadge(4);
  }
})();
