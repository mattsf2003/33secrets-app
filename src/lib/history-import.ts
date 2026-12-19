import { createReplica, type HistoryState } from "./history-sync.ts";
import { historyApi, type HistoryApi } from "./history.ts";
import { sanitizePersisted } from "./store.ts";

export const guestKey = "33secrets-ai";
export const accountKey = (id: string) => guestKey + ":" + id;
type Cache = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function clearAccountDrafts(storage: Storage = sessionStorage) {
  for (let i = storage.length - 1; i >= 0; i--) {
    const key = storage.key(i);
    if (key?.startsWith(guestKey + ":")) storage.removeItem(key);
  }
}

export async function importHistory(
  account: string,
  migrate: (state: HistoryState) => Promise<void>,
  local?: Cache,
  session?: Cache,
) {
  const key = accountKey(account);
  let raw: string | null;
  try {
    local ??= localStorage;
    raw = local.getItem(key);
  } catch {
    return;
  }
  if (!raw) return;
  const parsed = JSON.parse(raw);
  if (!parsed?.state || !Array.isArray(parsed.state.threads))
    throw new Error("Unreadable advisor history");
  const saved = sanitizePersisted(parsed.state);
  await migrate(saved);
  if (local.getItem(key) === raw) local.removeItem(key);
  try {
    session ??= sessionStorage;
    if (saved.activeId && !session.getItem(key + "-active"))
      session.setItem(key + "-active", saved.activeId);
  } catch {
    /* Selection is optional. */
  }
}

// Called only by a successful new-account registration with consent.
// Move the snapshot out of guest view before any network round trip. A
// failed transfer is retried by the same account's normal legacy import.
export async function claimGuestHistory(
  account: string,
  api: HistoryApi = historyApi(account),
  local?: Cache,
  session?: Cache,
) {
  const key = accountKey(account);
  try {
    local ??= localStorage;
  } catch {
    return;
  }
  const raw = local.getItem(guestKey);
  if (!raw) return;
  if (local.getItem(key)) throw new Error("Account history already exists");
  local.setItem(key, raw);
  local.removeItem(guestKey);
  try {
    session ??= sessionStorage;
    for (const suffix of [
      "-checkout-draft",
      "-pending-memory",
      "-last-prompt",
    ]) {
      const value = session.getItem(guestKey + suffix);
      if (value && suffix !== "-last-prompt")
        session.setItem(key + suffix, value);
      session.removeItem(guestKey + suffix);
    }
  } catch {
    /* A missing draft must not prevent importing saved chats. */
  }
  const replica = createReplica(
    api,
    { getState: () => sanitizePersisted({}), setState: () => {} },
    () => {},
  );
  await importHistory(account, replica.migrate, local, session);
}
