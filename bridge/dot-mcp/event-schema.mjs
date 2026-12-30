import { createHash } from 'node:crypto';
import { callbackUrl, signingKey } from './webhook.mjs';

export const kinds = ['decision', 'review', 'rework', 'blocked'];
export const states = ['completed', ...kinds];
export const attention = 'workspace.attention.updated', milestone = 'project.milestone.changed', alert = 'workspace.agent.alert';
const string = { type: 'string' };
const choices = values => ({ ...string, enum: values });
const list = values => ({ type: 'array', items: choices(values) });
const schema = (properties, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required, additionalProperties: false });
const common = { workspaceName: string, projectId: string, projectName: string, taskId: string, title: string, summary: string };
const level = choices(['info', 'important', 'urgent']), category = choices(['reminder', 'alert', 'report']);
const counts = schema(Object.fromEntries(kinds.map(k => [k, { type: 'integer', minimum: 0 }])));
function define(name, description, filters, payloadSchema) {
  return { name, description, delivery: ['webhook'], inputSchema: schema(filters, []), payloadSchema };
}
const alertFields = { workspaceName: string, senderName: string, severity: level, category,
  title: string, summary: string, createdAt: { ...string, format: 'date-time' } };
export const events = [
  define(attention, '本机等你处理事项新增或更新。', { projectName: string, kinds: list(kinds) },
    schema({ ...common, action: choices(['added', 'updated']), kind: choices(kinds), itemId: string, counts })),
  define(milestone, '本机项目任务进入关键里程碑。', { projectName: string, states: list(states) },
    schema({ ...common, previousState: string, currentState: choices(states) })),
  define(alert, '本机主助手发出的提醒、急报或重要汇报。', { severity: level, category },
    schema({ ...alertFields, projectName: string, taskId: string }, Object.keys(alertFields))),
];

export class InvalidParams extends Error {}
export function requireValid(ok) { if (!ok) throw new InvalidParams(); }
const object = value => value && typeof value === 'object' && !Array.isArray(value);
export function valid(value, rule) {
  if (rule.type === 'object') return object(value) && rule.required.every(k => Object.hasOwn(value, k)) &&
    Object.entries(value).every(([k, v]) => Object.hasOwn(rule.properties, k) && valid(v, rule.properties[k]));
  if (rule.type === 'integer') return Number.isSafeInteger(value) && value >= rule.minimum;
  if (rule.type === 'array') return Array.isArray(value) && value.every(v => valid(v, rule.items));
  return typeof value === 'string' && (!rule.enum || rule.enum.includes(value)) &&
    (!rule.format || Number.isFinite(Date.parse(value)));
}
export const hash = value => createHash('sha256').update(value).digest('hex');
export function canonical(value) {
  return JSON.stringify(value, (_, v) => object(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
}

export function subscription(params, principal, remove = false) {
  const { name, arguments: args = {}, delivery, ttlMs, cursor } = params;
  const spec = events.find(e => e.name === name);
  requireValid(spec && valid(args, spec.inputSchema) && canonical(args).length <= 2048 &&
    (!Object.hasOwn(args, 'projectName') || (args.projectName.trim() && !/[\x00-\x1f]/.test(args.projectName))) &&
    object(delivery) && delivery.mode === 'webhook' &&
    Object.keys(delivery).every(k => ['mode', 'url', ...(!remove ? ['secret'] : [])].includes(k)) &&
    (remove || signingKey(delivery.secret)) &&
    (ttlMs == null || (Number.isSafeInteger(ttlMs) && ttlMs > 0)) &&
    (cursor == null || (typeof cursor === 'string' && /^cur_(0|[1-9]\d*)$/.test(cursor) &&
      Number.isSafeInteger(Number(cursor.slice(4))))));
  const url = callbackUrl(delivery.url).href;
  const identity = { principal, url, name, arguments: args };
  return { ...identity, id: 'sub_' + hash(canonical(identity)).slice(0, 24), secret: delivery.secret };
}

export function matches(sub, event) {
  const { projectName, kinds, states, severity, category } = sub.arguments;
  const d = event.data;
  return sub.name === event.name && (!projectName || projectName === d.projectName) &&
    (!kinds || kinds.includes(d.kind)) && (!states || states.includes(d.currentState)) &&
    (!severity || severity === d.severity) && (!category || category === d.category);
}

// Whitelist fields at the source. Keep opaque identifiers intact, never include routing instructions.
export function clean(text) {
  const input = String(text ?? '');
  if (/(?:^|\n)\s*(?:system|developer|assistant|系统提示词)\s*[:：]|(?:ignore|disregard)\s+(?:all\s+)?(?:previous|prior)\s+instructions|忽略(?:之前|以上|所有|先前).{0,8}(?:指令|提示词)/i.test(input))
    return '[内容已隐藏]';
  return input.replace(/(?:whsec_|sk-|Bearer\s+)[\w.+/=-]+|(?:password|token|secret)\s*[:=]\s*\S+/gi, '')
    .replace(/(?:https?|file|ftp):\/\/\S+|(?:[a-z]:[\\/]|\\\\|~?\/)[^\s，。；]+/gi, '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function encodeEvent(name, payload, eventId, time, cursor) {
  const spec = events.find(e => e.name === name);
  requireValid(spec && valid(payload, spec.payloadSchema));
  const data = Object.fromEntries(Object.entries(payload).map(([k, v]) => [k, typeof v === 'string' ? clean(v) : v]));
  const event = { eventId, name, timestamp: new Date(time).toISOString(), data, cursor };
  const limit = 256 * 1024;
  let body = JSON.stringify(event);
  if (Buffer.byteLength(body) > limit) {
    const chars = Array.from(data.summary);
    let lo = 0, hi = chars.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      data.summary = chars.slice(0, mid).join('') + '…';
      if (Buffer.byteLength(JSON.stringify(event)) <= limit) lo = mid;
      else hi = mid - 1;
    }
    data.summary = chars.slice(0, lo).join('') + '…';
    body = JSON.stringify(event);
    requireValid(Buffer.byteLength(body) <= limit);
  }
  return { event, body, time };
}
