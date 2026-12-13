// Seed three completed jobs, then open the notification drawer for a screenshot.
(async function () {
  const send = (channel, authorId, author) =>
    fetch('/api/chat/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel,
        authorId,
        author,
        text: '@AgentDesk 订单库连接池打满 502，请定位根因',
      }),
    });
  await send('#nc-db', 'U-nc1', '王工');
  await send('#nc-gateway', 'U-nc2', '李工');
  await send('#nc-pay', 'U-nc3', '赵工');
  await new Promise((r) => setTimeout(r, 9000));
  const bell = document.querySelector('button[aria-label^="通知"]');
  bell?.click();
  await new Promise((r) => setTimeout(r, 700));
  return document.querySelector('.nc') ? 'open' : 'no-drawer';
})();
