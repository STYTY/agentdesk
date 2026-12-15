// Read-only fixture. Only the bundled skill is available; no path argument.
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
const id = 'ad-startup-access';
const body = readFileSync(
  new URL('../02-native/.opencode/skills/ad-startup-access/SKILL.md', import.meta.url),
  'utf8',
).replace('NATIVE-A17', 'MCP-A17');
const tool = {
  name: 'get_skill',
  description: '按 ID 获取经批准的启动排查步骤，仅返回说明。',
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string', enum: [id] } },
    required: ['id'],
    additionalProperties: false,
  },
};
let initialized = false;
for await (const line of createInterface({ input: process.stdin })) {
  let req;
  const reply = (payload) =>
    console.log(JSON.stringify({ jsonrpc: '2.0', id: req?.id ?? null, ...payload }));
  try {
    req = JSON.parse(line);
  } catch {
    reply({ error: { code: -32700, message: 'Parse error' } });
    continue;
  }
  if (req?.id === undefined) {
    if (req?.method === 'notifications/initialized' && initialized) initialized = 'ready';
    continue;
  }
  const p = req.params ?? {};
  switch (req.method) {
    case 'initialize':
      initialized = true;
      reply({
        result: {
          protocolVersion: ['2025-11-25', '2025-06-18'].includes(p.protocolVersion)
            ? p.protocolVersion
            : '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'ad-skill-demo', version: '1.0.0' },
        },
      });
      break;
    case 'ping':
      reply({ result: {} });
      break;
    case 'tools/list':
      reply({ result: { tools: [tool] } });
      break;
    case 'tools/call':
      if (
        initialized !== 'ready' ||
        p.name !== tool.name ||
        p.arguments?.id !== id ||
        Object.keys(p.arguments).length !== 1
      ) {
        reply({
          error: { code: -32602, message: 'Expected initialized get_skill with approved id only' },
        });
        break;
      }
      reply({ result: { content: [{ type: 'text', text: body }] } });
      break;
    default:
      reply({ error: { code: -32601, message: 'Method not found' } });
  }
}
