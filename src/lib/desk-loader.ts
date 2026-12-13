import { getDesk, getJournal } from "@/lib/server/functions";
import { isValidDeskPayload } from "@/lib/desk-payload";

export type DeskPayload = Awaited<ReturnType<typeof getDesk>>;
export type JournalPayload = Awaited<ReturnType<typeof getJournal>>;

let lastDesk: DeskPayload | null = null;
let lastJournal: JournalPayload | null = null;

async function fetchWithRetry<T>(
  fetcher: () => Promise<T>,
  fallback: T | null,
  errorMessage: string,
): Promise<T> {
  const isBrowser = typeof window !== "undefined";
  const attempts = isBrowser ? 3 : 1;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetcher();
      if (isValidDeskPayload(res)) return res;
    } catch {
      /* retry transient network / dev-server restart errors */
    }
    if (i + 1 < attempts) {
      await new Promise((r) => setTimeout(r, 350 * (i + 1)));
    }
  }
  if (isBrowser && fallback && isValidDeskPayload(fallback)) {
    return fallback;
  }
  throw new Error(errorMessage);
}

export async function loadDesk(): Promise<DeskPayload> {
  const res = await fetchWithRetry(
    () => getDesk(),
    lastDesk,
    "Desk data unavailable (unexpected server response). Reload the page to reconnect.",
  );
  if (typeof window !== "undefined") lastDesk = res;
  return res;
}

export async function loadJournal(): Promise<JournalPayload> {
  const res = await fetchWithRetry(
    () => getJournal(),
    lastJournal,
    "Journal data unavailable (unexpected server response). Reload the page to reconnect.",
  );
  if (typeof window !== "undefined") lastJournal = res;
  return res;
}
