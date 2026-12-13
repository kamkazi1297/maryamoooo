import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  RateLimitError,
  clearVenueCooldown,
  isRateLimitError,
  markVenueCooldown,
  parseRetryAfterMs,
  venueCooldownRemainingMs,
} from "./cooldown.ts";

describe("venue cooldown", () => {
  it("detects RateLimitError and 429/418 errors", () => {
    assert.equal(isRateLimitError(new RateLimitError("market 429")), true);
    assert.equal(isRateLimitError(new Error("kline 429")), true);
    assert.equal(isRateLimitError(new Error("market 418")), true);
    assert.equal(isRateLimitError(new Error("market 404")), false);
  });

  it("parses Retry-After seconds and clamps bounds", () => {
    assert.equal(parseRetryAfterMs("26"), 26_000);
    assert.equal(parseRetryAfterMs("216"), 216_000);
    assert.equal(parseRetryAfterMs("2"), 10_000);
    assert.equal(parseRetryAfterMs(null), 60_000);
  });

  it("tracks per-venue cooldown and clears on expiry", () => {
    clearVenueCooldown();
    const t0 = Date.UTC(2026, 0, 1, 12, 0, 0);
    markVenueCooldown("aster", 45_000, t0);
    assert.equal(venueCooldownRemainingMs("aster", t0 + 10_000), 35_000);
    assert.equal(venueCooldownRemainingMs("hyperliquid", t0 + 10_000), 0);
    assert.equal(venueCooldownRemainingMs("aster", t0 + 50_000), 0);
  });
});
