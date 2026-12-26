// clients.ts - Stripe and database connections for Cover's server functions (Supabase Edge Functions, Deno).
// Secrets come from Supabase's private settings (Project Settings -> Edge Functions -> Secrets),
// never from the code or the website.

import Stripe from "npm:stripe@23";
import { createClient } from "npm:@supabase/supabase-js@2";

// Stripe's current API version (checked Nov 13, 2026). Payments use the stable version.
export const STRIPE_API_VERSION = "2026-10-28.endive";

export function requireSetting(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`Missing setting ${name}. Add it in Supabase: Edge Functions -> Secrets.`);
  return value;
}

/**
 * Cover's Stripe key. Uses the limited key (STRIPE_RESTRICTED_KEY, only the permissions Cover needs; since
 * Nov 2026 Stripe starts limited keys with sk_live_ too, so the prefix doesn't tell them apart)
 * when it's set, otherwise the full secret key. To undo a bad restricted key instantly, delete that one
 * secret in Supabase and Cover goes back to STRIPE_SECRET_KEY.
 */
export function stripeKey(): string {
  return Deno.env.get("STRIPE_RESTRICTED_KEY") || requireSetting("STRIPE_SECRET_KEY");
}

export function stripeClient(): Stripe {
  return new Stripe(stripeKey(), {
    apiVersion: STRIPE_API_VERSION as Stripe.LatestApiVersion,
    httpClient: Stripe.createFetchHttpClient(),
    appInfo: { name: "Cover" },
  });
}

/** Database connection with full access. Server-only: never send this key to a browser. */
export function adminDatabase() {
  return createClient(requireSetting("SUPABASE_URL"), requireSetting("SUPABASE_SERVICE_ROLE_KEY"), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...headers, "Content-Type": "application/json" } });
}

/**
 * After a gift ends: cancel its unpaid bills at Stripe, so the card is never tried again. Ending the gift
 * alone isn't enough: on Stripe's test system (Dec 26, 2026) a retry that was already planned still ran
 * afterwards. If Stripe can't be reached, Cover gets an alert; the gift itself has already ended.
 */
export async function cancelUnpaidBills(subscriptionId: string, account: string): Promise<void> {
  try {
    const stripe = stripeClient();
    const { data: open } = await stripe.invoices.list({ subscription: subscriptionId, status: "open", limit: 20 }, { stripeAccount: account });
    for (const invoice of open) await stripe.invoices.voidInvoice(invoice.id!, {}, { stripeAccount: account });
  } catch (failure) {
    console.error("Couldn't cancel the unpaid bill of an ended gift", subscriptionId, failure);
    const { error } = await adminDatabase().rpc("raise_alert", {
      alert_key: `unpaid_bill:${subscriptionId}`,
      alert_message: `A gift ended, but Cover couldn't cancel its unpaid bill, so Stripe may try the card once more. In Stripe account ${account}, open subscription ${subscriptionId} and void its open invoice.`,
    });
    if (error) console.error("Couldn't raise the unpaid bill alert", error.message);
  }
}

const idOf = (thing: string | { id: string } | null | undefined): string | null => (typeof thing === "string" ? thing : thing?.id ?? null);

/**
 * A gift's card failed and the sponsor put in a new one: pay the unpaid bill with it now, instead of waiting
 * days for Stripe's next planned try. Each card is tried once: when the last try already used this card,
 * nothing happens, and a repeated request gets the same answer from Stripe instead of a second charge.
 * "current" = the gift isn't behind. "paid" / "declined" = the new card was tried. "nothing" = no new card yet.
 */
export async function payWithNewCard(subscriptionId: string, account: string): Promise<"current" | "paid" | "declined" | "nothing"> {
  const stripe = stripeClient();
  const onAccount = { stripeAccount: account };
  const subscription = await stripe.subscriptions.retrieve(subscriptionId, { expand: ["customer"] }, onAccount);
  if (subscription.status === "active") return "current";
  if (subscription.status !== "past_due") return "nothing";
  const customer = subscription.customer as Stripe.Customer;
  const card = idOf(subscription.default_payment_method) ?? idOf(customer.invoice_settings?.default_payment_method);
  const { data: [bill] } = await stripe.invoices.list({ subscription: subscriptionId, status: "open", limit: 1 }, onAccount);
  if (!card || !bill) return "nothing";
  const { data: tries } = await stripe.invoicePayments.list({ invoice: bill.id!, limit: 10, expand: ["data.payment.payment_intent"] }, onAccount);
  const failedCards = tries.map((t) => idOf((t.payment.payment_intent as Stripe.PaymentIntent | undefined)?.last_payment_error?.payment_method));
  if (!failedCards.some(Boolean) || failedCards.includes(card)) return "nothing";
  try {
    const paid = await stripe.invoices.pay(bill.id!, { payment_method: card }, { ...onAccount, idempotencyKey: `cover-new-card-${bill.id}-${card}` });
    return paid.status === "paid" ? "paid" : "nothing";
  } catch (failure) {
    if (failure instanceof Stripe.errors.StripeCardError) return "declined";
    throw failure;
  }
}
