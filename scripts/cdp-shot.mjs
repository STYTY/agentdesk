/**
 * Capture a screenshot of a CDP target (by URL substring).
 * Usage: node scripts/cdp-shot.mjs <url-substring> <out.png>
 */
import fs from 'node:fs/promises';

const [, , needle = '', out = 'shot.png'] = process.argv;
const targets = await fetch('http://127.0.0.1:9222/json/list').then((r) => r.json());
const target = targets.find((t) => t.type === 'page' && t.url.includes(needle));
if (!target) {
  console.error('no target', needle);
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

const shot = await send('Page.captureScreenshot', { format: 'png' });
await fs.writeFile(out, Buffer.from(shot.data, 'base64'));
console.log('saved', out);
ws.close();
process.exit(0);
