// Deterministic ACP fixture, never contacts a model.
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const emit = (m) => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
const update = (update) => emit({ method: 'session/update', params: { sessionId: 'test', update } });
let ok = false;
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  let result = {};
  if (method === 'initialize')
    result = { protocolVersion: 1, agentInfo: { name: 'site-test', version: '1' } };
  if (method === 'session/new') {
    const tool = fileURLToPath(new URL('../scripts/site-mcp.mjs', import.meta.url));
    const sample = fileURLToPath(new URL('./data/site/history.jsonl', import.meta.url));
    const s = params.mcpServers?.[0];
    if (s?.name === 'sample' && s.args[0] === tool && s.args[1] === sample) {
      const input =
        [
          ['initialize', { protocolVersion: '2025-06-18' }],
          ['tools/list', {}],
          ['tools/call', { name: 'lookup_cases', arguments: { keyword: 'EACCES' } }],
        ]
          .map(([method, params], id) => JSON.stringify({ jsonrpc: '2.0', id, method, params }))
          .join('\n') + '\n';
      const run = spawnSync(process.execPath, [tool, sample], {
        input,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
      });
      ok = run.status === 0 && run.stdout.includes('H01');
    }
    result = { sessionId: 'test' };
  }
  if (method === 'session/prompt') {
    if (ok)
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'm1',
        title: 'lookup_cases',
        rawInput: { keyword: 'EACCES' },
      });
    if (ok)
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'm1',
        status: 'completed',
        content: [{ content: { text: 'H01' } }],
      });
    const text = params.prompt[0].text;
    if (text.startsWith('AD_REVIEW_V1\n')) {
      const source = JSON.parse(text.split('\n').at(-1));
      const n = source.evidence.find((e) => e.text.includes('EACCES'))?.n;
      const response = {
        analysis: '优先复核访问拒绝，不能直接归因于升级。',
        symptom: '配置初始化 EACCES 访问被拒',
        feature: 'EACCES',
        guidance: '对照同一设备的访问拒绝与打开失败。',
        evidence: [source.question.includes('REVIEW_INVALID') ? 999 : n],
      };
      update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: JSON.stringify(response) },
      });
      emit({ id, result: { stopReason: 'end_turn' } });
      continue;
    }
    const evidence = text.includes('BADREF') ? [999999] : [1];
    if (text.includes('SLOW_TEST')) await new Promise((r) => setTimeout(r, 9000));
    update({
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: JSON.stringify({ hypothesis: ok ? 'MCP-H01' : '工具缺失', evidence }),
      },
    });
    result = { stopReason: 'end_turn' };
  }
  emit({ id, result });
}
