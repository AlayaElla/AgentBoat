import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { installedRequest } from '../../coordinator/scripts/cli-bridge.mjs';
import { root } from './media-store.mjs';
import { canonical, encodeEvent, events, hash, matches, requireValid, subscription } from './event-schema.mjs';
import { createSources } from './event-sources.mjs';
import { inspect, readBytes, saveSubscriptions } from './event-files.mjs';
import { createWebhook, signingKey } from './webhook.mjs';

const minute = 60_000, day = 1440 * minute;
const maximum = 7 * day;
const subHash = sub => hash(sub.id).slice(0, 16);

function admit(bucket, data, time, replay) {
  for (const [key, until] of bucket.seen) if (until <= time) bucket.seen.delete(key);
  const { createdAt, ...content } = data;
  const digest = (replay ? 'replay:' : '') + hash(canonical(content));
  if (bucket.seen.has(digest)) return false;
  const elapsed = Math.max(0, time - bucket.at) / minute;
  bucket.at = time;
  bucket.normal = Math.min(10, bucket.normal + elapsed * 10);
  bucket.urgent = Math.min(3, bucket.urgent + elapsed * 3);
  if (bucket.normal >= 1) bucket.normal--;
  else if (data.severity === 'urgent' && bucket.urgent >= 1) bucket.urgent--;
  else return false;
  bucket.seen.set(digest, time + minute);
  return true;
}

