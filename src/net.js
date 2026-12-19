// Fetching user-supplied URLs: public addresses only, checked on every redirect hop, size and time capped.
export const MAX_BYTES = 2_000_000;
const TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 5;
export const UA = 'seo-geo-audit/0.1';

const V4_BLOCKED = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
];
const v4 = (ip) => ip.split('.').reduce((n, o) => n * 256 + Number(o), 0);
const isV4 = (s) => typeof s === 'string' && /^(0|[1-9]\d{0,2})(\.(0|[1-9]\d{0,2})){3}$/.test(s);
const INTERNAL_HOST = /(?:^|\.)(localhost|local|internal|arpa|localdomain|lan|home|corp|intranet|private)$/i;
const BLOCKED_HOSTS = new Set(['metadata.goog']);
const VALID_TLD = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/i;
export const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function normalizeHost(hostname) {
  return String(hostname).replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
}

function toHostSet(hosts) {
  if (!hosts) return null;
  const set = new Set();
  for (const h of hosts) {
    const clean = normalizeHost(h);
    if (clean) set.add(clean);
  }
  return set.size ? set : null;
}

export function isPublicIp(ip) {
  if (typeof ip !== 'string') return false;
  if (isV4(ip)) return ip.split('.').every((part) => Number(part) <= 255) && !V4_BLOCKED.some(([base, bits]) => Math.floor(v4(ip) / 2 ** (32 - bits)) === v4(base) / 2 ** (32 - bits));
  // IPv6: allow global unicast only (so loopback, link-local, ULA, v4-mapped and NAT64 are all out),
  // minus the ranges inside it that tunnel to IPv4 or are reserved.
  if (!/^[0-9a-fA-F:.]+$/.test(ip) || !ip.includes(':')) return false;
  try { ip = new URL(`http://[${ip}]/`).hostname.slice(1, -1); } catch { return false; }
  const [a, b] = ip.split(':').map((h) => parseInt(h || '0', 16));
  if (!(a >= 0x2000 && a <= 0x3fff)) return false;
  return !(a === 0x2002 || (a === 0x2001 && (b < 0x200 || b === 0xdb8)) || (a === 0x3fff && b < 0x1000));
}

export function checkUrl(input, { blockedHosts } = {}) {
  let url;
  try { url = new URL(input); } catch { throw new Error('Not a valid URL'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only http and https URLs are allowed');
  if (url.username || url.password) throw new Error('URLs with credentials are not allowed');
  if (url.port) throw new Error('Only the default ports 80 and 443 are allowed');
  const rawHost = url.hostname.replace(/^\[|\]$/g, '');
  if (!rawHost || rawHost.startsWith('.') || rawHost.includes('..') || rawHost.endsWith('..')) {
    throw new Error('Blocked: invalid host name');
  }
  const host = rawHost.replace(/\.$/, '').toLowerCase();
  if (!host) throw new Error('Blocked: invalid host name');
  if (isV4(host) || host.includes(':')) {
    if (!isPublicIp(host)) throw new Error('Blocked: private or reserved address');
  } else {
    const labels = host.split('.');
    const tld = labels[labels.length - 1];
    if (labels.length < 2 || !VALID_TLD.test(tld) || INTERNAL_HOST.test(host) || BLOCKED_HOSTS.has(host)) {
      throw new Error('Blocked: internal host name');
    }
  }
  const blocked = toHostSet(blockedHosts);
  if (blocked?.has(host)) throw new Error('Blocked: target host is not allowed');
  return url;
}

async function discardStream(stream) {
  if (!stream) return;
  if (typeof stream.cancel === 'function') await stream.cancel().catch(() => {});
  else if (typeof stream.destroy === 'function') stream.destroy();
}

export async function readCapped(stream, maxBytes = MAX_BYTES) {
  if (!stream || maxBytes <= 0) {
    await discardStream(stream);
    return { body: '', truncated: false };
  }
  const chunks = [];
  let size = 0, truncated = false;
  for await (const chunk of stream) {
    chunks.push(chunk.slice(0, maxBytes - size));
    size += chunk.length;
    if (size >= maxBytes) { truncated = size > maxBytes; break; }
  }
  return { body: await new Blob(chunks).text(), truncated };
}

// Follows redirects itself so every hop is validated before it is requested.
export async function safeFetch(input, transport, { userAgent = UA, signal, maxBytes = MAX_BYTES, blockedHosts } = {}) {
  const blocked = toHostSet(blockedHosts);
  let url = checkUrl(input, { blockedHosts: blocked });
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const res = await transport(url, {
      headers: { 'user-agent': userAgent, accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      maxBytes,
    });
    const location = res.headers.get('location');
    if (REDIRECT_STATUSES.has(res.status) && location) {
      let next;
      try { next = new URL(location, url).href; } catch { throw new Error('Invalid redirect location'); }
      url = checkUrl(next, { blockedHosts: blocked });
      continue;
    }
    return { ...res, url: url.href, redirects: hop };
  }
  throw new Error('Too many redirects');
}

async function dohResolve(host, signal) {
  const answers = await Promise.all(['A', 'AAAA'].map(async (type) => {
    const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { accept: 'application/dns-json' }, signal,
    });
    if (!res.ok) {
      await discardStream(res.body);
      throw new Error('DNS lookup failed');
    }
    const data = await res.json();
    if (data.Status !== 0 && data.Status !== 3) throw new Error('DNS lookup failed');
    return (data.Answer ?? [])
      .filter((r) => (r.type === 1 || r.type === 28) && typeof r.data === 'string')
      .map((r) => r.data.trim());
  }));
  return answers.flat();
}

// Cloudflare Worker transport. DNS is checked over DoH before fetch() resolves again, so a rebinding
// name could differ between the two. Instantiate once per request (never share across requests) and
// only run where Workers egress has no route to private networks or internal bindings.
export function workerTransport(resolve = dohResolve, { blockedHosts } = {}) {
  const blocked = toHostSet(blockedHosts);
  const seen = new Map();
  return async (url, { headers, signal, maxBytes = MAX_BYTES } = {}) => {
    const checked = checkUrl(url instanceof URL ? url.href : String(url), { blockedHosts: blocked });
    const host = normalizeHost(checked.hostname);
    if (!isV4(host) && !host.includes(':')) {
      let pending = seen.get(host);
      if (!pending) {
        pending = Promise.resolve(resolve(host, signal)).catch((err) => {
          seen.delete(host);
          throw err;
        });
        seen.set(host, pending);
      }
      const ips = await pending;
      if (!Array.isArray(ips) || !ips.length) throw new Error(`Could not resolve ${host}`);
      if (!ips.every(isPublicIp)) throw new Error('Blocked: host resolves to a private or reserved address');
    }
    const res = await fetch(checked, { headers, signal, redirect: 'manual' });
    const isRedirect = REDIRECT_STATUSES.has(res.status) && Boolean(res.headers.get('location'));
    const body = isRedirect || maxBytes <= 0
      ? (await discardStream(res.body), { body: '', truncated: false })
      : await readCapped(res.body, maxBytes);
    return { status: res.status, headers: res.headers, ...body };
  };
}
