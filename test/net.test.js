import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { isPublicIp, checkUrl, safeFetch, readCapped, workerTransport, MAX_BYTES } from '../src/net.js';
import { guardedLookup, createGuardedLookup, nodeTransport, readNodeResponse } from '../src/node-transport.js';

test('private and reserved addresses are not public', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '198.18.0.1', '198.19.255.254',
    '224.0.0.1', '255.255.255.255', '012.0.0.1', '256.1.1.1', '', null,
    '::1', '::', 'fe80::1', 'fe80::1%eth0', 'fc00::1', 'fd12::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:8.8.8.8',
    '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1', '2001::1', '2001:2::1', '3fff::1', '3fff:fff:ffff::1',
    '2606::1]/@evil', '2606::1]:80/x']) {
    assert.equal(isPublicIp(ip), false, String(ip));
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '93.184.216.34', '2606:4700:4700::1111', '2001:4860:4860::8888', '3fff:1000::1']) {
    assert.equal(isPublicIp(ip), true, ip);
  }
});

test('internal URLs are refused, including disguised forms', () => {
  for (const u of ['http://localhost/', 'http://sub.localhost/', 'http://127.1/', 'http://127.1./', 'http://0177.0.0.1./', 'http://2130706433/', 'http://0x7f000001/',
    'http://[::1]/', 'http://[::ffff:169.254.169.254]/', 'http://[3fff::1]/', 'http://169.254.169.254/latest/meta-data/',
    'http://metadata.goog/', 'http://metadata.google.internal/', 'http://printer.local/', 'http://printer.local../', 'http://db.internal./',
    'http://router.home.arpa/', 'http://box.lan/', 'http://svc.localdomain/', 'http://intranet/', 'http://.example.com/', 'http://a..example.com/',
    'file:///etc/passwd', 'ftp://example.com/', 'http://user:pw@example.com/', 'http://example.com:6379/', 'http://example.com:443/', 'https://example.com:80/']) {
    assert.throws(() => checkUrl(u), undefined, u);
  }
  assert.throws(() => checkUrl('https://audit.example.com/', { blockedHosts: ['audit.example.com'] }), /Blocked/);
  assert.equal(checkUrl('https://example.com/a').href, 'https://example.com/a');
});

test('redirects to private addresses, bad schemes, credentials, ports, or own host are refused before request', async () => {
  for (const loc of ['http://169.254.169.254/', 'https://example.com:8443/', 'https://u:p@example.com/', 'file:///etc/passwd', 'https://audit.example.com/api/audit']) {
    const asked = [];
    const transport = async (url) => {
      asked.push(url.href);
      return { status: 302, headers: new Headers({ location: loc }), body: '' };
    };
    await assert.rejects(safeFetch('https://example.com/', transport, { blockedHosts: ['audit.example.com'] }), undefined, loc);
    assert.deepEqual(asked, ['https://example.com/'], loc);
  }
});

test('redirect loops stop', async () => {
  const transport = async () => ({ status: 301, headers: new Headers({ location: '/again' }), body: '' });
  await assert.rejects(safeFetch('https://example.com/', transport), /Too many redirects/);
});

test('names and direct IP literals resolving to private addresses are refused (node and worker)', async () => {
  const err = await new Promise((done) => guardedLookup('localhost', { all: true }, done));
  assert.match(err.message, /Blocked/);
  await assert.rejects(nodeTransport(new URL('http://localhost/'), { headers: {} }), /Blocked/);
  await assert.rejects(nodeTransport(new URL('http://127.0.0.1/'), { headers: {} }), /Blocked/);
  await assert.rejects(workerTransport()(new URL('http://127.0.0.1/'), { headers: {} }), /Blocked/);
  const transport = workerTransport(async () => ['93.184.216.34', '10.0.0.1']);
  await assert.rejects(safeFetch('https://rebind.example.com/', transport), /Blocked/);
});

test('guardedLookup stops DNS rebinding and dual-stack private leaks (even with fake-IP mode)', async () => {
  // Dual-stack fake-IPv4 + IPv6 loopback must STILL be blocked even when allowFakeIp=true.
  const dualLookup = createGuardedLookup({
    allowFakeIp: true,
    resolve: (_h, _o, cb) => cb(null, [{ address: '198.18.0.1', family: 4 }, { address: '::1', family: 6 }]),
  });
  const dualErr = await new Promise((done) => dualLookup('dual.example.com', { all: true }, done));
  assert.match(dualErr.message, /Blocked/);

  // Server mode (allowFakeIp: false) rejects 198.18.x without recommending AUDIT_ALLOW_FAKE_IP.
  const noFakeLookup = createGuardedLookup({
    allowFakeIp: false,
    resolve: (_h, _o, cb) => cb(null, [{ address: '198.18.0.1', family: 4 }]),
  });
  const noFakeErr = await new Promise((done) => noFakeLookup('proxy.example.com', { all: true }, done));
  assert.match(noFakeErr.message, /Blocked/);
  assert.doesNotMatch(noFakeErr.message, /AUDIT_ALLOW_FAKE_IP/);

  // DNS rebinding across sequential lookups: first lookup public (ok), second lookup loopback (blocked).
  let calls = 0;
  const rebindLookup = createGuardedLookup({
    allowFakeIp: false,
    resolve: (_h, _o, cb) => cb(null, [calls++ === 0 ? { address: '93.184.216.34', family: 4 } : { address: '127.0.0.1', family: 4 }]),
  });
  const first = await new Promise((resolve, reject) => rebindLookup('rebind.example.com', { all: true }, (e, a) => (e ? reject(e) : resolve(a))));
  assert.equal(first[0].address, '93.184.216.34');
  const secondErr = await new Promise((done) => rebindLookup('rebind.example.com', { all: true }, done));
  assert.match(secondErr.message, /Blocked/);
});

