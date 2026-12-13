/**
 * Screenshot helper over the Chrome DevTools Protocol.
 *
 * Why not `chrome --screenshot`? The job-detail page holds an open SSE
 * connection, so the page never reaches "quiescence" and the one-shot
 * screenshot path hangs. CDP lets us navigate, wait a fixed time, and capture
 * regardless of pending network activity.
 *
 * Usage: node scripts/screenshot.mjs <url> <outfile> [waitMs]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const [, , url, outFile, waitArg] = process.argv;
if (!url || !outFile) {
  console.error('usage: node scripts/screenshot.mjs <url> <out.png> [waitMs]');
  process.exit(1);
}
const waitMs = Number(waitArg ?? 6000);
const PORT = 9333;

const CHROME_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
];

async function findChrome() {
  for (const p of CHROME_CANDIDATES) {
    try {
      await fs.access(p);
      return p;
    } catch {
      /* next */
    }
  }
  throw new Error('no chrome/edge found');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chromePath = await findChrome();
const profile = path.join(os.tmpdir(), `agentdesk-shot-${Date.now()}`);

const child = spawn(
  chromePath,
  [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--disable-extensions',
    '--window-size=' + (process.env.SHOT_WINDOW ?? '1480,920'),
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    'about:blank',
  ],
  { stdio: 'ignore' },
);

let wsUrl;
for (let i = 0; i < 60; i++) {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/json/version`);
    const info = await res.json();
    wsUrl = info.webSocketDebuggerUrl;
    if (wsUrl) break;
  } catch {
    /* not up yet */
  }
  await sleep(250);
}
if (!wsUrl) {
  child.kill();
  throw new Error('chrome devtools did not start');
}

// create a page target already navigated to the url
const created = await fetch(
  `http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`,
  { method: 'PUT' },
).then((r) => r.json());

const ws = new WebSocket(created.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve, { once: true });
  ws.addEventListener('error', reject, { once: true });
});

let nextId = 1;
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
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

await send('Page.enable');
await send('Runtime.enable');
// settle: first paint + data fetch + a couple of SSE frames
await sleep(waitMs);

// SHOT_JS：截图前在页面里执行一段脚本（点按钮、切主题、滚动都行）。
// 用它验证"交互后的界面"，而不是只能截首屏。
if (process.env.SHOT_JS) {
  await send('Runtime.evaluate', {
    expression: process.env.SHOT_JS,
    awaitPromise: true,
  });
  await sleep(400);
}

const shot = await send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: process.env.SHOT_FULL === '1',
  });
await fs.writeFile(outFile, Buffer.from(shot.data, 'base64'));
console.log(`saved ${outFile}`);

ws.close();
child.kill();
await sleep(300);
process.exit(0);
