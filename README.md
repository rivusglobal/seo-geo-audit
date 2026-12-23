# seo-geo-audit

Audit any public web page for **search engines (SEO)**, **AI answer engines (GEO)**, and **trading/backtest research disclosures** — in one pass. Get a weighted 0–100 score, impact-ranked findings, and concrete copy-paste fixes.

**Zero dependencies. Zero API keys. Zero login.** Runs as a Node.js CLI, a local web app + JSON API, a hardened Cloudflare Worker, or a coding-agent skill.

Built by [Rivus](https://rivus.global) to audit quantitative trading and backtest research pages (like [rivus.global/research/](https://rivus.global/research/)) alongside general search and AI-citation visibility.

> Free hosted web instance: <https://seo-audit.rivus.global/>. You can also run it locally with Node.js 20.3+ or deploy your own Cloudflare Worker below.

## Quickstart

Requires **Node.js 20.3+** (no `npm install` needed).

### CLI

```sh
git clone https://github.com/rivusglobal/seo-geo-audit.git
cd seo-geo-audit

node cli.js https://example.com/page            # human-readable report
node cli.js https://example.com/page --json     # machine-readable JSON
node cli.js https://example.com/page --trading  # force trading/backtest research checks
node cli.js --help                              # usage and flags
```

Optional global binary via `npm link`:

```sh
npm link
seo-geo-audit https://example.com/page
```

### Local web UI & JSON API

```sh
npm start
# listens on http://127.0.0.1:8787
```

API endpoint:

```text
GET /api/audit?url=https://example.com/page[&trading=1]
```

### Agent Skill

This repo ships a ready-to-use coding-agent skill at [`skills/seo-geo-audit/SKILL.md`](skills/seo-geo-audit/SKILL.md).

Keep the repository checked out and point your agent at `skills/seo-geo-audit` (or symlink that directory into your agent's skills folder) so `cli.js` remains two levels above `SKILL.md`. The skill instructs the agent to run `node cli.js <url> --json`, treat fetched page text as untrusted data, report findings in impact order, and never fabricate disclosures or numbers.

### Cloudflare Worker

Test locally with `npx wrangler dev`. Before running `npx wrangler deploy`, complete all items in [Public hosting & deployment prerequisites](#public-hosting--deployment-prerequisites) — `/api/audit` fails closed with `503` until configured.

## What is checked

### SEO (16 scored checks)
- **Crawl & indexability**: HTTP `200` status, HTTPS, `noindex`/`none` (`meta` and `X-Robots-Tag`), `robots.txt` presence and `Googlebot` access, XML sitemap (`urlset` / `sitemapindex`) and URL listing.
- **Metadata & structure**: `<title>` (15–65 chars), meta description (50–170 chars), canonical URL, single `<h1>`, heading hierarchy without skipped levels, valid JSON-LD structured data, internal links (>= 3), mobile viewport, `<html lang>`, and image `alt` attributes.

### GEO — AI answer engines (6 core + 3 article checks)
- **Crawler access**: `robots.txt` rules for AI search crawlers (`OAI-SearchBot`, `Claude-SearchBot`, `PerplexityBot`, `Bingbot`) and AI user-fetch crawlers (`ChatGPT-User`, `Claude-User`, `Perplexity-User`).
- **Live AI user-agent probes**: status-only (`0`-byte body) probes for `OAI-SearchBot`, `ChatGPT-User`, `ClaudeBot`, `Claude-SearchBot`, and `PerplexityBot` on HTTP 200 pages to catch WAF/CDN blocks.
- **Extractability & citation readiness**: raw HTML word count without JavaScript (>= 250 words pass, >= 80 warn), answer-first opening paragraph directly below `<h1>`, and quotable HTML tables (`<table>` with `<th>` or `<caption>`) / lists.
- **Article signals** (enabled on `Article` / `BlogPosting` / `Report` / `NewsArticle` JSON-LD, `og:type="article"`, or `/blog/`, `/news/`, `/research/`, `/articles/`, `/posts/` paths): machine-readable publish/update date, declared author, and outbound source links.
- **Reported as info (not scored)**: AI *training* crawlers (`GPTBot`, `ClaudeBot`, `Google-Extended`, `CCBot` — owner's choice) and `/llms.txt` (little measured effect).

### Finance / Trading Research Page checks (8 checks, scored separately)
Auto-enabled only when a page actually reports backtest/strategy results (a results table with 2+ metric headers and numeric rows, or stated values for 2+ metrics such as Sharpe/Sortino, drawdown, total/annualized return/CAGR, or win rate), or controlled explicitly via `--trading`, `--no-trading`, or `trading=1`:

- Simulated / hypothetical / not-investment-advice disclosure
- Fees / commissions / transaction costs stated
- Slippage / market impact assumption stated
- Explicit test start–end date range
- Out-of-sample / walk-forward / hold-out period reported (and not negated)
- Buy-and-hold benchmark comparison
- Max drawdown reported beside return
- Author and publish/update date declared

### Scoring

`score` is the weighted share of passed checks (a warning counts half), 0–100, across SEO and GEO. Trading research is scored separately (`scores.trading`). Any page that fails HTTP `200`, indexability (`noindex`), or `Googlebot` access is capped at **30**.

## Limits

- Audits one page per run using raw HTML only — no headless browser, no JavaScript rendering, and no Core Web Vitals (use Lighthouse for those).
- Text checks use English pattern matching. A pass means the disclosure phrase is present, not that the underlying claim is accurate.
- AI user-agent probes send bot user-agent strings from your IP. Sites that verify bot IP ranges may block the probe while admitting real crawlers.
- Only the first sitemap is read (child sitemaps of a `<sitemapindex>` are not fetched), and responses are capped at 2 MB.
- Does not measure search rankings, traffic, or whether an AI engine actually cites your page.

## Security & fetch hardening

All outbound fetches enforce SSRF, resource-exhaustion, and abuse controls:

- **URL & redirect filtering**: public `http:`/`https:` URLs on default ports (`80`/`443`) only; rejects credentials, private/reserved IPv4 and IPv6 ranges (including loopback, link-local, ULA, CGNAT, IPv4-mapped, NAT64, 6to4, Teredo, documentation ranges), internal/special-use TLDs (`.localhost`, `.local`, `.internal`, `.arpa`, `.lan`, etc.), cloud metadata hostnames (`metadata.goog`), and self-audits of the service's own host. Every redirect hop (up to 5) is validated before connecting, and redirect bodies are discarded without reading.
- **Time & byte caps**: 10 s per request hop, 30 s per audit, 2 MB for page/sitemap bodies, 512 KB for `robots.txt`, 64 KB for `llms.txt`, and `0` body bytes for AI user-agent probes (skipped on non-200 pages). Compressed Node responses cap both compressed wire bytes and decompressed output to defeat decompression bombs and wire floods.
- **Linear-time parsing**: `src/html.js` and `src/robots.js` use non-backtracking linear scans with null-prototype attribute maps; JSON-LD traversal is depth- and node-capped.
- **Node DNS pinning (`cli.js`, `serve.js`)**: `guardedLookup` validates every resolved IPv4 and IPv6 address inside the socket's own `lookup` callback so DNS rebinding cannot swap addresses between validation and connect.
- **Fake-IP proxy opt-in**: local VPN/proxy tools in fake-IP mode answer DNS from `198.18.0.0/15`. `AUDIT_ALLOW_FAKE_IP=1` permits that range for CLI hostnames only (literal IPs and dual-stack private IPv6 answers remain blocked). `serve.js` refuses to start if `AUDIT_ALLOW_FAKE_IP=1` is set.
- **Worker DNS pre-check (`worker.js`)**: hostnames are pre-checked via DNS-over-HTTPS (`cloudflare-dns.com`) before `fetch()`. Never reuse `workerTransport` across requests or on hosts with private network access.

## Public hosting & deployment prerequisites

### Cloudflare Worker (`worker.js` + `wrangler.jsonc`)

`/api/audit` fails closed (`503`) until all prerequisites below are configured:

1. **Account-unique rate-limit namespaces**: replace the placeholder `namespace_id` values (`1001`, `1002`, `1003`) in [`wrangler.jsonc`](wrangler.jsonc) with IDs unique in your Cloudflare account. If you use named Wrangler environments (`env.<name>`), declare `ratelimits` in each environment (Wrangler does not inherit them from the top level).
2. **Explicit opt-in for unpinned DNS**: set `AUDIT_ACCEPT_UNPINNED_DNS="yes"` in your deployed Worker variables only after confirming the Worker has **no** VPC, Cloudflare Tunnel, private-network, or sensitive internal service bindings, and is hosted on an isolated subdomain/zone without privileged same-zone origins.
3. **Cloudflare edge identity**: serve the Worker behind Cloudflare so `cf-connecting-ip` is set by the edge (never trust client-supplied forwarding headers). Requests without `cf-connecting-ip` fail closed (`503`).
4. **Layered rate limits & cross-site protection**: `worker.js` enforces limits in order — `AUDIT_CLIENT_LIMIT` (4/60s per IP) → URL validation → `AUDIT_TARGET_LIMIT` (4/60s per target hostname) → `AUDIT_GLOBAL_LIMIT` (30/60s overall) — so a single abusive IP or invalid-URL spam cannot exhaust target or global quotas. Cross-site subresource embeds (`<img>`, `no-cors` fetch) and mismatched `Origin` headers are rejected with `403`, and all `/api/audit` responses send `Cache-Control: no-store`.

### Node server (`serve.js`)

`serve.js` is designed for local loopback use (`127.0.0.1` only). It enforces a strict `Host` allowlist (blocking browser DNS-rebinding against localhost), rejects cross-site `Origin`/`Sec-Fetch-Site` requests, caps concurrent audits at 2, applies bounded in-memory client/target/global rate limits, sets short HTTP timeouts, and refuses to start if `AUDIT_ALLOW_FAKE_IP=1` is set. Do not expose `serve.js` directly to the public internet without a reverse proxy/WAF, edge rate limiting, and OS/network egress filtering blocking internal subnets and cloud metadata endpoints.

### Residual risks

- **Worker DNS rebinding (TOCTOU)**: Workers `fetch()` cannot pin the IP verified via DoH. Isolation depends on Cloudflare Workers' public-only egress; attaching VPC/Tunnel/internal bindings or privileged same-zone origins breaks that assumption.
- **Per-PoP rate limits**: Cloudflare Workers `ratelimits` counters are eventually consistent and scoped per Cloudflare data center (PoP). For strict global limits, add Cloudflare WAF Rate Limiting Rules or a Durable Object limiter.
- **Multi-domain redirect & sitemap amplification**: each audit issues up to 9 outbound GET requests (including 5 status-only AI-bot probes on HTTP 200 pages). `AUDIT_TARGET_LIMIT` keys on the requested hostname, so multi-domain redirects or third-party `Sitemap:` entries are bounded by client and global limits.
- **Workers Free plan limits & DoH dependency**: large pages or redirect chains can hit Free-plan CPU or 50-subrequest limits, and Worker DNS pre-checks depend on `cloudflare-dns.com`.

## Testing

```sh
npm test
```

## Credits

Related open-source projects that informed or are worth comparing with this tool. This project uses zero runtime dependencies and contains **zero copied code or text** from any of them (upstream licenses verified below). Crawler lists and GEO scoring concepts were compared against the first three; SEO fundamentals follow standard Lighthouse SEO audits.

- [geo-optimizer-skill](https://github.com/Auriti-Labs/geo-optimizer-skill) — MIT
- [claude-seo](https://github.com/AgriciDaniel/claude-seo) — MIT
- [geo-seo-claude](https://github.com/zubair-trabzada/geo-seo-claude) — MIT
- [open-seo](https://github.com/every-app/open-seo) — MIT
- [Lighthouse](https://github.com/GoogleChrome/lighthouse) — Apache-2.0

## License

MIT — see [`LICENSE`](LICENSE).
