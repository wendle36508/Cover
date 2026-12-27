// Runs Cover's monthly and yearly gifts on Stripe's REAL test system (Cover's sandbox): Cover's own checkout page and
// server code, Stripe's own card form and messages, and test clocks to jump ahead months. The database and emails are
// practice ones, so nothing live is touched and no email leaves. Needs the Stripe CLI signed in to Cover sandbox only.
//
// Run:  node scripts/stripe_test_run.mjs <path to stripe.exe> <path to chrome-headless-shell> [screenshot folder]

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";

import { makeManageToken } from "../supabase/functions/_shared/email.js";
import { freshDatabase } from "../tests/support/database.js";
import { startPracticeServer } from "../tests/support/practice-server.js";
import { stripeSandbox } from "../tests/support/stripe-sandbox.js";

const [cli, chromePath, shots = mkdtempSync(join(tmpdir(), "cover-stripe-"))] = process.argv.slice(2);
if (![cli, chromePath].every((path) => path && existsSync(path))) {
  console.error("Usage: node scripts/stripe_test_run.mjs <stripe.exe> <chrome-headless-shell> [screenshot folder]");
  process.exit(2);
}
mkdirSync(shots, { recursive: true });
const ROOT = join(import.meta.dirname, "..");
const API = "https://practice.test";
const ACCOUNT = "acct_1UbSFRRrexyGs4Q9"; // the sandbox's test nonprofit with its own full Stripe account, like a real one
const VERSION = "2026-10-28.endive";
const LINK_SECRET = "practice-link-secret-that-is-long-enough";
const CRON = "practice-cron-secret-that-is-long-enough-123";
const PORTS = Number(process.env.PORTS ?? 42971); // give each run its own when running several side by side
const HOUR = 3600;
const DAY = 24 * HOUR;
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml", ".jpg": "image/jpeg", ".woff2": "font/woff2" };
// The sandbox's PUBLIC key, from the site's own history (it was on the site before launch).
const PUBLIC_KEY = execFileSync("git", ["show", "c7a3d7c:docs/js/config.js"], { cwd: ROOT, encoding: "utf8" }).match(/pk_test_\w+/)[0];
const later = (ms) => new Promise((done) => setTimeout(done, ms));

const stripe = await stripeSandbox({ cli, account: ACCOUNT, version: VERSION });
const db = await freshDatabase();
const practice = await startPracticeServer(db);
const { state } = practice;
state.stripe = stripe;
const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const gift = (email) => one("select * from public.sponsors where email = $1 order by created_at desc limit 1", [email]);
const mail = (email) => state.emails.filter((e) => e.to[0] === email);
await db.exec("update public.cover_settings set resend_daily_limit = null");
const ADMIN = "11111111-1111-4111-8111-111111111111";
await db.query("insert into auth.users (id, email) values ($1, 'tanner@example.com')", [ADMIN]);
await db.query("insert into public.cover_admins (user_id) values ($1)", [ADMIN]);
const np = (await one("insert into public.nonprofits (slug, name, kind, is_live, new_page, stripe_account_id, page) values ('harbor-paws', 'Harbor Paws', 'animal', true, true, $1, $2) returning id",
  [ACCOUNT, { navLabel: "Dogs", template: "rescue", everyone: "every dog here" }])).id;
await db.query("insert into public.follow_items (nonprofit_id, name, story, photo_url) values ($1, 'Burt', 'Burt loves naps.', $2)", [np, `${API}/seed/dog-smile.jpg`]);

const children = [];
/** Stop every helper this run started, even if it crashed. */
function stopHelpers() {
  stripe.close();
  for (const child of children.splice(0)) {
    if (process.platform !== "win32") child.kill();
    else try { execFileSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" }); } catch { /* already gone */ }
  }
}
process.on("exit", stopHelpers);
async function startFunction(name, port) {
  const child = spawn("npx", ["--yes", "deno@2", "run", "-A", "--no-lock", "--config", "supabase/functions/deno.json", "--preload", "tests/support/practice-preload.js", `supabase/functions/${name}/index.ts`], {
    cwd: ROOT, shell: process.platform === "win32",
    env: { ...process.env, PRACTICE_PORT: String(port), SUPABASE_URL: practice.url, SUPABASE_ANON_KEY: "anon-key", SUPABASE_SERVICE_ROLE_KEY: "service-key", SITE_URL: "https://covergiving.com",
      EMAIL_LINK_SECRET: LINK_SECRET, CRON_SECRET: CRON, RESEND_API_KEY: "re_practice", STRIPE_SECRET_KEY: "sk_test_practice", STRIPE_WEBHOOK_SECRET: stripe.secret, ALLOWED_ORIGINS: "http://127.0.0.1", NO_COLOR: "1" },
  });
  children.push(child);
  const fn = { port, log: "" };
  await new Promise((ready, failed) => {
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { fn.log += chunk; if (fn.log.includes("READY")) ready(); });
    child.on("exit", () => failed(new Error(`${name} didn't start:\n${fn.log}`)));
  });
  return fn;
}
const NAMES = ["create-sponsorship", "sponsor-portal", "stripe-webhook", "sponsor-email", "stripe-sync"];
const functions = Object.fromEntries(await Promise.all(NAMES.map(async (name, i) => [name, await startFunction(name, PORTS + i)])));
await stripe.listen(`http://127.0.0.1:${functions["stripe-webhook"].port}/`);
async function call(name, body, headers = {}) {
  const response = await fetch(`http://127.0.0.1:${functions[name].port}/`, { method: "POST", headers: { "Content-Type": "application/json", "x-forwarded-for": "10.0.0.9", ...headers }, body: JSON.stringify(body) });
  const answer = await response.json().catch(() => null);
  assert.equal(response.status, 200, `${name}: ${JSON.stringify(answer)}`);
  return answer;
}
const sendEmails = () => call("sponsor-email", { action: "send_due" }, { "x-cron-secret": CRON });
const nightly = () => call("stripe-sync", {}, { "x-cron-secret": CRON });
/** What a sponsor does in My sponsorships, with their own signed link. */
const portal = async (email, action, more = {}) => call("sponsor-portal", { action, token: await makeManageToken(LINK_SECRET, email), sponsorId: (await gift(email)).id, ...more });

