// Tests for the server review fixes (Nov 28, 2026): refunds, late Stripe events, the waiting-email queue,
// the My sponsorships link caps, owner-only payouts and invites, and Stripe account safety. Run with: npm test
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { readFileSync } from "node:fs";

import { changesForEvent, chargeSponsorId } from "../supabase/functions/_shared/sponsorship.js";
import { giftSetEmail, linkRoomLeft, MANAGE_LINK_OWN_DAILY_CAP, pickQueuedEmails } from "../supabase/functions/_shared/email.js";
import { canManagePayouts, canReplaceAccount } from "../supabase/functions/_shared/connect.js";
import { freshDatabase, runAs } from "./support/database.js";

const read = (path) => readFileSync(new URL(`../supabase/${path}`, import.meta.url), "utf8");
const SPONSOR = "11111111-2222-4333-8444-555555555555";
const event = (type, object) => ({ type, data: { object } });

// ---------- Refunds and late events ----------

test("a fully refunded one-time gift stops counting as a gift", () => {
  const { changes, needsReview } = changesForEvent(event("charge.refunded", { refunded: true, metadata: { cover_sponsor_id: SPONSOR } }));
  assert.deepEqual(changes, [{ by: "sponsor", id: SPONSOR, set: { status: "canceled" }, onlyIfStatus: "gave_once" }]);
  assert.equal(needsReview, true, "still flagged for a person to look at");
});

test("partial refunds, monthly payments and disputes don't change the gift", () => {
  assert.deepEqual(changesForEvent(event("charge.refunded", { refunded: false, metadata: { cover_sponsor_id: SPONSOR } })).changes, [], "partial refund");
  assert.deepEqual(changesForEvent(event("charge.refunded", { refunded: true, metadata: {} })).changes, [], "a monthly payment carries no sponsor id");
  assert.deepEqual(changesForEvent(event("charge.refunded", { refunded: true })).changes, []);
  const dispute = changesForEvent(event("charge.dispute.created", { metadata: { cover_sponsor_id: SPONSOR } }));
  assert.deepEqual(dispute.changes, []);
  assert.equal(dispute.needsReview, true);
});

test("the sponsor id on a charge must look like one", () => {
  assert.equal(chargeSponsorId({ metadata: { cover_sponsor_id: SPONSOR } }), SPONSOR);
  assert.equal(chargeSponsorId({ metadata: { cover_sponsor_id: "x' or 1=1" } }), null);
  assert.equal(chargeSponsorId({ metadata: { cover_sponsor_id: 5 } }), null);
  assert.equal(chargeSponsorId(null), null);
});

test("late 'paid' or 'updated' events never bring back a canceled sponsorship", () => {
  const sub = { id: "sub_1", status: "active" };
  assert.equal(changesForEvent(event("customer.subscription.updated", sub)).changes[0].notIfCanceled, true);
  assert.equal(changesForEvent(event("invoice.paid", { subscription: "sub_1" })).changes[0].notIfCanceled, true);
  assert.equal(changesForEvent(event("checkout.session.completed", { id: "cs", payment_status: "paid", subscription: "sub_1" })).changes[0].notIfCanceled, true);
  // A real cancel always applies.
  assert.equal(changesForEvent(event("customer.subscription.deleted", sub)).changes[0].notIfCanceled, false);
});

