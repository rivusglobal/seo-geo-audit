import test from 'node:test';
import assert from 'node:assert/strict';
import { isPublicIp, checkUrl, safeFetch, readCapped, workerTransport, MAX_BYTES } from '../src/net.js';
import { guardedLookup, nodeTransport } from '../src/node-transport.js';

test('private and reserved addresses are not public', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '224.0.0.1', '255.255.255.255',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd12::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1', '2001::1']) {
    assert.equal(isPublicIp(ip), false, ip);
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '93.184.216.34', '2606:4700:4700::1111', '2001:4860:4860::8888']) assert.equal(isPublicIp(ip), true, ip);
});

test('internal URLs are refused, including disguised forms', () => {
  for (const u of ['http://localhost/', 'http://127.1/', 'http://2130706433/', 'http://0x7f000001/', 'http://[::1]/', 'http://[::ffff:169.254.169.254]/',
    'http://169.254.169.254/latest/meta-data/', 'http://printer.local/', 'http://db.internal./', 'http://intranet/', 'file:///etc/passwd', 'ftp://example.com/',
    'http://user:pw@example.com/', 'http://example.com:6379/']) {
    assert.throws(() => checkUrl(u), undefined, u);
  }
  assert.equal(checkUrl('https://example.com/a').href, 'https://example.com/a');
});

test('a redirect to a private address is refused before it is requested', async () => {
  const asked = [];
  const transport = async (url) => {
    asked.push(url.href);
    return { status: 302, headers: new Headers({ location: 'http://169.254.169.254/' }), body: '' };
  };
  await assert.rejects(safeFetch('https://example.com/', transport), /Blocked/);
  assert.deepEqual(asked, ['https://example.com/']);
});

test('redirect loops stop', async () => {
  const transport = async () => ({ status: 301, headers: new Headers({ location: '/again' }), body: '' });
  await assert.rejects(safeFetch('https://example.com/', transport), /Too many redirects/);
});

test('names resolving to private addresses are refused (node and worker)', async () => {
  const err = await new Promise((done) => guardedLookup('localhost', { all: true }, done));
  assert.match(err.message, /Blocked/);
  await assert.rejects(nodeTransport(new URL('http://localhost/'), { headers: {} }), /Blocked/);
  const transport = workerTransport(async () => ['93.184.216.34', '10.0.0.1']);
  await assert.rejects(safeFetch('https://rebind.example.com/', transport), /Blocked/);
});

test('bodies are capped', async () => {
  async function* endless() { for (;;) yield new Uint8Array(65536).fill(97); }
  const { body, truncated } = await readCapped(endless());
  assert.equal(body.length, MAX_BYTES);
  assert.equal(truncated, true);
});

test('the caller deadline aborts a hanging request', async () => {
  const transport = (url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  const hold = setTimeout(() => {}, 1000);
  await assert.rejects(safeFetch('https://example.com/', transport, { signal: AbortSignal.timeout(20) }), /timeout/i);
  clearTimeout(hold);
});
