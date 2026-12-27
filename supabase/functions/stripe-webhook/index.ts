// stripe-webhook - Stripe calls this when something happens to a payment on a nonprofit's account:
// a gift went through, a card failed, a sponsor canceled, a refund or dispute. Also when a nonprofit's
// Stripe account itself changes (account.updated): its page turns on or off to match, and if Stripe
// needs something, the owner and Cover get one plain-English email (Nov 25, 2026).
// Every message's signature is checked with the webhook secret before anything is trusted.
// Each event is logged once (Stripe can resend), then sponsor statuses are updated. An event only counts
// as handled once processed_at is set (Nov 28, 2026), so if this function stops halfway, Stripe's retry
// does the work instead of being skipped as a repeat.

import { paidEvent, sendEvents } from "../_shared/analytics.js";
import Stripe from "npm:stripe@23";
import { adminDatabase, json, requireSetting, stripeClient } from "../_shared/clients.ts";
import { accountHealth } from "../_shared/connect.js";
import { fromLine, SITE_URL, stripeAlertEmail } from "../_shared/email.js";
import { changesForEvent, withCurrentStatus } from "../_shared/sponsorship.js";

const cryptoProvider = Stripe.createSubtleCryptoProvider();
type Db = ReturnType<typeof adminDatabase>;

/** Everyone who should hear that Stripe needs something: the nonprofit's owners (or invited owner) and Cover's admins. */
async function alertRecipients(db: Db, nonprofitId: string): Promise<string[]> {
  const [{ data: owners }, { data: invites }, { data: admins }] = await Promise.all([
    db.from("staff").select("user_id").eq("nonprofit_id", nonprofitId).eq("role", "owner"),
    db.from("staff_invites").select("email").eq("nonprofit_id", nonprofitId).eq("role", "owner"),
    db.from("cover_admins").select("user_id"),
  ]);
  const ids = [...(owners ?? []), ...(admins ?? [])].map((row) => row.user_id);
  const emails = await Promise.all(ids.map(async (id) => (await db.auth.admin.getUserById(id)).data.user?.email ?? ""));
  return [...new Set([...emails, ...(invites ?? []).map((row) => row.email)].map((e) => e.trim().toLowerCase()).filter((e) => e.includes("@")))];
}

/** A nonprofit's Stripe account changed: match its page to it, and email once about anything Stripe needs. */
async function accountUpdated(db: Db, event: Stripe.Event) {
  // Ask Stripe how the account is now: an old message arriving late must not switch a working page off.
  const account = await stripeClient().accounts.retrieve(event.account ?? (event.data.object as Stripe.Account).id);
  const { data: nonprofit, error } = await db.from("nonprofits").select("id, name, is_live")
    .eq("stripe_account_id", event.account ?? account.id).maybeSingle();
  if (error) throw error;
  if (!nonprofit) return; // not one of Cover's nonprofits
  const health = accountHealth(account);
  if (health.live !== nonprofit.is_live) {
    const { error: liveError } = await db.from("nonprofits").update({ is_live: health.live }).eq("id", nonprofit.id);
    if (liveError) throw liveError;
    console.log("Page turned", health.live ? "on" : "off", "to match Stripe:", nonprofit.id);
  }
  if (!health.problem) {
    await db.from("stripe_alerts").delete().eq("nonprofit_id", nonprofit.id);
    return;
  }
  const { data: known } = await db.from("stripe_alerts").select("key").eq("nonprofit_id", nonprofit.id).maybeSingle();
  if (known?.key === health.key) return; // already told them about exactly this
  const email = stripeAlertEmail({ nonprofitName: nonprofit.name, problem: health.problem, dashboardUrl: `${SITE_URL}/dashboard.html#${health.live ? "payments" : "connect"}` });
  const rows = (await alertRecipients(db, nonprofit.id)).map((to) => ({
    nonprofit_id: nonprofit.id, kind: "stripe_alert", to_email: to, from_line: fromLine("Cover"), subject: email.subject,
    html: email.html, text_body: email.text, stop_url: "", send_after: new Date().toISOString(),
  }));
  // Sent by the 15-minute email job. Queued BEFORE the alert is remembered: if queueing fails, Stripe's
  // retry tries again (remembering first would make the retry think everyone was already told).
  if (rows.length) {
    const { error: queueError } = await db.from("queued_emails").insert(rows);
    if (queueError) throw queueError;
  }
  const { error: alertError } = await db.from("stripe_alerts")
    .upsert({ nonprofit_id: nonprofit.id, key: health.key, message: health.problem, raised_at: new Date().toISOString() });
  if (alertError) throw alertError;
}

type Change = ReturnType<typeof changesForEvent>["changes"][number];

/**
 * A checkout Cover started was paid: is there really a sponsorship for it? If not, someone gave money and
 * won't get a welcome or any updates, so a person needs to know. (Payments a nonprofit takes outside Cover
 * don't carry Cover's sponsor id, and are left alone.)
 */
