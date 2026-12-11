/**
 * Talk to a running WebView2 (or Chrome) over CDP.
 *
 * Usage:
 *   node scripts/cdp.mjs eval "window.devicePixelRatio"
 *   node scripts/cdp.mjs shot out.png
 *
 * WebView2 only exposes CDP when started with
 *   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9222"
 */
const [, , cmd, arg] = process.argv;
const PORT = process.env.CDP_PORT ?? '9222';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const targets = await fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json());
const page = targets.find((t) => t.type === 'page');
if (!page) {
  console.error('no page target');
  process.exit(1);
}

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true });
  ws.addEventListener('error', rej, { once: true });
});

let id = 1;
const pending = new Map();
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) {
    const { resolve } = pending.get(m.id);
    pending.delete(m.id);
    resolve(m.result ?? m.error);
  }
});
const send = (method, params = {}) => {
  const mid = id++;
  return new Promise((resolve) => {
    pending.set(mid, { resolve });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
};

await send('Runtime.enable');

if (cmd === 'eval') {
  const r = await send('Runtime.evaluate', {
    expression: arg,
    returnByValue: true,
    awaitPromise: true,
  });
  console.log(JSON.stringify(r.result?.value ?? r, null, 2));
} else if (cmd === 'shot') {
  const out = arg ?? 'cdp-shot.png';
  await sleep(600);
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  const fs = await import('node:fs/promises');
  await fs.writeFile(out, Buffer.from(shot.data, 'base64'));
  console.log('saved', out);
}

ws.close();
await sleep(100);
process.exit(0);
