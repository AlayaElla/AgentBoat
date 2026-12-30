import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import https from 'node:https';
import { checkAddresses, localFakeIp, pinnedOptions, publicHost } from './outbound.mjs';

export class CallbackError extends Error {
  constructor(reason) {
    super('CallbackEndpointError');
    this.reason = reason;
  }
}

export function callbackUrl(value) {
  try {
    if (typeof value !== 'string' || value.length > 8192 || /[#\\\s\x00-\x1f]/.test(value) ||
        !/^https:\/\/[^/?@]+(?:[/?]|$)/i.test(value)) throw Error();
    const url = new URL(value);
    if (url.username || url.password || url.port === '0' || !publicHost(url.hostname)) throw Error();
    return url;
  } catch { throw new CallbackError('invalid_url'); }
}

export function signingKey(secret) {
  if (typeof secret !== 'string' || !secret.startsWith('whsec_') || secret.length > 94) return;
  const key = Buffer.from(secret.slice(6), 'base64');
  if (key.length >= 24 && key.length <= 64 && key.toString('base64') === secret.slice(6)) return key;
}

function post(url, options, body) {
  return new Promise((resolve, reject) => {
    https.request(url, options, resolve).once('error', reject).end(body);
  });
}

export function createWebhook({ allowHosts = '', resolve = lookup, detectFakeIp = localFakeIp,
  request = post, now = Date.now, timeout = 10_000 } = {}) {
  const rules = ['chatgpt.com', '*.chatgpt.com', 'openai.com', '*.openai.com',
    ...allowHosts.toLowerCase().split(',').map(x => x.trim()).filter(Boolean)];
  if (rules.some(rule => !publicHost(rule.replace(/^\*\./, ''))))
    throw Error('Invalid DOT_MCP_WEBHOOK_ALLOW_HOSTS');
  const trusted = host => rules.some(rule => rule.startsWith('*.') ? host.endsWith(rule.slice(1)) : host === rule);

  // The signing clock is separate from the occurrence time. Pin a fresh DNS answer on every attempt.
  async function send(sub, id, body, parent, challenge) {
    const url = callbackUrl(sub.url);
    const signal = AbortSignal.any([parent, AbortSignal.timeout(timeout)]);
    try {
      const addresses = await Promise.race([resolve(url.hostname, { all: true }),
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))]);
      await checkAddresses(url.hostname, addresses, detectFakeIp, trusted, ok => {
        if (!ok) throw new CallbackError('non_public_address');
      });
      signal.throwIfAborted();
      const time = now(), ts = String(Math.floor(time / 1000));
      const keys = [sub.secret];
      if (!challenge && sub.oldUntil > time) keys.push(sub.oldSecret);
      const signature = keys.map(key => 'v1,' + createHmac('sha256', signingKey(key))
        .update(id + '.' + ts + '.').update(body).digest('base64')).join(' ');
      const res = await request(url, { ...pinnedOptions(url, addresses[0], signal), method: 'POST',
        headers: { 'Content-Type': 'application/json', 'webhook-id': id, 'webhook-timestamp': ts,
          'webhook-signature': signature, 'X-MCP-Subscription-Id': sub.id } }, body);
      try {
        const status = res.statusCode;
        if (status >= 300 && status < 400) throw new CallbackError('redirect_blocked');
        if (!challenge) return status;
        if (status < 200 || status >= 300) throw new CallbackError('challenge_failed');
        let size = 0;
        const chunks = [];
        for await (const chunk of res) {
          size += chunk.length;
          if (size > 8192) throw new CallbackError('challenge_failed');
          chunks.push(chunk);
        }
        let echo;
        try { echo = JSON.parse(Buffer.concat(chunks).toString()).challenge; } catch {}
        if (typeof echo !== 'string' || Buffer.byteLength(echo) !== challenge.length ||
            !timingSafeEqual(Buffer.from(challenge), Buffer.from(echo))) throw new CallbackError('challenge_failed');
        return status;
      } finally { res.destroy(); }
    } catch (e) {
      if (e instanceof CallbackError) throw e;
      throw new CallbackError(signal.aborted || e.code === 'ETIMEDOUT' ? 'timeout' : 'network_error');
    }
  }

  const cache = new Map();
  async function verify(sub, signal) {
    const key = JSON.stringify([sub.principal, sub.url]);
    for (const [k, entry] of cache) if (entry.until <= now()) cache.delete(k);
    if (cache.has(key)) return cache.get(key).promise;
    const challenge = randomBytes(32).toString('base64url');
    const promise = send(sub, 'msg_verification_' + randomUUID(),
      JSON.stringify({ type: 'verification', challenge }), signal, challenge);
    if (cache.size >= 512) cache.delete(cache.keys().next().value);
    cache.set(key, { promise, until: now() + 900_000 });
    try { await promise; }
    catch (e) { cache.delete(key); throw e; }
  }
  return { verify, send };
}
