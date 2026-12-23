// next-update.js - remembers which dog's update page someone was headed to while they sign in.
// Only the dog's id is kept, on this device, for two hours, so it can't send anyone to another site.

const KEY = "cover.wantedUpdate";
const LIFE_MS = 2 * 3600000;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isItemId = (value) => ID.test(value ?? "");

/** The page for writing one dog's (or program's) update. Keeps ?demo=1 when showing the sample dashboard. */
export function updatePageUrl(itemId, search = globalThis.location?.search ?? "") {
  const demo = new URLSearchParams(search).get("demo") === "1";
  return `update.html?${demo ? "demo=1&" : ""}item=${encodeURIComponent(itemId)}`;
}

export function rememberWantedUpdate(itemId, storage = globalThis.localStorage, now = Date.now()) {
  if (!isItemId(itemId)) return;
  try {
    storage.setItem(KEY, JSON.stringify({ itemId, at: now }));
  } catch {
    // private browsing: they'll land on the dashboard instead
  }
}

/** The dog they were headed to, once (then it's forgotten), or null. */
export function takeWantedUpdate(storage = globalThis.localStorage, now = Date.now()) {
  try {
    const saved = JSON.parse(storage.getItem(KEY) ?? "null");
    storage.removeItem(KEY);
    return saved && isItemId(saved.itemId) && now - saved.at < LIFE_MS ? saved.itemId : null;
  } catch {
    return null;
  }
}
