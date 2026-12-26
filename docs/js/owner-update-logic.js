// owner-update-logic.js - the words and choices on the one-minute update page (approved by Tanner, Dec 23, 2026).
// Plain functions, so Node can test them. The page itself is owner-update.js.

export const TEXT_MAX = 300;
export const FEELING_MAX = 80;
export const NEEDS_MAX = 120;
const DRAFT_LIFE_MS = 24 * 3600000;

/** "December", Eastern time (the same month the email will say). */
export function monthName(now = new Date()) {
  return new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "long" }).format(now);
}

/** The three questions for this one. kind: "animal" or "program"; isGroup: several animals together. */
export function questionsFor(name, kind, isGroup = false) {
  if (kind !== "animal") {
    return {
      did: `What happened at ${name} this month?`,
      feeling: "How is it going?", feelings: ["Busy", "Steady", "Growing"],
      needs: "Anything it needs?", needsPicks: ["Nothing right now", "Volunteers"],
    };
  }
  return {
    did: `What did ${name} do this month?`,
    feeling: isGroup ? "How are they doing?" : `How is ${name} feeling?`, feelings: ["Playful", "Settling in", "Resting up"],
    needs: isGroup ? "Anything they need?" : `Anything ${name} needs?`, needsPicks: ["Nothing right now", isGroup ? "Foster homes" : "A foster home"],
  };
}

/** How long emails still in the line take. days comes from the server, because there's a daily limit. */
export const whenDelivered = (days) => (days > 1 ? `over the next ${days} days` : "within a day");

export const people = (n) => `${n} sponsor${n === 1 ? "" : "s"}`;

/** "Thursday at 9am" for an update that has to wait its turn. */
export function whenLater(iso) {
  return `${new Date(iso).toLocaleDateString("en-US", { weekday: "long", timeZone: "America/New_York" })} at 9am`;
}

/** What the last screen says. result: the server's answer. */
export function doneWords(name, result) {
  if (result.scheduledFor) {
    return { end: "is all set", text: `You already sent one about ${name} today, so this one goes out ${whenLater(result.scheduledFor)}.` };
  }
  if (result.emailsOn === false) return { end: "is saved", text: "Emails aren't switched on yet, so no one was emailed." };
  const retry = "If one doesn't go through, Cover tries again by itself.";
  if (result.sponsors === null) return { end: "is on its way", text: `It goes out within a few minutes. ${retry}` };
  if (!result.sponsors) return { end: "is saved", text: `${name} has no sponsors to email right now.` };
  return { end: "is on its way", text: `${people(result.sponsors)} will get it${result.waiting ? ` ${whenDelivered(result.waitDays)}` : ""}. ${retry}` };
}

const COUNT_WORDS = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"];

/** The dogs still waiting this month (not this one), and the line above them. rows: from updates_to_write. */
export function stillToWrite(rows, justWrote = null) {
  const waiting = (rows ?? []).filter((r) => r.readers > 0 && !r.done && r.item_id !== justWrote);
  return { waiting, title: `${COUNT_WORDS[waiting.length] ?? waiting.length} more this month` };
}

// ---------- a half-written update survives the phone switching apps or signing out ----------

const draftKey = (itemId) => `cover.updateDraft.${itemId}`;

export function saveDraft(itemId, draft, storage = globalThis.localStorage, now = Date.now()) {
  try {
    storage.setItem(draftKey(itemId), JSON.stringify({ ...draft, at: now }));
  } catch {
    // private browsing: the page still works, it just can't remember
  }
}

export function loadDraft(itemId, storage = globalThis.localStorage, now = Date.now()) {
  try {
    const saved = JSON.parse(storage.getItem(draftKey(itemId)) ?? "null");
    if (!saved || now - saved.at > DRAFT_LIFE_MS) return null;
    const text = (value, max) => (typeof value === "string" ? value.slice(0, max) : "");
    return { text: text(saved.text, TEXT_MAX), feeling: text(saved.feeling, FEELING_MAX), needs: text(saved.needs, NEEDS_MAX), photoUrl: text(saved.photoUrl, 500), sentAs: saved.sentAs ?? null };
  } catch {
    return null;
  }
}

export function clearDraft(itemId, storage = globalThis.localStorage) {
  try {
    storage.removeItem(draftKey(itemId));
  } catch {
    // nothing saved
  }
}

/**
 * The key an update is posted under. The same words keep the same key, so tapping "Send" again after a lost
 * connection never posts it twice; changed words get a new one. Returns { key, words }.
 */
export function keyFor(answers, before, newKey = () => crypto.randomUUID()) {
  const words = JSON.stringify([answers.text, answers.feeling, answers.needs, answers.photoUrl]);
  return before?.words === words ? before : { key: newKey(), words };
}