test('workerTransport evicts failed DNS lookups instead of caching failures', async () => {
  let n = 0;
  const transport = workerTransport(async () => {
    n++;
    if (n === 1) throw new Error('temporary dns failure');
    return ['127.0.0.1'];
  });
  await assert.rejects(transport(new URL('https://flaky.example.com/'), { headers: {} }), /temporary dns failure/);
  await assert.rejects(transport(new URL('https://flaky.example.com/'), { headers: {} }), /Blocked/);
  assert.equal(n, 2);
});

test('bodies are capped and maxBytes=0 cancels streams without reading', async () => {
  async function* endless() { for (;;) yield new Uint8Array(65536).fill(97); }
  const { body, truncated } = await readCapped(endless());
  assert.equal(body.length, MAX_BYTES);
  assert.equal(truncated, true);

  let pulled = false, cancelled = false;
  const fakeStream = {
    async cancel() { cancelled = true; },
    async *[Symbol.asyncIterator]() { pulled = true; yield new Uint8Array(10); },
  };
  const zero = await readCapped(fakeStream, 0);
  assert.deepEqual(zero, { body: '', truncated: false });
  assert.equal(pulled, false);
  assert.equal(cancelled, true);
});

test('readNodeResponse defeats gzip bombs, wire floods, huge 302 bodies, and slow-loris aborts', async (t) => {
  const bomb = zlib.gzipSync(Buffer.alloc(30 * 1024 * 1024, 65));
  const srv = http.createServer((req, res) => {
    if (req.url === '/bomb') {
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'text/html' });
      res.end(bomb);
    } else if (req.url === '/wire-flood') {
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'text/html' });
      // Valid gzip header with FCOMMENT flag followed by >2.1 MB of comment bytes (0 uncompressed output).
      const header = Buffer.from([0x1f, 0x8b, 0x08, 0x10, 0, 0, 0, 0, 0, 0xff]);
      res.write(header);
      const chunk = Buffer.alloc(65536, 65);
      for (let i = 0; i < 40; i++) {
        if (!res.write(chunk)) break;
      }
      res.on('drain', () => {
        for (let i = 0; i < 40 && !res.destroyed; i++) res.write(chunk);
      });
    } else if (req.url === '/redirect-huge') {
      res.writeHead(302, { location: 'https://example.com/next' });
      res.write(Buffer.alloc(5 * 1024 * 1024, 66));
      res.end();
    } else if (req.url === '/slow') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.write('<html>partial');
      // Never ends.
    } else if (req.url === '/probe') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('x'.repeat(100_000));
    }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const { port } = srv.address();

  const fetchLocal = (path, opts = {}) => new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${port}${path}`, { agent: false, signal: opts.signal }, async (res) => {
      try { resolve(await readNodeResponse(res, opts)); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });

  // 1. 30 MB gzip bomb capped cleanly at MAX_BYTES.
  const bombRes = await fetchLocal('/bomb');
  assert.equal(bombRes.body.length, MAX_BYTES);
  assert.equal(bombRes.truncated, true);

  // 2. Wire-flood gzip comment stream rejected at compressed cap.
  await assert.rejects(fetchLocal('/wire-flood', { maxBytes: 100_000 }), /compressed size limit/i);

  // 3. Redirect body skipped completely.
  const redirRes = await fetchLocal('/redirect-huge');
  assert.equal(redirRes.status, 302);
  assert.equal(redirRes.body, '');
  assert.equal(redirRes.headers.get('Location'), 'https://example.com/next');

  // 4. Slow-loris hanging body aborted cleanly.
  await assert.rejects(fetchLocal('/slow', { signal: AbortSignal.timeout(40) }), /abort|timeout/i);

  // 5. Status-only probe (maxBytes: 0) skips body.
  const probeRes = await fetchLocal('/probe', { maxBytes: 0 });
  assert.equal(probeRes.status, 200);
  assert.equal(probeRes.body, '');
});

test('the caller deadline aborts a hanging request', async () => {
  const transport = (url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  const hold = setTimeout(() => {}, 1000);
  await assert.rejects(safeFetch('https://example.com/', transport, { signal: AbortSignal.timeout(20) }), /timeout/i);
  clearTimeout(hold);
});
