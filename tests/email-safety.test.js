// Tests for the email waiting line (Dec 23, 2026): nothing is lost, nothing goes out twice, and a person
// hears about what needs one. The real migrations run in PGlite; Resend is a stand-in that remembers
// idempotency keys the way the real one does. Nothing here can send a real email.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";

import { deliverQueue, readAnswer, resendPayload } from "../supabase/functions/_shared/outbox.js";
import { isFromResend, readDeliveryEvent } from "../supabase/functions/_shared/resend-events.js";
import { freshDatabase, runAs } from "./support/database.js";

const ADMIN = "11111111-1111-1111-1111-111111111111";
const OWNER = "22222222-2222-2222-2222-222222222222";
let db;
let np;
let item;

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const count = async (sql, params) => Number((await one(`select count(*) as n from ${sql}`, params)).n);

/** The two Supabase calls deliverQueue makes, run against the test database as Cover's server. */
const client = {
  async rpc(name, args) {
    const keys = Object.keys(args);
    const values = keys.map((k) => (args[k] !== null && typeof args[k] === "object" ? JSON.stringify(args[k]) : args[k]));
    try {
      const { rows } = await runAs(db, "service_role", null, `select * from public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(", ")})`, values);
      return { data: rows, error: null };
    } catch (error) {
      return { data: null, error };
    }
  },
  from: () => ({
    update: () => ({ eq: async (_, batch) => { await db.query("update public.queued_emails set send_alone = true where batch_key = $1", [batch]); return { error: null }; } }),
  }),
};

/** A stand-in for Resend: real answers, remembers keys, refuses bad addresses, and can misbehave on request. */
function fakeResend(misbehave = () => null) {
  const inboxes = new Map();
  const keys = new Map();
  let calls = 0;
  const answer = (status, body) => new Response(JSON.stringify(body), { status });
  const fetchImpl = async (url, { headers, body }) => {
    calls += 1;
    const trouble = misbehave(calls);
    if (trouble === "offline") throw new Error("network down");
    if (typeof trouble === "object" && trouble) return answer(trouble.status, trouble.body);
    const key = headers["Idempotency-Key"];
    if (keys.has(key)) {
      const first = keys.get(key);
      return first.body === body ? answer(200, first.result) : answer(409, { name: "invalid_idempotent_request" });
    }
    const emails = [JSON.parse(body)].flat();
    if (emails.some((e) => e.to[0].includes("refuse-me"))) return answer(422, { name: "validation_error", message: "Invalid `to` field." });
    const sent = emails.map((e) => {
      inboxes.set(e.to[0], (inboxes.get(e.to[0]) ?? 0) + 1);
      return { id: randomUUID() };
    });
    const result = url.endsWith("/batch") ? { data: sent } : sent[0];
    keys.set(key, { body, result });
    if (trouble === "sent but no answer") throw new Error("timed out"); // it went out; we never heard
    return answer(200, result);
  };
  return { fetchImpl, inboxes, calls: () => calls };
}

const deliver = (resend, extra = {}) => deliverQueue({ db: client, apiKey: "re_test", supabaseUrl: "https://example.test", fetchImpl: resend.fetchImpl, pauseMs: 0, ...extra });
const setLimit = (n) => db.query("update public.cover_settings set resend_daily_limit = $1", [n]);
const makeDue = () => db.query("update public.queued_emails set send_after = now() - interval '1 minute' where batch_key is null");
const stopHalfway = () => db.query("update public.queued_emails set claimed_at = now() - interval '11 minutes' where batch_key is not null");

async function addSponsor(email, status = "active") {
  return (await one("insert into public.sponsors (nonprofit_id, item_id, first_name, email, monthly_cents, amount_cents, interval, status) values ($1, $2, 'Sam', $3, 2500, 2500, 'month', $4) returning id", [np, item, email, status])).id;
}
const email = (sponsorId, to, extra = {}) => ({
  nonprofit_id: np, sponsor_id: sponsorId, item_id: item, kind: "welcome", to_email: to, from_line: "Rescue <hello@covergiving.com>",
  subject: "Hello", html: "<p>Hi</p>", text_body: "Hi", stop_url: "https://covergiving.com/updates.html?t=abc", ...extra,
});
const queue = async (claim, emails) => (await client.rpc("queue_sponsor_emails", { claim, emails })).data[0].queue_sponsor_emails;

