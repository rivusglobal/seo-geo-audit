import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkerHandler } from '../worker.js';
import { createMemoryRateLimiter } from '../src/rate-limit.js';

const okTransport = () => async () => ({
  status: 200,
  body: '<title>Example Page Title</title><h1>Example</h1><p>Short answer paragraph with more than twelve words right under the heading.</p>',
  headers: new Headers({ 'content-type': 'text/html' }),
});

function makeEnv({ clientLimit = 2, targetLimit = 2, globalLimit = 10, accept = 'yes' } = {}) {
  const client = createMemoryRateLimiter({ limit: clientLimit, windowMs: 60_000 });
  const target = createMemoryRateLimiter({ limit: targetLimit, windowMs: 60_000 });
  const global = createMemoryRateLimiter({ limit: globalLimit, windowMs: 60_000 });
  return {
    AUDIT_ACCEPT_UNPINNED_DNS: accept,
    AUDIT_CLIENT_LIMIT: { limit: async (arg) => client.limit(arg) },
    AUDIT_TARGET_LIMIT: { limit: async (arg) => target.limit(arg) },
    AUDIT_GLOBAL_LIMIT: { limit: async (arg) => global.limit(arg) },
  };
}

const req = (path, { ip = '203.0.113.10', headers = {}, method = 'GET' } = {}) => new Request(`https://audit.example.org${path}`, {
  method,
  headers: { ...(ip ? { 'cf-connecting-ip': ip } : {}), ...headers },
});

test('worker fails closed when unconfigured, missing bindings, missing client IP, or limiter throws', async () => {
  const fetch = createWorkerHandler({ transportFactory: okTransport });

  // Static landing page still serves even when audit API is unconfigured.
  assert.equal((await fetch(req('/'), {})).status, 200);

  // Missing explicit unpinned-DNS opt-in -> 503.
  const noOptIn = await fetch(req('/api/audit?url=https://example.com'), makeEnv({ accept: 'no' }));
  assert.equal(noOptIn.status, 503);
  assert.equal(noOptIn.headers.get('cache-control'), 'no-store');
  assert.equal(noOptIn.headers.get('x-content-type-options'), 'nosniff');

  // Missing any of the three rate limit bindings -> 503.
  for (const key of ['AUDIT_CLIENT_LIMIT', 'AUDIT_TARGET_LIMIT', 'AUDIT_GLOBAL_LIMIT']) {
    const env = makeEnv();
    delete env[key];
    assert.equal((await fetch(req('/api/audit?url=https://example.com'), env)).status, 503, key);
  }

  // Missing cf-connecting-ip -> 503.
  assert.equal((await fetch(req('/api/audit?url=https://example.com', { ip: null }), makeEnv())).status, 503);

  // Limiter throws -> 503.
  const broken = makeEnv();
  broken.AUDIT_CLIENT_LIMIT = { limit: async () => { throw new Error('boom'); } };
  assert.equal((await fetch(req('/api/audit?url=https://example.com'), broken)).status, 503);
});

test('single abusive IP cannot drain target or global quotas', async () => {
  const fetch = createWorkerHandler({ transportFactory: okTransport });
  const env = makeEnv({ clientLimit: 2, targetLimit: 3, globalLimit: 3 });

  // Attacker sends 6 requests: 2 succeed, next 4 hit per-client 429 and MUST NOT charge target/global.
  assert.equal((await fetch(req('/api/audit?url=https://victim.example.com', { ip: '198.51.100.1' }), env)).status, 200);
  assert.equal((await fetch(req('/api/audit?url=https://victim.example.com', { ip: '198.51.100.1' }), env)).status, 200);
  for (let i = 0; i < 4; i++) {
    const r = await fetch(req('/api/audit?url=https://victim.example.com', { ip: '198.51.100.1' }), env);
    assert.equal(r.status, 429);
    assert.equal(r.headers.get('retry-after'), '60');
    assert.equal(r.headers.get('cache-control'), 'no-store');
  }

  // Legitimate user from another IP still succeeds because global/target only spent 2 of 3!
  const legit = await fetch(req('/api/audit?url=https://victim.example.com', { ip: '198.51.100.2' }), env);
  assert.equal(legit.status, 200);
});

