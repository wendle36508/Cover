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
  const products = new Map();
  const customers = new Map(); // id -> { invoice_settings: { default_payment_method } }
  const health = { object: "account", id: account, charges_enabled: true, payouts_enabled: true, capabilities: { card_payments: "active" }, requirements: {} };
  const invoices = [];
  const requests = [];
  let n = 0;
  const id = (prefix) => `${prefix}_practice${(n += 1)}`;
  let down = false;
  let billsStuck = false; // true = Stripe can't cancel unpaid bills right now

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
    if (path === `/v1/accounts/${account}`) return { body: health }; // Cover asks about the account itself, not on its behalf
    if (request.headers["stripe-account"] !== account) return problem(400, `This request must name the nonprofit's account, not ${request.headers["stripe-account"]}`);
    const [, , kind, one, two] = path.split("/");
    if (path === "/v1/checkout/sessions" && request.method === "POST") return checkoutSession(form);
    if (kind === "checkout" && path.endsWith("/expire")) {
      const session = sessions.get(two);
      if (session?.status !== "open") return problem(400, "Only Checkout Sessions with a status in [\"open\"] can be expired.");
      return { body: Object.assign(session, { status: "expired" }) };
    }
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
        const product = products.get(change?.price_data?.product);
        if (change?.id !== line.id || !product) return problem(400, "That isn't this subscription's item");
        // Real Stripe archives the product it makes at checkout and refuses new prices on it.
        if (!product.active) return problem(400, `The product \`${product.id}\` is archived. Unarchive the product to use this price or plan in a subscription or subscription schedule.`);
        if (form.proration_behavior !== "none") return problem(400, "Would charge the sponsor right away");
        line.price = { ...line.price, id: id("price"), product: product.id, unit_amount: Number(change.price_data.unit_amount), recurring: { interval: change.price_data.recurring.interval } };
      }
      const expands = [...url.searchParams].filter(([k]) => k.startsWith("expand")).map(([, v]) => v);
      const body = { ...sub };
      if (expands.some((v) => v.startsWith("customer"))) body.customer = customers.get(sub.customer);
      const [line] = sub.items.data;
      if (expands.includes("items.data.price.product")) body.items = { data: [{ ...line, price: { ...line.price, product: products.get(line.price.product) } }] };
      return { body };
    }
    if (path === "/v1/products" && request.method === "POST") {
      if (!form.name) return problem(400, "Missing required param: name.");
      const product = { object: "product", id: id("prod"), active: true, name: form.name, description: form.description ?? null };
      products.set(product.id, product);
      return { body: product };
    }
    if (path === "/v1/invoices") {
      const [forGift, status] = ["subscription", "status"].map((name) => url.searchParams.get(name));
      return { body: { object: "list", has_more: false, data: invoices.filter((i) => i.subscription === forGift && (!status || i.status === status)).reverse() } };
    }
    if (path === "/v1/invoice_payments") {
      const invoice = invoices.find((i) => i.id === url.searchParams.get("invoice"));
      return { body: { object: "list", has_more: false, data: invoice.triedCards.map((card) => ({ object: "invoice_payment", payment: { type: "payment_intent", payment_intent: { last_payment_error: { payment_method: { id: card } } } } })) } };
    }
    if (kind === "invoices" && two === "pay") {
      const invoice = invoices.find((i) => i.id === one);
      if (invoice?.status !== "open") return problem(400, "Invoice is already paid");
      const sub = subscriptions.get(invoice.subscription);
      const card = customers.get(sub.customer).invoice_settings.default_payment_method;
      if (form.payment_method !== card?.id) return problem(400, "That isn't this customer's card");
      if (!card.works) {
        invoice.triedCards.push(card.id);
        return { status: 402, body: { error: { type: "card_error", code: "card_declined", message: "Your card was declined." } } };
      }
      Object.assign(invoice, { status: "paid", amount_paid: invoice.amount_due, status_transitions: { paid_at: now() } });
      sub.status = "active";
      return { body: invoice };
    }
    if (kind === "invoices" && two === "void" && request.method === "POST") {
      if (billsStuck) return { status: 500, body: { error: { type: "api_error", message: "Stripe is having trouble" } } };
      const invoice = invoices.find((i) => i.id === one);
      if (invoice?.status !== "open") return problem(400, "Only an open invoice can be voided");
      return { body: Object.assign(invoice, { status: "void" }) };
    }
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
      object: "invoice", id: id("in"), subscription: sub.id, status: paid ? "paid" : "open", amount_due: amount, amount_paid: paid ? amount : 0, created: at, attempt_count: attempts, triedCards: paid ? [] : [sub.firstCard],
      status_transitions: { paid_at: paid ? at : null }, hosted_invoice_url: "https://invoice.stripe.com/practice", parent: { type: "subscription_details", subscription_details: { subscription: sub.id } },
    };
    invoices.push(invoice);
    return invoice;
  };
  const event = (type, object) => ({ id: id("evt"), object: "event", api_version: "2026-10-28.endive", created: now(), account, type, data: { object: structuredClone(object) } });
  const subOf = (sessionId) => subscriptions.get(sessions.get(sessionId)?.subscription ?? sessionId);

  return {
    answer, requests, sessions, subscriptions, invoices, health,
    setDown: (value) => (down = value),
    setBillsStuck: (value) => (billsStuck = value),
    bySecret: (secret) => [...sessions.values()].find((s) => s.client_secret === secret),
    /** The donor pays on Stripe's form. Returns the messages Stripe would send Cover, in the order it may send them. */
    pay(sessionId) {
      const session = sessions.get(sessionId);
      if (session.status !== "open") throw new Error("That card form is closed");
      Object.assign(session, { status: "complete", payment_status: "paid", customer: id("cus") });
      customers.set(session.customer, { object: "customer", id: session.customer, invoice_settings: { default_payment_method: null } });
      if (session.mode === "payment") return [event("checkout.session.completed", session)];
      const product = { object: "product", id: id("prod"), active: false, name: session.product_name, description: null }; // made by checkout, so already archived
      products.set(product.id, product);
      const days = session.interval === "year" ? 365 : 30;
      const sub = {
        object: "subscription", id: id("sub"), customer: session.customer, status: "active", metadata: session.forSubscription, cancel_at_period_end: false,
        firstCard: `pm_first_${session.id}`,
        default_payment_method: { object: "payment_method", id: `pm_first_${session.id}`, type: "card", card: { brand: "visa", last4: "4242", exp_month: 4, exp_year: 2030 } },
        items: { data: [{ id: id("si"), current_period_end: now() + days * DAY, price: { id: id("price"), product: product.id, unit_amount: session.amount_total, recurring: { interval: session.interval } } }] },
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
    /** They type a new card on Stripe's own page: it's saved on the customer, and the gift uses it from then on. */
    newCard(sessionId, last4, works = true) {
      const sub = subOf(sessionId);
      sub.default_payment_method = null;
      customers.get(sub.customer).invoice_settings.default_payment_method = { object: "payment_method", id: id("pm"), type: "card", works, card: { brand: "mastercard", last4, exp_month: 4, exp_year: 2031 } };
    },
    accountNews: (object = health) => [event("account.updated", object)],
    ended: (sessionId, reason = "cancellation_requested") => [event("customer.subscription.deleted", Object.assign(subOf(sessionId), { status: "canceled", cancellation_details: { reason } }))],
    refund: (sessionId, full = true) => [event("charge.refunded", { object: "charge", id: id("ch"), refunded: full, metadata: sessions.get(sessionId).forPayment })],
    /** The headers Stripe signs a message with. */
    sign(body) {
      const t = now();
      return { "Stripe-Signature": `t=${t},v1=${createHmac("sha256", webhookSecret).update(`${t}.${body}`).digest("hex")}` };
    },
  };
}