before(async () => {
  db = await freshDatabase();
  await db.query("insert into auth.users (id, email) values ($1, 'admin@example.com'), ($2, 'owner@example.com')", [ADMIN, OWNER]);
  await db.query("insert into public.cover_admins (user_id) values ($1)", [ADMIN]);
  np = (await one("insert into public.nonprofits (slug, name, is_live) values ('rescue', 'Rescue', true) returning id")).id;
  item = (await one("insert into public.follow_items (nonprofit_id, name) values ($1, 'Burt') returning id", [np])).id;
});
after(async () => { await db?.close(); });
beforeEach(async () => {
  await db.exec("delete from public.queued_emails; delete from public.sponsor_emails; delete from public.item_updates; delete from public.sponsors; delete from public.cover_alerts; delete from public.email_suppressions; delete from public.email_events; delete from public.stripe_events; delete from public.update_reminders; update public.cover_settings set last_send_run_at = null;");
  await setLimit(null);
});

async function welcomeCrowd(n, address = (i) => `person${i}@example.com`) {
  const emails = [];
  for (let i = 0; i < n; i += 1) emails.push(email(await addSponsor(address(i)), address(i)));
  await queue("welcome", emails);
}

// ---------- the launch-day rush ----------

test("200 people sign up at once: every one gets exactly one welcome email", async () => {
  await welcomeCrowd(200);
  const resend = fakeResend();
  assert.deepEqual(await deliver(resend), { sent: 200, waiting: 0, gaveUp: 0 });
  assert.equal(resend.inboxes.size, 200);
  assert.ok([...resend.inboxes.values()].every((n) => n === 1));
  assert.equal(await count("public.queued_emails"), 0);
  assert.equal(await count("public.sponsor_emails where status = 'sent' and provider_id is not null"), 200);
});

test("on the free plan, the 71st welcome waits and goes out the next day by itself", async () => {
  await setLimit(100);
  await welcomeCrowd(150);
  const resend = fakeResend();
  assert.equal((await deliver(resend)).sent, 70);
  assert.equal((await deliver(resend)).sent, 0, "no more today");
  assert.equal(await count("public.queued_emails"), 80, "still safely waiting");
  await db.query("update public.sponsor_emails set created_at = now() - interval '1 day'");
  assert.equal((await deliver(resend)).sent, 70);
  await db.query("update public.sponsor_emails set created_at = now() - interval '1 day'");
  assert.equal((await deliver(resend)).sent, 10);
  assert.equal(resend.inboxes.size, 150);
});

test("two runs at the same moment never take the same email, or more than today's room", async () => {
  await setLimit(100);
  await welcomeCrowd(120);
  const first = (await client.rpc("claim_queued_emails", { max_rows: 40 })).data;
  const second = (await client.rpc("claim_queued_emails", { max_rows: 40 })).data;
  const third = (await client.rpc("claim_queued_emails", { max_rows: 40 })).data;
  assert.deepEqual([first.length, second.length, third.length], [40, 30, 0]);
  assert.equal(new Set([...first, ...second].map((r) => r.id)).size, 70);
});

// ---------- things going wrong ----------

test("Resend took the batch but we never heard back: the retry doesn't send it twice", async () => {
  await welcomeCrowd(30);
  const resend = fakeResend((call) => (call === 1 ? "sent but no answer" : null));
  assert.equal((await deliver(resend)).sent, 0);
  assert.equal((await deliver(resend)).sent, 0, "the batch is left alone for 10 minutes");
  await stopHalfway();
  assert.equal((await deliver(resend)).sent, 30);
  assert.ok([...resend.inboxes.values()].every((n) => n === 1), "nobody got two");
});

