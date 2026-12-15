// Offline ACP peer for transport tests. No LLM. It must actually read/call the resource.
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
const mode = process.argv[2];
const emit = (o) => console.log(JSON.stringify({ jsonrpc: '2.0', ...o }));
const update = (update) => emit({ method: 'session/update', params: { sessionId: 'demo', update } });
const skillId = 'ad-startup-access';
let cwd, server;
function callMcp() {
  const path = fileURLToPath(new URL('./03-mcp/server.mjs', import.meta.url));
  assert.equal(server.name, 'ad-skills');
  assert.equal(server.command, process.execPath);
  assert.deepEqual(server.args, [path]);
  const requests = [
    {
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'demo', version: '1' },
      },
    },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' },
    { id: 3, method: 'tools/call', params: { name: 'get_skill', arguments: { id: 'unknown' } } },
    { id: 4, method: 'tools/call', params: { name: 'get_skill', arguments: { id: skillId } } },
  ];
  const child = spawnSync(process.execPath, [path], {
    windowsHide: true,
    timeout: 5000,
    encoding: 'utf8',
    input: requests.map((r) => JSON.stringify({ jsonrpc: '2.0', ...r })).join('\n') + '\n',
  });
  assert.equal(child.status, 0);
  const answers = child.stdout
    .trim()
    .split(/\r?\n/)
    .map((s) => JSON.parse(s));
  assert.equal(answers[0].result.protocolVersion, '2025-06-18');
  assert.equal(answers[1].result.tools[0].name, 'get_skill');
  assert.equal(answers[2].error.code, -32602);
  return answers[3].result.content[0].text;
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result = {};
  if (method === 'initialize')
    result = { protocolVersion: 1, agentInfo: { name: 'ad-demo-fixture', version: '1' } };
  if (method === 'session/new') {
    cwd = params.cwd;
    assert.equal(resolve(cwd, '../..'), process.env.AGENTDESK_WORKSPACE);
    server = params.mcpServers[0];
    result = { sessionId: 'demo' };
  }
  if (method === 'session/prompt') {
    const text = params.prompt[0].text;
    assert(!text.includes('device=B03'), 'other device leaked');
    const rows = text.split('\n').filter((s) => /^E\d+ /.test(s));
    const evidence = ['open /cfg/B.ini', 'open failed rc=13', 'EACCES'].map((q) => {
      const row = rows.find((s) => s.includes(q));
      assert(row, 'missing evidence ' + q);
      return Number(row.match(/^E(\d+)/)[1]);
    });
    let marker;
    if (mode === '01') {
      assert(text.includes('不要仅凭错误码认定升级导致权限变化'));
      marker = 'PROMPT-A17';
    } else if (mode === '04') {
      assert(text.includes('PLAN-A17') && text.includes('参考案例 H01'));
      marker = 'PLAN-A17';
    } else {
      const native = mode === '02';
      const title = native ? 'skill' : 'get_skill';
      marker = native ? 'NATIVE-A17' : 'MCP-A17';
      assert(!text.includes(marker) && text.includes(skillId) && text.includes(title));
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'demo-1',
        title,
        rawInput: { id: skillId },
        status: 'in_progress',
      });
      const body = native
        ? readFileSync(join(cwd, '../../.opencode/skills', skillId, 'SKILL.md'), 'utf8')
        : callMcp();
      assert(body.includes(marker));
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'demo-1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: marker } }],
      });
    }
    update({
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: JSON.stringify({ hypothesis: marker + ' 配置访问被拒，需核实权限与路径。', evidence }),
      },
    });
    result = { stopReason: 'end_turn' };
  }
  emit({ id, result });
}