export function createEventsEngine({ env = process.env, home = root, requestBridge = installedRequest,
  principal = 'local-owner', workspaceName = os.hostname(), sender, now = Date.now,
  audit = () => {}, network = {}, delay = sleep } = {}) {
  const file = path.resolve(env.DOT_MCP_SUBSCRIPTIONS_FILE || path.join(home, 'dot-mcp-subscriptions.json'));
  const queue = path.resolve(env.DOT_MCP_PUSH_EVENTS_FILE || path.join(home, 'dot-mcp-push-events.jsonl'));
  const pollMs = Number(env.DOT_MCP_EVENTS_POLL_MS || 15_000);
  if (!Number.isInteger(pollMs) || pollMs < 100 || pollMs > 3600_000 || file === queue)
    throw Error('Invalid event configuration');
  const webhook = createWebhook({ ...network, now, allowHosts: env.DOT_MCP_WEBHOOK_ALLOW_HOSTS });
  const stopped = new AbortController();
  const subs = new Map(), buckets = new Map(), history = [];
  // A new process starts a new replay window. Older cursors report a gap.
  let sequence = now() * 1000, expiry, dirty = false;
  const cursor = () => 'cur_' + sequence;
  const error = errorCode => audit({ event: 'events_source', ok: false, errorCode });
  const sources = createSources({ requestBridge, file: queue, pollMs, workspaceName, sender, emit, now, error });

  function sync() {
    clearTimeout(expiry);
    const names = new Set();
    let next = Infinity;
    for (const sub of subs.values()) {
      names.add(sub.name);
      next = Math.min(next, sub.expires, sub.oldUntil ?? Infinity);
    }
    sources.sync(names);
    if (names.size) expiry = setTimeout(expire, Math.max(1, next - now())).unref();
  }
  function persist() {
    dirty = true;
    saveSubscriptions(file, [...subs.values()]);
    dirty = false;
  }
  function drop(id) {
    subs.delete(id);
    buckets.get(id)?.controller.abort();
    buckets.delete(id);
  }
  function expire() {
    let changed = false;
    for (const sub of subs.values()) {
      if (sub.expires <= now()) { drop(sub.id); changed = true; }
      else if (sub.oldUntil <= now()) {
        delete sub.oldSecret;
        delete sub.oldUntil;
        changed = true;
      }
    }
    if (changed || dirty) {
      try { persist(); } catch { error('storage'); }
    }
    sync();
  }
  function restore() {
    const info = inspect(file);
    if (!info) return;
    const rows = JSON.parse(readBytes(file, info));
    requireValid(Array.isArray(rows) && rows.length <= 256);
    for (const row of rows) {
      const { name, arguments: args, url, secret } = row;
      const sub = subscription({ name, arguments: args, delivery: { mode: 'webhook', url, secret } }, principal);
      requireValid(row.principal === principal && sub.id === row.id && Number.isSafeInteger(row.expires));
      if (row.oldUntil != null) {
        requireValid(signingKey(row.oldSecret) && Number.isSafeInteger(row.oldUntil));
        Object.assign(sub, { oldUntil: row.oldUntil, oldSecret: row.oldSecret });
      }
      subs.set(sub.id, { ...sub, expires: row.expires });
    }
    expire();
  }

  function remove(id) {
    if (!subs.has(id)) {
      if (dirty) persist();
      return;
    }
    drop(id);
    sync();
    persist();
  }
  async function deliver(id, record, signal) {
    const { event, body } = record;
    for (let attempt = 0; attempt <= 3; attempt++) {
      if (attempt) await delay(1000 * 2 ** (attempt - 1), undefined, { signal });
      const sub = subs.get(id);
      if (!sub || signal.aborted || sub.expires <= now()) return;
      const start = now();
      let status, errorCode;
      try { status = await webhook.send(sub, event.eventId, body, signal); }
      catch (e) { errorCode = e.reason || 'network_error'; }
      if (signal.aborted) return;
      const ok = status >= 200 && status < 300;
      audit({ event: 'events_delivery', eventName: event.name, subIdHash: subHash(sub),
        eventId: event.eventId, status, ok, durationMs: now() - start, errorCode });
      if (status === 410) {
        if (subs.get(id) === sub) remove(id);
        return;
      }
      if (!(status === 429 || status >= 500 || ['timeout', 'network_error'].includes(errorCode))) return;
    }
  }

  function schedule(sub, record, replay = false) {
    const time = now();
    if (sub.expires <= time || !matches(sub, record.event)) return;
    if (!buckets.has(sub.id)) buckets.set(sub.id, { at: time, normal: 10, urgent: 3,
      pending: 0, seen: new Map(), controller: new AbortController(), tail: Promise.resolve() });
    const bucket = buckets.get(sub.id);
    if (bucket.pending >= 200 || !admit(bucket, record.event.data, time, replay)) return;
    bucket.pending++;
    const { signal } = bucket.controller;
    bucket.tail = bucket.tail.then(() => deliver(sub.id, record, signal))
      .catch(() => { if (!signal.aborted) error('delivery_failed'); }).finally(() => { bucket.pending--; });
  }
  function prune() {
    while (history.length > 200 || history[0]?.time <= now() - day) history.shift();
  }
  function emit(name, payload) {
    if (stopped.signal.aborted || !subs.size) return;
    const record = encodeEvent(name, payload, 'evt_' + randomUUID(), now(), 'cur_' + (sequence + 1));
    sequence++;
    history.push(record);
    prune();
    for (const sub of subs.values()) schedule(sub, record);
  }

  async function handle(method, params) {
    requireValid(!stopped.signal.aborted);
    if (method === 'events/list') return { events };
    requireValid(method === 'events/subscribe' || method === 'events/unsubscribe');
    const sub = subscription(params, principal, method === 'events/unsubscribe');
    if (method === 'events/unsubscribe') {
      remove(sub.id);
      return {};
    }
    await webhook.verify(sub, stopped.signal);
    stopped.signal.throwIfAborted();
    if (subs.get(sub.id)?.expires <= now()) expire();
    const time = now(), old = subs.get(sub.id);
    requireValid(old || subs.size < 256);
    const { ttlMs = day } = params;
    sub.expires = time + Math.max(5 * minute, Math.min(maximum, ttlMs ?? maximum));
    if (old && old.expires > time) {
      if (old.secret !== sub.secret) Object.assign(sub, { oldSecret: old.secret, oldUntil: time + 5 * minute });
      else if (old.oldUntil > time) Object.assign(sub, { oldSecret: old.oldSecret, oldUntil: old.oldUntil });
    }
    subs.set(sub.id, sub);
    try { persist(); }
    catch (e) { if (old) subs.set(sub.id, old); else subs.delete(sub.id); throw e; }
    sync();
    prune();
    const since = params.cursor == null ? sequence : Number(params.cursor.slice(4));
    const truncated = since < sequence - history.length || since > sequence;
    if (!truncated) for (const record of history.slice(history.length - (sequence - since))) schedule(sub, record, true);
    return { id: sub.id, refreshBefore: new Date(sub.expires).toISOString(), cursor: cursor(), truncated };
  }
  function close() {
    stopped.abort();
    clearTimeout(expiry);
    sources.sync(new Set());
    for (const id of subs.keys()) drop(id);
  }
  restore();
  return { handle, close, emit, expire, poll: sources.poll, drain: sources.drain, feedback: sources.feedback,
    idle: () => Promise.all([...buckets.values()].map(b => b.tail)) };
}
