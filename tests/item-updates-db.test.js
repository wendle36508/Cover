// Tests for the item-updates migration: owners post an update, at most one email per dog per day,
// extras scheduled for the next free morning (9am Eastern). Run with: npm test
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { freshDatabase, runAs } from "./support/database.js";

const OWNER = "11111111-1111-1111-1111-111111111111";
const OTHER_OWNER = "33333333-3333-3333-3333-333333333333";

let db;
let rescue;
let bella;
let max;
let other;

const post = (userId, item, text, photo = null) =>
  runAs(db, "authenticated", userId, `select update_id, send_now, to_char(send_after at time zone 'America/New_York', 'YYYY-MM-DD"T"HH24:MI') as local from public.post_update($1, $2, $3)`, [item, text, photo]);
const easternToday = async () => (await db.query("select (now() at time zone 'America/New_York')::date::text as d")).rows[0].d;
const dayPlus = (isoDate, days) => new Date(Date.parse(`${isoDate}T12:00:00Z`) + days * 86400000).toISOString().slice(0, 10);

before(async () => {
  db = await freshDatabase();
  rescue = (await db.query("insert into public.nonprofits (slug, name, kind, is_live) values ('harbor-paws', 'Harbor Paws', 'animal', true) returning id")).rows[0].id;
  const pantry = (await db.query("insert into public.nonprofits (slug, name) values ('pantry', 'Pantry') returning id")).rows[0].id;
  [bella, max] = (await db.query("insert into public.follow_items (nonprofit_id, name) values ($1, 'Bella'), ($1, 'Max') returning id", [rescue])).rows.map((r) => r.id);
  other = (await db.query("insert into public.follow_items (nonprofit_id, name) values ($1, 'Shelves') returning id", [pantry])).rows[0].id;
  await db.query("insert into auth.users (id) values ($1), ($2)", [OWNER, OTHER_OWNER]);
  await db.query("insert into public.staff (user_id, nonprofit_id, role) values ($1, $2, 'owner'), ($3, $4, 'owner')", [OWNER, rescue, OTHER_OWNER, pantry]);
});

after(async () => {
  await db?.close();
});

test("the first update today goes out now", async () => {
  const { rows } = await post(OWNER, bella, "  Bella   learned to sit today!  ");
  assert.equal(rows[0].send_now, true);
  const saved = (await db.query("select body, status from public.item_updates where id = $1", [rows[0].update_id])).rows[0];
  assert.deepEqual(saved, { body: "Bella learned to sit today!", status: "queued" });
});

test("a second update the same day waits for tomorrow 9am Eastern, a third for the day after", async () => {
  const today = await easternToday();
  const second = (await post(OWNER, bella, "Second one")).rows[0];
  assert.equal(second.send_now, false);
  assert.equal(second.local, `${dayPlus(today, 1)}T09:00`);
  const third = (await post(OWNER, bella, "Third one")).rows[0];
  assert.equal(third.local, `${dayPlus(today, 2)}T09:00`);
});

test("each dog has its own daily limit", async () => {
  assert.equal((await post(OWNER, max, "Max had a bath")).rows[0].send_now, true);
});

test("a failed send doesn't use up the day", async () => {
  await db.query("update public.item_updates set status = 'failed' where item_id = $1", [max]);
  assert.equal((await post(OWNER, max, "Trying again")).rows[0].send_now, true);
});

