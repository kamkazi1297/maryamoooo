import { getDesk, getJournal } from "@/lib/server/functions";
import { isValidDeskPayload } from "@/lib/desk-payload";

export type DeskPayload = Awaited<ReturnType<typeof getDesk>>;
export type JournalPayload = Awaited<ReturnType<typeof getJournal>>;

export async function loadDesk(): Promise<DeskPayload> {
  const res = await getDesk();
  if (!isValidDeskPayload(res)) {
    throw new Error("Desk data unavailable (unexpected server response). Reload the page to reconnect.");
  }
  return res;
}

export async function loadJournal(): Promise<JournalPayload> {
  const res = await getJournal();
  if (!isValidDeskPayload(res)) {
    throw new Error("Journal data unavailable (unexpected server response). Reload the page to reconnect.");
  }
  return res;
}
