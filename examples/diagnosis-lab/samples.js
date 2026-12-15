(function (lab) {
  const file = (device, hash) => ({ device, hash, abnormal: true, window: 'w1' });
  const message = (at, id, user, text, data = {}) => ({ at, id, user, room: 'work', text, ...data });
  const desk = { mentions: ['desk'] };
  const first = message(0, 'm1', 'u1', '@助手 A17 启动失败，稍后发包', {
    ...desk,
    device: 'A17',
    request: 'R1',
    work: { agentSec: 45 },
  });
  lab.messages = [
    first,
    { ...first, at: 2 },
    message(4, 'm2', 'u2', 'B03 的另一份日志', { files: [file('B03', 'b1')] }),
    message(7, 'm3', 'u1', '@同事 这边先核对一下', { mentions: ['colleague'] }),
    message(10, 'm4', 'u2', '代传 A17 日志 · 正在解析', {
      authorized: true,
      ref: 'm1',
      files: [{ ...file('A17', 'a1'), state: 'pending' }],
    }),
    message(13, 'm5', 'u2', 'A17 解析完成', { authorized: true, ref: 'm1', files: [file('A17', 'a1')] }),
    message(17, 'm6', 'u2', '@助手 请定位 C09 超时', {
      ...desk,
      device: 'C09',
      work: { needsTool: true, canTool: true, priority: 3, agentSec: 88, tokens: 1600 },
    }),
    message(24, 'm7', 'u1', '@助手 进度怎么样了？', { ...desk, ref: 'm1' }),
    message(27, 'm8', 'u1', 'D22 专用群异常包', {
      room: 'ops',
      files: [file('D22', 'd1')],
      work: { ruleHit: true },
    }),
    message(29, 'm9', 'u2', '补充关键 DEBUG 首错', {
      ...desk,
      ref: 'm1',
      authorized: true,
      files: [file('A17', 'a2')],
    }),
    message(31, 'm10', 'u1', '再传一份相同文件', { ref: 'm1', files: [file('A17', 'a2')] }),
    message(32, 'm11', 'u1', '@助手 请查 E05 启动失败', {
      ...desk,
      device: 'E05',
      work: { historyHit: true },
    }),
    message(34, 'm12', 'guest', '@助手 需要内部报告', { ...desk }),
    message(38, 'm13', 'u2', '@助手 复核 F21 告警', {
      ...desk,
      device: 'F21',
      work: { agentSec: 24, priority: 0, tokens: 1500 },
    }),
    message(42, 'm14', 'u1', '@助手 请查 B03 刚才的包', {
      ...desk,
      device: 'B03',
      ref: 'm2',
      authorized: true,
      work: { agentSec: 12, priority: 3 },
    }),
    message(43, 'm15', 'u1', '@助手 如何导出日志？', desk),
  ];
  lab.load = [
    { id: 'J1', device: 'A17', at: 0, agentSec: 48, priority: 1 },
    { id: 'J2', device: 'B03', at: 1, agentSec: 90, priority: 2, needsTool: true, canTool: true },
    { id: 'J3', device: 'A17', at: 2, agentSec: 18, priority: 3 },
    { id: 'J4', device: 'D20', at: 3, ruleHit: true },
    { id: 'J5', device: 'E09', at: 4, historyHit: true },
    { id: 'J6', device: 'F02', at: 5, agentSec: 12, priority: 0 },
    { id: 'J7', device: 'C04', at: 6, priority: 3, agentSec: 19, needsTool: true, canTool: true },
    { id: 'J7', device: 'C04', at: 7, priority: 3, agentSec: 19, needsTool: true, canTool: true },
    { id: 'J8', device: 'A17', at: 8, query: true },
    { id: 'J9', device: 'H22', at: 9, needsTool: true, canTool: false },
    { id: 'J10', device: 'H03', at: 10, missing: true },
    { id: 'J11', device: 'R52', at: 11, cancelAt: 12, priority: 2, agentSec: 20 },
    { id: 'J12', device: 'P22', at: 12, agentSec: 13, badRef: true },
  ];
})(globalThis.DiagnosisLab);
