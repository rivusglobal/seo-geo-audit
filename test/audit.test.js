import test from 'node:test';
import assert from 'node:assert/strict';
import { audit } from '../src/audit.js';
import { parseHtml } from '../src/html.js';
import { parseRobots, isAllowed } from '../src/robots.js';
import { handle } from '../src/web.js';

const site = (files) => async (url, { headers }) => {
  const file = files[url.pathname];
  const [status, body] = typeof file === 'function' ? file(headers['user-agent']) : file === undefined ? [404, ''] : [200, file];
  return { status, body, headers: new Headers({ 'content-type': 'text/html' }) };
};

const lead = 'This strategy returned less than buy and hold but had a much smaller worst drawdown over the tested period.';
const research = `<html lang="en"><head><title>Moving average backtest on an index fund</title></head><body><h1>Backtest</h1><p>${lead}</p>
<p>Sharpe 0.5. Tested 2010-01-01 to 2020-12-31 with 2 bps fee. Simulated results, not investment advice.</p>
<table><tr><th>Total return</th><th>Max drawdown</th></tr><tr><td>+12.5%</td><td>8.1%</td></tr></table></body></html>`;

test('robots.txt: specific group wins, longest rule wins, wildcards', () => {
  const r = parseRobots('User-agent: *\nDisallow: /\n\nUser-agent: GPTBot\nDisallow: /private\nAllow: /private/ok$\nDisallow: /*.pdf');
  assert.equal(isAllowed(r, 'OAI-SearchBot', '/a'), false);
  assert.equal(isAllowed(r, 'gptbot', '/a'), true);
  assert.equal(isAllowed(r, 'GPTBot', '/private/x'), false);
  assert.equal(isAllowed(r, 'GPTBot', '/private/ok'), true);
  assert.equal(isAllowed(r, 'GPTBot', '/docs/a.pdf'), false);
});

test('HTML reader: comments, scripts and quoted ">" do not leak', () => {
  const d = parseHtml('<title>T &amp; U</title><!-- <h1>no</h1> --><script>"<h1>no</h1>"</script><h1 data-x="a>b">Yes</h1>');
  assert.equal(d.title, 'T & U');
  assert.deepEqual(d.headings.map((h) => h.text), ['Yes']);
  const t = Date.now();
  parseHtml('<a '.repeat(200000));
  assert.ok(Date.now() - t < 2000);
  const many = Date.now();
  const big = parseHtml('<p>a</p><tr>b</tr>'.repeat(110_000));
  assert.equal(big.paragraphs.length, 110_000);
  assert.ok(Date.now() - many < 4000);
});

test('research page gets the trading section; gaps are reported with fixes', async () => {
  const r = await audit('https://example.com/research/x/', { transport: site({ '/research/x/': research }) });
  const ids = r.findings.map((f) => f.id);
  for (const id of ['slippage', 'out-of-sample', 'description', 'canonical', 'author', 'date']) assert.ok(ids.includes(id), id);
  for (const id of ['simulated', 'fees', 'date-range', 'drawdown']) assert.ok(!ids.includes(id), id);
  assert.ok(r.findings.every((f) => f.fix));
  assert.ok(r.score >= 0 && r.score <= 100);
});

test('plain page: no trading section unless asked', async () => {
  const transport = site({ '/': '<title>Bakery</title><h1>Bread</h1>' });
  assert.equal((await audit('example.com', { transport })).scores.trading, null);
  assert.notEqual((await audit('example.com', { transport, trading: true })).scores.trading, null);
});

test('marketing copy with trading words is not treated as research', async () => {
  const transport = site({ '/': '<h1>Backtest tool</h1><p>See Sharpe and max drawdown for every backtest.</p>' });
  assert.equal((await audit('example.com', { transport })).scores.trading, null);
});

