import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { root } from './media-store.mjs';
import { appendAlert } from './event-files.mjs';
import { alert, events, clean, requireValid, valid } from './event-schema.mjs';

const fields = ['severity', 'category', 'title', 'summary', 'project', 'task', 'sender'];
export function alertData(input, workspaceName, sender = workspaceName) {
  const data = { ...input, workspaceName, senderName: input?.senderName ?? sender };
  requireValid(valid(data, events.find(e => e.name === alert).payloadSchema));
  for (const [k, v] of Object.entries(data)) {
    requireValid(v.length <= (k === 'summary' ? 16000 : 300) && !/[\x00-\x08\x0b-\x1f\x7f]/.test(v));
    data[k] = clean(v);
    requireValid(data[k]);
  }
  requireValid(new Date(data.createdAt).toISOString() === data.createdAt);
  return data;
}

export async function push(args, file = process.env.DOT_MCP_PUSH_EVENTS_FILE || path.join(root, 'dot-mcp-push-events.jsonl')) {
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    ...Object.fromEntries(fields.map(k => [k, { type: 'string' }])), json: { type: 'boolean' },
  } });
  requireValid(new Set(tokens.map(t => t.name)).size === tokens.length);
  const { severity, category, title, summary, sender, project, task } = values;
  const createdAt = new Date().toISOString();
  const data = alertData({ severity, category, title, summary, createdAt, senderName: sender,
    ...(project !== undefined && { projectName: project }), ...(task !== undefined && { taskId: task }) }, 'local');
  delete data.workspaceName;
  if (sender === undefined) delete data.senderName;
  await appendAlert(path.resolve(file), data);
  return values.json ? JSON.stringify({ ok: true, createdAt }) : '已写入本机提醒队列。';
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { console.log(await push(process.argv.slice(2))); }
  catch {
    console.error('未写入提醒。请核对 --severity、--category、--title、--summary 和队列路径权限。');
    process.exitCode = 1;
  }
}
