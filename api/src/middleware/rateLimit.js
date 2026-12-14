const { RATE_LIMIT } = require('../config');

// In-memory token bucket per identifier
const buckets = new Map();

// Clean up stale buckets every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of buckets) {
    if (now - bucket.lastRefill > 300_000) buckets.delete(key);
  }
}, 300_000);

function getBucket(id, maxTokens) {
  let bucket = buckets.get(id);
  if (!bucket) {
    bucket = { tokens: maxTokens, maxTokens, lastRefill: Date.now() };
    buckets.set(id, bucket);
  }
  // Refill based on elapsed time
  const now = Date.now();
  const elapsed = now - bucket.lastRefill;
  const refill = (elapsed / 60_000) * bucket.maxTokens;
  bucket.tokens = Math.min(bucket.maxTokens, bucket.tokens + refill);
  bucket.lastRefill = now;
  return bucket;
}

function rateLimit() {
  return async (c, next) => {
    const keyed = c.get('apiKeyValid');
    const limit = keyed ? RATE_LIMIT.KEYED_RPM : RATE_LIMIT.PUBLIC_RPM;
    const id = keyed ? `key:${c.get('apiKey')}` : `ip:${c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || 'unknown'}`;

    const bucket = getBucket(id, limit);

    c.header('X-RateLimit-Limit', String(limit));
    c.header('X-RateLimit-Remaining', String(Math.max(0, Math.floor(bucket.tokens) - 1)));

    if (bucket.tokens < 1) {
      const retryAfter = Math.ceil(60 / limit);
      c.header('Retry-After', String(retryAfter));
      return c.json({ success: false, error: 'Rate limit exceeded', code: 'RATE_LIMITED' }, 429);
    }

    bucket.tokens -= 1;
    await next();
  };
}

module.exports = { rateLimit };
