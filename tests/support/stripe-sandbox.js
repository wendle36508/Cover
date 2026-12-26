// Lets a practice run use Stripe's REAL test system through the official Stripe CLI, which is signed in to
// Cover's sandbox. The CLI holds the sign-in, so no key is ever read, printed or saved here. Refuses to start
// unless the only account signed in is the sandbox, and never passes --live.

import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";

export const SANDBOX = "acct_1UbNUDRrexQ0ub4i";
const EVENTS = ["checkout.session.completed", "checkout.session.async_payment_succeeded", "checkout.session.async_payment_failed", "checkout.session.expired",
  "customer.subscription.updated", "customer.subscription.deleted", "invoice.paid", "invoice.payment_failed", "charge.dispute.created",
  "radar.early_fraud_warning.created", "charge.refunded"]; // the same list as Cover's live webhook
const later = (ms) => new Promise((done) => setTimeout(done, ms));

export async function stripeSandbox({ cli, account, version }) {
  const run = (args) => new Promise((done) => execFile(cli, args, { maxBuffer: 2 ** 25, windowsHide: true }, (error, stdout, stderr) => done({ error, stdout, stderr })));
  const who = (await run(["whoami"])).stdout;
  const accounts = [...new Set(who.match(/acct_\w+/g))];
  if (accounts.length !== 1 || accounts[0] !== SANDBOX || !/sandbox/.test(who)) throw new Error(`Not signed in to only Cover's sandbox (saw ${accounts.join(", ") || "nothing"})`);
  const secret = (await run(["listen", "--print-secret"])).stdout.trim();
  if (!secret.startsWith("whsec_")) throw new Error("Couldn't get the local signing secret");

  const calls = [];
  /** One Stripe request. params: [["key", "value"], ...] in Stripe's form style. */
  async function api(method, path, params = [], { onAccount = account, idempotency, apiVersion = version } = {}) {
    const args = [method.toLowerCase(), path, "--color", "off", "-v", apiVersion, ...(onAccount ? ["--stripe-account", onAccount] : []), ...(idempotency ? ["-i", idempotency] : []),
      ...(method === "DELETE" ? ["--confirm"] : []), ...params.flatMap(([k, v]) => ["-d", `${k}=${v}`])];
    let { stdout, stderr } = await run(args);
    for (let again = 0; again < 2 && method === "GET" && !stdout.includes("{"); again += 1) ({ stdout, stderr } = await run(args)); // a network blip while reading
    const start = stdout.indexOf("{");
    if (start < 0) throw new Error(`Stripe CLI gave no answer for ${method} ${path}: ${stderr.slice(0, 300)}`);
    const body = JSON.parse(stdout.slice(start));
    const status = body.error ? (body.error.code === "resource_missing" ? 404 : 400) : 200;
    calls.push({ method, path, params, status, error: body.error?.message });
    return { status, body };
  }
  const must = async (...args) => {
    const { status, body } = await api(...args);
    if (status !== 200) throw new Error(`Stripe: ${args[0]} ${args[1]}: ${body.error.message}`);
    return body;
  };

  const clocks = new Map(); // email -> { clock, customer }
  /** Cover's own requests. The one change: each sign-up's customer sits on a test clock, so time can be moved. */
  async function answer(request, url, text) {
    const path = url.pathname.replace("/stripe", "");
    let params = [...(request.method === "GET" ? url.searchParams : new URLSearchParams(text))];
    if (path === "/v1/checkout/sessions" && request.method === "POST") {
      const email = params.find(([k]) => k === "customer_email")?.[1];
      if (!email) return api("POST", path, params, { onAccount: request.headers["stripe-account"], apiVersion: request.headers["stripe-version"] });
      const clock = await must("POST", "/v1/test_helpers/test_clocks", [["frozen_time", Math.floor(Date.now() / 1000)], ["name", `Cover test ${email}`.slice(0, 90)]]);
      const customer = await must("POST", "/v1/customers", [["email", email], ["test_clock", clock.id]]);
      clocks.set(email, { clock: clock.id, customer: customer.id, now: clock.frozen_time });
      params = params.map(([k, v]) => (k === "customer_email" ? ["customer", customer.id] : [k, v]));
    }
    return api(request.method, path, params, { onAccount: request.headers["stripe-account"], idempotency: request.headers["idempotency-key"], apiVersion: request.headers["stripe-version"] });
  }

  /** Move one sponsor's clock to a moment (unix seconds) and wait until Stripe has caught up. */
  async function advance(email, to) {
    const place = clocks.get(email);
    await must("POST", `/v1/test_helpers/test_clocks/${place.clock}/advance`, [["frozen_time", Math.floor(to)]]);
    for (let i = 0; i < 90; i += 1) {
      const { status } = await must("GET", `/v1/test_helpers/test_clocks/${place.clock}`);
      if (status === "ready") { place.now = Math.floor(to); return; }
      if (status === "internal_failure") throw new Error("Stripe's test clock broke");
      await later(1000);
    }
    throw new Error("Stripe's test clock is still catching up after 90 seconds");
  }

  /** Real, signed messages from Stripe, passed on untouched to Cover's webhook and noted here. */
  const events = [];
  let relay;
  let listener;
  async function listen(webhookUrl) {
    const pass = async (raw, signature) => (await fetch(webhookUrl, { method: "POST", headers: { "Content-Type": "application/json", "Stripe-Signature": signature }, body: raw })).status;
    relay = createServer(async (request, response) => {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const event = JSON.parse(raw);
      const customer = event.data.object.customer?.id ?? event.data.object.customer;
      if (![...clocks.values()].some((c) => c.customer === customer)) return response.writeHead(200).end(); // from another run
      const status = await pass(raw, request.headers["stripe-signature"]).catch(() => 599);
      events.push({ id: event.id, type: event.type, account: event.account, api_version: event.api_version, object: event.data.object, status, again: () => pass(raw, request.headers["stripe-signature"]) });
      response.writeHead(status).end();
    });
    await new Promise((ready) => relay.listen(0, "127.0.0.1", ready));
    listener = spawn(cli, ["listen", "--skip-update", "--color", "off", "--events", EVENTS.join(","), "--forward-connect-to", `http://127.0.0.1:${relay.address().port}/`], { windowsHide: true });
    await new Promise((ready, failed) => {
      const heard = (chunk) => /Ready/i.test(String(chunk)) && ready();
      listener.stdout.on("data", heard); listener.stderr.on("data", heard);
      listener.on("exit", () => failed(new Error("The Stripe listener stopped")));
    });
  }
  const close = () => { listener?.kill(); relay?.close(); };
  return { secret, api, must, answer, advance, listen, events, calls, clocks, close };
}
