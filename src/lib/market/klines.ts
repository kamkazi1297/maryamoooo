import { TF_MS, type Bar, type KlineTf, type VenueId } from "@/lib/engine/types";
import { isRateLimitError, markVenueCooldown, RateLimitError, venueCooldownRemainingMs } from "./cooldown";
import { fetchVenueKlines } from "./venues";

type Entry = { at: number; bucket: number; ms: number; bars: Bar[] };

const cache = new Map<string, Entry>();
const inflight = new Map<string, Promise<Bar[]>>();
const CACHE_CAP = 12_000;

function pruneCache(now: number) {
  for (const [k, entry] of cache) {
    if (entry.bucket < Math.floor(now / entry.ms)) {
      cache.delete(k);
    }
  }
  while (cache.size > CACHE_CAP) {
    const first = cache.keys().next().value;
    if (!first) break;
    cache.delete(first);
  }
}

/** Cache is keyed by venue + bar-open so a Hyperliquid close never reuses a Binance candle. */
export async function fetchKlinesCached(
  symbol: string,
  tf: KlineTf,
  limit = 360,
  venue: VenueId = "paper",
): Promise<Bar[]> {
  const ms = TF_MS[tf];
  const now = Date.now();
  const bucket = Math.floor(now / ms);
  const key = `${venue}:${symbol}:${tf}:${limit}:${bucket}`;
  const hit = cache.get(key);
  if (hit) return hit.bars;

  const cooling = venueCooldownRemainingMs(venue, now);
  if (cooling > 0) {
    throw new RateLimitError(`${venue} rate-limit cooldown`, { status: 429, retryAfterMs: cooling, venue });
  }

  const pending = inflight.get(key);
  if (pending) return pending;

  const job = (async () => {
    try {
      const bars = await fetchVenueKlines(venue, symbol, tf, limit);
      if (bars.length) {
        const storedAt = Date.now();
        cache.set(key, { at: storedAt, bucket, ms, bars });
        if (cache.size > CACHE_CAP) pruneCache(storedAt);
      }
      return bars;
    } catch (err) {
      if (isRateLimitError(err)) {
        markVenueCooldown(venue, err.retryAfterMs);
      }
      throw err;
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, job);
  return job;
}
