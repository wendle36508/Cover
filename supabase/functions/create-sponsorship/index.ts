// create-sponsorship - called by the sponsor pop-up after the donor fills in the form.
// 1. Checks the sign-up again (never trust the browser), then the bot check (Cloudflare Turnstile,
//    once TURNSTILE_SECRET_KEY is set) and the rate limits (per IP and per email, in the database).
// 2. Checks the nonprofit is live and can take payments, and the dog or program is active.
// 3. Saves a "pending" sponsor (it only turns "active" when Stripe confirms payment via stripe-webhook).
// 4. Creates Stripe's card form for a monthly gift on the nonprofit's own Stripe account.
// Returns { clientSecret, stripeAccount } so the pop-up can show the card form.

import { adminDatabase, json, requireSetting, stripeClient } from "../_shared/clients.ts";
import { checkNotABot, fingerprint } from "../_shared/guards.ts";
import {
  BadRequest, checkReady, checkoutRequest, clientIp, corsHeaders, monthlyEquivalent, parseList, rateLimitMessage, readSignup,
} from "../_shared/sponsorship.js";
import { chargePlan } from "../_shared/fees.js";

class TooMany extends Error {}

/** Per-IP and per-email limits on opening the card form (stops card testing and bots). */
async function checkRateLimit(ip: string, email: string): Promise<void> {
  const { data: verdict, error } = await adminDatabase().rpc("checkout_rate_check", {
    ip_hash: await fingerprint(`ip:${ip || "unknown"}`),
    email_hash: await fingerprint(`email:${email}`),
  });
  if (error) throw error;
  const message = rateLimitMessage(verdict);
  if (message) throw new TooMany(message);
}

/** Someone tried to give and couldn't: the most important thing to hear about (at most one alert an hour). */
async function tellCover(failure: unknown) {
  try {
    await adminDatabase().rpc("raise_alert", {
      alert_key: `checkout:${new Date().toISOString().slice(0, 13)}`,
      alert_message: `Someone tried to give and checkout failed: ${failure instanceof Error ? failure.message : "unknown error"}. Try a checkout yourself, then look at the create-sponsorship logs in Supabase.`,
    });
  } catch (alertFailure) {
    console.error("Couldn't raise an alert", alertFailure);
  }
}

const EARLIER_TRIES = 10; // about 10 seconds, while Stripe finishes a payment that's going through

/**
 * The donor left a card form and is asking for another. Close the first one for good, so it can never be paid
 * later, or find out that it was already paid. "busy" = its payment still hasn't finished either way.
 * Giving twice on purpose is untouched: after a thank-you, the page doesn't send an earlier form.
 */
async function settleEarlierForm(sessionId: string, nonprofit: { id: string; stripe_account_id: string }): Promise<"closed" | "paid" | "busy"> {
  const { data: known, error } = await adminDatabase().from("sponsors").select("id")
    .eq("stripe_checkout_session_id", sessionId).eq("nonprofit_id", nonprofit.id).maybeSingle();
  if (error) throw error;
  if (!known) return "closed"; // not a form Cover opened for this nonprofit
  const { sessions } = stripeClient().checkout;
  const onAccount = { stripeAccount: nonprofit.stripe_account_id };
  for (let tries = 0; tries < EARLIER_TRIES; tries += 1) {
    const session = await sessions.retrieve(sessionId, {}, onAccount);
    if (session.status === "complete") return "paid";
    if (session.status === "expired") return "closed";
    try {
      await sessions.expire(sessionId, {}, onAccount);
      return "closed";
    } catch (failure) {
      console.warn("The earlier card form can't be closed yet", failure instanceof Error ? failure.message : failure);
      await new Promise((done) => setTimeout(done, 1000));
    }
  }
  return "busy";
}

