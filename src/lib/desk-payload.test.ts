import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isValidDeskPayload, resolveLock } from "./desk-payload.ts";

describe("isValidDeskPayload", () => {
  it("accepts payloads with settings and boolean lock fields", () => {
    assert.equal(
      isValidDeskPayload({
        settings: { mode: "paper", venue: "aster" },
        lock: { hasPin: false, unlocked: false },
      }),
      true,
    );
  });

  it("rejects Response objects, nullish values, and HTTP 500 JSON error objects", () => {
    assert.equal(isValidDeskPayload(undefined), false);
    assert.equal(isValidDeskPayload(null), false);
    assert.equal(isValidDeskPayload(new Response("<html></html>", { status: 200 })), false);
    assert.equal(
      isValidDeskPayload({ status: 500, unhandled: true, message: "HTTPError" }),
      false,
    );
    assert.equal(isValidDeskPayload({ settings: { mode: "paper" } }), false);
    assert.equal(isValidDeskPayload({ settings: { mode: "paper" }, lock: {} }), false);
  });
});

describe("resolveLock", () => {
  it("returns lock directly when present", () => {
    assert.deepEqual(
      resolveLock({
        settings: { hasPin: false, unlocked: false },
        lock: { hasPin: true, unlocked: true },
      }),
      { hasPin: true, unlocked: true },
    );
  });

  it("falls back to settings flags when lock is missing", () => {
    assert.deepEqual(
      resolveLock({
        settings: { hasPin: true, unlocked: false },
      }),
      { hasPin: true, unlocked: false },
    );
    assert.deepEqual(resolveLock(undefined), { hasPin: false, unlocked: false });
  });
});
