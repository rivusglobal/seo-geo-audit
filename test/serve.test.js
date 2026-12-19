import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createLocalServer } from '../serve.js';

function rawRequest({ port, method = 'GET', path = '/', headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ port, host: '127.0.0.1', method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('local server survives requests it cannot turn into a Request', async (t) => {
  const port = 8000 + (process.pid % 1000);
  const server = spawn(process.execPath, ['serve.js'], { env: { ...process.env, PORT: String(port) } });
  t.after(() => server.kill());
  await once(server.stdout, 'data');
  assert.equal((await rawRequest({ port, method: 'TRACE', path: '/' })).status, 405);
  assert.equal((await rawRequest({ port, method: 'GET', path: '//[' })).status, 400);
  assert.equal((await rawRequest({ port, method: 'GET', path: '/' })).status, 200);
});

test('local server refuses to start when AUDIT_ALLOW_FAKE_IP=1', async () => {
  const child = spawn(process.execPath, ['serve.js'], { env: { ...process.env, PORT: '0', AUDIT_ALLOW_FAKE_IP: '1' } });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  const [code] = await once(child, 'exit');
  assert.notEqual(code, 0);
  assert.match(stderr, /AUDIT_ALLOW_FAKE_IP/);
});

test('local server enforces Host, Origin, Sec-Fetch-Site, path, concurrency, and rate limits', async (t) => {
  let release;
  let holdNext = false;
  const transport = async (url) => {
    if (holdNext && url.pathname === '/slow') {
      await new Promise((r) => { release = r; });
    }
    return { status: 200, body: '<h1>ok</h1>', headers: new Headers({ 'content-type': 'text/html' }) };
  };
  const server = createLocalServer({ port: 0, transport, maxConcurrent: 1, clientLimit: 5, targetLimit: 2, globalLimit: 10 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const { port } = server.address();

  // DNS rebinding Host header rejected.
  const badHost = await rawRequest({ port, path: '/', headers: { host: 'evil.example.com' } });
  assert.equal(badHost.status, 403);
  assert.match(JSON.parse(badHost.body).error, /host/i);

  // Cross-site Origin / Sec-Fetch-Site rejected.
  const badOrigin = await rawRequest({ port, path: '/api/audit?url=https://example.com', headers: { origin: 'https://evil.example.com' } });
  assert.equal(badOrigin.status, 403);
  const nullOrigin = await rawRequest({ port, path: '/api/audit?url=https://example.com', headers: { origin: 'null' } });
  assert.equal(nullOrigin.status, 403);
  const crossSite = await rawRequest({ port, path: '/api/audit?url=https://example.com', headers: { 'sec-fetch-site': 'cross-site' } });
  assert.equal(crossSite.status, 403);

  // Protocol-relative path rejected.
  const protoRel = await rawRequest({ port, path: '//evil.example.com/api/audit?url=https://example.com' });
  assert.equal(protoRel.status, 400);

  // Concurrency cap: 1 slow audit in flight -> 2nd gets JSON 429 + retry-after.
  holdNext = true;
  const firstPending = rawRequest({ port, path: '/api/audit?url=https://a.example.com/slow' });
  await new Promise((r) => setTimeout(r, 20));
  const second = await rawRequest({ port, path: '/api/audit?url=https://b.example.com/' });
  assert.equal(second.status, 429);
  assert.equal(second.headers['retry-after'], '30');
  assert.equal(second.headers['cache-control'], 'no-store');
  assert.match(JSON.parse(second.body).error, /concurrent/i);
  holdNext = false;
  release();
  assert.equal((await firstPending).status, 200);

  // Per-target limit (2/min): 1st already used on a.example.com, 2nd succeeds, 3rd returns 429 JSON.
  assert.equal((await rawRequest({ port, path: '/api/audit?url=https://a.example.com/' })).status, 200);
  const targetLimited = await rawRequest({ port, path: '/api/audit?url=https://a.example.com/' });
  assert.equal(targetLimited.status, 429);
  assert.match(JSON.parse(targetLimited.body).error, /target rate limit/i);

  // Another target still succeeds because per-client limit (5) is not exhausted.
  assert.equal((await rawRequest({ port, path: '/api/audit?url=https://c.example.com/' })).status, 200);
});