async function checkPaidSessionIsKnown(db: Db, event: Stripe.Event) {
  if (!["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(event.type)) return;
  const session = event.data.object as Stripe.Checkout.Session;
  const sponsorId = session.metadata?.cover_sponsor_id;
  if (!sponsorId || session.payment_status === "unpaid") return;
  const { data, error } = await db.from("sponsors").select("id").eq("stripe_checkout_session_id", session.id).limit(1);
  if (error) throw error;
  if (data?.length) return;
  const amount = ((session.amount_total ?? 0) / 100).toFixed(2);
  const { error: alertError } = await db.rpc("raise_alert", {
    alert_key: `unmatched:${session.id}`,
    alert_message: `A $${amount} payment went through on Stripe account ${event.account ?? "unknown"}, but Cover has no sponsorship for it, so no welcome email goes out. Look up ${session.id} in Stripe.`,
  });
  if (alertError) throw alertError;
}

/** Messages about a running gift's status: use what Stripe says now, not what an old message said. */
const STATUS_EVENTS = ["invoice.paid", "invoice.payment_failed", "customer.subscription.updated"];
async function asOfNow(event: Stripe.Event, change: Change): Promise<Change> {
  if (!STATUS_EVENTS.includes(event.type) || change.by !== "subscription" || !event.account) return change;
  const subscription = await stripeClient().subscriptions.retrieve(change.id, {}, { stripeAccount: event.account });
  return withCurrentStatus(change, subscription.status) as Change;
}

/** What the "paid" analytics event needs: Cover's own ids and the amount, never a name or email. */
type PaidRow = { id: string; nonprofit_id: string; item_id: string | null; interval: string; amount_cents: number | null; analytics_id: string | null };

/** Did this change turn a checkout into a paid gift? (The last step of the sponsor funnel.) */
function isFirstPayment(event: Stripe.Event, change: Change) {
  return ["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(event.type)
    && ["active", "gave_once"].includes(String((change.set as Record<string, unknown>).status));
}

/** Apply one sponsor change, with its guards (only if pending / in a status / in one of some statuses / not canceled). */
async function applyChange(db: Db, change: Change): Promise<PaidRow[]> {
  let query = db.from("sponsors").update(change.set);
  if (change.by === "session") query = query.eq("stripe_checkout_session_id", change.id);
  else if (change.by === "sponsor") query = query.eq("id", change.id);
  else query = query.eq("stripe_subscription_id", change.id);
  if (change.onlyIfPending) query = query.eq("status", "pending");
  if (change.onlyIfStatus) query = query.eq("status", change.onlyIfStatus);
  if (change.onlyIfStatusIn) query = query.in("status", change.onlyIfStatusIn);
  if (change.notIfCanceled) query = query.neq("status", "canceled");
  const { data, error } = await query.select("id, nonprofit_id, item_id, interval, amount_cents, analytics_id");
  if (error) throw error;
  return data ?? [];
}

Deno.serve(async (request) => {
  if (request.method === "GET") return json({ ok: true, service: "stripe-webhook" }, 200); // uptime monitor
  if (request.method !== "POST") return json({ error: "Use POST." }, 405);
  const signature = request.headers.get("Stripe-Signature");
  if (!signature) return json({ error: "Missing Stripe signature." }, 400);

  let event: Stripe.Event;
  try {
    const payload = await request.text();
    event = await stripeClient().webhooks.constructEventAsync(
      payload,
      signature,
      requireSetting("STRIPE_WEBHOOK_SECRET"),
      undefined,
      cryptoProvider,
    );
  } catch (error) {
    console.warn("Rejected a webhook with a bad signature", error instanceof Error ? error.message : error);
    return json({ error: "Bad signature." }, 400);
  }

  const db = adminDatabase();
  const { changes, needsReview } = changesForEvent(event);

  // Log the event once. A repeat counts as done only if the first try finished (processed_at is set).
  const { error: logError } = await db
    .from("stripe_events")
    .insert({ id: event.id, type: event.type, account: event.account ?? null, needs_review: needsReview });
  if (logError) {
    if (logError.code !== "23505") {
      console.error("Couldn't log webhook event", logError);
      return json({ error: "Try again." }, 500); // Stripe retries on errors
    }
    const { data: seen, error: seenError } = await db.from("stripe_events").select("processed_at").eq("id", event.id).maybeSingle();
    if (seenError) {
      console.error("Couldn't check a repeated webhook event", seenError);
      return json({ error: "Try again." }, 500);
    }
    if (seen?.processed_at) return json({ received: true, duplicate: true }, 200);
    // Logged before but never finished: do the work now.
  }

  try {
    if (event.type === "account.updated") await accountUpdated(db, event);
    const justPaid: PaidRow[] = [];
    for (const change of changes) {
      const updated = await applyChange(db, await asOfNow(event, change));
      if (isFirstPayment(event, change)) justPaid.push(...updated);
    }
    await checkPaidSessionIsKnown(db, event);
    if (justPaid.length) {
      const key = Deno.env.get("POSTHOG_PROJECT_KEY") ?? "";
      await sendEvents(justPaid.map((sponsor) => paidEvent(key, sponsor))); // never throws, so it can't fail a payment
    }
  } catch (failure) {
    console.error("Couldn't handle webhook event", event.id, event.type, failure);
    return json({ error: "Try again." }, 500); // processed_at stays empty, so Stripe's retry is handled
  }

  const { error: doneError } = await db.from("stripe_events").update({ processed_at: new Date().toISOString() }).eq("id", event.id);
  if (doneError) console.error("Couldn't mark webhook event handled", event.id, doneError); // the work is done; a retry just repeats it
  return json({ received: true }, 200);
});