// ---------- the website and the hidden browser (Stripe's own card form is the real one) ----------

const site = createServer((request, response) => {
  const path = new URL(request.url, "http://x").pathname;
  const file = join(ROOT, "docs", path);
  if (path.includes("..") || path.endsWith("/") || !existsSync(file)) return response.writeHead(404).end();
  const body = path === "/js/config.js" ? readFileSync(file, "utf8").replace(/https:\/\/[a-z]+\.supabase\.co/g, API).replace(/pk_live_\w+/g, PUBLIC_KEY) : readFileSync(file);
  if (path === "/js/config.js" && /pk_live_\w{6,}/.test(String(body))) throw new Error("live key left in the practice page");
  response.writeHead(200, { "Content-Type": TYPES[extname(path)] ?? "application/octet-stream" }).end(body);
});
await new Promise((ready) => site.listen(0, "127.0.0.1", ready));
const SITE = `http://127.0.0.1:${site.address().port}`;
const TURNSTILE_JS = `globalThis.turnstile = { render: (where, options) => { globalThis.pass = () => setTimeout(() => options.callback("practice"), 20); pass(); return 1; }, reset: () => pass() };`;
const chrome = spawn(chromePath, ["--headless", "--disable-gpu", "--disable-web-security", "--disable-site-isolation-trials", "--disable-features=IsolateOrigins,site-per-process", "--remote-debugging-port=0",
  `--user-data-dir=${mkdtempSync(join(tmpdir(), "cover-browser-"))}`, "about:blank"]);