test('invalid and internal URLs return 400 without draining target or global quotas', async () => {
  const fetch = createWorkerHandler({ transportFactory: okTransport });
  const env = makeEnv({ clientLimit: 10, targetLimit: 1, globalLimit: 1 });

  assert.equal((await fetch(req('/api/audit?url=http://127.0.0.1/'), env)).status, 400);
  assert.equal((await fetch(req('/api/audit?url=https://audit.example.org/api/audit'), env)).status, 400);
  assert.equal((await fetch(req('/api/audit'), env)).status, 400);

  // Target and global quota (1) is still untouched!
  assert.equal((await fetch(req('/api/audit?url=https://example.com'), env)).status, 200);
});

test('distributed multi-IP attack hits per-target limit without exhausting global limit for other targets', async () => {
  const fetch = createWorkerHandler({ transportFactory: okTransport });
  const env = makeEnv({ clientLimit: 4, targetLimit: 2, globalLimit: 3 });

  assert.equal((await fetch(req('/api/audit?url=https://victim.example.com/a', { ip: '198.51.100.1' }), env)).status, 200);
  assert.equal((await fetch(req('/api/audit?url=https://victim.example.com/b', { ip: '198.51.100.2' }), env)).status, 200);

  // 3rd and 4th distinct IPs targeting the same host get 429 and do not burn global quota.
  const limited = await fetch(req('/api/audit?url=https://victim.example.com/c', { ip: '198.51.100.3' }), env);
  assert.equal(limited.status, 429);
  assert.match((await limited.json()).error, /target rate limit/i);

  // Another target still succeeds (global quota 2 -> 3).
  assert.equal((await fetch(req('/api/audit?url=https://other.example.com/', { ip: '198.51.100.4' }), env)).status, 200);

  // Now global quota (3) is exhausted.
  assert.equal((await fetch(req('/api/audit?url=https://third.example.com/', { ip: '198.51.100.5' }), env)).status, 429);
});

test('worker blocks cross-site subresource embeds while permitting navigation and CLI callers', async () => {
  const fetch = createWorkerHandler({ transportFactory: okTransport });
  const env = makeEnv({ clientLimit: 10, targetLimit: 10, globalLimit: 10 });

  // Drive-by <img src> / no-cors fetch from third-party site -> 403.
  const imgAbuse = await fetch(req('/api/audit?url=https://example.com', {
    headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' },
  }), env);
  assert.equal(imgAbuse.status, 403);

  // Cross-origin XHR/fetch with Origin header -> 403.
  const originAbuse = await fetch(req('/api/audit?url=https://example.com', {
    headers: { origin: 'https://evil.example.net' },
  }), env);
  assert.equal(originAbuse.status, 403);

  // Direct link navigation -> allowed.
  const nav = await fetch(req('/api/audit?url=https://example.com', {
    headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
  }), env);
  assert.equal(nav.status, 200);

  // CLI / curl (no sec-fetch headers) -> allowed.
  assert.equal((await fetch(req('/api/audit?url=https://example.com'), env)).status, 200);
});

test('memory rate limiter expires windows and caps tracked keys', () => {
  let t = 1_000;
  const lim = createMemoryRateLimiter({ limit: 2, windowMs: 10_000, maxKeys: 3, now: () => t });
  assert.equal(lim.limit({ key: 'a' }).success, true);
  assert.equal(lim.limit({ key: 'a' }).success, true);
  const blocked = lim.limit({ key: 'a' });
  assert.equal(blocked.success, false);
  assert.equal(blocked.retryAfter, 10);

  // Window expires -> allowed again.
  t += 10_000;
  assert.equal(lim.limit({ key: 'a' }).success, true);

  // Bounded maxKeys prevents memory exhaustion under random keys.
  for (let i = 0; i < 20; i++) lim.limit({ key: `k${i}` });
  assert.ok(lim.size() <= 3);
});
