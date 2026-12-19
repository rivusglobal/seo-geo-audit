// Small zero-dependency rate limiter and cross-site request checks.

export function createMemoryRateLimiter({ limit, windowMs, maxKeys = 10_000, now = Date.now }) {
  const store = new Map();
  return {
    limit({ key }) {
      const k = String(key);
      const t = now();
      const entry = store.get(k);
      if (!entry || entry.resetAt <= t) {
        if (store.size >= maxKeys) {
          for (const [oldKey, oldVal] of store) {
            if (oldVal.resetAt <= t) store.delete(oldKey);
          }
          while (store.size >= maxKeys) store.delete(store.keys().next().value);
        }
        store.set(k, { count: 1, resetAt: t + windowMs });
        return { success: true, retryAfter: 0 };
      }
      if (entry.count >= limit) {
        return { success: false, retryAfter: Math.max(1, Math.ceil((entry.resetAt - t) / 1000)) };
      }
      entry.count++;
      return { success: true, retryAfter: 0 };
    },
    size: () => store.size,
  };
}

export function isCrossSiteRequest(getHeader, expectedOrigin, { allowNavigation = false } = {}) {
  const origin = getHeader('origin');
  if (origin && origin !== expectedOrigin) return true;
  const site = getHeader('sec-fetch-site')?.toLowerCase();
  if (site !== 'cross-site') return false;
  const mode = getHeader('sec-fetch-mode')?.toLowerCase();
  return !(allowNavigation && mode === 'navigate');
}
