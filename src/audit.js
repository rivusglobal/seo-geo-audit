import { safeFetch, UA } from './net.js';
import { parseHtml } from './html.js';
import { parseRobots, isAllowed } from './robots.js';
import { looksLikeResearch, tradingChecks } from './trading.js';

const SEARCH_BOTS = ['OAI-SearchBot', 'Claude-SearchBot', 'PerplexityBot', 'Bingbot'];
const USER_BOTS = ['ChatGPT-User', 'Claude-User', 'Perplexity-User'];
const TRAINING_BOTS = ['GPTBot', 'ClaudeBot', 'Google-Extended', 'CCBot'];
const PROBES = {
  'OAI-SearchBot': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.3; +https://openai.com/searchbot',
  'ChatGPT-User': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot',
  'ClaudeBot': 'Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)',
  'Claude-SearchBot': 'Mozilla/5.0 (compatible; Claude-SearchBot/1.0; +https://www.anthropic.com)',
  'PerplexityBot': 'Mozilla/5.0 (compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)',
};

const words = (s) => (s ? s.split(/\s+/).length : 0);
const check = (area, id, weight, status, title, detail, fix = '') => ({ area, id, weight, status, title, detail, fix: status === 'pass' ? '' : fix });

const ROBOTS_MAX_BYTES = 512_000;
const LLMS_MAX_BYTES = 64_000;
const MAX_JSONLD_NODES = 5_000;

