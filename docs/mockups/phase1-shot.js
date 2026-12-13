// Phase-1 verification: trigger a demo job, wait until the completion toast is
// really in the DOM, then let screenshot.mjs capture. Not product code.
(async function () {
  await fetch('/api/chat/demo', { method: 'POST' });
  for (let i = 0; i < 80; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (document.querySelector('.toast')) return 'toast';
  }
  return 'no-toast';
})();
