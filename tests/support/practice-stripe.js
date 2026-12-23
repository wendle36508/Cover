// A pretend Stripe for practice runs: just the requests Cover makes, on one nonprofit's account, in memory.
// It is strict where a mistake would cost a real gift (missing account, unknown ids, wrong amounts), but it
// is NOT Stripe: the same steps still need a run in Stripe's own test mode.

import { createHmac } from "node:crypto";

const DAY = 86400;
const now = () => Math.floor(Date.now() / 1000);

/** "line_items[0][price_data][unit_amount]=2500" as nested objects. */
export function readForm(text) {
  const result = {};
  for (const [key, value] of new URLSearchParams(text)) {
    const path = key.replaceAll("]", "").split("[");
    let place = result;
    path.slice(0, -1).forEach((part) => (place = place[part] ??= {}));
    place[path.at(-1)] = value;
  }
  return result;
}

const problem = (status, message, code) => ({ status, body: { error: { type: "invalid_request_error", message, code } } });

export function pretendStripe({ account, webhookSecret }) {
  const sessions = new Map();
  const subscriptions = new Map();
  const invoices = [];
  const requests = [];
  let n = 0;
  const id = (prefix) => `${prefix}_practice${(n += 1)}`;
  let down = false;

  function checkoutSession(form) {
    const price = form.line_items?.[0]?.price_data;
    const amount = Number(price?.unit_amount);
    if (!Number.isInteger(amount) || amount < 50) return problem(400, "Invalid unit_amount");
    if (price.currency !== "usd") return problem(400, "Invalid currency");
    if ((form.mode === "subscription") !== Boolean(price.recurring)) return problem(400, "mode and recurring don't match");
    if (form.payment_method_types) return problem(400, "Received unknown parameter: payment_method_types");
    const session = {
      object: "checkout.session", id: id("cs"), client_secret: id("cs_secret"), mode: form.mode, status: "open", payment_status: "unpaid", amount_total: amount,
      customer: null, subscription: null, customer_email: form.customer_email, metadata: form.metadata ?? {}, interval: price.recurring?.interval ?? null,
      product_name: price.product_data?.name, forSubscription: form.subscription_data?.metadata ?? {}, forPayment: form.payment_intent_data?.metadata ?? {},
    };
    sessions.set(session.id, session);
    return { body: session };
  }

  /** One request from Cover's server code. */
  function answer(request, url, text) {
    const path = url.pathname.replace("/stripe", "");
    const form = readForm(text);
    requests.push({ method: request.method, path, form });
    if (down) return { status: 500, body: { error: { type: "api_error", message: "Stripe is having trouble" } } };
    if (!(request.headers.authorization ?? "").startsWith("Bearer sk_test_")) return problem(401, "Invalid API Key provided");
    if (request.headers["stripe-account"] !== account) return problem(400, `This request must name the nonprofit's account, not ${request.headers["stripe-account"]}`);
    const [, , kind, one, two] = path.split("/");
    if (path === "/v1/checkout/sessions" && request.method === "POST") return checkoutSession(form);
    if (kind === "checkout" && two) return sessions.has(two) ? { body: sessions.get(two) } : problem(404, "No such checkout.session", "resource_missing");
    if (kind === "subscriptions" && one) {
      const sub = subscriptions.get(one);
      if (!sub) return problem(404, "No such subscription", "resource_missing");
      if (request.method === "DELETE") {
        if (sub.status === "canceled") return problem(404, "No such subscription", "resource_missing");
        Object.assign(sub, { status: "canceled", cancellation_details: { reason: "cancellation_requested" } });
      } else if (request.method === "POST") {
        const change = form.items?.[0];
        const line = sub.items.data[0];
        if (change?.id !== line.id || change.price_data?.product !== line.price.product) return problem(400, "That isn't this subscription's item");
        if (form.proration_behavior !== "none") return problem(400, "Would charge the sponsor right away");
        line.price = { ...line.price, id: id("price"), unit_amount: Number(change.price_data.unit_amount), recurring: { interval: change.price_data.recurring.interval } };
      }
      return { body: sub };
    }
    if (path === "/v1/invoices") return { body: { object: "list", has_more: false, data: invoices.filter((i) => i.subscription === url.searchParams.get("subscription")).reverse() } };
    if (path === "/v1/billing_portal/configurations") return { body: { object: "billing_portal.configuration", id: id("bpc") } };
    if (path === "/v1/billing_portal/sessions") {
      if (form.flow_data?.type !== "payment_method_update" || !form.customer) return problem(400, "Not a card update");
      return { body: { object: "billing_portal.session", id: id("bps"), url: `https://billing.stripe.com/practice/${form.customer}`, return_url: form.return_url } };
    }
    return problem(404, `The practice Stripe doesn't know ${request.method} ${path}`);
  }

  const invoiceFor = (sub, paid, attempts = 1) => {
    const amount = sub.items.data[0].price.unit_amount;
    const at = now();
    const invoice = {
      object: "invoice", id: id("in"), subscription: sub.id, status: paid ? "paid" : "open", amount_due: amount, amount_paid: paid ? amount : 0, created: at, attempt_count: attempts,
      status_transitions: { paid_at: paid ? at : null }, hosted_invoice_url: "https://invoice.stripe.com/practice", parent: { type: "subscription_details", subscription_details: { subscription: sub.id } },
    };
    invoices.push(invoice);
    return invoice;
  };
  const event = (type, object) => ({ id: id("evt"), object: "event", api_version: "2026-10-28.endive", created: now(), account, type, data: { object: structuredClone(object) } });
  const subOf = (sessionId) => subscriptions.get(sessions.get(sessionId)?.subscription ?? sessionId);

  return {
    answer, requests, sessions, subscriptions,
    setDown: (value) => (down = value),
    bySecret: (secret) => [...sessions.values()].find((s) => s.client_secret === secret),
    /** The donor pays on Stripe's form. Returns the messages Stripe would send Cover, in the order it may send them. */
    pay(sessionId) {
      const session = sessions.get(sessionId);
      if (session.status !== "open") throw new Error("That card form is closed");
      Object.assign(session, { status: "complete", payment_status: "paid", customer: id("cus") });
      if (session.mode === "payment") return [event("checkout.session.completed", session)];
      const days = session.interval === "year" ? 365 : 30;
      const sub = {
        object: "subscription", id: id("sub"), customer: session.customer, status: "active", metadata: session.forSubscription, cancel_at_period_end: false,
        default_payment_method: { object: "payment_method", type: "card", card: { brand: "visa", last4: "4242", exp_month: 4, exp_year: 2030 } },
        items: { data: [{ id: id("si"), current_period_end: now() + days * DAY, price: { id: id("price"), product: id("prod"), unit_amount: session.amount_total, recurring: { interval: session.interval } } }] },
      };
      subscriptions.set(sub.id, sub);
      session.subscription = sub.id;
      return [event("invoice.paid", invoiceFor(sub, true)), event("checkout.session.completed", session)];
    },
    /** The donor walked away: Stripe closes the form after a day. */
    expire: (sessionId) => [event("checkout.session.expired", Object.assign(sessions.get(sessionId), { status: "expired" }))],
    renew(sessionId) {
      const sub = subOf(sessionId);
      sub.items.data[0].current_period_end += 30 * DAY;
      const wasFailing = sub.status === "past_due";
      sub.status = "active";
      return [event("invoice.paid", invoiceFor(sub, true)), ...(wasFailing ? [event("customer.subscription.updated", sub)] : [])];
    },
    failCard(sessionId, attempts = 1) {
      const sub = subOf(sessionId);
      sub.status = "past_due";
      return [event("invoice.payment_failed", invoiceFor(sub, false, attempts)), event("customer.subscription.updated", sub)];
    },
    ended: (sessionId, reason = "cancellation_requested") => [event("customer.subscription.deleted", Object.assign(subOf(sessionId), { status: "canceled", cancellation_details: { reason } }))],
    refund: (sessionId, full = true) => [event("charge.refunded", { object: "charge", id: id("ch"), refunded: full, metadata: sessions.get(sessionId).forPayment })],
    /** The headers Stripe signs a message with. */
    sign(body) {
      const t = now();
      return { "Stripe-Signature": `t=${t},v1=${createHmac("sha256", webhookSecret).update(`${t}.${body}`).digest("hex")}` };
    },
  };
}
