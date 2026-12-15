// Event fixtures are inputs only. Expected outcomes are read independently from docs/chat-trigger-cases.csv.
const msg = (at, id, x = {}) => ({ at, id, user: 'u1', room: 'work', text: '', ...x });
const ask = (at = 0, x = {}) =>
  msg(at, 'm', { device: 'A17', text: '启动失败请定位', mentions: ['desk'], ...x });
const pkg = (x = {}) => ({ hash: 'h1', device: 'A17', abnormal: true, window: 'd1', ...x });
const upload = (at = 0, x = {}) => msg(at, 'f', { files: [pkg()], ...x });
const promise = ask(0, { text: '启动失败稍后发包' });
const ops = { room: 'ops' };
const alt = ask(1, { id: 'n', device: 'B03' });
const note = (at, text, x = {}) => msg(at, 'n', { text, ...x });
const person = { user: 'u2' };
const staff = { ...person, authorized: true };
const run = (events, until = Infinity, initial = []) => ({ events, until, initial });
const existing = (state, events) => run(events, Infinity, [{ origin: ask(), state, busyUntil: 60 }]);
const done = (...events) => existing('done', events);
const active = (...events) => existing('active', events);
const queued = (...events) => existing('queued', events);
const more = (n) => upload(n, { id: 'f' + n, ref: 'm', files: [pkg({ hash: 'h' + n })] });
const force = note(10, '强制重算', { operator: true, ref: 'm' });
const old = (t, ref) => run([upload(), ask(t, { text: '请查刚才的包', device: undefined, ref })]);
const strong = { topic: 'boot', window: 'd1', request: 'R1' };
const repeat = ask();
export const scenarios = {
  A01: run([ask()]),
  A02: run([ask(0, { text: '', device: undefined })]),
  A03: run([ask(0, { mentions: ['staff'] })]),
  A04: run([ask(0, { forwarded: true })]),
  A05: run([note(0, '@desk 帮忙查一下')]),
  A06: run([ask(0, { text: '已经解决，不用查' })]),
  A07: run([ask(0, { text: '昨天已恢复，仍请复盘启动失败', files: [pkg()] })]),
  A08: run([ask(0, { text: '如何导出日志' })]),
  A09: run([note(0, 'A17 超时谁能看下')]),
  A10: run([ask(0, { room: 'dm', mentions: [] })]),
  A11: run([ask(0, { bot: true })]),
  A12: run([ask(0, { text: '报错语法是什么意思' })]),
  B01: run([upload()]),
  B02: run([upload(0, ops)]),
  B03: run([upload(0, { ...ops, files: [pkg({ abnormal: false })] })]),
  B04: run([msg(0, 'file', { ...ops, kind: 'other' })]),
  B05: run([upload(0, { text: 'A17材料' }), ask(15, { ref: 'f', text: '请查' })]),
  B06: run([promise, upload(90)]),
  B07: run([promise]),
  B08: run([
    promise,
    ...Array.from({ length: 7 }, (_, i) => more(i + 1)),
    note(10, '发完了', { ref: 'm' }),
  ]),
  B09: run([promise, upload(1, { files: [pkg({ state: 'pending' })] }), upload(25, { id: 'ready' })]),
  B10: run([promise, upload(1, { files: [pkg({ state: 'failed' })] })]),
  B11: run([promise, upload(1, { files: [pkg({ device: 'B03' })] })], 20),
  B12: run([ask(0, { files: [pkg({ hash: 'filteredA17' })] })]),
  B13: run([ask(0, { partial: true, files: [pkg(), pkg({ hash: 'bad', state: 'failed' })] })]),
  B14: run([promise, upload(2, { files: [pkg(), pkg({ hash: 'p', state: 'pending' })] })], 40),
  C01: run([promise, upload(14, { ...staff, ref: 'm' })]),
  C02: run([promise, upload(1, person)], 20),
  C03: run([
    { ...ask(), name: '李' },
    { ...alt, ...person, name: '李' },
  ]),
  C04: run([ask(), alt]),
  C05: run([ask(0, strong), ask(1, { ...strong, ...staff, id: 'n' })]),
  C06: run([ask(0, strong), ask(0, { ...person, id: 'n', request: 'R2', window: 'd2' })]),
  C07: run([promise, { ...alt, text: promise.text }, upload(2, { files: [{ hash: 'unknown' }] })], 10),
  C08: run([note(1, '查看详情', { ref: 'm', ...person })], 30, [{ origin: ask(), state: 'done' }]),
  C09: run([ask(), ask(0, { room: 'other' })]),
  C10: run([ask(0, { user: 'guest', name: '管理员' })]),
  C11: run([ask(0, { text: '先别查' }), note(2, '继续', person)]),
  D01: active(...[1, 2, 3].map((n) => ask(n, { id: 'r' + n }))),
  D02: done(upload(1, { files: [pkg({ name: 'renamed.log' })] })),
  D03: active(more(2)),
  D04: queued(more(2), more(3), more(4)),
  D05: active(more(2), more(3), more(4)),
  D06: active(upload(12, { files: [pkg({ name: 'new.zip' })] })),
  D07: done(note(1, '为什么得出这个结论')),
  D08: done(force, { ...force, at: 11 }),
  D09: run([ask(10, { id: 'other', request: 'R2' })], Infinity, [
    { origin: ask(0, strong), state: 'canceled' },
  ]),
  D10: done(note(86400, '上次结果', { ref: 'm', files: [pkg()] })),
  D11: active(note(1, '不用查', { ...person, ref: 'm' })),
  D12: queued(note(1, '取消', { ref: 'm' })),
  D13: existing('canceled', [upload(1, { ref: 'm' })]),
  D14: active(note(1, '设备改为B03', { ref: 'm', device: 'B03', correction: true })),
  E01: run([repeat, { ...repeat, at: 1 }, { ...repeat, at: 12 }]),
  E02: run([repeat, repeat]),
  E03: run([repeat, { ...alt, at: 0 }]),
  E04: run([ask(0, { bootstrap: true })]),
  E05: run([ask(120, { sent: 0, files: [pkg()] })]),
  E06: run([ask(43200, { sent: 0 }), note(43200, '已恢复', { sent: 100 })]),
  E07: run([upload(42, { sent: 20, ref: 'm' }), { ...promise, sent: 1, at: 42 }]),
  E08: run([msg(1, 'm', { kind: 'delete', rev: 2 }), ask(2)]),
  E09: run([msg(0, 'm'), ask(1, { rev: 2 }), msg(2, 'm')]),
  E10: run([ask(), ask(0, { text: '另一条内容' })]),
  E11: run([repeat, { ...repeat, at: 20 }]),
  E12: queued(msg(3, 'r', { kind: 'recover' })),
  E13: done(msg(4, 'r', { kind: 'recover' })),
  E14: done(note(1, '回复', { denied: true })),
  E15: run([note(1, '/detail JOB-1')]),
  E16: done(note(2, '/detail JOB-1', { room: 'dm', ...person, privateApproved: true })),
  E17: run([ask(1, { paused: true, stale: true })]),
  E18: run([ask(1, { clockSkew: true })]),
  F01: old(119),
  F02: old(120),
  F03: old(121),
  F04: old(121, 'f'),
  F05: run([promise, upload(300)]),
  F06: run([promise, upload(301, { files: [{ hash: 'late' }] })]),
  F07: run([
    repeat,
    ...Array.from({ length: 10 }, (_, i) => msg(i * 3 + 2, 'note' + i, { kind: 'note', ref: 'm' })),
  ]),
  F08: run([{ ...promise, at: 86340 }, upload(86460, { ref: 'm' })]),
  F09: run([upload(1, { ...ops, files: [pkg(), pkg({ device: 'B03', hash: 'b' })] })]),
  F10: done(upload(3, { files: [pkg({ hash: 'new', relevant: false })] })),
  F11: active(...Array.from({ length: 20 }, (_, i) => msg((i + 1) * 60, 'q' + i, { text: '进度' }))),
  F12: run([ask(1, { id: null }), ask(3, { id: null })]),
};