test("the webhook applies every guard and counts an event done only after processing", () => {
  const ts = read("functions/stripe-webhook/index.ts");
  assert.match(ts, /if \(change\.onlyIfStatus\) query = query\.eq\("status", change\.onlyIfStatus\);/);
  assert.match(ts, /if \(change\.notIfCanceled\) query = query\.neq\("status", "canceled"\);/);
  assert.match(ts, /else if \(change\.by === "sponsor"\) query = query\.eq\("id", change\.id\);/);
  assert.match(ts, /if \(seen\?\.processed_at\) return json\(\{ received: true, duplicate: true \}, 200\);/);
  assert.ok(ts.indexOf("for (const change of changes) await applyChange") < ts.indexOf("update({ processed_at:"), "marked done after the work");
  assert.doesNotMatch(ts, /stripe_events"\)\.delete\(\)/, "no more deleting the log to force a retry");
  const alert = ts.slice(ts.indexOf("async function accountUpdated"), ts.indexOf("type Change"));
  const queued = alert.search(/from\("queued_emails"\)\.insert/);
  const remembered = alert.search(/from\("stripe_alerts"\)\s*\.upsert/);
  assert.ok(queued > 0 && remembered > queued, "emails queued before the alert is remembered");
});

// ---------- The waiting-email queue ----------

const row = (id, kind = "adopted") => ({ id, kind });

test("waiting emails: Stripe alerts first, then what fits today's budget", () => {
  const due = [row(1), row(2), row(3, "stripe_alert"), row(4)];
  assert.deepEqual(pickQueuedEmails(due, 0, 0).map((r) => r.id), [3, 1, 2, 4], "fresh day: everything, alerts first");
  assert.deepEqual(pickQueuedEmails(due, 68, 68).map((r) => r.id), [3, 1], "2 left: the alert, then one note");
  assert.deepEqual(pickQueuedEmails(due, 70, 85).map((r) => r.id), [3], "budget used: the alert still goes");
  assert.deepEqual(pickQueuedEmails(due, 70, 90).map((r) => r.id), [], "at the shared cap nothing goes");
  assert.deepEqual(pickQueuedEmails([], 10, 10), []);
  assert.deepEqual(pickQueuedEmails(undefined, 10, 10), []);
});

test("the email job deletes only sent emails and retries the rest, with a cap", () => {
  const ts = read("functions/sponsor-email/index.ts");
  assert.match(ts, /const done = \[\.\.\.rows\.filter\(\(_, i\) => ids\[i\]\), \.\.\.giveUp\]/);
  assert.match(ts, /const QUEUE_TRIES = 5;/);
  assert.match(ts, /if \(!Deno\.env\.get\("RESEND_API_KEY"\)\) return 0;/, "emails off: nothing burns its tries");
  assert.doesNotMatch(ts, /delete\(\)\.in\("id", due\.map/, "no more deleting everything that was due");
});

test("adoption notes are queued before sending, so a failure is retried", () => {
  const ts = read("functions/sponsor-email/index.ts");
  const finish = ts.slice(ts.indexOf("async function finish("), ts.indexOf("/** Gift details for these sponsors"));
  assert.ok(finish.indexOf('from("queued_emails").insert') > 0);
  assert.ok(finish.indexOf('from("queued_emails").insert') < finish.indexOf("deliverQueued("));
  assert.doesNotMatch(finish, /sendAll\(/, "never sent straight from memory");
});

test("an update that fails after being claimed goes back in the queue", () => {
  const ts = read("functions/sponsor-email/index.ts");
  assert.match(ts, /progress\.emailsSent \? \{ status: "sent", sent_at: new Date\(\)\.toISOString\(\) \} : \{ status: "queued", send_after: retryAt \}/);
  assert.match(ts, /if \(result\.retryAt\) return \{ sent: false, scheduledFor: result\.retryAt, emailed: 0 \};/);
  assert.match(ts, /results\.push\(\.\.\.chunk\.map\(\(\) => null\)\);/, "a thrown batch counts as not sent; the next batch still goes");
});

test("failed welcome and gift emails are retried up to 3 times", () => {
  const ts = read("functions/sponsor-email/index.ts");
  assert.match(ts, /const SIGNUP_EMAIL_TRIES = 3;/);
  assert.match(ts, /if \(emailsOn\) await retryFailedSignups\(column, rows\.filter\(\(_, i\) => !ids\[i\]\), logKind\);/);
  assert.match(ts, /update\(\{ \[column\]: null \}\)/);
});

// ---------- My sponsorships links ----------

test("links have their own daily cap and don't eat the welcome budget", () => {
  assert.equal(linkRoomLeft(0, 0), true);
  assert.equal(linkRoomLeft(50, MANAGE_LINK_OWN_DAILY_CAP - 1), true);
  assert.equal(linkRoomLeft(50, MANAGE_LINK_OWN_DAILY_CAP), false, "own cap");
  assert.equal(linkRoomLeft(90, 0), false, "shared cap");
  assert.match(read("functions/sponsor-email/index.ts"), /if \(!withLinks\) query = query\.neq\("kind", "manage_link"\);/);
});

test("the link form answers 'sent' the same way whatever happens, so it never reveals who gives", () => {
  const ts = read("functions/sponsor-portal/index.ts");
  const after = ts.slice(ts.indexOf("if (!visibleSponsorships(await giftsFor(email)).length) return answer;"), ts.indexOf("// ---------- Sign in on the computer"));
  assert.doesNotMatch(after, /throw new Problem/, "no different error for a real donor");
  assert.match(after, /return answer;/);
});

test("one-time gifts: the 'your gift is set' email has no Manage my gift line", () => {
  const base = { nonprofitName: "Harbor Paws", giverName: "Sam", recipientName: "Lee", itemName: "Bella", sendOn: null, today: "2026-11-28",
    message: null, certificateUrl: "https://covergiving.com/c", manageUrl: "https://covergiving.com/gifts.html?t=x" };
  assert.doesNotMatch(giftSetEmail({ ...base, interval: "once" }).text, /gifts\.html/);
  assert.match(giftSetEmail({ ...base, interval: "month" }).text, /gifts\.html/);
});

// ---------- Payouts and Stripe accounts ----------

test("only owners and Cover admins open the payouts screens", () => {
  assert.equal(canManagePayouts("owner", false), true);
  assert.equal(canManagePayouts("admin", true), true, "a Cover admin setting a page up");
  assert.equal(canManagePayouts("admin", false), false, "a helper");
  assert.equal(canManagePayouts(undefined, false), false);
  const ts = read("functions/stripe-connect/index.ts");
  assert.match(ts, /if \(!canManagePayouts\(staff\.role, Boolean\(admin\)\)\) throw new OwnerOnly/);
  assert.doesNotMatch(ts, /^let olderAccount/m, "nothing shared between requests");
});

test("a live page's Stripe account is never dropped automatically", () => {
  assert.equal(canReplaceAccount({ isLive: false, hasSponsors: false }), true);
  assert.equal(canReplaceAccount({ isLive: true, hasSponsors: false }), false);
  assert.equal(canReplaceAccount({ isLive: false, hasSponsors: true }), false);
});

// ---------- The database ----------

const OWNER = "a1111111-1111-4111-8111-111111111111";
const HELPER = "b2222222-2222-4222-8222-222222222222";
let db;
let nonprofit;

before(async () => {
  db = await freshDatabase();
  nonprofit = (await db.query("insert into public.nonprofits (slug, name, kind) values ('harbor', 'Harbor Paws', 'animal') returning id")).rows[0].id;
  await db.query("insert into auth.users (id, email) values ($1, 'owner@harbor.org'), ($2, 'helper@harbor.org')", [OWNER, HELPER]);
  await db.query("insert into public.staff (user_id, nonprofit_id, role) values ($1, $3, 'owner'), ($2, $3, 'admin')", [OWNER, HELPER, nonprofit]);
});

after(async () => {
  await db?.close();
});

const as = (user, sql, params) => runAs(db, "authenticated", user, sql, params);

test("helpers invite helpers; only the owner invites or removes an owner", async () => {
  await as(HELPER, "select public.invite_to_nonprofit($1, 'volunteer@harbor.org', 'admin')", [nonprofit]);
  await assert.rejects(as(HELPER, "select public.invite_to_nonprofit($1, 'me-too@harbor.org', 'owner')", [nonprofit]), /Only the owner/);
  await as(OWNER, "select public.invite_to_nonprofit($1, 'co-owner@harbor.org', 'owner')", [nonprofit]);
  await assert.rejects(as(HELPER, "select public.invite_to_nonprofit($1, 'co-owner@harbor.org', 'admin')", [nonprofit]), /Only the owner/, "can't downgrade an owner invite");
  await assert.rejects(as(HELPER, "select public.cancel_invite($1, 'co-owner@harbor.org')", [nonprofit]), /Only the owner/);
  await as(HELPER, "select public.cancel_invite($1, 'volunteer@harbor.org')", [nonprofit]);
  const left = (await db.query("select email, role from public.staff_invites order by email")).rows;
  assert.deepEqual(left, [{ email: "co-owner@harbor.org", role: "owner" }]);
});

test("one email address gets at most 5 My sponsorships links a day", async () => {
  // Five links earlier today, each more than an hour apart (so the 3-an-hour rule alone wouldn't stop a sixth).
  await db.query(
    "insert into private.manage_link_requests (ip_hash, email_hash, created_at) select lpad(g::text, 64, '0'), repeat('e', 64), now() - (g || ' hours')::interval from generate_series(2, 6) g",
  );
  assert.equal((await db.query("select public.manage_link_rate_check(repeat('c', 64), repeat('e', 64)) as v")).rows[0].v, "email");
  assert.equal((await db.query("select public.manage_link_rate_check(repeat('c', 64), repeat('f', 64)) as v")).rows[0].v, "ok", "other addresses are fine");
});

test("Stripe events and waiting emails have their new columns", async () => {
  await db.query("insert into public.stripe_events (id, type) values ('evt_1', 'invoice.paid')");
  assert.equal((await db.query("select processed_at from public.stripe_events where id = 'evt_1'")).rows[0].processed_at, null, "not handled yet");
  await db.query(
    "insert into public.queued_emails (nonprofit_id, kind, to_email, from_line, subject, html, text_body, stop_url, send_after) values ($1, 'adopted', 'a@b.co', 'x', 's', 'h', 't', '', now())",
    [nonprofit],
  );
  assert.equal((await db.query("select attempts from public.queued_emails")).rows[0].attempts, 0);
  await assert.rejects(db.query("update public.queued_emails set attempts = -1"), /check/);
});
