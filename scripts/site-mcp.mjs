// Read-only MCP stdio server. Only exposes records from the explicit JSONL file.
import fs from 'node:fs';
import readline from 'node:readline';
const cases = fs
  .readFileSync(process.argv[2], 'utf8')
  .replace(/^\uFEFF/, '')
  .split(/\r?\n/)
  .filter((x) => x.trim())
  .map((line) => JSON.parse(line));
for await (const line of readline.createInterface({ input: process.stdin })) {
  let id = null;
  try {
    const m = JSON.parse(line);
    if (m.id === undefined) continue;
    id = m.id;
    let result;
    if (m.method === 'initialize')
      result = {
        protocolVersion: m.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'agentdesk-cases', version: '1.0.0' },
      };
    else if (m.method === 'ping') result = {};
    else if (m.method === 'tools/list')
      result = {
        tools: [
          {
            name: 'lookup_cases',
            description: '查询历史现象和原因，仅用作假设。',
            annotations: { readOnlyHint: true },
            inputSchema: {
              type: 'object',
              properties: { keyword: { type: 'string', minLength: 2 } },
              required: ['keyword'],
            },
          },
        ],
      };
    else if (m.method === 'tools/call' && m.params.name === 'lookup_cases') {
      const k = String(m.params.arguments?.keyword ?? '')
        .trim()
        .toLowerCase();
      if (k.length < 2) throw Error('关键词至少两字符');
      const hits = cases
        .filter((c) => (c.symptom + ' ' + c.conclusion).toLowerCase().includes(k))
        .slice(0, 5)
        .map(({ id, symptom, conclusion }) => ({ id, symptom, conclusion }));
      result = { content: [{ type: 'text', text: JSON.stringify(hits) }] };
    } else throw Error('不支持的方法');
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
  } catch (e) {
    console.log(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32602, message: String(e) } }));
  }
}
