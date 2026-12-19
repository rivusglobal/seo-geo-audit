import { audit, normalizeAuditInput } from './audit.js';
import { checkUrl } from './net.js';

export const SECURITY = {
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
  'referrer-policy': 'no-referrer',
};

export const NO_STORE = { ...SECURITY, 'cache-control': 'no-store' };

export function validateAuditUrl(rawUrl, { blockedHosts } = {}) {
  if (!rawUrl || rawUrl.length > 2000) throw new Error('Pass ?url= (up to 2000 characters)');
  return checkUrl(normalizeAuditInput(rawUrl), { blockedHosts });
}

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>SEO + GEO page audit</title>
<meta name="description" content="Audit one page for search engines and AI answer engines, with a ranked list of concrete fixes.">
<style>
:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem}
input[type=url],input[type=text]{width:100%;box-sizing:border-box;padding:.6rem;font:inherit}button{padding:.6rem 1.2rem;font:inherit}
li{margin-bottom:1rem}pre{white-space:pre-wrap;overflow-wrap:anywhere;border-left:3px solid #888;padding-left:.8rem;margin:.3rem 0}p{overflow-wrap:anywhere}
footer{margin-top:3rem;padding-top:1rem;border-top:1px solid #8884;font-size:.9rem}
</style></head><body>
<h1>SEO + GEO page audit</h1>
<p>Give it one URL. Get a score for search engines and AI answer engines, and what to fix first.</p>
<form id="f"><label for="u">Page URL</label><input id="u" type="text" inputmode="url" required placeholder="https://example.com/page">
<p><label><input id="t" type="checkbox"> Force the trading-research checks</label></p><button>Audit</button></form>
<div id="out" aria-live="polite"></div>
<footer><p>Open-source CLI, Cloudflare Worker, and agent skill: <a href="https://github.com/rivusglobal/seo-geo-audit" rel="noopener noreferrer">github.com/rivusglobal/seo-geo-audit</a> · Built by <a href="https://rivus.global" rel="noopener noreferrer">Rivus</a>.</p></footer>
<script>
const $ = (id) => document.getElementById(id);
const add = (parent, tag, text) => { const e = parent.appendChild(document.createElement(tag)); if (text !== undefined) e.textContent = text; return e; };
$('f').onsubmit = async (ev) => {
  ev.preventDefault();
  const out = $('out'); out.textContent = 'Auditing…';
  try {
    const q = new URLSearchParams({ url: $('u').value }); if ($('t').checked) q.set('trading', '1');
    const res = await fetch('/api/audit?' + q); const r = await res.json();
    if (!res.ok) throw new Error(r.error);
    out.textContent = '';
    add(out, 'h2', 'Score ' + r.score + '/100');
    add(out, 'p', r.url);
    add(out, 'p', 'SEO ' + r.scores.seo + ' · GEO ' + r.scores.geo + (r.scores.trading === null ? '' : ' · Trading research ' + r.scores.trading) + (r.gated ? ' · capped: page cannot be fetched or indexed' : ''));
    const ol = add(out, 'ol');
    for (const f of r.findings) {
      const li = add(ol, 'li');
      add(li, 'strong', '[' + f.impact + '] ' + f.area.toUpperCase() + ': ' + f.title);
      add(li, 'div', f.detail);
      add(li, 'pre', f.fix);
    }
    add(out, 'p', 'Passed: ' + r.passed.map((c) => c.title).join('; '));
    for (const c of r.info) add(out, 'p', c.title + ': ' + c.detail);
  } catch (e) { out.textContent = 'Audit failed: ' + e.message; }
};
</script></body></html>`;

export async function handle(request, transport) {
  const reqUrl = new URL(request.url);
  const { pathname, searchParams } = reqUrl;
  const json = (body, status = 200) => Response.json(body, { status, headers: NO_STORE });
  if (request.method !== 'GET') return json({ error: 'GET only' }, 405);
  if (pathname === '/') return new Response(PAGE, { headers: { ...SECURITY, 'content-type': 'text/html; charset=utf-8' } });
  if (pathname !== '/api/audit') return json({ error: 'Not found' }, 404);
  const blockedHosts = [reqUrl.hostname];
  const url = searchParams.get('url');
  try {
    validateAuditUrl(url, { blockedHosts });
    return json(await audit(url, { transport, trading: searchParams.get('trading') === '1' || undefined, blockedHosts }));
  } catch (e) {
    return json({ error: e.message }, 400);
  }
}