test('a docs page that mentions backtesting and pass marks is not research', async () => {
  const docs = `<h1>run_backtest</h1><p>Runs a backtest and returns Sharpe, max drawdown, total return and win rate.</p>
<p>Promotion needs Sharpe >= 1.0 and max drawdown <= 15%.</p>
<table><tr><th>Field</th><th>Meaning</th></tr><tr><td>sharpe</td><td>Sharpe ratio</td></tr><tr><td>max_drawdown</td><td>Worst fall</td></tr></table>`;
  const r = await audit('https://example.com/docs/run-backtest/', { transport: site({ '/docs/run-backtest/': docs }) });
  assert.equal(r.scores.trading, null);
});

test('results stated in prose count, with years between metric and value', async () => {
  const transport = site({ '/': '<p>Total return, 2010-2026 +164.58%. Max drawdown, 2010-2026 21.84%.</p>' });
  assert.notEqual((await audit('example.com', { transport })).scores.trading, null);
});

test('blocked bots, refused user agents and noindex', async () => {
  const r = await audit('https://example.com/', { transport: site({
    '/': (ua) => (ua.includes('ClaudeBot') ? [403, ''] : [200, '<meta name="robots" content="noindex"><h1>x</h1>']),
    '/robots.txt': 'User-agent: OAI-SearchBot\nDisallow: /',
  }) });
  assert.equal(r.gated, true);
  assert.ok(r.score <= 30);
  assert.match(r.findings.find((f) => f.id === 'ai-search-bots').detail, /OAI-SearchBot/);
  assert.match(r.findings.find((f) => f.id === 'ai-user-agents').detail, /ClaudeBot \(403\)/);
});

test('API: serves the page, returns JSON, refuses internal targets and self-audits', async () => {
  const transport = site({ '/': '<h1>x</h1>' });
  const call = (path) => handle(new Request(`http://app.test${path}`), transport);
  const page = await (await call('/')).text();
  assert.match(page, /SEO \+ GEO/);
  assert.match(page, /href="https:\/\/github\.com\/rivusglobal\/seo-geo-audit"/);
  const ok = await call('/api/audit?url=https://example.com');
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  assert.equal((await ok.json()).url, 'https://example.com/');
  const bad = await call('/api/audit?url=http://127.0.0.1/');
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /Blocked/);
  const self = await call('/api/audit?url=https://app.test/');
  assert.equal(self.status, 400);
  assert.match((await self.json()).error, /Blocked/);

  // Redirect back to the audit host itself must also be refused.
  const redirSelf = await handle(
    new Request('https://audit.example.org/api/audit?url=https://example.com/'),
    async () => ({ status: 302, headers: new Headers({ location: 'https://audit.example.org/api/audit?url=https://example.com' }), body: '' }),
  );
  assert.equal(redirSelf.status, 400);
  assert.match((await redirSelf.json()).error, /Blocked/);
});

test('UA probes request zero body bytes and are skipped on non-200 pages', async () => {
  const seen = [];
  const transport = async (url, { headers, maxBytes }) => {
    seen.push({ path: url.pathname, ua: headers['user-agent'], maxBytes });
    if (url.pathname === '/ok') return { status: 200, body: '<h1>Ok</h1>', headers: new Headers({ 'content-type': 'text/html' }) };
    return { status: 404, body: '<h1>Missing</h1>', headers: new Headers({ 'content-type': 'text/html' }) };
  };
  await audit('https://example.com/ok', { transport });
  const probes = seen.filter((r) => r.path === '/ok' && r.ua !== 'seo-geo-audit/0.1');
  assert.equal(probes.length, 5);
  assert.ok(probes.every((r) => r.maxBytes === 0));

  seen.length = 0;
  await audit('https://example.com/missing', { transport });
  const skipped = seen.filter((r) => r.path === '/missing' && r.ua !== 'seo-geo-audit/0.1');
  assert.equal(skipped.length, 0);
});

test('HTML attributes use null-prototype objects', () => {
  const d = parseHtml('<a toString="val" constructor="c" href="/ok">link</a>');
  assert.equal(Object.getPrototypeOf(d.tags[0].attrs), null);
  assert.equal(d.tags[0].attrs.tostring, 'val');
  assert.equal(d.tags[0].attrs.href, '/ok');
});
