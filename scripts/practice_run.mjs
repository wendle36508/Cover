// Runs Cover's real sponsor-email, resend-webhook and stripe-webhook code on this computer against a
// practice database and a pretend Resend. Nothing live is touched and no email can go out.
//
// Run:  node scripts/practice_run.mjs

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { createServer } from "node:net";

import { freshDatabase, runAs } from "../tests/support/database.js";
import { startPracticeServer } from "../tests/support/practice-server.js";

const ADMIN = "11111111-1111-1111-1111-111111111111";
const OWNER = "22222222-2222-2222-2222-222222222222";
const CRON = "practice-cron-secret-that-is-long-enough-123";
const RESEND_SECRET = Buffer.from("practice resend secret").toString("base64");
const STRIPE_SECRET = "whsec_practice";
const CROWD = 200;

const freePort = () => new Promise((done) => {
  const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => done(port)); });
});

async function startFunction(name, practiceUrl) {
  const port = await freePort();
  const child = spawn("npx", ["--yes", "deno@2", "run", "-A", "--no-lock", "--config", "supabase/functions/deno.json", "--preload", "tests/support/practice-preload.js", `supabase/functions/${name}/index.ts`], {
    shell: process.platform === "win32",
    env: {
      ...process.env, PRACTICE_PORT: String(port), SUPABASE_URL: practiceUrl, SUPABASE_ANON_KEY: "anon-key", SUPABASE_SERVICE_ROLE_KEY: "service-key",
      EMAIL_LINK_SECRET: "practice-link-secret-that-is-long-enough", CRON_SECRET: CRON, RESEND_API_KEY: "re_practice", RESEND_WEBHOOK_SECRET: `whsec_${RESEND_SECRET}`,
      STRIPE_SECRET_KEY: "sk_test_practice", STRIPE_WEBHOOK_SECRET: STRIPE_SECRET, ALLOWED_ORIGINS: "http://localhost", NO_COLOR: "1",
    },
  });
  let log = "";
  await new Promise((ready, failed) => {
    const read = (chunk) => { log += chunk; if (log.includes("READY")) ready(); };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("exit", () => failed(new Error(`${name} didn't start:\n${log}`)));
  });
  return {
    call: (body, headers = {}, query = "") => fetch(`http://127.0.0.1:${port}/${query}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) })
      .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) })),
    get: () => fetch(`http://127.0.0.1:${port}/`).then(async (r) => ({ status: r.status, body: await r.json() })),
    log: () => log,
    stop: () => (process.platform === "win32" ? spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"]) : child.kill()),
  };
}

const results = [];
async function step(name, work) {
  try {
    await work();
    results.push(["PASS", name]);
  } catch (error) {
    results.push(["FAIL", name, error.message]);
  }
  console.log(results.at(-1).slice(0, 2).join("  "), results.at(-1)[2] ?? "");
}

const db = await freshDatabase();
const practice = await startPracticeServer(db);
const { state } = practice;
const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const count = async (from) => Number((await one(`select count(*) as n from ${from}`)).n);
const to = (address) => state.emails.filter((e) => e.to[0] === address);

await db.query("insert into auth.users (id, email) values ($1, 'tanner@example.com'), ($2, 'owner@example.com')", [ADMIN, OWNER]);
await db.query("insert into public.cover_admins (user_id) values ($1)", [ADMIN]);
const np = (await one("insert into public.nonprofits (slug, name, kind, is_live, stripe_account_id) values ('rescue', 'Harbor Paws', 'animal', true, 'acct_1Practice0000000') returning id")).id;
await db.query("insert into public.staff (nonprofit_id, user_id, role) values ($1, $2, 'owner')", [np, OWNER]);
const burt = (await one("insert into public.follow_items (nonprofit_id, name, story) values ($1, 'Burt', 'Burt loves naps.') returning id", [np])).id;
const newSponsor = async (email, extra = {}) => {
  const row = { nonprofit_id: np, item_id: burt, first_name: "Sam", email, monthly_cents: 2500, amount_cents: 2500, interval: "month", status: "active", ...extra };
  const keys = Object.keys(row);
  return (await one(`insert into public.sponsors (${keys.join(", ")}) values (${keys.map((_, i) => `$${i + 1}`).join(", ")}) returning id`, Object.values(row))).id;
};

const functions = {};
try {
  for (const name of ["sponsor-email", "resend-webhook", "stripe-webhook"]) functions[name] = await startFunction(name, practice.url);
  const mail = functions["sponsor-email"];
  const job = (action = "send_due") => mail.call({ action }, { "x-cron-secret": CRON });
  const asOwner = (body) => mail.call(body, { Authorization: `Bearer user:${OWNER}` });
  const makeDue = () => db.exec("update public.queued_emails set send_after = now() - interval '1 minute' where batch_key is null");

  await step(`${CROWD} sign-ups at once: everyone gets exactly one welcome (no daily limit)`, async () => {
    await db.exec("update public.cover_settings set resend_daily_limit = null");
    for (let i = 0; i < CROWD; i += 1) await newSponsor(`crowd${i}@example.com`, i % 4 === 0 ? { interval: "once", status: "gave_once" } : {});
    const answer = await job();
    assert.equal(answer.body.delivered?.sent, CROWD, JSON.stringify(answer.body));
    await job();
    assert.equal(state.emails.length, CROWD);
    assert.equal(new Set(state.emails.map((e) => e.to[0])).size, CROWD);
  });

  await step("the job refuses anyone without the secret", async () => assert.equal((await mail.call({ action: "send_due" })).status, 403));

  await step("a gift: the giver hears it's set, the person it's for gets the gift email", async () => {
    await newSponsor("giver@example.com", { gift_name: "Grandma", gift_email: "grandma@example.com" });
    await job();
    assert.equal(to("giver@example.com").length, 1);
    assert.equal(to("grandma@example.com").length, 1);
  });

  const words = { itemId: burt, text: "Burt ran on the beach today.", feeling: "Playful", needs: "A foster home" };
  await step("the owner sees a real sponsor's email first: nothing is sent, and its links go nowhere", async () => {
    const before = state.emails.length;
    const { status, body } = await asOwner({ action: "preview", ...words });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual([body.firstName, body.sponsors, body.scheduledFor], ["Sam", 201, null]);
    for (const part of ["This is your first update since you started sponsoring Burt", "How Burt is feeling", "Playful", "A foster home"]) assert.ok(body.html.includes(part), part);
    assert.doesNotMatch(body.html, /[?&]t=/, "no sponsor's private link");
    assert.equal(state.emails.length, before);
    assert.equal(await count("public.item_updates"), 0);
    assert.equal((await mail.call({ action: "preview", ...words }, { Authorization: `Bearer user:${ADMIN}` })).status, 403);
    assert.equal((await mail.call({ action: "preview", ...words })).status, 401);
    assert.equal((await asOwner({ action: "preview", ...words, text: " " })).status, 400);
  });

  await step("an owner's update reaches everyone who gave, once, and one bad address stops nobody", async () => {
    await newSponsor("refuse-me@example.com");
    const before = state.emails.length;
    const key = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const answer = await asOwner({ action: "post", ...words, key });
    const again = await asOwner({ action: "post", ...words, key }); // "Send" tapped twice
    assert.deepEqual([again.body.sent, again.body.sponsors], [true, 202], JSON.stringify(again.body));
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    const sent = state.emails.slice(before).filter((e) => e.text.includes("ran on the beach"));
    assert.equal(sent.length, 201); // the crowd of 200 (50 of them gave once), plus Grandma
    assert.ok(sent.some((e) => e.text.includes("You gave Harbor Paws $25")), "one-time givers get their own wording");
    assert.equal(answer.body.emailed, 201);
    assert.equal(answer.body.waiting, 1);
    assert.ok(sent.some((e) => e.to[0] === "grandma@example.com") && !sent.some((e) => e.to[0] === "giver@example.com"));
  });

  await step("a second update the same day waits for the next morning", async () => {
    const answer = await asOwner({ action: "post", itemId: burt, text: "Again!" });
    assert.equal(answer.body.sent, false);
    assert.ok(new Date(answer.body.scheduledFor) > new Date());
  });

  await step("someone who isn't on the team can't post", async () => {
    assert.equal((await mail.call({ action: "post", itemId: burt, text: "x" }, { Authorization: `Bearer user:${ADMIN}` })).status, 403);
  });

  await step("Resend stops answering in the middle: nobody is missed and nobody gets two", async () => {
    for (let i = 0; i < 20; i += 1) await newSponsor(`late${i}@example.com`);
    state.resendTrouble = () => "hang up";
    await job();
    assert.equal(to("late0@example.com").length, 0);
    state.resendTrouble = () => null;
    await db.exec("update public.queued_emails set claimed_at = now() - interval '11 minutes' where batch_key is not null");
    await job();
    for (let i = 0; i < 20; i += 1) assert.equal(to(`late${i}@example.com`).length, 1);
  });

  await step("an address that never works: given up after 5 tries, and Tanner gets one email about it", async () => {
    for (let i = 0; i < 12; i += 1) { await makeDue(); await job(); }
    assert.equal(await count("public.queued_emails"), 0);
    const alerts = to("tanner@example.com");
    assert.ok(alerts.length >= 1 && alerts.some((e) => e.text.includes("refuse-me@example.com")), JSON.stringify(alerts.map((e) => e.subject)));
    assert.equal(await count("public.cover_alerts where emailed_at is null"), 0);
  });

  await step("a failed card: the first email goes out once", async () => {
    const id = await newSponsor("card@example.com");
    await job();
    await db.query("update public.sponsors set status = 'past_due' where id = $1", [id]);
    await job();
    await job();
    assert.equal(to("card@example.com").filter((e) => e.subject.includes("didn't go through")).length, 1);
  });

  await step("Mark adopted: this dog's sponsors with updates on each get the news once", async () => {
    const rex = (await one("insert into public.follow_items (nonprofit_id, name) values ($1, 'Rex') returning id", [np])).id;
    await newSponsor("rex@example.com", { item_id: rex });
    await newSponsor("quiet@example.com", { item_id: rex, updates_off: true });
    await job();
    const answer = await asOwner({ action: "finish", itemId: rex, note: "Went home with a family." });
    assert.equal(answer.body.emailed, 1, JSON.stringify(answer.body));
    assert.equal(to("rex@example.com").length, 2); // welcome, then the news
    assert.equal(to("quiet@example.com").length, 1); // welcome only
  });

  await step("Mark adopted, but the server stops right after: the job still sends the news, once", async () => {
    const ivy = (await one("insert into public.follow_items (nonprofit_id, name) values ($1, 'Ivy') returning id", [np])).id;
    await newSponsor("ivy@example.com", { item_id: ivy });
    await job();
    await runAs(db, "authenticated", OWNER, "select * from public.finish_item($1, null, 'Home!')", [ivy]);
    await job();
    await job();
    assert.equal(to("ivy@example.com").filter((e) => e.text.includes("Home!")).length, 1);
  });

  await step("a sponsor waiting 6 days for a first photo: the owner gets one email with a button for that dog", async () => {
    const rio = (await one("insert into public.follow_items (nonprofit_id, name) values ($1, 'Rio') returning id", [np])).id;
    const sixDaysAgo = new Date(Date.now() - 6 * 86400000).toISOString();
    await newSponsor("rio@example.com", { item_id: rio, created_at: sixDaysAgo, item_since: sixDaysAgo });
    for (let i = 0; i < 2; i += 1) assert.equal((await job("reminders")).status, 200);
    const asked = to("owner@example.com").filter((e) => e.subject.startsWith("Rio's new sponsor"));
    assert.equal(asked.length, 1, to("owner@example.com").map((e) => e.subject).join(" | "));
    assert.ok(asked[0].html.includes(`update.html?item=${rio}`) && asked[0].html.includes("1 sponsor<"));
  });

  await step("a bounce reported by Resend: that address is never emailed again, and Tanner hears about it", async () => {
    const id = "msg_1";
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({ type: "email.bounced", created_at: new Date().toISOString(), data: { email_id: "e1", to: ["crowd1@example.com"], subject: "Welcome", bounce: { type: "Permanent", message: "Unknown user" } } });
    const signature = `v1,${createHmac("sha256", Buffer.from(RESEND_SECRET, "base64")).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
    const headers = { "svix-id": id, "svix-timestamp": timestamp, "svix-signature": signature };
    assert.equal((await functions["resend-webhook"].call(body, { ...headers, "svix-signature": "v1,AAAA" })).status, 400);
    assert.equal((await functions["resend-webhook"].call(body, headers)).status, 200);
    assert.equal((await functions["resend-webhook"].call(body, headers)).status, 200);
    assert.equal(await count("public.email_events"), 1);
    const before = to("crowd1@example.com").length;
    await db.exec("update public.item_updates set send_after = now() where status = 'queued'"); // the "Again!" update
    await job();
    assert.equal(to("crowd1@example.com").length, before);
    assert.equal(to("crowd2@example.com").length, 3, "the others still get theirs");
    assert.ok(to("tanner@example.com").some((e) => e.text.includes("crowd1@example.com")));
  });

  const stripe = (event) => {
    const body = JSON.stringify({ object: "event", api_version: "2026-10-28.endive", created: Math.floor(Date.now() / 1000), account: "acct_1Practice0000000", ...event });
    const t = Math.floor(Date.now() / 1000);
    return functions["stripe-webhook"].call(body, { "Stripe-Signature": `t=${t},v1=${createHmac("sha256", STRIPE_SECRET).update(`${t}.${body}`).digest("hex")}` });
  };
  await step("a payment starts the sponsorship; one with no sponsorship behind it is reported", async () => {
    const id = await newSponsor("new@example.com", { status: "pending", stripe_checkout_session_id: "cs_1" });
    const session = (sid, sponsor) => ({ object: "checkout.session", id: sid, mode: "subscription", payment_status: "paid", amount_total: 2500, customer: "cus_1", subscription: `sub_${sid}`, metadata: sponsor ? { cover_sponsor_id: sponsor } : {} });
    assert.equal((await stripe({ id: "evt_1", type: "checkout.session.completed", data: { object: session("cs_1", id) } })).status, 200);
    assert.equal((await one("select status from public.sponsors where id = $1", [id])).status, "active");
    await stripe({ id: "evt_2", type: "checkout.session.completed", data: { object: session("cs_lost", id) } });
    await stripe({ id: "evt_3", type: "checkout.session.completed", data: { object: session("cs_not_covers", null) } });
    assert.equal(await count("public.cover_alerts where key = 'unmatched:cs_lost'"), 1);
    assert.equal(await count("public.cover_alerts where key = 'unmatched:cs_not_covers'"), 0);
  });

  // These messages are written here in Stripe's shape. Stripe's own test mode is a separate check.
  await step("a monthly sponsor's whole life: paid, second month, failed card, fixed card, then ended for the card", async () => {
    const mailTo = "monthly@example.com";
    const id = await newSponsor(mailTo, { status: "pending", stripe_checkout_session_id: "cs_m" });
    const status = async () => (await one("select status from public.sponsors where id = $1", [id])).status;
    const subjects = () => to(mailTo).map((e) => e.subject);
    let n = 0;
    const send = async (type, object) => assert.equal((await stripe({ id: `evt_m${n += 1}`, type, data: { object } })).status, 200);
    const invoice = (extra = {}) => ({ object: "invoice", id: `in_${n}`, attempt_count: 1, parent: { type: "subscription_details", subscription_details: { subscription: "sub_m" } }, ...extra });
    const subscription = (state, extra = {}) => ({ object: "subscription", id: "sub_m", status: state, ...extra });
    await job();
    assert.equal(subjects().length, 0, "no welcome before the payment");
    await send("invoice.paid", invoice()); // Stripe may send this one first
    await send("checkout.session.completed", { object: "checkout.session", id: "cs_m", mode: "subscription", payment_status: "paid", amount_total: 2500, customer: "cus_m", subscription: "sub_m", metadata: { cover_sponsor_id: id } });
    await job();
    assert.deepEqual([await status(), subjects().length], ["active", 1], "one welcome");
    await send("invoice.paid", invoice());
    await job();
    assert.deepEqual([await status(), subjects().length], ["active", 1], "second month: still active, no second welcome");
    await send("invoice.payment_failed", invoice());
    await send("customer.subscription.updated", subscription("past_due"));
    await job();
    assert.equal(await status(), "past_due");
    assert.equal(subjects().length, 2, `card email: ${subjects().join(" | ")}`);
    await send("invoice.payment_failed", invoice({ attempt_count: 2 }));
    await job();
    assert.equal(subjects().length, 2, "a retry that fails sends nothing more");
    await send("invoice.paid", invoice());
    await send("customer.subscription.updated", subscription("active"));
    await job();
    assert.deepEqual([await status(), subjects().length], ["active", 2], "fixed: quiet again");
    await send("invoice.payment_failed", invoice());
    await job();
    assert.equal(subjects().length, 3, "a new failure months later gets its own email");
    await send("customer.subscription.deleted", subscription("canceled", { cancellation_details: { reason: "payment_failed" } }));
    await send("invoice.paid", invoice()); // late: must not bring it back
    await job();
    await job();
    assert.deepEqual([await status(), subjects().length], ["canceled", 4], `goodbye once: ${subjects().join(" | ")}`);
  });

  await step("a monthly sponsor cancels: no more updates, and no card emails", async () => {
    const id = await newSponsor("leaving@example.com", { stripe_subscription_id: "sub_leave" });
    await job();
    await stripe({ id: "evt_leave", type: "customer.subscription.deleted", data: { object: { object: "subscription", id: "sub_leave", status: "canceled", cancellation_details: { reason: "cancellation_requested" } } } });
    await job();
    assert.equal((await one("select status from public.sponsors where id = $1", [id])).status, "canceled");
    assert.equal(to("leaving@example.com").length, 1, "only the welcome");
  });

  await step("a one-time gift refunded in full stops counting", async () => {
    const id = await newSponsor("refund@example.com", { interval: "once", status: "gave_once" });
    await stripe({ id: "evt_4", type: "charge.refunded", data: { object: { object: "charge", id: "ch_1", refunded: true, metadata: { cover_sponsor_id: id } } } });
    assert.equal((await one("select status from public.sponsors where id = $1", [id])).status, "canceled");
  });

  await step("free plan: 70 go out today and the rest wait for tomorrow", async () => {
    await job();
    await db.exec("delete from public.sponsor_emails; update public.cover_settings set resend_daily_limit = 100");
    for (let i = 0; i < 90; i += 1) await newSponsor(`free${i}@example.com`);
    await job();
    await job();
    assert.equal(state.emails.filter((e) => e.to[0].startsWith("free")).length, 70);
    assert.equal(await count("public.queued_emails where to_email like 'free%'"), 20);
    const others = (await db.query("select to_email, kind, attempts from public.queued_emails where to_email not like 'free%'")).rows;
    assert.ok(others.every((e) => e.to_email === "refuse-me@example.com"), `unexpected leftovers: ${JSON.stringify(others)}`);
  });

  await step("the health page says all is well, and nothing asked for too long an address", async () => {
    const health = await mail.get();
    assert.deepEqual([health.status, health.body.ok], [200, true], JSON.stringify(health.body));
    assert.ok(state.longestUrl < 6000, `longest request address: ${state.longestUrl}`);
  });
} finally {
  for (const f of Object.values(functions)) f.stop();
  await practice.close();
  await db.close();
}
const failed = results.filter(([verdict]) => verdict === "FAIL").length;
console.log(`\n${results.length - failed} of ${results.length} passed`);
if (failed) for (const [name, f] of Object.entries(functions)) console.log(`\n--- ${name} log ---\n${f.log().slice(-2500)}`);
process.exit(failed ? 1 : 0);
