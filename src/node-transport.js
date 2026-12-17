// Node transport: the address is validated inside the socket's own DNS lookup, so it cannot be rebound.
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import zlib from 'node:zlib';
import { isPublicIp, readCapped } from './net.js';

// VPN / proxy clients in "fake-IP" mode answer every name from 198.18.0.0/15. AUDIT_ALLOW_FAKE_IP=1
// permits that one range, for names only (a literal 198.18.x URL stays blocked).
const isFakeIp = (ip) => /^198\.1[89]\./.test(ip);

export function guardedLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, found) => {
    if (err) return callback(err);
    const fakeOk = process.env.AUDIT_ALLOW_FAKE_IP === '1';
    const addresses = fakeOk ? found.filter((a) => a.family === 4) : found;
    if (!addresses.length || !addresses.every((a) => isPublicIp(a.address) || (fakeOk && isFakeIp(a.address)))) {
      const hint = found.some((a) => isFakeIp(a.address)) ? ' (a fake-IP proxy? set AUDIT_ALLOW_FAKE_IP=1)' : '';
      return callback(new Error(`Blocked: host resolves to a private or reserved address${hint}`));
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

const DECODERS = { gzip: zlib.createGunzip, br: zlib.createBrotliDecompress, deflate: zlib.createInflate };

export function nodeTransport(url, { headers, signal }) {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).get(url, { headers, signal, agent: false, lookup: guardedLookup }, async (res) => {
      try {
        const encoding = res.headers['content-encoding'];
        const decoder = Object.hasOwn(DECODERS, encoding ?? '') ? DECODERS[encoding]() : null;
        if (decoder) res.on('error', (e) => decoder.destroy(e));
        const body = await readCapped(decoder ? res.pipe(decoder) : res);
        res.destroy();
        resolve({ status: res.statusCode, headers: { get: (n) => [res.headers[n]].flat().join(', ') || null }, ...body });
      } catch (e) { res.destroy(); reject(e); }
    });
    req.on('error', reject);
  });
}
