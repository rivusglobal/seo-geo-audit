#!/usr/bin/env node
import { audit } from './src/audit.js';
import { nodeTransport } from './src/node-transport.js';

const args = process.argv.slice(2);
const url = args.find((a) => !a.startsWith('--'));
const unknown = args.filter((a) => a.startsWith('--') && !['--json', '--trading', '--no-trading'].includes(a));
if (!url || unknown.length) {
  console.error('Usage: node cli.js <url> [--json] [--trading | --no-trading]');
  process.exit(2);
}
const trading = args.includes('--trading') ? true : args.includes('--no-trading') ? false : undefined;

try {
  const r = await audit(url, { transport: nodeTransport, trading });
  if (args.includes('--json')) console.log(JSON.stringify(r, null, 2));
  else {
    // Page text can carry terminal escape sequences; strip control characters before printing.
    const clean = (s) => String(s).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
    const t = r.scores.trading === null ? '' : `, trading research ${r.scores.trading}`;
    console.log(clean(`${r.url}\nScore ${r.score}/100  (SEO ${r.scores.seo}, GEO ${r.scores.geo}${t})${r.gated ? '  CAPPED: page cannot be fetched or indexed' : ''}\n`));
    r.findings.forEach((f, i) => console.log(clean(`${i + 1}. [${f.impact}] ${f.area}: ${f.title} (${f.status})\n   ${f.detail}\n   Fix: ${f.fix.replace(/\n/g, '\n        ')}\n`)));
    console.log(clean(`Passed: ${r.passed.map((c) => c.title).join('; ')}`));
    r.info.forEach((c) => console.log(clean(`Info: ${c.title}: ${c.detail}`)));
    if (r.truncated) console.log('Note: page was larger than 2 MB; only the first 2 MB were read.');
  }
} catch (e) {
  console.error(`Audit failed: ${e.message}`);
  process.exit(1);
}
