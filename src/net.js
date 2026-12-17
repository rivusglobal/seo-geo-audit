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
const isV4 = (s) => /^(\d{1,3}\.){3}\d{1,3}$/.test(s);

export function isPublicIp(ip) {
  if (isV4(ip)) return !V4_BLOCKED.some(([base, bits]) => Math.floor(v4(ip) / 2 ** (32 - bits)) === v4(base) / 2 ** (32 - bits));
  // IPv6: allow global unicast only (so loopback, link-local, ULA, v4-mapped and NAT64 are all out),
  // minus the ranges inside it that tunnel to IPv4 or are reserved.
  const [a, b] = ip.split(':').map((h) => parseInt(h || '0', 16));
  if (!(a >= 0x2000 && a <= 0x3fff)) return false;
  return !(a === 0x2002 || (a === 0x2001 && (b < 0x200 || b === 0xdb8)));
}

export function checkUrl(input) {
  let url;
  try { url = new URL(input); } catch { throw new Error(`Not a valid URL: ${input}`); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only http and https URLs are allowed');
  if (url.username || url.password) throw new Error('URLs with credentials are not allowed');
  if (url.port) throw new Error('Only the default ports 80 and 443 are allowed');
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isV4(host) || host.includes(':')) {
    if (!isPublicIp(host)) throw new Error('Blocked: private or reserved address');
  } else if (!host.includes('.') || /\.(localhost|local|internal|home\.arpa)$/i.test(host)) {
    throw new Error('Blocked: internal host name');
  }
  return url;
}

export async function readCapped(stream, maxBytes = MAX_BYTES) {
  const chunks = [];
  let size = 0, truncated = false;
  for await (const chunk of stream ?? []) {
    chunks.push(chunk.subarray(0, maxBytes - size));
    size += chunk.length;
    if (size >= maxBytes) { truncated = size > maxBytes; break; }
  }
  return { body: await new Blob(chunks).text(), truncated };
}

// Follows redirects itself so every hop is validated before it is requested.
export async function safeFetch(input, transport, { userAgent = UA, signal } = {}) {
  let url = checkUrl(input);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const res = await transport(url, {
      headers: { 'user-agent': userAgent, accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      url = checkUrl(new URL(location, url).href);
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
    if (!res.ok) throw new Error('DNS lookup failed');
    return ((await res.json()).Answer ?? []).filter((r) => r.type === 1 || r.type === 28).map((r) => r.data);
  }));
  return answers.flat();
}

// Cloudflare Worker transport. shortcut: DNS is checked before fetch() resolves again, so a rebinding
// name could differ between the two; Workers egress has no route to a private network, so do not
// reuse this transport on a host that has one (use node-transport.js, which pins the address).
export function workerTransport(resolve = dohResolve) {
  const seen = new Map();
  return async (url, { headers, signal }) => {
    const host = url.hostname.replace(/\.$/, '');
    if (!host.startsWith('[') && !isV4(host)) {
      if (!seen.has(host)) seen.set(host, resolve(host, signal));
      const ips = await seen.get(host);
      if (!ips.length) throw new Error(`Could not resolve ${host}`);
      if (!ips.every(isPublicIp)) throw new Error('Blocked: host resolves to a private or reserved address');
    }
    const res = await fetch(url, { headers, signal, redirect: 'manual' });
    return { status: res.status, headers: res.headers, ...(await readCapped(res.body)) };
  };
}
