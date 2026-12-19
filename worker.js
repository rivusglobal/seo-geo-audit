import { handle, NO_STORE, validateAuditUrl } from './src/web.js';
import { normalizeHost, workerTransport } from './src/net.js';
import { isCrossSiteRequest } from './src/rate-limit.js';

const jsonError = (error, status, extra = {}) => Response.json({ error }, { status, headers: { ...NO_STORE, ...extra } });

export function createWorkerHandler({ transportFactory = (opts) => workerTransport(undefined, opts) } = {}) {
  return async function fetch(request, env = {}) {
    const url = new URL(request.url);
    const blockedHosts = [url.hostname];
    if (request.method === 'GET' && url.pathname === '/api/audit') {
      // Workers fetch() cannot pin DNS between DoH pre-check and connect; require explicit deployment opt-in
      // plus client, target, and global rate limit bindings before serving audits publicly.
      if (env.AUDIT_ACCEPT_UNPINNED_DNS !== 'yes' || !env.AUDIT_CLIENT_LIMIT || !env.AUDIT_TARGET_LIMIT || !env.AUDIT_GLOBAL_LIMIT) {
        return jsonError('Audit service is not configured', 503);
      }
      if (isCrossSiteRequest((n) => request.headers.get(n), url.origin, { allowNavigation: true })) {
        return jsonError('Cross-site requests are not allowed', 403);
      }
      const ip = request.headers.get('cf-connecting-ip')?.trim();
      if (!ip) return jsonError('Client identity unavailable', 503);

      // 1. Check per-client limit first so one abusive IP cannot drain target or global quotas.
      let client;
      try {
        client = await env.AUDIT_CLIENT_LIMIT.limit({ key: ip });
      } catch {
        return jsonError('Rate limiter unavailable', 503);
      }
      if (!client?.success) return jsonError('Rate limit exceeded', 429, { 'retry-after': '60' });

      // 2. Validate URL before charging target or global quotas.
      let targetUrl;
      try {
        targetUrl = validateAuditUrl(url.searchParams.get('url'), { blockedHosts });
      } catch (e) {
        return jsonError(e.message, 400);
      }

      // 3. Check per-target limit so distributed callers cannot flood a single third-party site.
      let target;
      try {
        target = await env.AUDIT_TARGET_LIMIT.limit({ key: normalizeHost(targetUrl.hostname) });
      } catch {
        return jsonError('Rate limiter unavailable', 503);
      }
      if (!target?.success) return jsonError('Target rate limit exceeded', 429, { 'retry-after': '60' });

      // 4. Check global limit last.
      let global;
      try {
        global = await env.AUDIT_GLOBAL_LIMIT.limit({ key: 'audit' });
      } catch {
        return jsonError('Rate limiter unavailable', 503);
      }
      if (!global?.success) return jsonError('Rate limit exceeded', 429, { 'retry-after': '60' });
    }
    return handle(request, transportFactory({ blockedHosts }));
  };
}

export default { fetch: createWorkerHandler() };
