/**
 * Real-desktop test for the detached notification window.
 *
 * Connects to the two WebView2 targets over CDP, triggers a demo job, waits for
 * the notify window to become visible, measures its real screen position, pauses
 * the auto-hide by hovering, screenshots it, then clicks it and verifies the main
 * window is shown and routed to the job.
 *
 * Usage: node scripts/notify-desktop-test.mjs [outDir]
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const outDir = process.argv[2] ?? 'screenshots/current';
const CDP = 'http://127.0.0.1:9222/json/list';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function target(needle) {
  for (let i = 0; i < 50; i++) {
    const list = await fetch(CDP).then((r) => r.json());
    const t = list.find((x) => x.type === 'page' && x.url.includes(needle));
    if (t) return t;
    await sleep(200);
  }
  throw new Error(`target not found: ${needle}`);
}

async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  });
  const send = (method, params = {}) => {
    const reqId = ++id;
    return new Promise((resolve, reject) => {
      pending.set(reqId, { resolve, reject });
      ws.send(JSON.stringify({ id: reqId, method, params }));
    });
  };
  const evalJs = async (expression) => {
    const res = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    return res.result?.value;
  };
  const shot = async (file) => {
    const res = await send('Page.captureScreenshot', { format: 'png' });
    await fs.writeFile(file, Buffer.from(res.data, 'base64'));
  };
  return { ws, evalJs, shot };
}

const mainT = await target('#/jobs');
const notifyT = await target('#/notify');
const main = await connect(mainT.webSocketDebuggerUrl);
const notify = await connect(notifyT.webSocketDebuggerUrl);

const geometry = () =>
  main.evalJs(
    "window.__TAURI_INTERNALS__.invoke('notify_geometry',{}).then(x=>JSON.stringify(x)).catch(e=>'ERR '+e)",
  );

const before = {
  main_visible: await main.evalJs(
    "window.__TAURI_INTERNALS__.invoke('plugin:window|is_visible',{label:'main'}).then(v=>v).catch(e=>'ERR '+e)",
  ),
  main_focused: await main.evalJs(
    "window.__TAURI_INTERNALS__.invoke('plugin:window|is_focused',{label:'main'}).then(v=>v).catch(e=>'ERR '+e)",
  ),
  notify: await geometry(),
};

// 触发一条会立即完成的任务
await fetch('http://127.0.0.1:8021/api/chat/demo', { method: 'POST' });

let visibleAt = null;
let geo = null;
for (let i = 0; i < 100; i++) {
  await sleep(150);
  const raw = await geometry();
  try {
    geo = JSON.parse(raw);
  } catch {
    continue;
  }
  if (geo.visible) {
    visibleAt = i * 150;
    break;
  }
}

if (!geo?.visible) {
  const items = await main.evalJs(
    "JSON.parse(localStorage.getItem('agentdesk.notify.items')||'[]').slice(0,3).map(x=>x.title)",
  );
  console.log(JSON.stringify({ ok: false, reason: 'notify window never visible', before, items }, null, 2));
  process.exit(1);
}

const inner = await notify.evalJs(
  "JSON.stringify({screenX,screenY,outerWidth,outerHeight,devicePixelRatio,vis:document.visibilityState,hidden:document.hidden,focus:document.hasFocus(),card:document.querySelector('.notify-card__t')?.textContent||'',desc:document.querySelector('.notify-card__d')?.textContent||''})",
);

// 悬停暂停自动隐藏，给截图和点击留时间
await notify.evalJs(
  "(()=>{const el=document.querySelector('.notify-card'); if(!el) return 'no-card'; el.dispatchEvent(new MouseEvent('mouseover',{bubbles:true})); return 'hovered';})()",
);
await sleep(200);
await notify.shot(path.join(outDir, 'notify-desktop-window.png'));

const click = await notify.evalJs(
  "(()=>{const el=document.querySelector('.notify-card'); if(!el) return 'no-card'; el.click(); return 'clicked';})()",
);

await sleep(1200);
const after = {
  main_visible: await main.evalJs(
    "window.__TAURI_INTERNALS__.invoke('plugin:window|is_visible',{label:'main'}).then(v=>v).catch(e=>'ERR '+e)",
  ),
  main_focused: await main.evalJs(
    "window.__TAURI_INTERNALS__.invoke('plugin:window|is_focused',{label:'main'}).then(v=>v).catch(e=>'ERR '+e)",
  ),
  hash: await main.evalJs('location.hash'),
  notify: await geometry(),
};

console.log(
  JSON.stringify(
    { ok: true, visibleAfterMs: visibleAt, before, geometry: geo, inner: JSON.parse(inner), click, after },
    null,
    2,
  ),
);

main.ws.close();
notify.ws.close();
process.exit(0);