Deno.serve(async (request) => {
  const allowedOrigins = parseList(Deno.env.get("ALLOWED_ORIGINS"));
  const cors = corsHeaders(request.headers.get("Origin") ?? "", allowedOrigins);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (request.method === "GET") return json({ ok: true, service: "create-sponsorship" }, 200, cors); // uptime monitor
  if (request.method !== "POST") return json({ error: "Use POST." }, 405, cors);

  try {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      throw new BadRequest("Send the sign-up as JSON.");
    }
    const signup = readSignup(body);
    const ip = clientIp(request.headers);
    await checkNotABot(body, ip);
    await checkRateLimit(ip, signup.email);
    const db = adminDatabase();

    const { data: nonprofit, error: nonprofitError } = await db
      .from("nonprofits")
      .select("id, slug, name, is_live, stripe_account_id, monthly_price_cents, cover_fee_on")
      .eq("slug", signup.slug)
      .maybeSingle();
    if (nonprofitError) throw nonprofitError;
    const { data: item, error: itemError } = await db
      .from("follow_items")
      .select("id, nonprofit_id, name, status")
      .eq("id", signup.itemId)
      .maybeSingle();
    if (itemError) throw itemError;
    if (!nonprofit) throw new BadRequest("That nonprofit page doesn't exist.");
    if (!item) throw new BadRequest("That one can't be sponsored right now.");
    checkReady(nonprofit, item);
    if (signup.earlierSession) {
      const earlier = await settleEarlierForm(signup.earlierSession, nonprofit);
      if (earlier === "paid") return json({ alreadyPaid: true }, 200, cors);
      if (earlier === "busy") throw new BadRequest("Your first payment is still going through. Check your email in a few minutes before you try again.");
    }
    // Cover's 3% fee: only when this nonprofit's switch is on (off for everyone during the pilot).
    // The gift: the donor's amount (new checkout) or the nonprofit's price (old page), and how often.
    const giftCents = signup.amountCents ?? nonprofit.monthly_price_cents;
    const plan = { ...chargePlan({ giftCents, feeOn: nonprofit.cover_fee_on, coverFee: signup.coverFee }), giftCents, interval: signup.interval };

    const { data: sponsor, error: insertError } = await db
      .from("sponsors")
      .insert({
        nonprofit_id: nonprofit.id,
        item_id: item.id,
        first_name: signup.firstName,
        email: signup.email,
        show_name: signup.showName,
        last_initial: signup.lastInitial,
        business_name: signup.businessName,
        monthly_cents: monthlyEquivalent(plan.chargedCents, plan.interval), // what totals add up
        amount_cents: plan.chargedCents,
        interval: plan.interval,
        fee_percent: plan.feePercent,
        covers_fee: plan.coversFee,
        gift_name: signup.gift?.name ?? null,
        gift_email: signup.gift?.email ?? null,
        gift_message: signup.gift?.message ?? null,
        gift_send_on: signup.gift?.sendOn ?? null,
        analytics_id: signup.analyticsId, // anonymous, for the "paid" analytics step
        status: "pending",
      })
      .select("id")
      .single();
    if (insertError) throw insertError;

    const session = await stripeClient().checkout.sessions.create(
      checkoutRequest({ nonprofit, item, sponsorId: sponsor.id, signup, siteUrl: requireSetting("SITE_URL"), plan }),
      { stripeAccount: nonprofit.stripe_account_id },
    );
    const { error: linkError } = await db.from("sponsors").update({ stripe_checkout_session_id: session.id }).eq("id", sponsor.id);
    if (linkError) throw linkError;

    return json({ clientSecret: session.client_secret, sessionId: session.id, stripeAccount: nonprofit.stripe_account_id }, 200, cors);
  } catch (error) {
    if (error instanceof BadRequest) return json({ error: error.message }, 400, cors);
    if (error instanceof TooMany) return json({ error: error.message }, 429, cors);
    console.error("create-sponsorship failed", error);
    await tellCover(error);
    return json({ error: "Something went wrong on our end. Please try again in a minute." }, 500, cors);
  }
});
