# seo-geo-audit

Audit one page for search engines (SEO) and AI answer engines (GEO). You get a score, findings ranked by impact and a concrete fix for each. No dependencies, no API keys.

## Run

Needs Node 20.3 or newer.

```sh
node cli.js https://example.com/page          # add --json for machine output
node serve.js                                 # web page + API on http://127.0.0.1:8787
npm test
```

API: `GET /api/audit?url=https://example.com/page[&trading=1]`

Agent skill: [`skills/seo-geo-audit/SKILL.md`](skills/seo-geo-audit/SKILL.md). Keep the repository checked out and link or point your agent at that folder.

As a Cloudflare Worker: `npx wrangler dev` locally, `npx wrangler deploy` to host.

## What is checked

- **SEO**: status, HTTPS, noindex, robots.txt (Googlebot), sitemap, title, description, canonical, headings, JSON-LD, internal links, viewport, language, image alt.
- **GEO**: AI search and user-fetch crawlers in robots.txt, the server's answer to AI user agents, text present without JavaScript, answer-first opening, quotable tables; on articles also date, author and source links.
- **Trading research** (only on pages that report test results, meaning a results table or stated values for two or more metrics, or with `--trading` / `trading=1`): simulated / not-advice label, fees, slippage, date range, out-of-sample period, buy and hold, drawdown beside return, author and date.

Not scored: AI *training* crawler access (your choice) and `llms.txt` (little measured effect).

**Score** is the weighted share of checks passed (a warning counts half), 0-100, over SEO and GEO. Trading research is scored separately. A page that cannot be fetched or indexed is capped at 30.

## Limits

- One page per run; raw HTML only (no JavaScript rendering, no Core Web Vitals; use Lighthouse for those).
- Text checks are English pattern matching. A pass means the words are there, not that the claim is true.
- The user-agent test spoofs bot names from your IP. A site that verifies bot IPs may refuse the test and still admit the real bot.
- Only the first sitemap is read (child sitemaps of an index are not opened), and at most 2 MB of any response.
- It does not check whether any AI engine actually cites you.

## Fetch safety

Only public http(s) addresses on ports 80/443. Every redirect hop is checked; 10 s per request, 30 s per audit, 2 MB per response.

- Node (`cli.js`, `serve.js`): the resolved address is checked inside the socket's own lookup, so DNS rebinding cannot swap it.
- Worker: names are checked over DNS-over-HTTPS before `fetch`, which resolves again. Workers have no route to a private network; do not reuse that transport elsewhere.
- Some VPN/proxy tools answer every DNS name with `198.18.x.x`. `AUDIT_ALLOW_FAKE_IP=1` permits that range for names. Do not set it on a server.

Before hosting it publicly, add rate limiting: the service has none, and each audit sends about 10 requests to the target, some with AI bot user agents. A large page may also exceed the free plan's per-request CPU limit.

## Credits

Related open-source work that informed or is worth comparing with this tool. No code or text was copied from any of them. The crawler list and scoring approach were compared against the first three; the SEO basics follow the familiar Lighthouse SEO audits.

- [geo-optimizer-skill](https://github.com/Auriti-Labs/geo-optimizer-skill) (MIT)
- [claude-seo](https://github.com/AgriciDaniel/claude-seo) (MIT)
- [geo-seo-claude](https://github.com/zubair-trabzada/geo-seo-claude) (MIT)
- [open-seo](https://github.com/every-app/open-seo) (MIT)
- [Lighthouse](https://github.com/GoogleChrome/lighthouse) (Apache-2.0)

## License

MIT
