// Tests for the payment recovery migration: the card clock on each sponsor, which card emails are
// due (first notice, 7-day reminder, goodbye), which gifts the nightly check closes, and the email
// log's kinds. Run with: npm test
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";

import { freshDatabase, runAs } from "./support/database.js";

const ADMIN = "11111111-1111-1111-1111-111111111111";
const OWNER = "22222222-2222-2222-2222-222222222222";
let db;
let rescue;
let practice;

const server = (sql, params) => runAs(db, "service_role", null, sql, params);
const due = async () => (await server("select sponsor_id, stage from public.card_notices_due()")).rows.map((r) => [r.sponsor_id, r.stage]);
const row = async (id) => (await db.query("select * from public.sponsors where id = $1", [id])).rows[0];

async function sponsor(nonprofit, status = "active", name = "Sarah") {
  const result = await db.query(
    "insert into public.sponsors (nonprofit_id, first_name, email, monthly_cents, status, stripe_subscription_id) values ($1, $2, 'sarah@example.com', 2500, $3, $4) returning id",
    [nonprofit, name, status, `sub_${Math.random().toString(36).slice(2)}`],
  );
  return result.rows[0].id;
}

/** Pretend the card first failed `days` ago (and the first notice went out `noticeDays` ago, if given). */
async function backdate(id, days, noticeDays = null) {
  await db.query("update public.sponsors set card_failed_at = now() - make_interval(days => $2) where id = $1", [id, days]);
  if (noticeDays !== null) {
    await db.query("update public.sponsors set card_notice = 1, card_notice_at = now() - make_interval(days => $2) where id = $1", [id, noticeDays]);
  }
}

before(async () => {
  db = await freshDatabase();
  rescue = (await db.query("insert into public.nonprofits (slug, name, kind, is_live) values ('rescue', 'Rescue', 'animal', true) returning id")).rows[0].id;
  practice = (await db.query("insert into public.nonprofits (slug, name, is_live, is_test) values ('practice', 'Practice', true, true) returning id")).rows[0].id;
  await db.query("insert into auth.users (id) values ($1), ($2)", [ADMIN, OWNER]);
  await db.query("insert into public.cover_admins (user_id) values ($1)", [ADMIN]);
});

beforeEach(async () => {
  await db.query("delete from public.sponsors");
});

after(async () => {
  await db?.close();
});

test("the card clock starts when a gift's card fails and clears when it pays again", async () => {
  const id = await sponsor(rescue);
  await server("update public.sponsors set status = 'past_due', card_attempts = 1 where id = $1", [id]);
  const failing = await row(id);
  assert.ok(failing.card_failed_at, "clock started");
  const started = failing.card_failed_at.getTime();

  await server("update public.sponsors set status = 'past_due', card_attempts = 3 where id = $1", [id]);
  assert.equal((await row(id)).card_failed_at.getTime(), started, "a second failure keeps the first date");
  assert.equal((await row(id)).card_attempts, 3);

  await server("update public.sponsors set card_notice = 1, card_notice_at = now() where id = $1", [id]);
  await server("update public.sponsors set status = 'active' where id = $1", [id]);
  const fixed = await row(id);
  assert.deepEqual([fixed.card_failed_at, fixed.card_attempts, fixed.card_notice, fixed.card_notice_at], [null, 0, 0, null]);
});

test("first notice right away, reminder on day 7, never two back to back", async () => {
  const id = await sponsor(rescue, "past_due");
  await server("update public.sponsors set status = 'past_due' where id = $1", [id]);
  await backdate(id, 0);
  assert.deepEqual(await due(), [[id, 1]], "first notice is due as soon as the card fails");

  await backdate(id, 3, 3);
  assert.deepEqual(await due(), [], "nothing more until day 7");
  await backdate(id, 7, 7);
  assert.deepEqual(await due(), [[id, 2]], "reminder on day 7");
  await backdate(id, 8, 1);
  assert.deepEqual(await due(), [], "a first notice that went out late isn't followed by a reminder the next day");

  await server("update public.sponsors set card_notice = 2 where id = $1", [id]);
  await backdate(id, 12);
  assert.deepEqual(await due(), [], "only one reminder");
});

test("the goodbye goes once, only for gifts that ended because of the card", async () => {
  const card = await sponsor(rescue, "canceled");
  await db.query("update public.sponsors set ended_reason = 'card_failed', card_notice = 2 where id = $1", [card]);
  const donor = await sponsor(rescue, "canceled", "Pat");
  assert.deepEqual(await due(), [[card, 3]]);
  await server("update public.sponsors set card_notice = 3 where id = $1", [card]);
  assert.deepEqual(await due(), [], "sent once");
  assert.equal((await row(donor)).ended_reason, null);
  await assert.rejects(db.query("update public.sponsors set ended_reason = 'bored' where id = $1", [donor]), /check constraint/);
});

test("practice pages never get card emails or close-outs", async () => {
  const id = await sponsor(practice);
  await server("update public.sponsors set status = 'past_due' where id = $1", [id]);
  await backdate(id, 20);
  assert.deepEqual(await due(), []);
  assert.equal((await server("select * from public.card_failures_to_close(16)")).rows.length, 0);
});

test("the nightly check closes gifts whose card has failed for 16 days", async () => {
  const old = await sponsor(rescue);
  const recent = await sponsor(rescue, "active", "Pat");
  for (const id of [old, recent]) await server("update public.sponsors set status = 'past_due' where id = $1", [id]);
  await backdate(old, 17);
  await backdate(recent, 15);
  assert.deepEqual((await server("select id from public.card_failures_to_close(16)")).rows.map((r) => r.id), [old]);
});

test("only Cover's server can see card emails due or gifts to close", async () => {
  for (const sql of ["select * from public.card_notices_due()", "select * from public.card_failures_to_close(16)"]) {
    await assert.rejects(runAs(db, "anon", null, sql), /permission denied/);
    await assert.rejects(runAs(db, "authenticated", OWNER, sql), /permission denied/);
  }
});

test("the email log takes the card emails and still takes every kind it took before", async () => {
  const kinds = ["adopted", "update", "welcome", "gift", "reminder", "stripe_alert", "gift_set", "card_failed", "card_reminder", "card_closed"];
  for (const kind of kinds) {
    await server("insert into public.sponsor_emails (nonprofit_id, kind, status) values ($1, $2, 'sent')", [rescue, kind]);
  }
  await server("insert into public.sponsor_emails (kind, status) values ('manage_link', 'sent')");
  await assert.rejects(server("insert into public.sponsor_emails (nonprofit_id, kind, status) values ($1, 'card_whatever', 'sent')", [rescue]), /check constraint/);
});

test("the 15-minute sender's wake-up check can call card_notices_due", async () => {
  const result = await server("select exists (select 1 from public.card_notices_due(1)) as due");
  assert.equal(result.rows[0].due, false);
});