children.push(chrome);
const cdpPort = await new Promise((found) => { let log = ""; chrome.stderr.on("data", (c) => { log += c; const m = log.match(/127\.0\.0\.1:(\d+)\/devtools/); if (m) found(m[1]); }); });
const target = (await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json()).find((t) => t.type === "page");
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((open) => (socket.onopen = open));
const waiting = new Map();
let sequence = 0;
const cdp = (method, params = {}) => new Promise((ok, no) => {
  const id = (sequence += 1);
  const tooLong = setTimeout(() => { waiting.delete(id); no(new Error(`the hidden browser froze on ${method}`)); }, 15000);
  waiting.set(id, [(value) => { clearTimeout(tooLong); ok(value); }, (error) => { clearTimeout(tooLong); no(error); }]);
  socket.send(JSON.stringify({ id, method, params }));
});
async function answerPage({ requestId, request }) {
  const url = new URL(request.url);
  let [status, type, body] = [200, "application/json", Buffer.from("")];
  try {
    if (url.hostname === "challenges.cloudflare.com") [type, body] = ["text/javascript", Buffer.from(TURNSTILE_JS)];
    else if (request.method === "OPTIONS") status = 204;
    else if (url.pathname.startsWith("/seed/")) [type, body] = ["image/jpeg", readFileSync(join(ROOT, "docs/photos", url.pathname.slice(6)))];
    else {
      const fn = url.pathname.match(/^\/functions\/v1\/([\w-]+)/)?.[1];
      const sent = Object.fromEntries(Object.entries(request.headers).filter(([k]) => !/^(host|origin|content-length)$/i.test(k)));
      const response = await fetch(fn ? `http://127.0.0.1:${functions[fn].port}/${url.search}` : `${practice.url}${url.pathname}${url.search}`,
        { method: request.method, headers: { ...sent, "x-forwarded-for": "10.0.0.8" }, body: request.method === "GET" ? undefined : request.postData });
      status = response.status;
      body = Buffer.from(await response.arrayBuffer());
    }
  } catch (failure) { status = 500; console.log("page request failed:", url.pathname, failure.message); }
  const allow = ["Origin", "Headers", "Methods"].map((what) => ({ name: `Access-Control-Allow-${what}`, value: "*" }));
  await cdp("Fetch.fulfillRequest", { requestId, responseCode: status, responseHeaders: [...allow, { name: "Content-Type", value: type }], body: body.toString("base64") });
}
socket.onmessage = ({ data }) => {
  const message = JSON.parse(data);
  if (message.id) {
    const [ok, no] = waiting.get(message.id) ?? [() => {}, () => {}]; // answered after its time limit
    waiting.delete(message.id);
    if (message.error) no(new Error(message.error.message)); else ok(message.result);
  } else if (message.method === "Fetch.requestPaused") answerPage(message.params).catch(() => {});
};
for (const domain of ["Page", "Runtime", "DOM"]) await cdp(`${domain}.enable`);
await cdp("Network.enable");
await cdp("Network.setBlockedURLs", { urls: ["*posthog.com*"] }); // practice visits never reach the real analytics
await cdp("Fetch.enable", { patterns: [`${API}/*`, "https://challenges.cloudflare.com/*"].map((urlPattern) => ({ urlPattern })) });
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 1200, deviceScaleFactor: 1, mobile: false });
const evaluate = async (expression, contextId) => {
  const result = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, ...(contextId ? { contextId } : {}) });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  return result.result.value;
};
async function until(what, expression, context = () => undefined, seconds = 30) {
  for (let i = 0; i < seconds * 5; i += 1) {
    if (await Promise.resolve(context()).then((c) => (c === null ? false : evaluate(expression, c))).catch(() => false)) return;
    await later(200);
  }
  throw new Error(`never saw ${what}`);
}
const shot = async (name) => writeFileSync(join(shots, `${name}.png`), Buffer.from((await cdp("Page.captureScreenshot", { format: "png" })).data, "base64"));
const frames = (tree) => [tree.frame, ...(tree.childFrames ?? []).flatMap(frames)];
/** Run something inside whichever of Stripe's frames has this field. */
async function frameWith(selector) {
  for (const frame of frames((await cdp("Page.getFrameTree")).frameTree)) {
    const world = await cdp("Page.createIsolatedWorld", { frameId: frame.id }).catch(() => null);
    if (world && await evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`, world.executionContextId).catch(() => false)) return world.executionContextId;
  }
  return null;
}
async function typeIn(selector, text) {
  const context = await frameWith(selector);
  assert.ok(context, `Stripe's form has no ${selector}`);
  await evaluate(`(() => { const f = document.querySelector(${JSON.stringify(selector)}); f.scrollIntoView({ block: "center" }); f.focus(); f.select?.(); })()`, context);
  for (const key of text) await cdp("Input.dispatchKeyEvent", { type: "char", text: key });
}
async function stripeText() {
  let all = "";
  for (const frame of frames((await cdp("Page.getFrameTree")).frameTree)) {
    if (!/stripe/.test(frame.url)) continue;
    const world = await cdp("Page.createIsolatedWorld", { frameId: frame.id }).catch(() => null);
    if (world) all += await evaluate(`(document.body?.innerText ?? "") + " | " + [...document.querySelectorAll("input,select,button")].map((x) => x.id || x.name || x.textContent).join(",")`, world.executionContextId).catch(() => "");
  }
  return all;
}

/** Give on Cover's own page, paying on Stripe's own form with one of Stripe's published test cards. */
async function give({ first, email, amount, often = "Monthly", card = "4242424242424242", afterPay = null }) {
  await cdp("Page.navigate", { url: "about:blank" });
  await cdp("Page.navigate", { url: `${SITE}/sponsor.html?org=harbor-paws&dog=burt` });
  const press = async (text) => {
    const find = `[...document.querySelectorAll("button, a")].find((b) => b.offsetParent && b.textContent.trim() === ${JSON.stringify(text)})`;
    await until(`"${text}"`, `Boolean(${find})`);
    await evaluate(`${find}.click()`);
  };
  await press("Sponsor Burt");
  await until("the checkout", `document.getElementById("co-form")?.offsetParent != null`);
  if (often !== "Monthly") await evaluate(`[...document.querySelectorAll("button")].find((b) => b.offsetParent && b.textContent.trim() === ${JSON.stringify(often)}).click()`);
  else await press(["10", "25", "50"].includes(amount) ? `$${amount}` : "Other amount");
  for (const [id, value] of [["co-amount", amount], ["co-first", first], ["co-email", email]]) {
    await evaluate(`(() => { const f = document.getElementById("${id}"); f.value = ${JSON.stringify(value)}; f.dispatchEvent(new Event("input", { bubbles: true })); f.dispatchEvent(new Event("change", { bubbles: true })); })()`);
  }
  await evaluate(`document.getElementById("co-submit").click()`);
  try {
    await until("Stripe's card form", "true", () => frameWith("#cardNumber, #payment-method-accordion-item-title-card"), 60);
    if (!(await frameWith("#cardNumber"))) {
      await evaluate(`document.querySelector("#payment-method-accordion-item-title-card").click()`, await frameWith("#payment-method-accordion-item-title-card"));
      await until("the card fields", "true", () => frameWith("#cardNumber"));
    }
    await typeIn("#cardNumber", card);
    await typeIn("#cardExpiry", "1234");
    await typeIn("#cardCvc", "123");
    if (await frameWith("#billingName")) await typeIn("#billingName", `${first} Tester`);
    if (await frameWith("#billingPostalCode")) await typeIn("#billingPostalCode", "02457");
    // Don't save the card to Link, so no phone number is asked for.
    const link = await frameWith("#enableStripePass");
    if (link) await evaluate(`(() => { const box = document.querySelector("#enableStripePass"); if (box.checked) box.click(); })()`, link);
    await later(500);
    await shot(`${first}-card-form`);
    const pay = '[data-testid="hosted-payment-submit-button"], .SubmitButton, button[type="submit"]';
    await evaluate(`document.querySelector(${JSON.stringify(pay)}).click()`, await frameWith("#cardNumber"));
    if (afterPay) return await afterPay();
    await until("Cover's thank-you", `document.getElementById("co-done")?.offsetParent != null`, undefined, 45);
    await shot(`${first}-thank-you`);
  } catch (error) {
    await shot(`${first}-STUCK`).catch(() => {});
    throw new Error(`${error.message}. Stripe's form said: ${(await stripeText()).replace(/\s+/g, " ").slice(0, 900)} | page: ${(await evaluate("document.getElementById('co-pay-status')?.textContent")) ?? ""}`);
  }
}

// ---------- helpers for reading what happened ----------

const subscription = async (email) => stripe.must("GET", `/v1/subscriptions/${(await gift(email)).stripe_subscription_id}`);
const invoices = async (email) => (await stripe.must("GET", "/v1/invoices", [["subscription", (await gift(email)).stripe_subscription_id], ["limit", 20]])).data;
const periodEnd = async (email) => (await subscription(email)).items.data[0].current_period_end;
const paidAmounts = async (email) => (await invoices(email)).filter((i) => i.status === "paid").map((i) => i.amount_paid).reverse();
const charges = async (email) => (await stripe.must("GET", "/v1/charges", [["customer", stripe.clocks.get(email).customer], ["limit", 30]])).data;
const goodCharges = async (email) => (await charges(email)).filter((c) => c.status === "succeeded").length;
const eventsOf = (email) => stripe.events.filter((e) => [e.object.customer, e.object.customer?.id].includes(stripe.clocks.get(email)?.customer));
const statusIs = async (email, status, seconds = 40) => {
  for (let i = 0; i < seconds * 2; i += 1) { if ((await gift(email))?.status === status) return; await later(500); }
  throw new Error(`Cover still says "${(await gift(email))?.status}" instead of "${status}". Messages: ${eventsOf(email).map((e) => `${e.type}:${e.status}`).join(", ")}`);
};
const heard = async (email, type, count, seconds = 40) => {
  for (let i = 0; i < seconds * 2; i += 1) { if (eventsOf(email).filter((e) => e.type === type).length >= count) return; await later(500); }
  throw new Error(`never heard ${type} (${count})`);
};
async function useCard(email, testCard) {
  const customer = stripe.clocks.get(email).customer;
  const card = await stripe.must("POST", `/v1/payment_methods/${testCard}/attach`, [["customer", customer]]);
  // What Stripe's card page does when a sponsor updates their card.
  await stripe.must("POST", `/v1/customers/${customer}`, [["invoice_settings[default_payment_method]", card.id]]);
  await stripe.must("POST", `/v1/subscriptions/${(await gift(email)).stripe_subscription_id}`, [["default_payment_method", card.id]]);
}

const results = [];
async function step(name, work) {
  const started = Date.now();
  try { const note = await work(); results.push({ name, pass: true }); console.log(`PASS  ${name}${note ? `\n      ${note}` : ""}  (${Math.round((Date.now() - started) / 1000)}s)`); return true; }
  catch (error) { results.push({ name, pass: false }); console.log(`FAIL  ${name}\n      ${error.message.slice(0, 1500)}`); return false; }
}

const [MIA, NED, YURI, CORA, ZED, DEA, EVA, GUS, IVY] = ["mia", "ned", "yuri", "cora", "zed", "dea", "eva", "gus", "ivy"].map((name) => `${name}@example.com`);
const only = process.env.ONLY?.split(","); // e.g. ONLY=mia while working on one part
const wants = (who) => !only || only.includes(who);
try {
  if (wants("mia") && await step("monthly sign-up: $25 on Stripe's own form, active in Cover, one welcome email", async () => {
    await give({ first: "Mia", email: MIA, amount: "25" });
    await statusIs(MIA, "active");
    await sendEmails(); await sendEmails();
    const [mine, sub] = [await gift(MIA), await subscription(MIA)];
    assert.deepEqual([mine.interval, mine.amount_cents, mine.stripe_customer_id], ["month", 2500, stripe.clocks.get(MIA).customer]);
    assert.deepEqual([sub.status, sub.items.data[0].price.unit_amount, sub.items.data[0].price.recurring.interval], ["active", 2500, "month"]);
    assert.equal(mail(MIA).length, 1, "welcome emails");
    assert.deepEqual([await paidAmounts(MIA), await goodCharges(MIA)], [[2500], 1]);
    return `welcome: "${mail(MIA)[0].subject}"`;
  })) var mia = true;
  if (wants("ned") && await step("second sponsor signs up monthly", async () => { await give({ first: "Ned", email: NED, amount: "15" }); await statusIs(NED, "active"); await sendEmails(); })) var ned = true;
  if (wants("yuri") && await step("yearly sign-up: $200 a year, active, counted as $16.67 a month, one welcome email", async () => {
    await give({ first: "Yuri", email: YURI, amount: "200", often: "Yearly" });
    await statusIs(YURI, "active");
    await sendEmails(); await sendEmails();
    const [mine, sub] = [await gift(YURI), await subscription(YURI)];
    assert.deepEqual([mine.interval, mine.amount_cents, mine.monthly_cents, sub.items.data[0].price.recurring.interval, sub.items.data[0].price.unit_amount], ["year", 20000, 1667, "year", 20000]);
    assert.deepEqual([mail(YURI).length, await paidAmounts(YURI)], [1, [20000]]);
  })) var yuri = true;

  if (wants("cora") && await step("third sponsor signs up monthly", async () => { await give({ first: "Cora", email: CORA, amount: "20" }); await statusIs(CORA, "active"); })) var cora = true;
  if (wants("zed") && await step("fourth sponsor signs up monthly", async () => { await give({ first: "Zed", email: ZED, amount: "10" }); await statusIs(ZED, "active"); await sendEmails(); })) var zed = true;
  if (wants("dea") && await step("fifth sponsor signs up monthly", async () => { await give({ first: "Dea", email: DEA, amount: "10" }); await statusIs(DEA, "active"); })) var dea = true;
  if (wants("gus")) await step("press Pay, go back while it processes, send the form again: only one gift", async () => {
    await give({ first: "Gus", email: GUS, amount: "10", afterPay: async () => {
      await later(400);
      await evaluate(`document.getElementById("co-back").click()`);
      await shot("gus-went-back");
      await later(300);
      await evaluate(`document.getElementById("co-submit").click()`);
      await later(12000);
      await shot("gus-second-try");
    } });
    const rows = (await db.query("select status, stripe_checkout_session_id as id from public.sponsors where email = $1 order by created_at", [GUS])).rows;
    const atStripe = [];
    for (const row of rows) { const s = await stripe.must("GET", `/v1/checkout/sessions/${row.id}`); atStripe.push(`${s.status}/${s.payment_status}`); }
    const thanks = await evaluate(`document.getElementById("co-done").offsetParent != null`);
    assert.deepEqual([atStripe, thanks], [["complete/paid"], true], `Stripe's checkouts: ${atStripe.join(", ")}`);
    return "the thank-you shows, charged once";
  });
  if (wants("ivy") && await step("seventh sponsor signs up monthly", async () => { await give({ first: "Ivy", email: IVY, amount: "10" }); await statusIs(IVY, "active"); })) var ivy = true;
  if (wants("eva") && await step("sixth sponsor signs up monthly", async () => { await give({ first: "Eva", email: EVA, amount: "10" }); await statusIs(EVA, "active"); })) var eva = true;

  const coras = async () => {
    await step("a failed card, fixed by typing a new one on Stripe's own card page: the NEW card pays, once", async () => {
      await useCard(CORA, "pm_card_chargeCustomerFail");
      await stripe.advance(CORA, (await periodEnd(CORA)) + 2 * HOUR);
      await statusIs(CORA, "past_due");
      const { url } = await portal(CORA, "card");
      await cdp("Page.navigate", { url });
      const number = "input[name=number], input[name=cardnumber]";
      await until("Stripe's card boxes", "true", () => frameWith(number));
      await later(1500);
      try {
        await typeIn(number, "5555555555554444");
        await typeIn("input[name=expiry], input[name=exp-date]", "1234");
        await typeIn("input[name=cvc]", "123");
        const zip = "input[name=postalCode], input[name=postal]";
        if (await frameWith(zip)) await typeIn(zip, "02457");
        // Saving the card to Link needs a phone number, so that box is unticked, as a sponsor would.
        const link = await frameWith("input[name=linkOptIn], input[type=checkbox]");
        if (link) await evaluate(`(() => { const box = document.querySelector("input[name=linkOptIn], input[type=checkbox]"); if (box.checked) box.click(); })()`, link);
        await later(1000);
        await shot("cora-new-card");
        const spot = await evaluate(`(() => { const b = [...document.querySelectorAll('button, [role="button"], input[type="submit"]')].find((x) => x.getBoundingClientRect().height > 20 && /add/i.test(x.textContent + x.value)); b.scrollIntoView({ block: "center" }); const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, off: b.disabled }; })()`);
        for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x: spot.x, y: spot.y, button: "left", clickCount: 1 });
        await later(4000);
        await shot("cora-just-clicked");
        const customer = stripe.clocks.get(CORA).customer;
        let cards = [];
        for (let i = 0; i < 15 && !cards.some((c) => c.card.last4 === "4444"); i += 1) { await later(700); cards = (await stripe.must("GET", `/v1/customers/${customer}/payment_methods`, [["type", "card"]])).data; }
        assert.ok(cards.some((c) => c.card.last4 === "4444"), "the new card never reached Stripe");
      } catch (error) { await shot("cora-STUCK").catch(() => {}); throw new Error(`${error.message}. Page: ${(await stripeText()).replace(/\s+/g, " ").slice(0, 700)}`); }
      await later(3000);
      await shot("cora-after");
      const place = stripe.clocks.get(CORA);
      const [sub, customer] = [await subscription(CORA), await stripe.must("GET", `/v1/customers/${place.customer}`)];
      const last4 = async (card) => (card ? (await stripe.must("GET", `/v1/payment_methods/${card}`)).card.last4 : "none");
      const uses = `the gift itself points at ${await last4(sub.default_payment_method)}, the customer at ${await last4(customer.invoice_settings.default_payment_method)}`;
      const answers = [await portal(CORA, "card_done"), await portal(CORA, "card_done")].map((a) => a.result);
      await later(4000);
      const good = (await charges(CORA)).filter((c) => c.status === "succeeded").map((c) => c.payment_method_details.card.last4);
      assert.deepEqual([good, (await gift(CORA)).status], [["4444", "4242"], "active"], uses);
      const shown = (await portal(CORA, "overview")).gifts[0].card?.label;
      assert.match(shown ?? "none", /4444/);
      await stripe.advance(CORA, (await periodEnd(CORA)) + 2 * HOUR); // the month after: the new card again, once
      await later(4000);
      const later4 = (await charges(CORA)).filter((c) => c.status === "succeeded").map((c) => c.payment_method_details.card.last4);
      assert.deepEqual([later4, (await gift(CORA)).status], [["4444", "4444", "4242"], "active"]);
      return `${uses}; asked twice: ${answers.join(", ")}; the page shows ${shown}; next month paid on the new card`;
    });
  };
  const zeds = async () => {
    await step("Cover's own shut-off: a gift still failing after 16 days is ended at Stripe by the nightly check, one goodbye", async () => {
      await useCard(ZED, "pm_card_chargeCustomerFail");
      await stripe.advance(ZED, (await periodEnd(ZED)) + 2 * HOUR);
      await statusIs(ZED, "past_due");
      await sendEmails();
      assert.equal((await subscription(ZED)).status, "past_due");
      await db.query("update public.sponsors set card_failed_at = now() - interval '17 days', card_notice_at = now() - interval '17 days' where email = $1", [ZED]);
      const closed = await nightly();
      await heard(ZED, "customer.subscription.deleted", 1);
      await sendEmails(); await sendEmails();
      const tries = (await charges(ZED)).length;
      await stripe.advance(ZED, stripe.clocks.get(ZED).now + 20 * DAY);
      await later(3000);
      assert.deepEqual([closed.closedForCard, (await gift(ZED)).status, (await gift(ZED)).ended_reason, (await subscription(ZED)).status, await goodCharges(ZED), (await charges(ZED)).length, mail(ZED).length], [1, "canceled", "card_failed", "canceled", 1, tries, 3]);
      return `emails: ${mail(ZED).map((e) => e.subject).join(" / ")}`;
    });
  };
  const deas = async () => {
    await step("cancel on renewal day, before the new charge goes through: never charged", async () => {
      await stripe.advance(DEA, (await periodEnd(DEA)) + 600);
      assert.deepEqual([(await invoices(DEA))[0].status, await goodCharges(DEA)], ["draft", 1]);
      await portal(DEA, "cancel");
      await stripe.advance(DEA, stripe.clocks.get(DEA).now + 10 * DAY);
      await later(3000);
      assert.deepEqual([(await gift(DEA)).status, await goodCharges(DEA)], ["canceled", 1], `invoice now ${(await invoices(DEA))[0].status}`);
    });
  };
  const ivys = async () => {
    await step("new card added but the donor never came back to Cover, on day 17: the nightly check uses it instead of ending the gift", async () => {
      await useCard(IVY, "pm_card_chargeCustomerFail");
      await stripe.advance(IVY, (await periodEnd(IVY)) + 2 * HOUR);
      await statusIs(IVY, "past_due");
      await useCard(IVY, "pm_card_mastercard");
      await db.query("update public.sponsors set card_failed_at = now() - interval '17 days', card_notice_at = now() - interval '17 days' where email = $1", [IVY]);
      const night = await nightly();
      await statusIs(IVY, "active");
      assert.deepEqual([night.closedForCard, (await subscription(IVY)).status, await goodCharges(IVY)], [0, "active", 2]);
    });
    await step("the old \"card failed\" message arrives again, late: the gift stays active", async () => {
      await db.query("update public.stripe_events set processed_at = null");
      const old = eventsOf(IVY).filter((e) => e.type === "invoice.payment_failed");
      for (const e of old) assert.equal(await e.again(), 200);
      assert.deepEqual([old.length > 0, (await gift(IVY)).status], [true, "active"]);
    });
  };
  const evas = async () => {
    await step("cancel while the card is failing: the unpaid bill is cancelled too, and the card is never tried again", async () => {
      await useCard(EVA, "pm_card_chargeCustomerFail");
      await stripe.advance(EVA, (await periodEnd(EVA)) + 2 * HOUR);
      await statusIs(EVA, "past_due");
      await useCard(EVA, "pm_card_visa"); // the card would work again, so any leftover try would really take money
      await portal(EVA, "cancel");
      assert.equal((await invoices(EVA))[0].status, "void");
      await stripe.advance(EVA, stripe.clocks.get(EVA).now + 20 * DAY);
      await later(3000);
      assert.deepEqual([(await gift(EVA)).status, await goodCharges(EVA)], ["canceled", 1]);
    });
  };
  const mias = async () => {
    await step("month two: charged once, still active, no extra email", async () => {
      await stripe.advance(MIA, (await periodEnd(MIA)) + 2 * HOUR);
      await heard(MIA, "invoice.paid", 2);
      await sendEmails();
      assert.deepEqual([await paidAmounts(MIA), await goodCharges(MIA), (await gift(MIA)).status, mail(MIA).length], [[2500, 2500], 2, "active", 1]);
    });
    await step("Stripe sends the same message twice: nothing happens twice", async () => {
      const paid = eventsOf(MIA).filter((e) => e.type === "invoice.paid").at(-1);
      assert.equal(await paid.again(), 200);
      assert.equal((await one("select count(*)::int as n from public.stripe_events where id = $1", [paid.id])).n, 1);
    });
    await step("change to $30, then $40, in My sponsorships: nothing charged today, $40 next month", async () => {
      await portal(MIA, "amount", { amount: "30" });
      await portal(MIA, "amount", { amount: "40" });
      assert.deepEqual([(await gift(MIA)).amount_cents, await goodCharges(MIA)], [4000, 2]);
      await stripe.advance(MIA, (await periodEnd(MIA)) + 2 * HOUR);
      await heard(MIA, "invoice.paid", 3);
      assert.deepEqual([await paidAmounts(MIA), await goodCharges(MIA)], [[2500, 2500, 4000], 3]);
    });
    await step("My sponsorships reads the real card, next charge and receipts", async () => {
      const [shown] = (await portal(MIA, "overview")).gifts;
      assert.equal(shown.card.label, "Visa ending 4242");
      assert.equal(shown.payments.length, 3);
      assert.ok(shown.payments.every((p) => p.paid && p.receiptUrl), "every payment has a receipt");
      assert.equal(Math.floor(new Date(shown.nextCharge) / 1000), await periodEnd(MIA));
    });
    await step("a renewal fails: Cover says the card didn't go through, one email", async () => {
      await useCard(MIA, "pm_card_chargeCustomerFail");
      await stripe.advance(MIA, (await periodEnd(MIA)) + 2 * HOUR);
      await statusIs(MIA, "past_due");
      await sendEmails(); await sendEmails();
      assert.deepEqual([(await subscription(MIA)).status, mail(MIA).length, await goodCharges(MIA)], ["past_due", 2, 3]);
      return `email: "${mail(MIA)[1].subject}"`;
    });
    await step("Update card opens Stripe's own card page", async () => {
      const { url } = await portal(MIA, "card");
      assert.match(url, /^https:\/\/billing\.stripe\.com\//);
      await cdp("Page.navigate", { url });
      await until("Stripe's card page", `/card|payment method/i.test(document.body.innerText)`);
      await later(2000);
      await shot("stripe-card-page");
    });
    await step("a new card: Stripe retries, takes $40 once, Cover is active again", async () => {
      await useCard(MIA, "pm_card_visa");
      const open = (await invoices(MIA)).find((i) => i.status === "open");
      assert.ok(open.next_payment_attempt, "Stripe has no retry planned, so a new card wouldn't be charged");
      const waitDays = ((open.next_payment_attempt - stripe.clocks.get(MIA).now) / DAY).toFixed(1);
      await stripe.advance(MIA, open.next_payment_attempt + 2 * HOUR);
      await statusIs(MIA, "active");
      assert.deepEqual([await paidAmounts(MIA), await goodCharges(MIA), (await gift(MIA)).card_failed_at], [[2500, 2500, 4000, 4000], 4, null]);
      return `Stripe's next retry was ${waitDays} days later`;
    });
    await step("the nightly check finds nothing to fix", async () => { const r = await nightly(); assert.deepEqual([r.fixed, r.errors], [0, 0], JSON.stringify(r)); });
    await step("refund one monthly payment: money back once, the gift keeps going, flagged for a person to see", async () => {
      const [last] = (await charges(MIA)).filter((c) => c.status === "succeeded");
      await stripe.must("POST", "/v1/refunds", [["charge", last.id]]);
      await heard(MIA, "charge.refunded", 1);
      assert.deepEqual([(await gift(MIA)).status, (await subscription(MIA)).status], ["active", "active"]);
      assert.equal((await one("select needs_review from public.stripe_events where type = 'charge.refunded'")).needs_review, true);
    });
    await step("cancel in My sponsorships: ends at Stripe, never charged again, no more emails", async () => {
      const before = mail(MIA).length;
      const next = await periodEnd(MIA);
      await portal(MIA, "cancel");
      await heard(MIA, "customer.subscription.deleted", 1);
      await stripe.advance(MIA, next + 2 * DAY);
      await sendEmails();
      assert.deepEqual([(await gift(MIA)).status, (await subscription(MIA)).status, await goodCharges(MIA), mail(MIA).length], ["canceled", "canceled", 4, before]);
    });
  };
  const neds = async () => {
    await step("a card that never gets fixed: past due, then Cover ends it, one goodbye, no more tries", async () => {
      await useCard(NED, "pm_card_chargeCustomerFail");
      await stripe.advance(NED, (await periodEnd(NED)) + 2 * HOUR);
      await statusIs(NED, "past_due");
      await sendEmails();
      const failed = stripe.clocks.get(NED).now;
      await stripe.advance(NED, failed + 17 * DAY);
      await later(4000);
      const atStripe = (await subscription(NED)).status;
      const tries = eventsOf(NED).filter((e) => e.type === "invoice.payment_failed").length;
      // Cover counts real days, so its own clock is moved back the same 17 days.
      await db.query("update public.sponsors set card_failed_at = now() - interval '17 days', card_notice_at = now() - interval '17 days' where email = $1", [NED]);
      const closed = await nightly();
      await statusIs(NED, "canceled");
      await sendEmails(); await sendEmails();
      const triesAtEnd = (await charges(NED)).length;
      await stripe.advance(NED, stripe.clocks.get(NED).now + 30 * DAY);
      await later(3000);
      assert.deepEqual([(await gift(NED)).status, (await gift(NED)).ended_reason, (await subscription(NED)).status, await goodCharges(NED), (await charges(NED)).length], ["canceled", "card_failed", "canceled", 1, triesAtEnd]);
      assert.equal(mail(NED).filter((e) => /goodbye|ended|thank/i.test(e.subject)).length >= 1, true, mail(NED).map((e) => e.subject).join(" / "));
      return `before Cover closed it Stripe said "${atStripe}" after ${tries} failed tries; nightly said ${JSON.stringify(closed)}; emails: ${mail(NED).map((e) => e.subject).join(" / ")}`;
    });
  };
  const yuris = async () => {
    await step("yearly changes to $240 and renews once, a year later, at $240", async () => {
      await portal(YURI, "amount", { amount: "240" });
      assert.deepEqual([(await gift(YURI)).monthly_cents, (await subscription(YURI)).items.data[0].price.recurring.interval], [2000, "year"]);
      await stripe.advance(YURI, (await periodEnd(YURI)) + 2 * HOUR);
      await heard(YURI, "invoice.paid", 2, 60);
      assert.deepEqual([await paidAmounts(YURI), await goodCharges(YURI), (await gift(YURI)).status], [[20000, 24000], 2, "active"]);
    });
  };
  await Promise.all([mia && mias(), ned && neds(), yuri && yuris(), cora && coras(), zed && zeds(), dea && deas(), eva && evas(), ivy && ivys()]);
  await step("every message from Stripe was accepted, in the version Cover expects", () => {
    assert.deepEqual(stripe.events.filter((e) => e.status !== 200).map((e) => `${e.type}:${e.status}`), []);
    assert.deepEqual([...new Set(stripe.events.map((e) => e.api_version))], [VERSION]);
    return `${stripe.events.length} messages: ${[...new Set(stripe.events.map((e) => e.type))].join(", ")}`;
  });
} finally {
  console.log(`\n${results.filter((r) => r.pass).length} of ${results.length} passed. Pictures: ${shots}`);
  for (const alert of mail("tanner@example.com")) console.log(`Cover would email Tanner: "${alert.subject}"\n      ${alert.text.replace(/\s+/g, " ").slice(0, 300)}`);
  const refused = stripe.calls.filter((c) => c.status !== 200 && !/KeyCheck|account_sessions/.test(c.path));
  if (refused.length) console.log("Requests Stripe refused:", refused.map((c) => `${c.method} ${c.path}: ${c.error}`));
  for (const [name, fn] of Object.entries(functions)) { const said = fn.log.replace(/.*READY\s*/s, "").trim(); if (said) console.log(`--- ${name} ---\n${said.slice(-900)}`); }
  site.close();
  socket.close();
  await practice.close().catch(() => {});
  stopHelpers();
  setTimeout(() => process.exit(results.every((r) => r.pass) ? 0 : 1), 800);
}
