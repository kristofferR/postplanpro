import { clientIp } from "./client-ip.js";
import { sha256 } from "./crypto.js";

const MAX_CLIENTS = 4096;

// Each map has a single retention period, ordered by expiry.
function remember(buckets, key, value, now) {
  buckets.delete(key);
  for (const [oldest, bucket] of buckets) {
    if (bucket.expiresAt > now && buckets.size < MAX_CLIENTS) break;
    buckets.delete(oldest);
  }
  buckets.set(key, value);
}

export function createRateLimiter({ windowMs, max, key, onLimit }) {
  const buckets = new Map();
  return function rateLimiter(req, res, next) {
    const now = Date.now();
    const identity = key ? key(req) : req.auth?.id || clientIp(req);
    const current = buckets.get(identity);

    if (!current || current.expiresAt <= now) {
      remember(buckets, identity, { count: 1, expiresAt: now + windowMs }, now);
      return next();
    }

    current.count += 1;
    if (current.count > max) {
      res.setHeader("Retry-After", String(Math.ceil((current.expiresAt - now) / 1000)));
      res.status(429);
      if (onLimit) return onLimit(req, res);
      return res.json({ ok: false, error: "Upload rate limit exceeded." });
    }

    next();
  };
}

const MINUTE = 60_000;
const COOLDOWNS = [MINUTE, 5 * MINUTE, 30 * MINUTE];
const MAX_ACTIVE_READS = 32;

// Only unresolved references count. Reloads, stale versions and missing
// assets in an otherwise valid draft aren't evidence of guessing links.
export function createReadLimiter() {
  const clients = new Map();
  const active = new Map();
  return handler => async (req, res, next) => {
    const ip = clientIp(req);
    const now = Date.now();
    const blockedUntil = clients.get(ip)?.blockedUntil;
    const pending = active.get(ip) || 0;
    if (blockedUntil > now || pending >= MAX_ACTIVE_READS) {
      const retry = blockedUntil > now ? Math.ceil((blockedUntil - now) / 1000) : 1;
      res.setHeader("Retry-After", String(retry));
      return res.status(429).json({ ok: false, error: "Too many requests." });
    }

    req.recordReadMiss = (kind, ref) => {
      // Re-read after the lookup so simultaneous misses share one bucket.
      const time = Date.now();
      let client = clients.get(ip);
      if (client?.blockedUntil > time) return;
      if (!client || client.expiresAt <= time) {
        client = { misses: new Map(), strikes: 0, blockedUntil: 0 };
      }
      for (const [id, seen] of client.misses) {
        if (seen <= time - MINUTE) client.misses.delete(id);
      }
      // Keep neither share tokens nor unbounded user-provided strings.
      client.misses.set(sha256(kind + ":" + ref), time);
      if (client.misses.size >= 16) {
        client.blockedUntil = time + COOLDOWNS[Math.min(client.strikes, COOLDOWNS.length - 1)];
        client.strikes++;
        client.misses.clear();
      }
      client.expiresAt = time + 60 * MINUTE;
      remember(clients, ip, client, time);
    };
    // Closing the HTTP connection doesn't cancel a pending database query.
    active.set(ip, pending + 1);
    try {
      return await handler(req, res, next);
    } finally {
      const remaining = active.get(ip) - 1;
      if (remaining) active.set(ip, remaining);
      else active.delete(ip);
    }
  };
}