test("Resend is down for hours: everyone still gets their email, once", async () => {
  await welcomeCrowd(5);
  const down = fakeResend(() => "offline");
  for (let i = 0; i < 12; i += 1) {
    await deliver(down);
    await stopHalfway();
  }
  assert.equal(await count("public.queued_emails"), 5, "none given up on");
  const back = fakeResend();
  assert.equal((await deliver(back)).sent, 5);
});

test("one bad address doesn't stop the other 49 welcomes; it's retried, then a person is told", async () => {
  await welcomeCrowd(50, (i) => (i === 7 ? "refuse-me@example.com" : `person${i}@example.com`));
  const resend = fakeResend();
  assert.deepEqual(await deliver(resend), { sent: 49, waiting: 1, gaveUp: 0 });
  for (let i = 0; i < 4; i += 1) { await makeDue(); await deliver(resend); }
  assert.equal(await count("public.queued_emails"), 0);
  assert.ok([...resend.inboxes.values()].every((n) => n === 1), "the 49 got no repeats");
  const { message } = await one("select message from public.cover_alerts");
  assert.match(message, /gave up on an email after 5 tries: "Hello" to refuse-me@example\.com/);
});

test("stopping in the middle of one-by-one sending doesn't repeat the ones already sent", async () => {
  await welcomeCrowd(6, (i) => (i === 5 ? "refuse-me@example.com" : `person${i}@example.com`));
  const resend = fakeResend((call) => (call === 4 ? "sent but no answer" : null)); // batch refused, 2 sent, 3rd unclear
  assert.equal((await deliver(resend)).sent, 2);
  await stopHalfway();
  assert.equal((await deliver(resend)).sent, 3);
  assert.equal(resend.inboxes.size, 5);
  assert.ok([...resend.inboxes.values()].every((n) => n === 1));
});

test("the limit is hit at Resend, or our key breaks: emails wait without using up their tries, and we're told", async () => {
  await welcomeCrowd(3);
  await deliver(fakeResend(() => ({ status: 429, body: { name: "daily_quota_exceeded" } })));
  assert.equal(await count("public.queued_emails where attempts = 0 and batch_key is null and send_after > now()"), 3);
  await makeDue();
  await deliver(fakeResend(() => ({ status: 401, body: { name: "invalid_api_key" } })));
  assert.equal(await count("public.queued_emails where attempts = 0"), 3);
  assert.equal(await count("public.cover_alerts"), 2);
  await makeDue();
  assert.equal((await deliver(fakeResend())).sent, 3);
});

test("a batch we couldn't confirm for a day is never sent again; a person is told", async () => {
  await welcomeCrowd(2);
  await deliver(fakeResend(() => "offline"));
  await db.query("update public.queued_emails set batch_started_at = now() - interval '24 hours', claimed_at = now() - interval '5 hours'");
  const resend = fakeResend();
  assert.deepEqual(await deliver(resend), { sent: 0, waiting: 0, gaveUp: 2 });
  assert.equal(resend.calls(), 0);
  assert.equal(await count("public.cover_alerts where message like 'Cover can''t tell if an email went out%'"), 2);
});

// ---------- what the second review found (Dec 23, 2026) ----------

for (const [label, answer] of [["busy", { status: 429, body: { name: "rate_limit_exceeded" } }], ["full", { status: 429, body: { name: "daily_quota_exceeded" } }], ["blocked", { status: 403, body: {} }]]) {
  test(`we never heard back, then Resend says it's ${label}: the batch keeps its key, so nobody gets two`, async () => {
    await welcomeCrowd(3);
    const resend = fakeResend((call) => (call === 1 ? "sent but no answer" : call === 2 ? answer : null));
    await deliver(resend);
    await stopHalfway();
    await deliver(resend);
    assert.equal(await count("public.queued_emails where batch_key is not null"), 3, "still the same batch");
    await stopHalfway();
    assert.equal((await deliver(resend)).sent, 3);
    assert.deepEqual([...resend.inboxes.values()], [1, 1, 1]);
  });
}

