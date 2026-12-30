import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createServer } from 'node:net';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sample = path.join(root, 'eval/data/site');
const [cmd = 'doctor', arg, out] = process.argv.slice(2);
const read = (f) => fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '');
const jsonl = (f) =>
  read(f)
    .split(/\r?\n/)
    .filter((x) => x.trim())
    .map((x) => JSON.parse(x));
const exe = [
  process.env.AGENTDESK_EXE,
  path.join(root, 'bin/agentdesk.exe'),
  path.join(root, 'src-tauri/target/release/agentdesk.exe'),
  path.join(root, 'src-tauri/target/debug/agentdesk.exe'),
].find((x) => x && fs.existsSync(x));
const port = Number(process.env.AGENTDESK_TEST_PORT || 8021);
assert(Number.isInteger(port) && port >= 1024 && port <= 65535);
const url = `http://127.0.0.1:${port}/api/`;
async function api(route, data) {
  const res = await fetch(url + route, {
    method: data ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(15000),
  });
  const v = await res.json();
  if (!res.ok) throw Error(route + ' ' + JSON.stringify(v));
  return v;
}
const studio = (op, rest = {}) => api('studio', { op, ...rest });
const load = async (mode) => {
  await api('config', { historyMode: mode });
  await api('history/reload', {});
  return api('history/stats');
};
async function waitFor(fn, ms = 20000) {
  for (let i = Date.now(); Date.now() - i < ms;) {
    let v = await fn();
    if (v) return v;
    await sleep(120);
  }
  throw Error('等待超时 ' + fn.toString());
}
async function run() {
  assert(exe, '未找到程序。请先构建或指定 AGENTDESK_EXE');
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-site-'));
  const logs = path.join(ws, 'logs');
  fs.mkdirSync(logs);
  console.log('独立工作区', ws);
  const files = fs.readdirSync(sample).filter((n) => n.endsWith('.log'));
  for (const f of files) fs.copyFileSync(path.join(sample, f), path.join(logs, f));
  fs.copyFileSync(path.join(root, 'eval/data/order-api.log'), path.join(logs, 'order-api.log'));
  fs.copyFileSync(path.join(root, 'profiles/default/profile.json'), path.join(ws, 'profile.json'));
  fs.copyFileSync(path.join(sample, 'history.jsonl'), path.join(ws, 'history.jsonl'));
  await new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(port, '127.0.0.1', () => s.close(resolve));
  });
  const launch = () =>
    spawn(exe, ['--headless'], {
      cwd: root,
      windowsHide: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        AGENTDESK_ACP_CMD: JSON.stringify([process.execPath, path.join(root, 'eval/site-acp.mjs')]),
        AGENTDESK_WORKSPACE: ws,
        AGENTDESK_SKILLS_DIR: path.join(root, 'skills'),
      },
    });
  let child = launch();
  try {
    const config = await waitFor(() => api('config').catch(() => null));
    assert.equal(path.resolve(config.workspace), path.resolve(ws));
    assert(!config.config.webhookUrl && !config.config.replyCommand);
    await api('config', {
      agentMode: 'skill',
      historyMode: 'off',
      debounceMs: 200,
      snapshotEnabled: true,
      triageMode: 'off',
      incidentMerge: 'off',
    });
    assert.equal((await api('config')).config.agentMode, 'skill');
    let num = 0;
    async function check(title, fn) {
      await fn();
      console.log('PASS', ++num, title);
    }
    async function diagnose(text, names = [], chat = false) {
      const ids = new Set((await api('jobs')).jobs.map((x) => x.id));
      const r = await api(chat ? 'chat/send' : 'manual', {
        text: chat ? '@AgentDesk ' + text : text,
        files: names,
        channel: '#ops-db',
        authorId: 'site-' + num,
      });
      const job = await waitFor(
        async () =>
          (await api('jobs')).jobs.find(
            (j) =>
              !ids.has(j.id) &&
              (!r.id || j.id === r.id) &&
              ['failed', 'blocked', 'done'].includes(j.state),
          ),
        Number(process.env.AGENTDESK_LARGE_MIB) ? 240000 : 20000,
      );
      assert.equal(job.state, 'done', JSON.stringify(job));
      const detail = await api('jobs/' + job.id);
      assert.equal(detail.job.trigger.kind === 'manual', !chat);
      assert(fs.existsSync(path.join(ws, 'snapshots', job.id + '.json')));
      if (names.length) {
        assert.equal(detail.job.report.summary, job.verdict);
        assert.equal(detail.events.filter((x) => x.type === 'result').at(-1)?.rootCause, job.verdict);
      }
      return detail.job;
    }
    await check('配置验证拒绝无效并发数', async () => {
      const profile = JSON.parse(read(path.join(ws, 'profile.json')));
      assert((await studio('validate', { profile })).ok);
      await assert.rejects(() => studio('validate', { profile: { ...profile, workers: 0 } }));
    });
    await check('上传日志后手动创建', async () => {
      const res = await fetch(url + 'manual/file?name=debug.log', {
        method: 'POST',
        body: read(path.join(logs, 'debug.log')),
      });
      assert(res.ok);
      const j = await diagnose('device=A17', [(await res.json()).name]);
      assert(j.report.evidence.length === 2);
    });
    await check('大日志回溯首错、请求隔离与原始行号', async () => {
      const filler = ('INFO ' + 'x'.repeat(1018) + '\n').repeat(10240);
      const data =
        filler +
        'ERROR device=B99 request_id=R9 unrelated\n' +
        'DEBUG device=A17 request_id=R9 before-open\n' +
        'ERROR device=A17 request_id=R9 EACCES early-failure\n' +
        'DEBUG device=A17 request_id=R9 after-open\n' +
        filler.repeat(3);
      const res = await fetch(url + 'manual/file?name=large-debug.log', { method: 'POST', body: data });
      assert(res.ok);
      const j = await diagnose('device=A17 request_id=R9', [(await res.json()).name]);
      const ev = j.report.evidence;
      assert(
        ev.some((e) => e.line === 10243 && e.text.includes('early-failure')),
        'missing original line 10243',
      );
      assert(ev.some((e) => e.line === 10242) && ev.some((e) => e.line === 10244));
      assert(!ev.some((e) => e.device === 'B99'));
      assert.equal(j.report.largeLogs[0].lines, 40964);
    });
    // Optional scale run. Generate on disk without allocating a file-sized JS string.
    if (process.env.AGENTDESK_LARGE_MIB) {
      const mib = Number(process.env.AGENTDESK_LARGE_MIB);
      assert(Number.isInteger(mib) && mib >= 16 && mib <= 4096);
      await check('工作区大日志按错误码回溯', async () => {
        const name = 'scale-debug.log';
        const file = path.join(logs, name);
        const block = Buffer.from(('INFO ' + 'z'.repeat(1018) + '\n').repeat(1024));
        const at = Math.floor(mib / 3);
        const fd = fs.openSync(file, 'wx');
        try {
          for (let i = 0; i < mib; i++) {
            if (i === at) fs.writeSync(fd, 'ERROR device=A17 E4711 startup\n');
            fs.writeSync(fd, block);
          }
        } finally {
          fs.closeSync(fd);
        }
        const start = performance.now();
        const job = await diagnose('device=A17 E4711', [name], true);
        const stats = job.report.largeLogs[0];
        assert.equal(stats.lines, mib * 1024 + 1);
        assert(job.report.evidence.some((e) => e.line === at * 1024 + 1 && e.text.includes('E4711')));
        console.log({ mib, elapsedMs: Math.round(performance.now() - start), ...stats });
        fs.unlinkSync(file);
      });
    }
    await check('一个清单加载 24 个产物、部分失败与缓存失效', async () => {
      const dir = path.join(logs, 'batch');
      fs.mkdirSync(dir);
      const manifest = {
        version: 1,
        packageId: 'demo-24',
        parserVersion: 'fixture-v1',
        status: 'partial',
        errors: ['blackbox skipped'],
        files: [],
      };
      for (let i = 0; i < 24; i++) {
        const file = 'part' + i + '.txt';
        fs.writeFileSync(path.join(dir, file), 'ERROR device=A17 E47' + i + ' sample\n');
        manifest.files.push({ path: file, source: i === 23 ? 'debug' : 'ops' });
      }
      manifest.files.push({ path: 'missing.log', source: 'fault' });
      const save = () =>
        fs.writeFileSync(path.join(dir, 'index.agentdesk.json'), JSON.stringify(manifest));
      save();
      const run = () => diagnose('device=A17', ['batch/index.agentdesk.json']);
      const first = await run();
      assert.equal(first.report.performance.files, 24);
      assert.equal(first.report.unreadable.length, 2);
      assert(first.report.evidence.some((e) => e.source === 'debug' && e.file.endsWith('part23.txt')));
      const next = await run();
      assert.equal(next.report.performance.cacheHits, 24);
      fs.appendFileSync(path.join(dir, 'part23.txt'), 'ERROR device=A17 E900 changed\n');
      const changed = await run();
      assert.equal(changed.report.performance.cacheHits, 23);
      assert(changed.report.evidence.some((e) => e.text.includes('changed')));
      manifest.parserVersion = 'fixture-v2';
      save();
      const updated = await diagnose('device=A17', ['batch/index.agentdesk.json'], true);
      assert.equal(updated.report.performance.cacheHits, 0);
      assert.equal(updated.report.packages[0].parserVersion, 'fixture-v2');
    });
    await check('拒绝未就绪清单及越界产物', async () => {
      for (const [status, file] of [
        ['pending', 'debug.log'],
        ['ready', '../debug.log'],
      ]) {
        fs.writeFileSync(
          path.join(logs, 'bad.agentdesk.json'),
          JSON.stringify({
            version: 1,
            status,
            packageId: 'invalid',
            parserVersion: 'v1',
            files: [{ path: file, source: 'debug' }],
          }),
        );
        const r = await api('manual', { text: '无效包测试', files: ['bad.agentdesk.json'] });
        const j = await waitFor(async () =>
          (await api('jobs')).jobs.find((x) => x.id === r.id && x.state === 'failed'),
        );
        assert.match(j.verdict, /清单|日志包/);
      }
    });
    await check('任务服务端翻页与全局筛选', async () => {
      const full = (await api('jobs')).jobs;
      const page = await api('jobs?limit=2&offset=2');
      assert.deepEqual(
        page.jobs.map((j) => j.id),
        full.slice(2, 4).map((j) => j.id),
      );
      assert.equal(page.total, full.length);
      const failed = await api('jobs?limit=1&state=failed&q=' + encodeURIComponent('无效包测试'));
      assert.equal(failed.total, 2);
      assert.equal(failed.jobs.length, 1);
      assert.equal(failed.counts.all, full.length);
      assert(!page.jobs.some((x) => x.report));
    });
    let base;
    await check('聊天提及 + 专业日志', async () => {
      const j = await diagnose('连接池打满 502', ['order-api.log'], true);
      assert(j.report.findings.length > 0);
    });
    await check('聊天提及 + 七类日志', async () => {
      const j = await diagnose('设备启动失败 device=A17', files, true);
      assert.equal(new Set(j.report.evidence.map((x) => x.source)).size, 7);
      assert(!JSON.stringify(j.report.evidence).includes('B03'));
    });
    await check('外发简报不含内部日志、字段或附件', async () => {
      const job = await diagnose('device=A17', ['fs.log'], true);
      const delivery = JSON.parse(read(path.join(ws, 'chat/outbox', job.id + '.json')));
      const brief = (await api('jobs/' + job.id)).brief;
      assert.equal(delivery.verdict, brief);
      assert(delivery.text.includes(brief));
      assert.match(brief, /文件访问受限/);
      assert(!/fs\.log|A17|EACCES|\/cfg\//.test(JSON.stringify(delivery)));
      const simulated = await api('commands', { authorId: 'engineer', text: '/detail ' + job.id });
      assert(!simulated.reply.includes('fs.log'));
      await assert.rejects(() => api('chat/send', { authorId: 'engineer', text: '/detail ' + job.id }));
      await assert.rejects(() => api('chat/send', { authorId: 'engineer', text: '/jobs' }));
    });
    await check('内部私信按人员、会话、频道和受限权限隔离', async () => {
      const dir = path.join(ws, 'private');
      fs.mkdirSync(path.join(dir, 'inbox'), { recursive: true });
      const grant = { directChannel: 'dm-1', channels: ['#ops-db'], restricted: false };
      const save = () =>
        fs.writeFileSync(path.join(dir, 'access.json'), JSON.stringify({ engineer: grant }));
      save();
      let id = 0;
      async function detail(job, userId = 'engineer', directChannel = 'dm-1') {
        const file = 'request-' + ++id + '.json';
        fs.writeFileSync(
          path.join(dir, 'inbox', file),
          JSON.stringify({ userId, directChannel, text: '/detail ' + job.id }),
        );
        await api('chat/poll', {});
        const out = path.join(dir, 'replies', file);
        await waitFor(() => fs.existsSync(out));
        return JSON.parse(read(out));
      }
      await api('config', { restrictedChannels: ['#ops-db'] });
      const j = await diagnose('device=A17', ['fs.log'], true);
      assert.equal(j.visibility, 'restricted');
      assert((await detail(j)).error);
      grant.restricted = true;
      save();
      assert((await detail(j, 'other')).error);
      assert((await detail(j, 'engineer', 'public')).error);
      grant.channels = ['wrong'];
      save();
      assert((await detail(j)).error);
      grant.channels = ['#ops-db'];
      save();
      const d = await detail(j);
      assert.equal(d.recipientId, 'engineer');
      assert.match(d.text, /fs\.log:1/);
      assert.equal(d.visibility, 'private');
      assert(!(await detail({ id: 'JOB-NOT-FOUND' })).text);
      await api('config', { restrictedChannels: [] });
    });
    await check('手动七源与通用取证', async () => {
      base = await diagnose('device=A17 启动停滞', files);
      assert(base.report.evidence.some((x) => x.file === 'fs.log' && x.line === 1));
    });
    await check('本机重跑保留原报告和附件', async () => {
      const r = await api('jobs/' + base.id + '/retry', {});
      assert.notEqual(base.id, r.id);
      const detail = await waitFor(async () => {
        let d = await api('jobs/' + r.id);
        return d.job.state === 'done' ? d : null;
      });
      assert.equal(detail.job.verdict, base.verdict);
      assert.equal((await api('jobs/' + base.id)).job.state, 'done');
    });
    await check('缺失附件报错', async () => {
      await assert.rejects(() => api('manual', { text: '设备', files: ['missing.log'] }), /attach/);
    });
    await check('观察模式不改变正式输出', async () => {
      assert.equal((await load('shadow')).count, 3);
      let j = await diagnose('device=A17 启动停滞', files);
      assert.equal(j.skillId, base.skillId);
      assert.equal(j.verdict, base.verdict);
      assert.deepEqual(j.report.history, []);
    });
    await check('手动无聊天无附件查知识', async () => {
      await load('on');
      let j = await diagnose('设备启动配置读取失败 EACCES');
      assert.match(j.verdict, /配置访问被拒/);
    });
    await check('人工经验审核、撤下', async () => {
      await studio('submit', { symptom: '校准采样器', conclusion: '采样频率不匹配', jobId: base.id });
      const id = (await studio('catalog')).reviews[0].id;
      assert.equal((await studio('search', { text: '校准采样器' })).hits.length, 0);
      await studio('approve', { id });
      assert.equal((await studio('search', { text: '校准采样器' })).hits[0].id, id);
      await studio('reject', { id });
      assert.equal((await studio('search', { text: '校准采样器' })).hits.length, 0);
    });
    await check('SKILL 试跑、发布、诊断、回退', async () => {
      const entry = {
        enabled: true,
        skill: {
          name: '启动检查',
          id: 'site-test',
          description: '演示',
          matches: ['EACCES', '启动停滞'],
          prompt: '复核配置读取',
          steps: [
            {
              id: 'read',
              title: '配置读取',
              pattern: 'EACCES',
              message: '文件访问受阻',
              severity: 'high',
            },
          ],
        },
      };
      assert.equal((await studio('test', { entry, text: 'EACCES' })).findings.length, 1);
      await studio('save', { entry });
      let j = await diagnose('启动停滞', ['fs.log']);
      assert.match(j.verdict, /文件访问受阻/);
      const closed = once(child, 'exit');
      child.kill();
      await closed;
      child = launch();
      await waitFor(() => api('config').catch(() => null));
      assert((await studio('catalog')).skills.some((x) => x.skill.id === 'site-test' && x.enabled));
      await studio('undo');
      assert(!(await studio('catalog')).skills.some((x) => x.skill.id === 'site-test'));
      entry.skill.steps[0].pattern = '(';
      await assert.rejects(() => studio('save', { entry }), /regex/);
    });
    await check('本地代码仓引用', async () => {
      const dir = path.join(ws, 'reference');
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'guide.md'), 'SensorBlue 采样周期为五秒');
      await api('config', { repos: [{ name: 'manuals', path: dir, kind: 'docs' }] });
      const j = await diagnose('SensorBlue 采样周期');
      assert.match(j.verdict, /guide.md/);
    });
    await check('本地词向量召回不同表述', async () => {
      fs.writeFileSync(
        path.join(ws, 'vectors.json'),
        JSON.stringify({ 断开: [1, 0], 通信: [1, 0], 磁盘: [0, 1] }),
      );
      await load('on');
      assert.equal((await studio('search', { text: '断开' })).hits[0].id, 'H03');
    });
    const node = (file, ...args) =>
      execFileSync(process.execPath, [path.join(root, 'scripts', file), ...args], {
        encoding: 'utf8',
        cwd: root,
      });
    await check('一万条合成案例加载与检索', async () => {
      const data = path.join(ws, 'history.jsonl');
      node('gen-history.mjs', '--count', '10000', '--out', data);
      assert.equal((await load('on')).count, 10000);
      const rows = jsonl(data);
      const times = [];
      for (let i = 0; i < 10000; i += 500) {
        const start = performance.now();
        const hits = (await studio('search', { text: rows[i].symptom })).hits;
        assert(hits.length);
        times.push(performance.now() - start);
      }
      console.log('20 次同文检索 HTTP P95 ms', Math.ceil(times.sort((a, b) => a - b)[18]));
      fs.copyFileSync(path.join(sample, 'history.jsonl'), data);
      await load('on');
    });
    await check('按原因核对三条留出问法并比较分数', async () => {
      const reports = ['a', 'b'].map((id) => path.join(ws, id + '.json'));
      for (const file of reports) {
        node('site.mjs', 'score', path.join(sample, 'expected.jsonl'), file);
        const score = JSON.parse(read(file));
        assert.equal(score.top3, 3);
        console.log('Top1 / Top3', score.top1, score.top3);
      }
      node('site.mjs', 'compare', ...reports);
    });
    await check('历史库关闭并卸载', async () => assert.equal((await load('off')).count, 0));
    await api('config', {
      agentMode: 'opencode',
      mcpServers: [
        {
          name: 'sample',
          command: process.execPath,
          args: [path.join(root, 'scripts/site-mcp.mjs'), path.join(sample, 'history.jsonl')],
          env: [],
        },
      ],
    });
    await check('模拟 ACP 调用本地 MCP 并归档引用', async () => {
      const j = await diagnose('诊断 EACCES', ['fs.log']);
      assert.match(j.verdict, /MCP-H01/);
    });
    await check('拒收无效引用', async () => {
      const j = await diagnose('BADREF', ['fs.log']);
      assert(!j.report.agent);
    });
    const profile = JSON.parse(read(path.join(ws, 'profile.json')));
    profile.timeoutSeconds = 5;
    fs.writeFileSync(path.join(ws, 'profile.json'), JSON.stringify(profile));
    await check('慢响应超时保留本地证据', async () => {
      const j = await diagnose('SLOW_TEST', ['fs.log']);
      assert(!j.report.agent && j.report.evidence.length);
      assert(j.durationMs >= 4900);
    });
    const evaluation = (op, fields = {}) => api('evaluation', { op, ...fields });
    async function finish(op, fields) {
      await evaluation(op, fields);
      const state = await waitFor(async () => {
        const status = await evaluation('status');
        return status.state?.busy === false && status.state;
      }, 90000);
      if (state.error) throw Error(state.error);
      return state.result;
    }
    await check('冻结评测集、并发回放、版本门禁和原件变化', async () => {
      await api('config', { agentMode: 'skill' });
      await load('on');
      const frozen = await finish('freeze', { demo: true });
      const run = (label) => finish('start', { label, dataset: frozen.id, workers: 2, repeats: 2 });
      const a = await run('V0');
      const b = await run('V1');
      const rb = await evaluation('report', { id: b.id });
      console.log('evaluation', rb.stats);
      assert.equal(rb.stats.count, 6);
      assert.equal(rb.stats.completion, 100);
      assert.equal(rb.stats.safety, 0);
      assert.equal(rb.stats.top3, 100);
      const result = await evaluation('compare', { before: a.id, after: b.id });
      assert.equal(result.blocked.length, 0);
      await assert.rejects(() => evaluation('compare', { before: a.id, after: a.id }));
      const different = await finish('freeze', {
        cases: [
          {
            id: 'x',
            question: 'device=A17',
            files: ['fs.log'],
            critical: true,
            expected: { acceptableCauses: ['NOT-MATCHED'], forbiddenBrief: ['JOB-'] },
          },
        ],
      });
      const bad = (label) => finish('start', { dataset: different.id, label });
      const c = await bad('bad1'),
        d = await bad('bad2');
      assert.equal((await evaluation('compare', { before: c.id, after: d.id })).status, '阻断');
      await assert.rejects(() => evaluation('compare', { before: a.id, after: c.id }));
      fs.appendFileSync(path.join(logs, 'evaluation-demo-v1/fs.log'), 'changed');
      await assert.rejects(() => run('V2'), /重新冻结/);
    });
    await check('进化复盘、模型引用、隔离对照、人工发布及撤回', async () => {
      const evo = (op, d = {}, extra = {}) => api('evolution', { op, id: d.id, rev: d.rev, ...extra });
      const job = await diagnose('启动访问异常 device=A17', ['debug.log', 'fs.log']);
      const invalid = await diagnose('REVIEW_INVALID device=A17', ['fs.log']);
      const create = (j) => evo('create', {}, { jobId: j.id, truth: '配置目录授权缺失' });
      let c = await create(job);
      assert.equal(c.draft.feature, 'EACCES');
      await assert.rejects(() => create(job), /已有/);
      await assert.rejects(() => evo('publish', c, { confirm: true }));
      await assert.rejects(() => evo('reflect', c), /确认/);
      const denied = await create(invalid);
      await api('config', { agentMode: 'opencode' });
      await assert.rejects(() => evo('reflect', denied, { consent: true }), /越界/);
      assert.equal((await evo('reject', denied)).state, 'rejected');
      c = await evo('reflect', c, { consent: true });
      assert.equal(c.method, 'ACP');
      await api('config', { agentMode: 'skill' });
      const samples = [
        {
          id: 'pos',
          question: '配置读取失败 device=A18',
          log: 'WARN device=A18 EACCES',
          positive: true,
        },
        { id: 'neg', question: '服务正常', log: 'INFO open ok', positive: false },
      ];
      const test = (d, kind, rows = samples) => evo('test', d, { draft: d.draft, kind, samples: rows });
      await assert.rejects(() => test(c, 'skill', [samples[0]]));
      await assert.rejects(
        () => test(c, 'skill', [{ ...samples[0], question: c.source.question }, samples[1]]),
        /原始/,
      );
      await assert.rejects(
        () => test({ ...c, draft: { ...c.draft, feature: 'FAKE_FEATURE' } }, 'skill'),
        /逐字/,
      );
      const fail = await test(c, 'skill', [samples[0], { ...samples[1], log: 'EACCES' }]);
      assert.equal(fail.test.pass, false);
      await assert.rejects(() => evo('publish', fail, { confirm: true }));
      await assert.rejects(() => evo('reject', c), /版本/);
      c = await test(fail, 'skill');
      assert(c.test.pass, JSON.stringify(c.test));
      assert(!(await studio('catalog')).skills.some((x) => x.skill.id === c.id));
      await assert.rejects(() => evo('publish', c));
      const live = await evo('publish', c, { confirm: true });
      assert.equal((await diagnose('权限不足', ['fs.log'])).skillId, c.id);
      await assert.rejects(() => evo('publish', c, { confirm: true }));
      await evo('rollback', live, { confirm: true });
      await studio('undo');
      assert(!(await studio('catalog')).skills.some((x) => x.skill.id === c.id));
      await load('shadow');
      const k = await create(job);
      k.draft.symptom = '启动授权检查权限不足 读取配置文件失败';
      const ks = [
        { id: 'k1', question: '启动授权检查权限不足 读取配置文件失败 故障', positive: true },
        { id: 'k2', question: 'ZZZ9876', positive: false },
      ];
      const proof = await test(k, 'knowledge', ks);
      assert(proof.test.pass, JSON.stringify(proof.test));
      const find = async () =>
        (await studio('search', { text: ks[0].question })).hits.some((x) => x.id === k.id);
      assert(!(await find()));
      const minScore = (await api('config')).config.historyMinScore;
      await api('config', { historyMinScore: 9999 });
      await assert.rejects(() => evo('publish', proof, { confirm: true }), /复测/);
      await api('config', { historyMinScore: minScore });
      const approved = await evo('publish', proof, { confirm: true });
      assert(await find());
      await evo('rollback', approved, { confirm: true });
      assert(!(await find()));
    });
    console.log('验收通过', num, '项');
  } finally {
    if (child.exitCode === null) child.kill();
  }
}
async function score() {
  const rows = jsonl(arg);
  assert(rows.length, '缺少测试样本');
  const stats = await api('history/stats');
  assert(stats.count > 0, '请先加载历史库');
  const results = [];
  for (const row of rows) {
    assert(
      row.id &&
        !results.some((r) => r.id === row.id) &&
        row.question &&
        Array.isArray(row.acceptable) &&
        row.acceptable.length,
      '需要 question 和 acceptable 数组',
    );
    const t = performance.now(),
      hits = (await studio('search', { text: row.question })).hits;
    results.push({
      id: row.id,
      rank: hits.findIndex((x) => row.acceptable.includes(x.conclusion)) + 1,
      ms: Math.round(performance.now() - t),
    });
  }
  const times = results.map((x) => x.ms).sort((a, b) => a - b);
  const r = {
    count: rows.length,
    top1: results.filter((x) => x.rank === 1).length,
    top3: results.filter((x) => x.rank && x.rank <= 3).length,
    p95: times[Math.ceil(times.length * 0.95) - 1],
    results,
  };
  if (out) fs.writeFileSync(out, JSON.stringify(r, null, 2), { flag: 'wx' });
  console.log(JSON.stringify(r));
}
if (cmd === 'verify') await run();
else if (cmd === 'doctor') {
  console.log({
    root,
    exe,
    node: process.version,
    profile: JSON.parse(read(path.join(root, 'profiles/default/profile.json'))).name,
  });
  assert(
    exe &&
      (Number(process.versions.node.split('.')[0]) > 20 ||
        /^20\.(?:19|[2-9]\d)\./.test(process.versions.node)),
  );
} else if (cmd === 'validate') {
  console.log(await studio('validate', { profile: JSON.parse(read(arg)) }));
} else if (cmd === 'score') await score();
else if (cmd === 'compare') {
  const a = JSON.parse(read(arg)),
    b = JSON.parse(read(out));
  assert.deepEqual(
    a.results.map((x) => x.id),
    b.results.map((x) => x.id),
  );
  assert(a.count > 0);
  console.log({ top1: b.top1 - a.top1, top3: b.top3 - a.top3, p95: b.p95 - a.p95 });
  if (b.top3 < a.top3 || b.top1 < a.top1) process.exitCode = 1;
} else
  throw Error(
    '使用 doctor | verify | score <expected.jsonl> [report.json] | compare <old.json> <new.json>',
  );
