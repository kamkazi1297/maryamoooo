export type LockInfo = {
  hasPin: boolean;
  unlocked: boolean;
};

type SettingsLike = {
  hasPin?: unknown;
  unlocked?: unknown;
} | null | undefined;

type DeskLike = {
  settings?: SettingsLike;
  lock?: Partial<LockInfo> | null | undefined;
} | null | undefined;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (typeof Response !== "undefined" && value instanceof Response) return false;
  return true;
}

/**
 * Guard against non-serialized serverFn error payloads (e.g. HTTP 500 JSON or
 * proxy HTML `Response` objects that `@tanstack/start-client-core`'s fetcher
 * resolves instead of throwing).
 */
export function isValidDeskPayload(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  if (!isPlainRecord(value.settings)) return false;
  if (!isPlainRecord(value.lock)) return false;
  return (
    typeof value.lock.unlocked === "boolean" &&
    typeof value.lock.hasPin === "boolean"
  );
}

export function resolveLock(data: DeskLike): LockInfo {
  const lock = data?.lock;
  if (lock && typeof lock.unlocked === "boolean" && typeof lock.hasPin === "boolean") {
    return { hasPin: lock.hasPin, unlocked: lock.unlocked };
  }
  return {
    hasPin: Boolean(lock?.hasPin ?? data?.settings?.hasPin),
    unlocked: Boolean(lock?.unlocked ?? data?.settings?.unlocked),
  };
}