export function normalizeAuditInput(input) {
  const trimmed = String(input ?? '').trim();
  return /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

function jsonLdNodes(blocks) {
  const nodes = [];
  let invalid = 0;
  const walk = (v, depth) => {
    if (depth > 20 || nodes.length >= MAX_JSONLD_NODES || !v || typeof v !== 'object') return;
    if (!Array.isArray(v)) nodes.push(v);
    for (const child of Object.values(v)) walk(child, depth + 1);
  };
  for (const block of blocks) {
    try { walk(JSON.parse(block), 0); } catch { invalid++; }
  }
  return { nodes, invalid };
}

export async function audit(input, { transport, trading, blockedHosts } = {}) {
  const raw = normalizeAuditInput(input);
  const signal = AbortSignal.timeout(30_000);
  const get = (url, opts = {}) => safeFetch(url, transport, { signal, blockedHosts, ...opts });
  const tryGet = (url, opts) => get(url, opts).catch((e) => ({ status: 0, body: '', error: e.message }));

  const page = await get(raw);
  const url = new URL(page.url);
  const type = page.headers.get('content-type') ?? '';
  if (page.status === 200 && type && !/html/i.test(type)) throw new Error(`Not an HTML page (${type})`);

  const probeCalls = page.status === 200
    ? Object.values(PROBES).map((userAgent) => tryGet(url.href, { userAgent, maxBytes: 0 }))
    : [];
  const [robotsRes, llms, ...probes] = await Promise.all([
    tryGet(`${url.origin}/robots.txt`, { maxBytes: ROBOTS_MAX_BYTES }),
    tryGet(`${url.origin}/llms.txt`, { maxBytes: LLMS_MAX_BYTES }),
    ...probeCalls,
  ]);
  const robots = parseRobots(robotsRes.status === 200 ? robotsRes.body : '');
  const path = url.pathname + url.search;
  const sitemapUrl = robots.sitemaps[0] ?? `${url.origin}/sitemap.xml`;
  const sitemap = await tryGet(sitemapUrl);

  const doc = parseHtml(page.body);
  const tags = (name) => doc.tags.filter((t) => t.name === name).map((t) => t.attrs);
  const meta = (key) => tags('meta').find((a) => (a.name ?? a.property)?.toLowerCase() === key)?.content?.trim() ?? '';
  const { nodes, invalid } = jsonLdNodes(doc.jsonLd);
  const types = [...new Set(nodes.flatMap((n) => n['@type'] ?? []).map(String))];
  const out = [];
  const seo = (...a) => out.push(check('seo', ...a));
  const geo = (...a) => out.push(check('geo', ...a));

  // --- SEO ---
  seo('status', 5, page.status === 200 ? 'pass' : 'fail', 'Page returns 200', `HTTP ${page.status} after ${page.redirects} redirect(s).`, 'Serve the page with status 200.');
  seo('https', 3, url.protocol === 'https:' ? 'pass' : 'fail', 'HTTPS', url.protocol, 'Serve the page over HTTPS and redirect HTTP to it.');
  const robotsMeta = [meta('robots'), meta('googlebot'), page.headers.get('x-robots-tag') ?? ''].join(' ');
  const noindex = /\b(noindex|none)\b/i.test(robotsMeta);
  seo('indexable', 5, noindex ? 'fail' : 'pass', 'Indexable', noindex ? 'noindex is set.' : 'No noindex directive.', 'Remove noindex from the robots meta tag or X-Robots-Tag header.');
  const googleOk = isAllowed(robots, 'Googlebot', path);
  seo('googlebot', 5, googleOk ? 'pass' : 'fail', 'robots.txt lets Googlebot in', googleOk ? 'Allowed.' : 'Disallowed for this path.', `In robots.txt add under "User-agent: Googlebot": Allow: ${url.pathname}`);
  seo('robots-txt', 1, robotsRes.status === 200 ? 'pass' : robotsRes.status >= 400 && robotsRes.status < 500 ? 'warn' : 'fail', 'robots.txt', robotsRes.error ?? `HTTP ${robotsRes.status}`,
    `Publish ${url.origin}/robots.txt, e.g.\nUser-agent: *\nAllow: /\nSitemap: ${url.origin}/sitemap.xml`);

  const isMap = sitemap.status === 200 && /<(urlset|sitemapindex)\b/i.test(sitemap.body);
  const isIndex = isMap && /<sitemapindex\b/i.test(sitemap.body);
  const listed = isMap && sitemap.body.split('<').some((s) => s.trim() === `loc>${url.href.replace(/&/g, '&amp;')}`);
  seo('sitemap', 3, !isMap ? 'fail' : listed || isIndex ? 'pass' : 'warn', 'XML sitemap',
    !isMap ? `No XML sitemap at ${sitemapUrl}.` : listed ? 'Page is listed.' : isIndex ? 'Sitemap index found (child sitemaps not opened).' : `Page not found in ${sitemapUrl}${sitemap.truncated ? ' (only the first 2 MB read)' : ''}.`,
    `${isMap ? 'Add this URL to' : 'Publish'} the sitemap and name it in robots.txt:\n<url><loc>${url.href}</loc></url>`);

  const t = doc.title;
  seo('title', 5, !t ? 'fail' : t.length < 15 || t.length > 65 ? 'warn' : 'pass', 'Title', t ? `${t.length} chars: ${t}` : 'Missing.', 'Write a unique <title> of 15-65 characters that names the question the page answers.');
  const d = meta('description');
  seo('description', 3, !d ? 'fail' : d.length < 50 || d.length > 170 ? 'warn' : 'pass', 'Meta description', d ? `${d.length} chars.` : 'Missing.', '<meta name="description" content="50-170 characters that state the answer or finding">');
  const canon = tags('link').find((a) => a.rel?.toLowerCase() === 'canonical')?.href;
  let canonUrl = '';
  try { canonUrl = canon ? new URL(canon, url).href : ''; } catch { /* reported as missing */ }
  seo('canonical', 3, !canonUrl ? 'fail' : canonUrl === url.href ? 'pass' : 'warn', 'Canonical URL', canonUrl ? `Points to ${canonUrl}` : 'Missing or invalid.', `<link rel="canonical" href="${url.origin}${url.pathname}">`);
  const h1 = doc.headings.filter((h) => h.level === 1);
  seo('h1', 3, h1.length === 1 ? 'pass' : h1.length ? 'warn' : 'fail', 'One H1', `${h1.length} H1 element(s).`, 'Use exactly one <h1> that states the page topic.');
  const skip = doc.headings.find((h, i) => i && h.level > doc.headings[i - 1].level + 1);
  seo('heading-order', 1, skip ? 'warn' : 'pass', 'Heading order', skip ? `H${skip.level} "${skip.text.slice(0, 60)}" skips a level.` : 'No skipped levels.', 'Do not jump heading levels (H2 then H3, not H4).');
  seo('jsonld', 3, invalid ? 'fail' : types.length ? 'pass' : 'fail', 'Structured data (JSON-LD)', invalid ? `${invalid} block(s) are not valid JSON.` : types.length ? `Types: ${types.join(', ')}` : 'None found.',
    `Add valid JSON-LD, e.g.\n<script type="application/ld+json">{"@context":"https://schema.org","@type":"WebPage","name":${JSON.stringify(t).replace(/</g, '\\u003c')},"url":"${url.href}"}</script>`);
  const internal = new Set();
  const external = new Set();
  for (const a of tags('a')) {
    try {
      const link = new URL(a.href, url);
      if (!/^https?:$/.test(link.protocol)) continue;
      link.hash = '';
      if (link.hostname === url.hostname) { if (link.href !== url.href) internal.add(link.href); }
      else external.add(link.href);
    } catch { /* unparsable href */ }
  }
  seo('internal-links', 2, internal.size >= 3 ? 'pass' : internal.size ? 'warn' : 'fail', 'Internal links', `${internal.size} unique internal link(s) in the HTML.`, 'Link to at least 3 related pages on this site with descriptive anchor text.');
  seo('viewport', 1, meta('viewport') ? 'pass' : 'fail', 'Mobile viewport', meta('viewport') || 'Missing.', '<meta name="viewport" content="width=device-width, initial-scale=1">');
  seo('lang', 1, tags('html')[0]?.lang ? 'pass' : 'warn', 'Language declared', tags('html')[0]?.lang ?? 'Missing.', '<html lang="en">');
  const noAlt = tags('img').filter((a) => a.alt === undefined).length;
  seo('img-alt', 1, noAlt ? 'warn' : 'pass', 'Image alt text', `${noAlt} image(s) without alt.`, 'Give each image an alt attribute (empty for decoration).');

  // --- GEO ---
  const blocked = (list) => list.filter((b) => !isAllowed(robots, b, path));
  const allowFix = (list) => `Add to robots.txt:\n${list.map((b) => `User-agent: ${b}\nAllow: /`).join('\n\n')}`;
  const s = blocked(SEARCH_BOTS), u = blocked(USER_BOTS), tr = blocked(TRAINING_BOTS);
  geo('ai-search-bots', 5, s.length ? 'fail' : 'pass', 'robots.txt lets AI search crawlers in', s.length ? `Blocked: ${s.join(', ')}` : `Allowed: ${SEARCH_BOTS.join(', ')}`, allowFix(s));
  geo('ai-user-bots', 3, u.length ? 'fail' : 'pass', 'robots.txt lets AI user-requested fetches in', u.length ? `Blocked: ${u.join(', ')}` : `Allowed: ${USER_BOTS.join(', ')}`, allowFix(u));
  geo('ai-training-bots', 0, 'info', 'AI training crawlers (your choice, not scored)', tr.length ? `Blocked: ${tr.join(', ')}` : `Allowed: ${TRAINING_BOTS.join(', ')}`);
  const names = Object.keys(PROBES);
  const refused = page.status === 200 ? names.map((n, i) => [n, probes[i].status]).filter(([, st]) => st !== 200) : [];
  geo('ai-user-agents', 4, refused.length ? 'fail' : 'pass', 'Server answers AI user agents', refused.length ? `Refused: ${refused.map(([n, st]) => `${n} (${st || 'no response'})`).join(', ')}` : `200 for ${names.join(', ')}.`,
    'Check CDN/WAF bot rules (e.g. Cloudflare "Block AI bots"). This test spoofs the user agent from an ordinary IP, so confirm in the server logs that verified bots are refused too.');
  const n = words(doc.text);
  geo('server-text', 4, n >= 250 ? 'pass' : n >= 80 ? 'warn' : 'fail', 'Content readable without JavaScript', `${n} words in the raw HTML.`, 'Server-render or prerender the main content; most AI crawlers do not run JavaScript.');
  const after = h1[0] ? doc.paragraphs.filter((p) => p.start >= h1[0].start) : [];
  const lead = after.find((p) => words(p.text) >= 12);
  const gap = lead ? words(doc.rawText.slice(h1[0].start, lead.start).trim()) : 0;
  geo('answer-first', 3, !lead ? 'fail' : words(lead.text) <= 80 && gap <= 80 ? 'pass' : 'warn', 'Answer comes first', lead ? `First paragraph after the H1: ${words(lead.text)} words, ${gap} words below it.` : 'No paragraph of 12+ words after an H1.',
    'Directly under the H1, add a <p> of 20-60 words that answers the page\'s question with the key fact or number.');

  const article = types.some((x) => /Article|BlogPosting|Report|NewsArticle/.test(x)) || meta('og:type') === 'article' || /\/(blog|news|research|articles?|posts?)\/[^/]/.test(url.pathname);
  const hasDate = nodes.some((x) => x.datePublished || x.dateModified) || !!meta('article:published_time') || !!meta('article:modified_time') || tags('time').some((a) => a.datetime);
  const hasAuthor = nodes.some((x) => x.author) || !!meta('author') || doc.tags.some((x) => x.attrs.rel === 'author');
  if (article) {
    geo('date', 2, hasDate ? 'pass' : 'fail', 'Publish / update date', hasDate ? 'Machine-readable date found.' : 'No machine-readable date.', 'Show the date as <time datetime="YYYY-MM-DD"> and set datePublished / dateModified in JSON-LD.');
    geo('author', 2, hasAuthor ? 'pass' : 'fail', 'Author', hasAuthor ? 'Author declared.' : 'No author declared.', 'Name the author on the page and set "author" in the Article JSON-LD.');
    geo('sources', 2, external.size ? 'pass' : 'warn', 'Links to sources', `${external.size} outbound link(s).`, 'Link the primary sources for data and claims.');
  }
  const tables = tags('table').length, lists = tags('ul').length + tags('ol').length;
  geo('citable', 2, tables && (tags('th').length || tags('caption').length) ? 'pass' : tables || lists ? 'warn' : 'fail', 'Quotable structure', `${tables} table(s), ${lists} list(s).`,
    'Put key numbers in a <table> with a <caption> and <th> headers so they can be quoted on their own.');
  const hasLlms = llms.status === 200 && !/^\s*</.test(llms.body);
  geo('llms-txt', 0, 'info', 'llms.txt (not scored: little measured effect)', hasLlms ? 'Present.' : 'Absent.');

  const isResearch = looksLikeResearch(doc);
  if (trading ?? isResearch) out.push(...tradingChecks({ text: doc.text, rows: doc.rows, hasDate, hasAuthor }));

  return report(page, url, out);
}

function report(page, url, checks) {
  const score = (list) => {
    const total = list.reduce((a, c) => a + c.weight, 0);
    const got = list.reduce((a, c) => a + c.weight * (c.status === 'pass' ? 1 : c.status === 'warn' ? 0.5 : 0), 0);
    return total ? Math.round((100 * got) / total) : null;
  };
  // A page crawlers cannot get or may not index scores low however good the rest is.
  const gated = checks.some((c) => ['status', 'indexable', 'googlebot'].includes(c.id) && c.status === 'fail');
  const cap = (v) => (gated && v !== null ? Math.min(v, 30) : v);
  const area = (a) => checks.filter((c) => c.area === a);
  const lost = (c) => c.weight * (c.status === 'fail' ? 1 : 0.5);
  return {
    url: url.href,
    score: cap(score([...area('seo'), ...area('geo')])),
    scores: { seo: cap(score(area('seo'))), geo: cap(score(area('geo'))), trading: score(area('trading')) },
    gated,
    truncated: page.truncated,
    findings: checks.filter((c) => c.status === 'fail' || c.status === 'warn')
      .sort((a, b) => lost(b) - lost(a))
      .map((c) => ({ ...c, impact: lost(c) >= 4 ? 'high' : lost(c) >= 2 ? 'medium' : 'low' })),
    passed: checks.filter((c) => c.status === 'pass'),
    info: checks.filter((c) => c.status === 'info'),
  };
}
