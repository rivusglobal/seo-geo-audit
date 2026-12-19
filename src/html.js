// A small linear-time HTML reader (indexOf based, so hostile markup cannot stall it).
const RAW = new Set(['script', 'style', 'noscript', 'template', 'svg', 'textarea']);
const BLOCK = new Set('p div li tr td th h1 h2 h3 h4 h5 h6 br section article header footer nav main table ul ol dt dd figcaption'.split(' '));
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—' };

export const decode = (s) => s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (m, e) => {
  if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? m;
  const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return code <= 0x10ffff ? String.fromCodePoint(code) : m;
});

const squash = (s) => decode(s).replace(/\s+/g, ' ').trim();

function attributes(source) {
  const attrs = Object.create(null);
  for (const m of source.matchAll(/([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
    attrs[m[1].toLowerCase()] ??= decode(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

// End of a tag: the first ">" that is not inside a quoted attribute value.
function tagEnd(html, from) {
  let quote = '';
  for (let i = from; i < html.length; i++) {
    const c = html[i];
    if (quote) { if (c === quote) quote = ''; }
    else if ((c === '"' || c === "'") && html[i - 1] === '=') quote = c;
    else if (c === '>') return i;
  }
  return -1;
}

export function parseHtml(html) {
  const lower = html.replace(/[A-Z]+/g, (s) => s.toLowerCase());
  const doc = { tags: [], headings: [], paragraphs: [], jsonLd: [], title: '', text: '', rows: [] };
  // Text is kept in chunks: slicing one growing string copies all of it, quadratic on many small elements.
  const chunks = [];
  let length = 0, i = 0, open = null, row = null;
  const push = (s) => { if (s) { chunks.push(s); length += s.length; } };
  const since = (mark) => squash(chunks.slice(mark).join(''));
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) { push(html.slice(i)); break; }
    push(html.slice(i, lt));
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    const head = /^<(\/?)([a-zA-Z!][a-zA-Z0-9-]*)/.exec(html.slice(lt, lt + 40));
    if (!head) { push('<'); i = lt + 1; continue; }
    const end = tagEnd(html, lt + head[0].length);
    if (end < 0) break;
    const closing = head[1] === '/', name = head[2].toLowerCase();
    i = end + 1;
    if (BLOCK.has(name)) push('\n');
    if (closing) {
      if (open?.name === name) {
        const value = since(open.mark);
        if (name === 'p') doc.paragraphs.push({ text: value, start: open.start });
        else doc.headings.push({ level: Number(name[1]), text: value, start: open.start });
        open = null;
      }
      if (name === 'tr' && row !== null) { doc.rows.push(since(row)); row = null; }
      continue;
    }
    const attrs = attributes(html.slice(lt + head[0].length, end));
    doc.tags.push({ name, attrs });
    if (/^(p|h[1-6])$/.test(name)) open = { name, start: length, mark: chunks.length };
    if (name === 'tr') row = chunks.length;
    if (name === 'title' || RAW.has(name)) {
      if (html[end - 1] === '/') continue;
      let close = lower.indexOf(`</${name}`, i);
      if (close < 0) close = html.length;
      const inner = html.slice(i, close);
      if (name === 'title') doc.title ||= squash(inner);
      else if (name === 'script' && attrs.type?.toLowerCase() === 'application/ld+json') doc.jsonLd.push(inner);
      const gt = html.indexOf('>', close);
      i = gt < 0 ? html.length : gt + 1;
    }
  }
  doc.rawText = chunks.join('');
  doc.text = squash(doc.rawText);
  return doc;
}