test("the run dies after sending one by one, then Resend is busy: still one each", async () => {
  await welcomeCrowd(4, (i) => (i === 3 ? "refuse-me@example.com" : `person${i}@example.com`));
  let calls = 0;
  const resend = fakeResend((call) => { calls = call; return call === 6 ? { status: 429, body: { name: "rate_limit_exceeded" } } : null; });
  const dies = { ...client, rpc: (name, args) => (name === "finish_queued_emails" ? { data: null, error: new Error("server stopped") } : client.rpc(name, args)) };
  await assert.rejects(deliver(resend, { db: dies }), /server stopped/);
  assert.equal(calls, 5);
  for (let i = 0; i < 2; i += 1) { await stopHalfway(); await deliver(resend); }
  assert.deepEqual([...resend.inboxes.values()], [1, 1, 1]);
});

test("one batch Resend can't answer doesn't hold up later emails or Cover's alerts, and a person is told", async () => {
  await welcomeCrowd(2, (i) => `poison${i}@example.com`);
  const resend = fakeResend();
  const stuck = { ...resend, fetchImpl: (url, options) => (options.body.includes("poison") ? Promise.resolve(new Response("{}", { status: 500 })) : resend.fetchImpl(url, options)) };
  await deliver(stuck);
  await welcomeCrowd(3, (i) => `later${i}@example.com`);
  await stopHalfway();
  assert.equal((await deliver(stuck)).sent, 3);
  await db.query("update public.queued_emails set batch_started_at = now() - interval '2 hours', claimed_at = now() - interval '30 minutes' where batch_key is not null");
  await deliver(stuck);
  assert.equal(await count("public.cover_alerts"), 0, "asked again less and less often: not yet");
  await db.query("update public.queued_emails set claimed_at = now() - interval '61 minutes', batch_started_at = now() - interval '2 hours' where batch_key is not null");
  await deliver(stuck);
  assert.match((await one("select message from public.cover_alerts")).message, /hasn't given Cover a clear answer about 2 emails/);
});

test("Cover's alerts are always tried; a gift to a dead address is reported, and health goes red if an alert fails", async () => {
  await db.query("insert into public.email_suppressions (email, reason) values ('admin@example.com', 'complained'), ('grandma@example.com', 'bounced')");
  const giver = await addSponsor("giver@example.com");
  await db.query("update public.sponsors set gift_name = 'G', gift_email = 'grandma@example.com' where id = $1", [giver]);
  await queue("gift", [email(giver, "grandma@example.com", { kind: "gift", subject: "A gift for you" })]);
  await db.query("insert into public.queued_emails (kind, to_email, from_line, subject, html, text_body, stop_url, send_after) values ('cover_alert', 'admin@example.com', 'x', 'x', 'x', 'x', '', now())");
  const resend = fakeResend();
  await deliver(resend);
  assert.deepEqual([...resend.inboxes.keys()], ["admin@example.com"]);
  assert.match((await one("select message from public.cover_alerts")).message, /couldn't send "A gift for you" to grandma@example\.com/);
  assert.equal((await one("select public.email_health() as h")).h.ok, true);
  await db.query("insert into public.sponsor_emails (kind, status) values ('cover_alert', 'failed')");
  assert.equal((await one("select public.email_health() as h")).h.alerts_stuck, true);
});

test("the health check notices when the 15-minute job stops running", async () => {
  const stopped = async () => (await one("select public.email_health() as h")).h.job_stopped;
  await welcomeCrowd(2);
  await db.query("update public.queued_emails set send_after = now() - interval '3 hours'");
  assert.equal(await stopped(), true);
  await client.rpc("note_send_run", {});
  assert.equal(await stopped(), false, "it's running, so these are waiting for a reason");
});

test("a welcome or gift isn't sent to someone who canceled while it waited", async () => {
  await welcomeCrowd(1);
  await db.query("update public.sponsors set status = 'canceled'");
  assert.equal((await deliver(fakeResend())).sent, 0);
  assert.equal(await count("public.sponsor_emails where status = 'skipped'"), 1);
  assert.equal(await count("public.cover_alerts"), 0);
});

test("card emails: the same stage is never queued twice, and a new failure replaces one still waiting", async () => {
  const s = await addSponsor("c@example.com");
  const fail = () => db.query("update public.sponsors set status = 'past_due' where id = $1", [s]);
  const card = (was) => queue("card", [email(s, "c@example.com", { kind: "card_failed", stop_url: "", was_stage: was, stage: 1 })]);
  await fail();
  assert.deepEqual([await card(0), await card(1)], [1, 0]);
  await db.query("update public.sponsors set status = 'active' where id = $1", [s]);
  await fail();
  assert.equal(await card(0), 1);
  const resend = fakeResend();
  await deliver(resend);
  assert.equal(resend.inboxes.get("c@example.com"), 1);
});

test("reminders and alerts are marked in the same step that saves them, once", async () => {
  const mine = [{ ...email(null, "owner@example.com", { kind: "reminder", sponsor_id: null, item_id: null }) }];
  const send = async (about, emails = mine) => (await client.rpc("queue_owner_emails", { emails, ...about })).data?.[0].queue_owner_emails;
  assert.deepEqual([await send({ reminder_due: "2026-12-31" }), await send({ reminder_due: "2026-12-31" })], [true, false]);
  const s = await addSponsor("new@example.com");
  assert.deepEqual([await send({ nudged: [s] }), await send({ nudged: [s] })], [true, false]);
  await client.rpc("raise_alert", { alert_key: "k", alert_message: "Something broke" });
  const { id } = await one("select id from public.cover_alerts");
  const bad = await client.rpc("queue_owner_emails", { emails: [{ ...mine[0], nonprofit_id: null, kind: "cover_alert", from_line: null }], alerts: [id] });
  assert.ok(bad.error);
  assert.equal(await count("public.cover_alerts where emailed_at is null"), 1, "not saved, so not marked either");
  assert.equal(await send({ alerts: [id] }, [{ ...mine[0], nonprofit_id: null, kind: "cover_alert" }]), true);
  assert.equal(await count("public.queued_emails"), 3);
});

test("adopted: everyone owed a note is written down with the adoption, and each gets it once", async () => {
  const dog = (await one("insert into public.follow_items (nonprofit_id, name) values ($1, 'Rex') returning id", [np])).id;
  const [a, quiet] = [await addSponsor("a@example.com"), await addSponsor("quiet@example.com")];
  await db.query("update public.sponsors set item_id = $1", [dog]);
  await db.query("insert into public.staff (nonprofit_id, user_id, role) values ($1, $2, 'owner') on conflict do nothing", [np, OWNER]);
  await runAs(db, "authenticated", OWNER, "select * from public.finish_item($1, null, 'Home!')", [dog]);
  assert.equal(await count("public.notes_owed"), 2);
  assert.equal((await one("select public.email_work_due() as due")).due, true, "the job wakes up for them");
  const write = async () => (await client.rpc("queue_adoption_notes", { target_item: dog, emails: [email(a, "a@example.com", { kind: "adopted", item_id: dog })], skipped: [quiet] })).data[0].queue_adoption_notes;
  assert.deepEqual([await write(), await write()], [1, 0]);
  assert.equal(await count("public.notes_owed"), 0);
  assert.equal(await count("public.sponsor_emails where kind = 'adopted' and status = 'skipped'"), 1);
});

test("emails off: nothing is taken from the line", async () => {
  await welcomeCrowd(2);
  assert.equal((await deliver(fakeResend(), { apiKey: "" })).sent, 0);
  assert.equal(await count("public.queued_emails where batch_key is null"), 2);
});

// ---------- saving emails ----------

test("a sponsor is marked as welcomed only together with a saved email, and only once", async () => {
  const id = await addSponsor("a@example.com");
  assert.equal(await queue("welcome", [email(id, "a@example.com")]), 1);
  assert.equal(await queue("welcome", [email(id, "a@example.com")]), 0, "a second run does nothing");
  const other = await addSponsor("b@example.com");
  const broken = await client.rpc("queue_sponsor_emails", { claim: "welcome", emails: [email(other, null)] });
  assert.ok(broken.error);
  assert.equal((await one("select certificate_sent_at from public.sponsors where id = $1", [other])).certificate_sent_at, null, "still due, not lost");
});

async function postUpdate(sponsors, extra) {
  const id = (await one("insert into public.item_updates (nonprofit_id, item_id, body, send_after) values ($1, $2, 'Burt ran today', now()) returning id", [np, item])).id;
  const emails = sponsors.map(([sponsorId, to]) => email(sponsorId, to, { kind: "update", ...extra }));
  return { id, queued: (await client.rpc("queue_update_emails", { target_update: id, emails })).data[0].queue_update_emails, emails };
}

test("an update retries only the sponsors whose email failed", async () => {
  const people = [];
  for (const to of ["a@example.com", "refuse-me@example.com", "c@example.com"]) people.push([await addSponsor(to), to]);
  const { id, queued, emails } = await postUpdate(people);
  assert.equal(queued, 3);
  assert.equal((await client.rpc("queue_update_emails", { target_update: id, emails })).data[0].queue_update_emails, null, "can't be handed over twice");
  const resend = fakeResend();
  await deliver(resend);
  assert.deepEqual(await one("select status, emailed from public.item_updates where id = $1", [id]), { status: "sent", emailed: 2 });
  await db.query("update public.queued_emails set to_email = 'fixed@example.com'");
  await makeDue();
  await deliver(resend);
  assert.equal((await one("select emailed from public.item_updates where id = $1", [id])).emailed, 3);
  assert.deepEqual([...resend.inboxes.values()], [1, 1, 1]);
});

test("an update is only marked failed when every sponsor's email failed for good", async () => {
  const { id } = await postUpdate([[await addSponsor("refuse-me@example.com"), "refuse-me@example.com"]]);
  const resend = fakeResend();
  await deliver(resend);
  assert.equal((await one("select status from public.item_updates where id = $1", [id])).status, "sent", "still trying");
  for (let i = 0; i < 4; i += 1) { await makeDue(); await deliver(resend); }
  assert.equal((await one("select status from public.item_updates where id = $1", [id])).status, "failed");
});

test("someone who turned updates off, canceled, or whose address is dead is skipped while waiting", async () => {
  const off = await addSponsor("off@example.com");
  const gone = await addSponsor("gone@example.com");
  const dead = await addSponsor("Dead@Example.com");
  const fine = await addSponsor("fine@example.com");
  await postUpdate([[off, "off@example.com"], [gone, "gone@example.com"], [dead, "Dead@Example.com"], [fine, "fine@example.com"]]);
  await db.query("update public.sponsors set updates_off = true where id = $1", [off]);
  await db.query("update public.sponsors set status = 'canceled' where id = $1", [gone]);
  await db.query("insert into public.email_suppressions (email, reason) values ('dead@example.com', 'bounced')");
  const resend = fakeResend();
  assert.equal((await deliver(resend)).sent, 1);
  assert.deepEqual([...resend.inboxes.keys()], ["fine@example.com"]);
  assert.equal(await count("public.sponsor_emails where status = 'skipped'"), 3);
});

test("welcomes go before updates, and Cover's alerts still go when the day is full", async () => {
  await setLimit(100);
  const s = await addSponsor("s@example.com");
  await postUpdate([[s, "update@example.com"]]);
  await queue("welcome", [email(s, "welcome@example.com")]);
  await db.query("insert into public.sponsor_emails (nonprofit_id, kind, status) select $1, 'update', 'sent' from generate_series(1, 69)", [np]);
  const resend = fakeResend();
  await deliver(resend);
  assert.deepEqual([...resend.inboxes.keys()], ["welcome@example.com"]);
  await db.query("insert into public.queued_emails (kind, to_email, from_line, subject, html, text_body, stop_url, send_after) values ('cover_alert', 'admin@example.com', 'x', 'x', 'x', 'x', '', now())");
  await deliver(resend);
  assert.deepEqual([...resend.inboxes.keys()], ["welcome@example.com", "admin@example.com"]);
});

test("a card that was fixed while the email waited doesn't get \"didn't go through\"", async () => {
  const s = await addSponsor("s@example.com");
  await db.query("update public.sponsors set status = 'past_due' where id = $1", [s]);
  assert.equal(await queue("card", [email(s, "s@example.com", { kind: "card_failed", stop_url: "", was_stage: 0, stage: 1 })]), 1);
  assert.equal(await queue("card", [email(s, "s@example.com", { kind: "card_failed", stop_url: "", was_stage: 0, stage: 1 })]), 0);
  await db.query("update public.sponsors set status = 'active' where id = $1", [s]);
  assert.equal((await deliver(fakeResend())).sent, 0);
});

// ---------- alerts, health and HQ ----------

test("the same problem is raised once; an unfinished Stripe message is raised after an hour", async () => {
  await client.rpc("raise_alert", { alert_key: "k", alert_message: "Something broke" });
  await client.rpc("raise_alert", { alert_key: "k", alert_message: "Something broke" });
  await db.query("insert into public.stripe_events (id, type, received_at) values ('evt_new', 'invoice.paid', now()), ('evt_old', 'invoice.paid', now() - interval '2 hours')");
  await client.rpc("raise_overdue_alerts", {});
  await client.rpc("raise_overdue_alerts", {});
  const { rows } = await db.query("select key from public.cover_alerts order by id");
  assert.deepEqual(rows.map((r) => r.key), ["k", "stripe_event:evt_old"]);
});

test("the job sleeps when there's nothing to do and wakes for each kind of work", async () => {
  const due = async () => (await one("select public.email_work_due() as due")).due;
  assert.equal(await due(), false);
  const s = await addSponsor("s@example.com");
  assert.equal(await due(), true, "a welcome is due");
  await queue("welcome", [email(s, "s@example.com")]);
  assert.equal(await due(), true, "an email is waiting");
  await deliver(fakeResend());
  assert.equal(await due(), false);
  await client.rpc("raise_alert", { alert_key: "k", alert_message: "Something broke" });
  assert.equal(await due(), true, "an alert is waiting");
});

test("the outside health check is fine while emails wait for tomorrow, and fails when sending is stuck", async () => {
  const ok = async () => (await one("select public.email_health() as h")).h.ok;
  await setLimit(100);
  await welcomeCrowd(80);
  await deliver(fakeResend());
  await db.query("update public.queued_emails set created_at = now() - interval '5 hours'");
  assert.equal(await ok(), true, "waiting for tomorrow's room is normal");
  await setLimit(null);
  await deliver(fakeResend(() => "offline"));
  await db.query("update public.queued_emails set batch_started_at = now() - interval '3 hours'");
  assert.equal(await ok(), false);
});

test("only Cover's server can use these tables and functions", async () => {
  for (const [role, id] of [["anon", null], ["authenticated", OWNER]]) {
    for (const sql of ["select * from public.queued_emails", "select * from public.cover_alerts", "select * from public.email_events", "select * from public.email_suppressions",
      "select * from public.cover_settings", "select public.claim_queued_emails(1)", "select public.raise_alert('a', 'b')", "select public.email_work_due()", "select public.email_health()",
      "select public.queue_sponsor_emails('welcome', '[]')", "select public.queue_update_emails(gen_random_uuid(), '[]')", "select public.finish_queued_emails('[]')", "select public.raise_overdue_alerts()"]) {
      await assert.rejects(runAs(db, role, id, sql), /permission denied/, `${role}: ${sql}`);
    }
  }
});

test("HQ shows bounces, retries and alerts to admins only, and \"Got it\" clears an alert", async () => {
  await client.rpc("raise_alert", { alert_key: "k", alert_message: "Something broke" });
  await db.query("insert into public.email_events (id, type) values ('m1', 'email.bounced'), ('m2', 'email.delivered')");
  const health = async () => (await runAs(db, "authenticated", ADMIN, "select public.admin_reliability() as h")).rows[0].h;
  const h = await health();
  assert.equal(h.emails_bounced_7d, 1);
  assert.equal(h.email_limit, null);
  assert.equal(h.open_alerts[0].message, "Something broke");
  await assert.rejects(runAs(db, "authenticated", OWNER, "select public.admin_resolve_alert($1)", [h.open_alerts[0].id]), /Only Cover admins/);
  await runAs(db, "authenticated", ADMIN, "select public.admin_resolve_alert($1)", [h.open_alerts[0].id]);
  assert.deepEqual((await health()).open_alerts, []);
});

// ---------- Resend's answers and messages ----------

test("Resend's answers are read correctly", () => {
  assert.equal(readAnswer(200, {}), "ok");
  assert.equal(readAnswer(422, {}), "refused");
  assert.equal(readAnswer(429, { name: "rate_limit_exceeded" }), "busy");
  assert.equal(readAnswer(429, { name: "monthly_quota_exceeded" }), "full");
  assert.equal(readAnswer(403, {}), "blocked");
  assert.equal(readAnswer(409, { name: "concurrent_idempotent_requests" }), "unknown");
  assert.equal(readAnswer(409, { name: "invalid_idempotent_request" }), "mixed_up");
  assert.equal(readAnswer(503, {}), "unknown");
});

test("the unsubscribe header is there for sponsors and left out where there's no stop link", () => {
  const row = { from_line: "a", to_email: "b", subject: "c", html: "d", text_body: "e", stop_url: "https://covergiving.com/updates.html?t=a%2Bb" };
  assert.equal(resendPayload(row, "https://x.test").headers["List-Unsubscribe"], "<https://x.test/functions/v1/sponsor-email?a=stop&t=a%2Bb>");
  assert.equal(resendPayload({ ...row, stop_url: "" }, "https://x.test").headers, undefined);
});

test("only messages really signed by Resend count, and old ones don't", async () => {
  const secret = `whsec_${Buffer.from("a very secret test value").toString("base64")}`;
  const body = '{"type":"email.delivered"}';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const sign = (ts, text) => `v1,${createHmac("sha256", Buffer.from("a very secret test value")).update(`msg_1.${ts}.${text}`).digest("base64")}`;
  const headers = { id: "msg_1", timestamp, signature: `v1,bm9wZQ== ${sign(timestamp, body)}` };
  assert.equal(await isFromResend({ secret, headers, body }), true);
  assert.equal(await isFromResend({ secret, headers, body: `${body} ` }), false, "changed text");
  assert.equal(await isFromResend({ secret, headers: { ...headers, signature: "v1,%%%" }, body }), false);
  assert.equal(await isFromResend({ secret, headers: { ...headers, signature: null }, body }), false);
  const old = String(Number(timestamp) - 3600);
  assert.equal(await isFromResend({ secret, headers: { id: "msg_1", timestamp: old, signature: sign(old, body) }, body }), false, "an hour old");
});

test("bounces: a dead address is stopped, a full mailbox isn't, spam reports are", () => {
  const event = (type, extra) => readDeliveryEvent({ type, created_at: "2026-12-23T10:00:00Z", data: { email_id: "e1", to: ["Sarah@Example.com"], subject: "Meet Burt", ...extra } });
  const dead = event("email.bounced", { bounce: { type: "Permanent", message: "Unknown user" } });
  assert.deepEqual([dead.stop, dead.to, dead.providerId], ["bounced", "sarah@example.com", "e1"]);
  assert.match(dead.alert, /Ask them for the right one/);
  assert.equal(event("email.bounced", { bounce: { type: "Transient", message: "Mailbox full" } }).stop, null);
  assert.equal(event("email.complained").stop, "complained");
  assert.equal(event("email.suppressed", { suppressed: { message: "On list" } }).stop, "suppressed");
  assert.match(event("email.failed", { failed: { reason: "reached_daily_quota" } }).alert, /reached_daily_quota/);
  assert.deepEqual([event("email.delivered").stop, event("email.delivered").alert], [null, null]);
  assert.equal(readDeliveryEvent({ type: "email.opened" }), null);
  assert.equal(readDeliveryEvent(null), null);
});