test("only this nonprofit's team can post, and only good input", async () => {
  await assert.rejects(post(OTHER_OWNER, bella, "Hi"), /Only this nonprofit's team/);
  await assert.rejects(post(OWNER, other, "Hi"), /Only this nonprofit's team/);
  await assert.rejects(runAs(db, "anon", null, "select * from public.post_update($1, 'x')", [bella]), /permission denied/);
  await assert.rejects(post(OWNER, bella, "   "), /sentence or two/);
  await assert.rejects(post(OWNER, bella, "x".repeat(301)), /sentence or two/);
  await assert.rejects(post(OWNER, bella, "Hi", "javascript:alert(1)"), /photo/);
});

test("finished dogs can't get updates", async () => {
  await db.query("update public.follow_items set status = 'finished' where id = $1", [max]);
  await assert.rejects(post(OWNER, max, "Hi"), /isn't on your page/);
});

test("updates are readable by that team only and written only through post_update", async () => {
  assert.ok((await runAs(db, "authenticated", OWNER, "select * from public.item_updates")).rows.length >= 4);
  assert.equal((await runAs(db, "authenticated", OTHER_OWNER, "select * from public.item_updates")).rows.length, 0);
  await assert.rejects(
    runAs(db, "authenticated", OWNER, "insert into public.item_updates (nonprofit_id, item_id, body, send_after) values ($1, $2, 'x', now())", [rescue, bella]),
    /permission denied/,
  );
});

// ---------- the one-minute update (Dec 23, 2026) ----------

const call = (userId, sql, params) => runAs(db, "authenticated", userId, sql, params);
const asServer = async (sql, params) => (await runAs(db, "service_role", null, sql, params)).rows;
const readersOf = async (item) => (await asServer("select public.update_readers($1) as r", [item]))[0].r;
async function newItem(name) {
  return (await db.query("insert into public.follow_items (nonprofit_id, name) values ($1, $2) returning id", [rescue, name])).rows[0].id;
}
async function sponsorOf(item, first, extra = {}) {
  const row = { nonprofit_id: rescue, item_id: item, first_name: first, email: `${first.toLowerCase()}@example.com`, monthly_cents: 2500, amount_cents: 2500, interval: "month", status: "active", ...extra };
  const keys = Object.keys(row);
  return (await db.query(`insert into public.sponsors (${keys.join(", ")}) values (${keys.map((_, i) => `$${i + 1}`).join(", ")}) returning id`, Object.values(row))).rows[0].id;
}

test("the two short answers are optional, tidied, and kept short", async () => {
  const falkor = await newItem("Falkor");
  const { rows } = await call(OWNER, "select * from public.post_update($1, 'Found a stick', null, '  Playful ', '')", [falkor]);
  const saved = (await db.query("select feeling, needs from public.item_updates where id = $1", [rows[0].update_id])).rows[0];
  assert.deepEqual(saved, { feeling: "Playful", needs: null });
  await assert.rejects(call(OWNER, "select * from public.check_update($1, 'Hi', null, $2)", [falkor, "x".repeat(81)]), /few words/);
  await assert.rejects(call(OWNER, "select * from public.check_update($1, 'Hi', null, null, $2)", [falkor, "x".repeat(121)]), /few words/);
});

test("looking at the email first saves nothing, and only the team can look", async () => {
  const luna = await newItem("Luna");
  const { rows } = await call(OWNER, "select * from public.check_update($1, 'Hi')", [luna]);
  assert.equal(rows[0].send_now, true);
  assert.equal((await db.query("select count(*)::int as n from public.item_updates where item_id = $1", [luna])).rows[0].n, 0);
  await assert.rejects(call(OTHER_OWNER, "select * from public.check_update($1, 'Hi')", [luna]), /Only this nonprofit's team/);
  await assert.rejects(call(OTHER_OWNER, "select * from public.updates_to_write($1)", [rescue]), /Only this nonprofit's team/);
  for (const fn of ["update_readers", "update_rows"]) await assert.rejects(call(OWNER, `select public.${fn}($1)`, [luna]), /permission denied/);
  await assert.rejects(runAs(db, "anon", null, "select * from public.updates_to_write($1)", [rescue]), /permission denied/);
});

test("tapping Send twice posts one update, and a key can't be used to reach someone else's", async () => {
  const daisy = await newItem("Daisy");
  const key = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const send = (user, item) => call(user, "select * from public.post_update($1, 'Hi', null, null, null, $2)", [item, key]);
  const [first, again] = [(await send(OWNER, daisy)).rows[0], (await send(OWNER, daisy)).rows[0]];
  assert.equal(first.update_id, key);
  assert.deepEqual([again.update_id, again.send_now], [key, true]);
  assert.equal((await db.query("select count(*)::int as n from public.item_updates where item_id = $1", [daisy])).rows[0].n, 1);
  await assert.rejects(send(OTHER_OWNER, other), /Only this nonprofit's team/);
  await assert.rejects(send(OWNER, bella), /Only this nonprofit's team/, "a key belongs to one dog");
});

test("who an update reaches: people paying, with updates on and an address that works", async () => {
  const rex = await newItem("Rex");
  await sponsorOf(rex, "Active");
  await sponsorOf(rex, "Late", { status: "past_due" });
  await sponsorOf(rex, "Quiet", { updates_off: true });
  await sponsorOf(rex, "Gone", { status: "canceled" });
  await sponsorOf(rex, "Once", { status: "gave_once", interval: "once" });
  await sponsorOf(rex, "Bounced");
  await sponsorOf(rex, "Giver", { gift_name: "Mom", gift_email: "mom@example.com" });
  await db.query("insert into public.email_suppressions (email, reason) values ('bounced@example.com', 'bounced')");
  assert.equal((await db.query("select updates_to_one_time as v from public.cover_settings")).rows[0].v, true, "on from the start");
  await db.query("update public.cover_settings set updates_to_one_time = false");
  const names = async () => (await readersOf(rex)).map((r) => r.first_name).sort();
  assert.deepEqual(await names(), ["Active", "Late"], "a gift waits until its own email has gone out");
  await db.query("update public.sponsors set gift_sent_at = now() where first_name = 'Giver'");
  assert.deepEqual(await names(), ["Active", "Giver", "Late"]);
  await db.query("update public.cover_settings set updates_to_one_time = true");
  assert.deepEqual(await names(), ["Active", "Giver", "Late", "Once"], "people who gave once, only when the setting is on");
  const row = (await call(OWNER, "select * from public.updates_to_write($1)", [rescue])).rows.find((r) => r.name === "Rex");
  assert.deepEqual([row.readers, row.done], [4, false]);
  await call(OWNER, "select * from public.post_update($1, 'Hi')", [rex]);
  assert.equal((await call(OWNER, "select * from public.updates_to_write($1)", [rescue])).rows.find((r) => r.name === "Rex").done, true);
});

test("picking a new buddy starts their time together over", async () => {
  const [oldDog, newDog] = [await newItem("Old"), await newItem("New")];
  const id = await sponsorOf(oldDog, "Mover", { created_at: "2026-08-01T12:00:00Z", item_since: "2026-08-01T12:00:00Z" });
  await db.query("update public.sponsors set updated_at = now() where id = $1", [id]);
  assert.equal(new Date((await readersOf(oldDog))[0].item_since).toISOString(), "2026-08-01T12:00:00.000Z", "other changes don't touch it");
  await db.query("insert into public.sponsor_emails (nonprofit_id, sponsor_id, item_id, kind, status) values ($1, $2, $3, 'update', 'sent')", [rescue, id, oldDog]);
  assert.equal((await readersOf(oldDog))[0].had_update, true);
  await db.query("update public.sponsors set item_id = $2 where id = $1", [id, newDog]);
  const moved = (await readersOf(newDog))[0];
  assert.ok(Date.now() - new Date(moved.item_since).getTime() < 60000);
  assert.equal(moved.had_update, false, "their first update about the new one");
});
