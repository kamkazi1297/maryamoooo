import type { VenueId } from "../engine/types.ts";

export const DEFAULT_COOLDOWN_MS = 60_000;
const MAX_COOLDOWN_MS = 300_000;

export class RateLimitError extends Error {
  readonly status: number;
  readonly retryAfterMs: number;
  readonly venue?: VenueId;

  constructor(message: string, opts?: { status?: number; retryAfterMs?: number; venue?: VenueId }) {
    super(message);
    this.name = "RateLimitError";
    this.status = opts?.status ?? 429;
    this.retryAfterMs = clampCooldown(opts?.retryAfterMs ?? DEFAULT_COOLDOWN_MS);
    this.venue = opts?.venue;
  }
}

function clampCooldown(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return DEFAULT_COOLDOWN_MS;
  return Math.min(MAX_COOLDOWN_MS, Math.max(10_000, Math.round(ms)));
}

export function parseRetryAfterMs(header: string | null | undefined, fallback = DEFAULT_COOLDOWN_MS): number {
  if (!header) return clampCooldown(fallback);
  const secs = Number(header.trim());
  if (Number.isFinite(secs) && secs > 0) return clampCooldown(secs * 1000);
  const when = Date.parse(header);
  if (Number.isFinite(when)) return clampCooldown(when - Date.now());
  return clampCooldown(fallback);
}

export function isRateLimitError(err: unknown): err is RateLimitError {
  if (err instanceof RateLimitError) return true;
  if (err instanceof Error) {
    return /\b(429|418)\b|rate[- ]?limit/i.test(err.message);
  }
  return false;
}

const venueCooldownUntil = new Map<VenueId, number>();

export function markVenueCooldown(venue: VenueId, retryAfterMs = DEFAULT_COOLDOWN_MS, now = Date.now()): number {
  const until = now + clampCooldown(retryAfterMs);
  const prev = venueCooldownUntil.get(venue) ?? 0;
  const next = Math.max(prev, until);
  venueCooldownUntil.set(venue, next);
  return next;
}

export function venueCooldownRemainingMs(venue: VenueId, now = Date.now()): number {
  const until = venueCooldownUntil.get(venue) ?? 0;
  if (until <= now) {
    venueCooldownUntil.delete(venue);
    return 0;
  }
  return until - now;
}

export function clearVenueCooldown(venue?: VenueId) {
  if (venue) venueCooldownUntil.delete(venue);
  else venueCooldownUntil.clear();
}
