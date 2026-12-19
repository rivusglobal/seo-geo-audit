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

As a Cloudflare Worker: `npx wrangler dev` locally, `npx wrangler deploy` only after completing [Public hosting & deployment prerequisites](#public-hosting--deployment-prerequisites).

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

Only public `http:`/`https:` URLs on default ports (80/443), with no credentials, no private/reserved IPv4 or IPv6 addresses, no internal/special-use hostnames or cloud metadata names, and no self-audits of the service's own host. Every redirect hop (up to 5) is validated before being requested, and redirect bodies are discarded without reading.

- **Time & size caps**: 10 s per request hop, 30 s per audit, 2 MB for page/sitemap bodies, 512 KB for `robots.txt`, 64 KB for `llms.txt`, and 0 body bytes for status-only AI user-agent probes (probes are also skipped when the page does not return 200). Compressed Node responses cap both wire bytes and decompressed bytes to stop decompression bombs and compressed wire floods.
- **Node (`cli.js`, `serve.js`)**: the resolved address is validated inside the socket's own `lookup` callback (`guardedLookup`), requiring every returned IPv4 and IPv6 address to be public so DNS rebinding cannot swap it between check and connect.
- **Worker (`worker.js`)**: names are checked over DNS-over-HTTPS (`cloudflare-dns.com`) before `fetch()`, which resolves again. Do not reuse `workerTransport` on a host with private network access, and never share a `workerTransport` instance across requests.
- **Fake-IP proxies**: some local VPN/proxy tools answer every DNS name from `198.18.0.0/15`. `AUDIT_ALLOW_FAKE_IP=1` permits that range for CLI names only (literal IPs and dual-stack private IPv6 answers stay blocked). `serve.js` refuses to start if `AUDIT_ALLOW_FAKE_IP=1` is set.

## Public hosting & deployment prerequisites

### Cloudflare Worker (`worker.js` + `wrangler.jsonc`)

`/api/audit` fails closed (`503`) until all prerequisites below are configured:

1. **Account-unique rate-limit namespaces**: replace the placeholder `namespace_id` values (`1001`, `1002`, `1003`) in `wrangler.jsonc` with IDs unique in your Cloudflare account. If you use named Wrangler environments (`env.<name>`), declare `ratelimits` in each environment (Wrangler does not inherit them from the top level).
2. **Explicit opt-in for unpinned DNS**: set `AUDIT_ACCEPT_UNPINNED_DNS="yes"` in your deployed Worker variables only after confirming the Worker has **no** VPC, Cloudflare Tunnel, private-network, or sensitive internal service bindings, and is hosted on an isolated subdomain/zone without privileged same-zone origins.
3. **Cloudflare edge identity**: serve the Worker behind Cloudflare so `cf-connecting-ip` is set by the edge (never trust client-supplied forwarding headers). Requests without `cf-connecting-ip` fail closed (`503`).
4. **Rate limits & cross-site protection**: `worker.js` enforces limits in order — `AUDIT_CLIENT_LIMIT` (4/60s per IP) → URL validation → `AUDIT_TARGET_LIMIT` (4/60s per target hostname) → `AUDIT_GLOBAL_LIMIT` (30/60s overall) — so a single abusive IP or invalid-URL spam cannot exhaust target or global quotas. Cross-site subresource embeds (`<img>`, `no-cors` fetch) and mismatched `Origin` headers are rejected with `403`, and all `/api/audit` responses send `Cache-Control: no-store`.

### Node server (`serve.js`)

`serve.js` is built for local loopback use (`127.0.0.1` only). It enforces a strict `Host` allowlist (blocking browser DNS-rebinding against localhost), rejects cross-site `Origin`/`Sec-Fetch-Site` requests, caps concurrent audits at 2, applies bounded in-memory client/target/global rate limits, sets short HTTP timeouts, and forbids `AUDIT_ALLOW_FAKE_IP=1`. Do not expose `serve.js` directly to the public internet; if self-hosting Node publicly, put it behind a reverse proxy/WAF with edge rate limiting and enforce OS/network egress rules blocking internal subnets and cloud metadata endpoints.

## Residual risks

- **Worker DNS rebinding (TOCTOU)**: Workers `fetch()` cannot pin the IP verified via DoH. Security depends on Cloudflare Workers' public-only egress isolation; attaching VPC/Tunnel/internal bindings or privileged same-zone origins to this Worker breaks that assumption.
- **Per-PoP rate limits**: Cloudflare Workers `ratelimits` counters are eventually consistent and scoped per Cloudflare data center (PoP). A distributed attacker hitting multiple PoPs can multiply the effective target/global limits. For strict global enforcement, add Cloudflare WAF Rate Limiting Rules in front of the Worker or replace the bindings with a paid Durable Object limiter.
- **Multi-domain redirect & sitemap amplification**: each audit sends up to 9 outbound GET requests (including 5 spoofed AI-bot user agents on 200 responses, with 0-byte body reads). `AUDIT_TARGET_LIMIT` keys on the requested hostname, so an attacker using multiple domains that 302-redirect to one victim (or pointing `robots.txt` `Sitemap:` at a third party) is bounded by the client and global limits rather than the initial target key.
- **Workers Free plan limits & DoH dependency**: large/complex pages or redirect chains can exceed Free-plan CPU or 50-subrequest limits, and Worker DNS pre-checks depend on `cloudflare-dns.com` availability.

## Credits

Related open-source work that informed or is worth comparing with this tool. Zero runtime dependencies are used, and no code or text was copied from any of them (upstream licenses verified as listed below). The crawler list and scoring approach were compared against the first three; the SEO basics follow the familiar Lighthouse SEO audits.

- [geo-optimizer-skill](https://github.com/Auriti-Labs/geo-optimizer-skill) (MIT)
- [claude-seo](https://github.com/AgriciDaniel/claude-seo) (MIT)
- [geo-seo-claude](https://github.com/zubair-trabzada/geo-seo-claude) (MIT)
- [open-seo](https://github.com/every-app/open-seo) (MIT)
- [Lighthouse](https://github.com/GoogleChrome/lighthouse) (Apache-2.0)

## License

MIT (see [`LICENSE`](LICENSE))
