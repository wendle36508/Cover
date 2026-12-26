// Tests for the one-minute update page: its words, what it remembers, and the trip through sign-in.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { isItemId, rememberWantedUpdate, takeWantedUpdate, updatePageUrl } from "../docs/js/next-update.js";
import { clearDraft, doneWords, keyFor, loadDraft, monthName, questionsFor, saveDraft, stillToWrite } from "../docs/js/owner-update-logic.js";

const DOG = "11111111-1111-4111-8111-111111111111";
function memory() {
  const kept = new Map();
  return { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v), removeItem: (k) => kept.delete(k) };
}
const blocked = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); }, removeItem() { throw new Error("blocked"); } };

test("the questions fit a dog, a group and a food program", () => {
  const dog = questionsFor("Falkor", "animal");
  assert.deepEqual([dog.did, dog.feeling, dog.needs], ["What did Falkor do this month?", "How is Falkor feeling?", "Anything Falkor needs?"]);
  const pantry = questionsFor("Saturday Pantry", "program");
  assert.deepEqual([pantry.did, pantry.feeling, pantry.needs], ["What happened at Saturday Pantry this month?", "How is it going?", "Anything it needs?"]);
  assert.deepEqual(pantry.feelings, ["Busy", "Steady", "Growing"]);
  assert.equal(questionsFor("Golden Oldies", "animal", true).feeling, "How are they doing?");
});

test("the last screen only says what really happened", () => {
  const say = (result) => { const w = doneWords("Falkor", result); return `${w.end}: ${w.text}`; };
  assert.match(say({ sponsors: 6, waiting: 0 }), /^is on its way: 6 sponsors will get it\. If one doesn't go through/);
  assert.match(say({ sponsors: 6, waiting: 4, waitDays: 1 }), /6 sponsors will get it within a day\./);
  assert.match(say({ sponsors: 200, waiting: 180, waitDays: 3 }), /200 sponsors will get it over the next 3 days\./);
  assert.match(say({ sponsors: null, waiting: null }), /within a few minutes/);
  assert.match(say({ sponsors: 0 }), /^is saved: Falkor has no sponsors/);
  assert.match(say({ emailsOn: false, sponsors: 0 }), /aren't switched on yet/);
  assert.match(say({ sent: false, scheduledFor: "2026-12-24T14:00:00Z" }), /^is all set: You already sent one about Falkor today, so this one goes out Thursday at 9am\.$/);
});

test("who's left this month: not done, with sponsors, and not the one just written", () => {
  const rows = [{ item_id: "a", readers: 6, done: false }, { item_id: "b", readers: 4, done: false }, { item_id: "c", readers: 0, done: false }, { item_id: "d", readers: 2, done: true }];
  const left = stillToWrite(rows, "a");
  assert.deepEqual([left.title, left.waiting.map((r) => r.item_id)], ["One more this month", ["b"]]);
  assert.equal(stillToWrite(rows).title, "Two more this month");
  assert.deepEqual(stillToWrite(null).waiting, []);
  assert.equal(monthName(new Date("2027-01-01T03:00:00Z")), "December", "Eastern time, like the email");
});

test("a half-written update is kept for a day, per dog, and forgotten once sent", () => {
  const storage = memory();
  saveDraft(DOG, { text: "Found a stick", feeling: "Playful", needs: "", photoUrl: "https://x/p.jpg", sentAs: { key: "k", words: "w" } }, storage, 1000);
  assert.equal(loadDraft(DOG, storage, 2000).text, "Found a stick");
  assert.equal(loadDraft("another", storage, 2000), null);
  assert.equal(loadDraft(DOG, storage, 1000 + 25 * 3600000), null);
  clearDraft(DOG, storage);
  assert.equal(loadDraft(DOG, storage, 2000), null);
  saveDraft(DOG, {}, blocked); // private browsing never breaks the page
  assert.equal(loadDraft(DOG, blocked), null);
});

test("the same words keep the same key, so a second tap can't post twice", () => {
  let n = 0;
  const next = () => `key${(n += 1)}`;
  const words = { text: "Hi", feeling: "", needs: "", photoUrl: "" };
  const first = keyFor(words, null, next);
  assert.equal(keyFor(words, first, next).key, "key1");
  assert.equal(keyFor({ ...words, text: "Hello" }, first, next).key, "key2");
});

test("signing in first brings them back to the same dog, once, and nowhere else", () => {
  const storage = memory();
  rememberWantedUpdate(DOG, storage, 1000);
  assert.equal(takeWantedUpdate(storage, 2000), DOG);
  assert.equal(takeWantedUpdate(storage, 2000), null, "only once");
  rememberWantedUpdate(DOG, storage, 1000);
  assert.equal(takeWantedUpdate(storage, 1000 + 3 * 3600000), null, "not hours later");
  for (const bad of ["https://evil.example", "//evil.example", "../hq.html", null, `${DOG}&x=1`]) {
    rememberWantedUpdate(bad, storage, 1000);
    assert.equal(takeWantedUpdate(storage, 1001), null, String(bad));
    assert.equal(isItemId(bad), false);
  }
  assert.equal(takeWantedUpdate(blocked), null);
  assert.equal(updatePageUrl(DOG, ""), `update.html?item=${DOG}`);
  assert.equal(updatePageUrl("d1", "?demo=1"), "update.html?demo=1&item=d1");
});

test("the page holds everything its script looks for, and the email preview can't run scripts", () => {
  const html = readFileSync(new URL("../docs/update.html", import.meta.url), "utf8");
  const js = readFileSync(new URL("../docs/js/owner-update.js", import.meta.url), "utf8");
  for (const [, id] of js.matchAll(/\$\("([^"]+)"\)/g)) assert.ok(html.includes(`id="${id}"`), id);
  assert.match(html, /<iframe[^>]*sandbox="allow-same-origin"/);
  assert.doesNotMatch(js, /innerHTML/);
});
