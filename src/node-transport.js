// Node transport: the address is validated inside the socket's own DNS lookup, so it cannot be rebound.
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import zlib from 'node:zlib';
import { Transform } from 'node:stream';
import { MAX_BYTES, REDIRECT_STATUSES, checkUrl, isPublicIp, readCapped } from './net.js';

// VPN / proxy clients in "fake-IP" mode answer every name from 198.18.0.0/15. AUDIT_ALLOW_FAKE_IP=1
// permits that one range for CLI names only (a literal 198.18.x URL stays blocked, and serve.js forbids it).
export function isFakeIp(ip) {
  if (typeof ip !== 'string') return false;
  const parts = ip.split('.');
  if (parts.length !== 4 || !parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255)) return false;
  return Number(parts[0]) === 198 && (Number(parts[1]) === 18 || Number(parts[1]) === 19);
}

export function createGuardedLookup({ allowFakeIp = () => process.env.AUDIT_ALLOW_FAKE_IP === '1', resolve = dns.lookup } = {}) {
  return function guardedLookup(hostname, options, callback) {
    resolve(hostname, { ...options, all: true }, (err, found) => {
      if (err) return callback(err);
      const fakeOk = typeof allowFakeIp === 'function' ? allowFakeIp() : Boolean(allowFakeIp);
      const addresses = Array.isArray(found) ? found : [];
      if (!addresses.length || !addresses.every((a) => isPublicIp(a.address) || (fakeOk && isFakeIp(a.address)))) {
        const canHint = typeof allowFakeIp === 'function' && !fakeOk && addresses.some((a) => isFakeIp(a.address));
        const hint = canHint ? ' (a fake-IP proxy? set AUDIT_ALLOW_FAKE_IP=1)' : '';
        return callback(new Error(`Blocked: host resolves to a private or reserved address${hint}`));
      }
      if (options?.all) return callback(null, addresses);
      callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

export const guardedLookup = createGuardedLookup();

const DECODERS = {
  gzip: () => zlib.createGunzip({ chunkSize: 16 * 1024 }),
  br: () => zlib.createBrotliDecompress({ chunkSize: 16 * 1024 }),
  deflate: () => zlib.createInflate({ chunkSize: 16 * 1024 }),
};

function createWireCap(maxWireBytes) {
  let wireBytes = 0;
  return new Transform({
    transform(chunk, _enc, cb) {
      wireBytes += chunk.length;
      if (wireBytes > maxWireBytes) return cb(new Error('Response exceeds compressed size limit'));
      cb(null, chunk);
    },
  });
}

export async function readNodeResponse(res, { maxBytes = MAX_BYTES, signal } = {}) {
  const headers = {
    get: (n) => {
      const v = res.headers[String(n).toLowerCase()];
      return v === undefined ? null : Array.isArray(v) ? v.join(', ') : String(v);
    },
  };
  const isRedirect = REDIRECT_STATUSES.has(res.statusCode) && Boolean(headers.get('location'));
  if (isRedirect || maxBytes <= 0) {
    res.destroy();
    return { status: res.statusCode, headers, body: '', truncated: false };
  }
  const encoding = (res.headers['content-encoding'] ?? '').trim().toLowerCase();
  const decoder = Object.hasOwn(DECODERS, encoding) ? DECODERS[encoding]() : null;
  const wireCap = decoder ? createWireCap(maxBytes + 65_536) : null;
  const cleanup = () => {
    if (wireCap) {
      res.unpipe(wireCap);
      wireCap.on('error', () => {});
      wireCap.destroy();
    }
    if (decoder) {
      wireCap?.unpipe(decoder);
      decoder.on('error', () => {});
      decoder.destroy();
    }
    res.on('error', () => {});
    res.destroy();
  };
  const onAbort = () => {
    const err = signal.reason ?? new Error('Aborted');
    if (decoder) decoder.destroy(err);
    if (wireCap) wireCap.destroy(err);
    res.destroy(err);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    let stream = res;
    if (decoder) {
      res.on('error', (e) => wireCap.destroy(e));
      wireCap.on('error', (e) => decoder.destroy(e));
      stream = res.pipe(wireCap).pipe(decoder);
    }
    const body = await readCapped(stream, maxBytes);
    if (signal?.aborted) throw signal.reason ?? new Error('Aborted');
    return { status: res.statusCode, headers, ...body };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    cleanup();
  }
}

export function createNodeTransport({ allowFakeIp = () => process.env.AUDIT_ALLOW_FAKE_IP === '1', blockedHosts, resolve = dns.lookup } = {}) {
  const lookup = createGuardedLookup({ allowFakeIp, resolve });
  return function transport(url, { headers = {}, signal, maxBytes = MAX_BYTES } = {}) {
    let checked;
    try {
      checked = checkUrl(url instanceof URL ? url.href : String(url), { blockedHosts });
    } catch (err) {
      return Promise.reject(err);
    }
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'));
    return new Promise((resolveReq, rejectReq) => {
      let settled = false;
      const done = (fn, val) => { if (!settled) { settled = true; fn(val); } };
      const req = (checked.protocol === 'https:' ? https : http).get(checked, { headers, signal, agent: false, lookup }, async (res) => {
        try {
          done(resolveReq, await readNodeResponse(res, { maxBytes, signal }));
        } catch (e) {
          done(rejectReq, e);
        }
      });
      req.on('error', (e) => done(rejectReq, e));
    });
  };
}

export const nodeTransport = createNodeTransport();
