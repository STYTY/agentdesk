/**
 * Minimal CDP eval for the desktop notification test.
 * Usage: node scripts/cdp-eval.mjs <url-substring> "<expression>"
 */
const [, , needle = '', expr = '1+1'] = process.argv;

const targets = await fetch('http://127.0.0.1:9222/json/list').then((r) => r.json());
const target = targets.find((t) => t.type === 'page' && t.url.includes(needle));
if (!target) {
  console.error('no target matching', needle, targets.map((t) => t.url));
  process.exit(2);
}

const ws = new WebSocket(target.webSocketDebuggerUrl);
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

function send(method, params = {}) {
  const reqId = ++id;
  return new Promise((resolve, reject) => {
    pending.set(reqId, { resolve, reject });
    ws.send(JSON.stringify({ id: reqId, method, params }));
  });
}

const res = await send('Runtime.evaluate', {
  expression: expr,
  awaitPromise: true,
  returnByValue: true,
});
console.log(JSON.stringify(res.result?.value ?? res, null, 2));
ws.close();
process.exit(0);
