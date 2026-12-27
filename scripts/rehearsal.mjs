// The launch rehearsal: goes through Cover the way a sponsor and an owner would, on the real pages in a hidden
// phone-size browser, with the real server code, a practice database, a pretend Stripe and a pretend Resend.
// Nothing live is touched, no card is charged and no email can leave. (Stripe's own test mode is a separate check.)
//
// Run:  node scripts/rehearsal.mjs <path to chrome-headless-shell> [folder for screenshots]

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";

import { makeManageToken } from "../supabase/functions/_shared/email.js";
import { freshDatabase } from "../tests/support/database.js";
import { startPracticeServer } from "../tests/support/practice-server.js";
import { pretendStripe } from "../tests/support/practice-stripe.js";

const [chromePath, shots = mkdtempSync(join(tmpdir(), "cover-rehearsal-"))] = process.argv.slice(2);
if (!chromePath || !existsSync(chromePath)) {
  console.error("Give the path to chrome-headless-shell: node scripts/rehearsal.mjs <path> [screenshot folder]");
  process.exit(2);
}
mkdirSync(shots, { recursive: true });

const ROOT = join(import.meta.dirname, "..");
const API = "https://practice.test"; // what the pages think is Supabase; every request to it is answered here
const ACCOUNT = "acct_1Practice0000000";
const ADMIN = "11111111-1111-4111-8111-111111111111";
const OWNER = "22222222-2222-4222-8222-222222222222";
const CRON = "practice-cron-secret-that-is-long-enough-123";
const STRIPE_SECRET = "whsec_practice";
const LINK_SECRET = "practice-link-secret-that-is-long-enough";
const PHONE = { width: 390, height: 844 };
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml", ".jpg": "image/jpeg", ".woff2": "font/woff2" };

// ---------- the practice nonprofit ----------

const db = await freshDatabase();
const practice = await startPracticeServer(db);
const { state } = practice;
const stripe = (state.stripe = pretendStripe({ account: ACCOUNT, webhookSecret: STRIPE_SECRET }));
const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const to = (address) => state.emails.filter((e) => e.to[0] === address);
const newest = (address) => to(address).at(-1);
const gift = (email) => one("select * from public.sponsors where email = $1 order by created_at desc limit 1", [email]);

await db.query("insert into auth.users (id, email) values ($1, 'tanner@example.com'), ($2, 'owner@example.com')", [ADMIN, OWNER]);
await db.query("insert into public.cover_admins (user_id) values ($1)", [ADMIN]);
await db.exec("update public.cover_settings set resend_daily_limit = null");
const page = { navLabel: "Dogs", template: "rescue", everyone: "every dog here" };
const np = (await one("insert into public.nonprofits (slug, name, kind, is_live, new_page, stripe_account_id, page) values ('harbor-paws', 'Harbor Paws', 'animal', true, true, $1, $2) returning id", [ACCOUNT, page])).id;
await db.query("insert into public.staff (nonprofit_id, user_id, role) values ($1, $2, 'owner')", [np, OWNER]);
const dog = async (name, photo) => (await one("insert into public.follow_items (nonprofit_id, name, story, photo_url) values ($1, $2, $3, $4) returning id", [np, name, `${name} loves naps.`, `${API}/seed/${photo}`])).id;
const burt = await dog("Burt", "dog-smile.jpg");
const rosie = await dog("Rosie", "dog-smile.jpg");
const gus = await dog("Gus", "dog-smile.jpg");

// ---------- the real server code ----------

const children = [];
async function startFunction(name, port) {
  const child = spawn("npx", ["--yes", "deno@2", "run", "-A", "--no-lock", "--config", "supabase/functions/deno.json", "--preload", "tests/support/practice-preload.js", `supabase/functions/${name}/index.ts`], {
    cwd: ROOT, shell: process.platform === "win32",
    env: {
      ...process.env, PRACTICE_PORT: String(port), SUPABASE_URL: practice.url, SUPABASE_ANON_KEY: "anon-key", SUPABASE_SERVICE_ROLE_KEY: "service-key",
      SITE_URL: "https://covergiving.com", EMAIL_LINK_SECRET: LINK_SECRET, CRON_SECRET: CRON, RESEND_API_KEY: "re_practice",
      STRIPE_SECRET_KEY: "sk_test_practice", STRIPE_WEBHOOK_SECRET: STRIPE_SECRET, ALLOWED_ORIGINS: "http://127.0.0.1", NO_COLOR: "1",
    },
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
const functions = Object.fromEntries(await Promise.all(NAMES.map(async (name, i) => [name, await startFunction(name, 42871 + i)])));
async function call(name, body, headers = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const response = await fetch(`http://127.0.0.1:${functions[name].port}/`, { method: "POST", headers: { "Content-Type": "application/json", "x-forwarded-for": `10.0.0.${visitor}`, ...headers }, body: text });
  return { status: response.status, body: await response.json().catch(() => null) };
}
/** Stripe's messages reach Cover, in order. */
async function deliver(events) {
  for (const event of events) {
    const body = JSON.stringify(event);
    const answer = await call("stripe-webhook", body, stripe.sign(body));
    assert.equal(answer.status, 200, `${event.type}: ${JSON.stringify(answer.body)}`);
  }
}
const job = async (action = "send_due") => {
  const answer = await call("sponsor-email", { action }, { "x-cron-secret": CRON });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body;
};
const asOwner = (body) => call("sponsor-email", body, { Authorization: `Bearer user:${OWNER}` });

// ---------- the website and the hidden browser ----------

let shownEmail = "";
const site = createServer((request, response) => {
  const path = new URL(request.url, "http://x").pathname;
  const send = (type, body) => { response.writeHead(200, { "Content-Type": type }); response.end(body); };
  if (path === "/email") return send("text/html", `<!doctype html><meta name="viewport" content="width=device-width">${shownEmail}`);
  const file = join(ROOT, "docs", path);
  if (path.includes("..") || path.endsWith("/") || !existsSync(file)) { response.writeHead(404); return response.end(); }
  if (path === "/js/config.js") return send("text/javascript", readFileSync(file, "utf8").replace(/https:\/\/[a-z]+\.supabase\.co/g, API));
  return send(TYPES[extname(path)] ?? "application/octet-stream", readFileSync(file));
});
await new Promise((ready) => site.listen(0, "127.0.0.1", ready));
const SITE = `http://127.0.0.1:${site.address().port}`;

// Stands in for Stripe's own card form: "Pay" and "a card that's declined".
const STRIPE_JS = `globalThis.Stripe = (key, { stripeAccount }) => ({ createEmbeddedCheckoutPage: async ({ fetchClientSecret, onComplete }) => {
  const secret = await fetchClientSecret(); const box = document.createElement("div");
  box.innerHTML = '<button type="button" id="card-ok">Pay</button> <button type="button" id="card-declined">Declined card</button><p id="card-message"></p>';
  box.querySelector("#card-declined").onclick = () => (box.querySelector("#card-message").textContent = "Your card was declined.");
  box.querySelector("#card-ok").onclick = async () => { await fetch("${API}/pretend-pay?secret=" + secret + "&account=" + stripeAccount); onComplete(); };
  return { mount: (where) => document.querySelector(where).append(box), destroy: () => box.remove() };
} });`;
const TURNSTILE_JS = `globalThis.turnstile = { render: (where, options) => { globalThis.pass = () => setTimeout(() => options.callback("practice"), 20); pass(); return 1; }, reset: () => pass() };`;

const chrome = spawn(chromePath, ["--headless", "--disable-gpu", "--hide-scrollbars", "--disable-web-security", "--remote-debugging-port=0", `--user-data-dir=${mkdtempSync(join(tmpdir(), "cover-browser-"))}`, "about:blank"]);
children.push(chrome);
const cdpPort = await new Promise((found) => { let log = ""; chrome.stderr.on("data", (c) => { log += c; const m = log.match(/127\.0\.0\.1:(\d+)\/devtools/); if (m) found(m[1]); }); });
const later = (ms) => new Promise((done) => setTimeout(done, ms));
const target = (await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json()).find((t) => t.type === "page");
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((open) => (socket.onopen = open));
const waiting = new Map();
const pageErrors = [];
let sequence = 0;
let holdStripeMessages = false; // true = Stripe's messages get lost
let lastPaid = null; // the newest paid checkout
let visitor = 1; // every step is a different person at a different internet address (Cover limits tries per address)
const cdp = (method, params = {}) => new Promise((ok, no) => { waiting.set((sequence += 1), [ok, no]); socket.send(JSON.stringify({ id: sequence, method, params })); });

async function answerPage({ requestId, request }) {
  const url = new URL(request.url);
  const headers = ["Origin", "Headers", "Methods"].map((what) => ({ name: `Access-Control-Allow-${what}`, value: "*" }));
  let status = 200;
  let type = "application/json";
  let body = Buffer.from("");
  try {
    if (url.hostname === "js.stripe.com") [type, body] = ["text/javascript", Buffer.from(STRIPE_JS)];
    else if (url.hostname === "challenges.cloudflare.com") [type, body] = ["text/javascript", Buffer.from(TURNSTILE_JS)];
    else if (url.hostname === "billing.stripe.com") [type, body] = ["text/html", Buffer.from("<title>Update your card</title>Stripe's card page")];
    else if (request.method === "OPTIONS") status = 204;
    else if (url.pathname.startsWith("/seed/")) [type, body] = ["image/jpeg", readFileSync(join(ROOT, "docs/photos", url.pathname.slice(6)))];
    else if (url.pathname === "/pretend-pay") {
      if (url.searchParams.get("account") !== ACCOUNT) throw new Error("the card form opened on the wrong Stripe account");
      lastPaid = stripe.bySecret(url.searchParams.get("secret")).id;
      const events = stripe.pay(lastPaid);
      if (!holdStripeMessages) await deliver(events);
    } else {
      const fn = url.pathname.match(/^\/functions\/v1\/([\w-]+)/)?.[1];
      const address = fn ? `http://127.0.0.1:${functions[fn].port}/${url.search}` : `${practice.url}${url.pathname}${url.search}`;
      const sent = Object.fromEntries(Object.entries(request.headers).filter(([k]) => !/^(host|origin|content-length)$/i.test(k)));
      const response = await fetch(address, { method: request.method, headers: { ...sent, "x-forwarded-for": `10.0.0.${visitor}` }, body: request.method === "GET" ? undefined : request.postData });
      status = response.status;
      body = Buffer.from(await response.arrayBuffer());
    }
  } catch (failure) {
    status = 500;
    pageErrors.push(`${url.pathname}: ${failure.message}`);
  }
  await cdp("Fetch.fulfillRequest", { requestId, responseCode: status, responseHeaders: [...headers, { name: "Content-Type", value: type }], body: body.toString("base64") });
}
socket.onmessage = ({ data }) => {
  const message = JSON.parse(data);
  if (message.id) {
    const [ok, no] = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.error) no(new Error(message.error.message)); else ok(message.result);
  } else if (message.method === "Fetch.requestPaused") answerPage(message.params).catch(() => {});
  else if (message.method === "Runtime.exceptionThrown") pageErrors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
};
for (const domain of ["Page", "Runtime", "DOM"]) await cdp(`${domain}.enable`);
await cdp("Network.enable");
await cdp("Network.setBlockedURLs", { urls: ["*posthog.com*"] }); // practice visits never reach the real analytics
await cdp("Fetch.enable", { patterns: [`${API}/*`, "https://js.stripe.com/*", "https://challenges.cloudflare.com/*", "https://billing.stripe.com/*"].map((urlPattern) => ({ urlPattern })) });
const size = (width, height) => cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: true });
await size(PHONE.width, PHONE.height);

const js = async (expression) => {
  const result = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  return result.result.value;
};
async function until(what, expression) {
  for (let i = 0; i < 80; i += 1) {
    if (await js(expression).catch(() => false)) return;
    await later(100);
  }
  throw new Error(`never saw: ${what}. On ${await js("location.pathname + ': ' + document.body.innerText.slice(0, 400)")}`);
}
const go = async (path) => { await cdp("Page.navigate", { url: "about:blank" }); await cdp("Page.navigate", { url: `${SITE}/${path}` }); };
const openLink = (link) => { const url = new URL(link); return go(`${url.pathname.slice(1)}${url.search}`); };
const see = (text) => until(`"${text}"`, `document.body.innerText.includes(${JSON.stringify(text)})`);
const press = async (text) => {
  const find = `[...document.querySelectorAll("button, a, label.switch")].find((b) => b.offsetParent && b.textContent.trim() === ${JSON.stringify(text)})`;
  await until(`a "${text}" button`, `Boolean(${find})`);
  await js(`${find}.click()`);
};
const fill = (selector, text) => js(`(() => { const f = document.querySelector(${JSON.stringify(selector)}); f.value = ${JSON.stringify(text)}; f.dispatchEvent(new Event("input", { bubbles: true })); f.dispatchEvent(new Event("change", { bubbles: true })); })()`);
const shown = (id) => `document.getElementById("${id}")?.offsetParent != null`;
async function shot(name) {
  await js("document.fonts.ready.then(() => true)");
  await later(500);
  const { data } = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(shots, `${name}.png`), Buffer.from(data, "base64"));
}
async function fits(name) {
  for (const width of [320, PHONE.width]) {
    await size(width, PHONE.height);
    await later(150);
    const spill = await js("document.documentElement.scrollWidth - innerWidth");
    assert.ok(spill <= 0, `${name} is ${spill}px too wide on a ${width}px phone`);
  }
}

const results = [];
async function step(part, name, work) {
  const errorsBefore = pageErrors.length;
  visitor += 1;
  try {
    await work();
    assert.deepEqual(pageErrors.slice(errorsBefore), [], "errors on the page");
    results.push({ part, name, pass: true });
  } catch (error) {
    results.push({ part, name, pass: false, why: error.message });
    await shot(`FAIL-${results.length}`).catch(() => {});
  }
  const { pass, why } = results.at(-1);
  console.log(`${pass ? "PASS" : "FAIL"}  ${part}: ${name}${why ? `\n      ${why.slice(0, 900)}` : ""}`);
}

/** Choose an amount like a donor: tap it if it's one of the monthly buttons, otherwise type it. */
async function chooseAmount(often, amount) {
  if (often === "Monthly") await press(["10", "25", "50"].includes(amount) ? `$${amount}` : "Other amount");
  if (await js(shown("co-amount"))) await fill("#co-amount", amount);
}

/** Open a dog's checkout and fill it in the way a donor would. */
async function startGiving({ dogName = "Burt", often = "Monthly", amount, first, email, wall = false, present = null }) {
  await go(`sponsor.html?org=harbor-paws&dog=${dogName.toLowerCase()}`);
  await press(`Sponsor ${dogName}`);
  await until("the checkout", shown("co-form"));
  await press(often);
  await chooseAmount(often, amount);
  if (present) {
    await press("As a gift");
    await fill("#co-gift-name", present.name);
    await fill("#co-gift-email", present.email);
    await fill("#co-gift-message", present.message);
    if (present.sendOn) await fill("#co-send-on", present.sendOn);
  }
  await fill("#co-first", first);
  await fill("#co-email", email);
  if (wall) await js(`document.getElementById("co-show-name").click()`);
}
const toCardForm = async () => { await js(`document.getElementById("co-submit").click()`); await until("the card form", `Boolean(document.getElementById("card-ok"))`); };
async function give(details) {
  await startGiving(details);
  await toCardForm();
  await js(`document.getElementById("card-ok").click()`);
  await until("the thank-you", shown("co-done"));
  return lastPaid;
}
/** Sign in to My sponsorships through the email, like a sponsor would. */
async function openMySponsorships(email) {
  await go("gifts.html");
  await js("sessionStorage.clear(); localStorage.clear()");
  await go("gifts.html");
  await until("the sign-in form", `Boolean(document.querySelector("#email"))`);
  const before = to(email).length;
  await fill("#email", email);
  await press("Email me a link");
  await see("Check your email");
  assert.equal(to(email).length, before + 1, "no link email arrived");
  await openLink(newest(email).text.match(/https:\/\/\S*gifts\.html\?t=\S+/)[0]);
  await see("here's your team.");
}
const linkIn = (email, action) => newest(email).html.match(new RegExp(`https://[^"]*updates\\.html\\?a=${action}[^"]*`))?.[0].replaceAll("&amp;", "&");

const paid = {};
try {
  // ---------- giving ----------
  await step("Giving", "mistakes are caught before any card form opens", async () => {
    await startGiving({ amount: "2", first: "", email: "nope" });
    await js(`document.getElementById("co-submit").click()`);
    await see("The smallest gift is $5.");
    assert.equal(await js(shown("co-form")), true);
    assert.equal(stripe.requests.length, 0);
    const direct = (extra) => call("create-sponsorship", { slug: "harbor-paws", itemId: burt, firstName: "Al", email: "al@example.com", amountCents: 2500, interval: "month", ...extra });
    for (const bad of [{ amountCents: 200 }, { amountCents: 99999999 }, { slug: "nobody" }, { email: "x" }]) assert.equal((await direct(bad)).status, 400, JSON.stringify(bad));
    await shot("01-mistakes");
  });
  await step("Giving", "a declined card says so, nothing counts, and a second card works", async () => {
    await startGiving({ amount: "25", first: "Mia", email: "mia@example.com", wall: true });
    await shot("02-checkout");
    await toCardForm();
    await js(`document.getElementById("card-declined").click()`);
    await see("Your card was declined.");
    await job();
    assert.deepEqual([(await gift("mia@example.com")).status, to("mia@example.com").length], ["pending", 0]);
    await js(`document.getElementById("card-ok").click()`);
    await see("Thank you, Mia!");
    paid.mia = lastPaid;
    await shot("03-thank-you");
  });
  await step("Giving", "monthly: right amount at Stripe, active, one welcome email", async () => {
    const mine = await gift("mia@example.com");
    const session = stripe.sessions.get(paid.mia);
    assert.deepEqual([mine.status, mine.amount_cents, mine.interval, session.amount_total, session.interval], ["active", 2500, "month", 2500, "month"]);
    await job();
    await job();
    assert.equal(to("mia@example.com").length, 1);
    assert.match(newest("mia@example.com").subject, /Burt/);
  });
  await step("Giving", "the certificate in the welcome email opens with the right name", async () => {
    await openLink(newest("mia@example.com").html.match(/https:\/\/[^"]*certificate\.html\?t=[^"]*/)[0].replaceAll("&amp;", "&"));
    await see("Harbor Paws");
    assert.match(await js("document.querySelector('.holder').textContent"), /Mia/);
    await until("the photo", "document.querySelector('.photo').naturalWidth > 0");
    await fits("the certificate");
    await shot("04-certificate");
  });
  await step("Giving", "her first name shows on the thank-you wall", async () => { await go("sponsor.html?org=harbor-paws"); await see("Mia"); });
  await step("Giving", "yearly: $200 a year, counted as $16.67 a month", async () => {
    paid.yuri = await give({ dogName: "Rosie", often: "Yearly", amount: "200", first: "Yuri", email: "yuri@example.com" });
    const mine = await gift("yuri@example.com");
    assert.deepEqual([mine.status, mine.amount_cents, mine.monthly_cents, stripe.sessions.get(paid.yuri).interval], ["active", 20000, 1667, "year"]);
    await job();
    assert.equal(to("yuri@example.com").length, 1);
  });
  await step("Giving", "one time: charged once, no subscription, one thank-you", async () => {
    paid.omar = await give({ often: "One time", amount: "50", first: "Omar", email: "omar@example.com" });
    const session = stripe.sessions.get(paid.omar);
    assert.deepEqual([(await gift("omar@example.com")).status, session.mode, session.subscription], ["gave_once", "payment", null]);
    await job();
    assert.equal(to("omar@example.com").length, 1);
    assert.match(newest("omar@example.com").subject, /Thank you for your gift/);
  });
  await step("Giving", "a gift for someone: they hear nothing until the chosen day, then get it once", async () => {
    const sendOn = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
    paid.gina = await give({ amount: "30", first: "Gina", email: "gina@example.com", present: { name: "Grandpa", email: "grandpa@example.com", message: "Merry Christmas!", sendOn } });
    await job();
    assert.deepEqual([to("gina@example.com").length, to("grandpa@example.com").length], [1, 0]);
    await db.query("update public.sponsors set gift_send_on = current_date where email = 'gina@example.com'");
    await job();
    await job();
    assert.equal(to("grandpa@example.com").length, 1);
    assert.match(newest("grandpa@example.com").text, /Merry Christmas!/);
    assert.doesNotMatch(newest("grandpa@example.com").text, /\$30/, "the price stays secret");
  });
  await step("Giving", "closing the tab halfway: no charge, no email, and they can come back and give", async () => {
    await startGiving({ amount: "20", first: "Cleo", email: "cleo@example.com" });
    await toCardForm();
    const left = [...stripe.sessions.keys()].at(-1);
    await go("index.html");
    await job();
    assert.equal((await gift("cleo@example.com")).status, "pending");
    await deliver(stripe.expire(left));
    assert.deepEqual([(await gift("cleo@example.com")).status, to("cleo@example.com").length], ["canceled", 0]);
    paid.cleo = await give({ amount: "20", first: "Cleo", email: "cleo@example.com" });
    await job();
    assert.deepEqual([(await gift("cleo@example.com")).status, to("cleo@example.com").length], ["active", 1]);
  });
  await step("Giving", "Stripe is down: a kind message for the donor, an alert for Tanner, and Try again works", async () => {
    stripe.setDown(true);
    await startGiving({ amount: "15", first: "Nell", email: "nell@example.com" });
    await js(`document.getElementById("co-submit").click()`);
    await see("Something went wrong on our end.");
    stripe.setDown(false);
    await job();
    assert.ok(to("tanner@example.com").some((e) => /checkout failed/.test(e.text)), "no alert");
    await press("Go back");
    await toCardForm();
    await js(`document.getElementById("card-ok").click()`);
    await see("Thank you, Nell!");
  });
  await step("Giving", "Stripe's message gets lost: the nightly check finds the gift and the welcome goes out", async () => {
    holdStripeMessages = true;
    paid.lost = await give({ amount: "25", first: "Lou", email: "lou@example.com" });
    holdStripeMessages = false;
    assert.equal((await gift("lou@example.com")).status, "pending");
    const answer = await call("stripe-sync", {}, { "x-cron-secret": CRON });
    assert.deepEqual([answer.status, answer.body.fixed, answer.body.errors], [200, 1, 0], JSON.stringify(answer.body));
    await job();
    assert.deepEqual([(await gift("lou@example.com")).status, to("lou@example.com").length], ["active", 1]);
  });

  await step("Giving", "an adoption event: 15 people on the same Wi-Fi can all open the checkout within an hour", async () => {
    const answers = [];
    for (let i = 0; i < 15; i += 1) answers.push((await call("create-sponsorship", { slug: "harbor-paws", itemId: gus, firstName: "Pat", email: `event${i}@example.com`, amountCents: 2500, interval: "month" })).status);
    assert.equal(answers.filter((s) => s === 200).length, 15, `only ${answers.filter((s) => s === 200).length} of 15 got in`);
  });

  await step("Giving", "leaving the card form after paying and asking again: a thank-you, not a second charge", async () => {
    await startGiving({ dogName: "Rosie", amount: "20", first: "Tess", email: "tess@example.com" });
    await toCardForm();
    const first = [...stripe.sessions.keys()].at(-1);
    await deliver(stripe.pay(first)); // it went through, but the page never heard
    await js("history.back()"); // the phone's Back button closes the pop-up
    await until("the page behind", `!document.getElementById("checkout").open`);
    await press("Sponsor Rosie");
    await until("the checkout", shown("co-form"));
    await chooseAmount("Monthly", "20");
    for (const [box, words] of [["#co-first", "Tess"], ["#co-email", "tess@example.com"]]) await fill(box, words);
    await js(`document.getElementById("co-submit").click()`);
    await see("you weren't charged again");
    assert.equal((await one("select count(*)::int as n from public.sponsors where email = 'tess@example.com'")).n, 1);
    await job();
    assert.equal(to("tess@example.com").length, 1);
  });
  await step("Giving", "switching between Monthly, Yearly and One time never carries an amount over", async () => {
    const box = () => js(`document.getElementById("co-amount").value`);
    await startGiving({ dogName: "Rosie", amount: "25", first: "Uma", email: "uma@example.com" });
    await press("Yearly");
    assert.equal(await box(), "");
    await fill("#co-amount", "120");
    await press("One time");
    assert.equal(await box(), "");
    await press("Monthly");
    await see("Continue to $25 a month");
    await press("Yearly");
    await see("Continue to $120 a year");
    await toCardForm();
    await js(`document.getElementById("card-ok").click()`);
    await see("Thank you, Uma!");
    const row = await one("select interval, amount_cents from public.sponsors where email = 'uma@example.com'");
    assert.deepEqual([row.interval, row.amount_cents], ["year", 12000]);
  });
  await step("Giving", "leaving it before paying closes the old form, and giving twice on purpose still works", async () => {
    await startGiving({ dogName: "Rosie", amount: "10", first: "Tom", email: "tom@example.com" });
    await toCardForm();
    const left = [...stripe.sessions.keys()].at(-1);
    await press("Go back");
    await chooseAmount("Monthly", "15");
    await toCardForm();
    assert.deepEqual([stripe.sessions.get(left).status, stripe.sessions.size > 1], ["expired", true]);
    await js(`document.getElementById("card-ok").click()`);
    await see("Thank you, Tom!");
    await give({ dogName: "Rosie", amount: "15", first: "Tom", email: "tom@example.com" });
    assert.equal((await one("select count(*)::int as n from public.sponsors where email = 'tom@example.com' and status = 'active'")).n, 2);
  });

  // ---------- My sponsorships ----------
  await step("Managing", "the emailed link opens My sponsorships with the right gift, card and next charge", async () => {
    await db.exec("delete from private.manage_link_requests"); // she asks for several links in this rehearsal
    await openMySponsorships("mia@example.com");
    await press("Manage gift");
    for (const text of ["Burt", "$25", "Visa ending 4242", "Receipts and history"]) await see(text);
    await fits("My sponsorships");
    await shot("05-my-sponsorships");
  });
  await step("Managing", "change the amount to $40: Stripe and Cover both say $40, nothing charged today", async () => {
    const charges = stripe.requests.length;
    await press("Change amount");
    await fill(".amount-row input", "40");
    await press("Save");
    await see("Your gift is now $40 a month");
    const sub = stripe.subscriptions.get(stripe.sessions.get(paid.mia).subscription);
    assert.deepEqual([sub.items.data[0].price.unit_amount, (await gift("mia@example.com")).amount_cents], [4000, 4000]);
    assert.ok(stripe.requests.slice(charges).some((r) => r.form.proration_behavior === "none"));
  });
  await step("Managing", "follow Rosie instead of Burt", async () => {
    await press("Follow someone else");
    await until("the choices", `document.querySelectorAll(".choice").length === 3`);
    await js(`[...document.querySelectorAll(".choice")].find((c) => c.textContent.includes("Rosie")).click()`);
    await see("You now follow Rosie.");
    assert.equal((await gift("mia@example.com")).item_id, rosie);
  });
  await step("Managing", "turn emails off and on, and take the name off the wall", async () => {
    await press("Email me updates about Rosie");
    await see("Updates are off.");
    assert.equal((await gift("mia@example.com")).updates_off, true);
    await press("Email me updates about Rosie");
    await see("Updates are on.");
    await press("Show my first name on the thank-you wall");
    await see("Your name is off the thank-you wall.");
    assert.equal((await gift("mia@example.com")).show_name, false);
  });
  await step("Managing", "Update card opens Stripe's card page for that sponsor", async () => {
    await press("Update card");
    await until("Stripe's card page", `location.hostname === "billing.stripe.com"`);
    assert.ok((await js("location.href")).endsWith(stripe.sessions.get(paid.mia).customer));
  });
  await step("Managing", "a yearly sponsor changes to $240 and it stays yearly", async () => {
    await openMySponsorships("yuri@example.com");
    await press("Manage gift");
    await press("Change amount");
    await fill(".amount-row input", "240");
    await press("Save");
    await see("Your gift is now $240 a year");
    const { price } = stripe.subscriptions.get(stripe.sessions.get(paid.yuri).subscription).items.data[0];
    assert.deepEqual([price.unit_amount, price.recurring.interval, (await gift("yuri@example.com")).monthly_cents], [24000, "year", 2000]);
  });
  await step("Managing", "the second month is charged quietly and shows in the receipts", async () => {
    await deliver(stripe.renew(paid.mia));
    const before = to("mia@example.com").length;
    await job();
    assert.equal(to("mia@example.com").length, before);
    await openMySponsorships("mia@example.com");
    await until("two receipts", `[...document.querySelectorAll("table a")].filter((a) => a.textContent === "View").length === 2`);
  });
  await step("Managing", "a failed card: one email, its link shows the problem, fixing it clears the problem", async () => {
    await deliver(stripe.failCard(paid.mia));
    await job();
    await job();
    const email = newest("mia@example.com");
    assert.match(email.subject, /didn't go through/);
    await openLink(email.html.match(/https:\/\/[^"]*gifts\.html\?t=[^"]*/)[0].replaceAll("&amp;", "&"));
    await see("Your last gift didn't go through.");
    await shot("06-card-problem");
    await deliver(stripe.renew(paid.mia));
    await go("gifts.html");
    await see("here's your team.");
    assert.equal(await js(`document.body.innerText.includes("didn't go through.")`), false);
    assert.equal((await gift("mia@example.com")).status, "active");
  });
  await step("Managing", "a new card on a failing gift: a bad one says so, a good one pays right away, once", async () => {
    const session = await give({ dogName: "Rosie", amount: "18", first: "Kay", email: "kay@example.com" });
    const { id } = await gift("kay@example.com");
    await deliver(stripe.failCard(session));
    const bill = stripe.invoices.at(-1);
    await openMySponsorships("kay@example.com");
    const back = async (last4, works) => { stripe.newCard(session, last4, works); await go(`gifts.html?card=${id}`); };
    await back("0341", false);
    await see("your gift didn't go through on it");
    await shot("11-new-card-declined");
    assert.deepEqual([bill.status, (await gift("kay@example.com")).status], ["open", "past_due"]);
    await back("4444", true);
    await see("your gift went through.");
    await see("Mastercard ending 4444");
    await shot("12-new-card-paid");
    assert.equal(await js("location.search"), "");
    assert.deepEqual([bill.status, (await gift("kay@example.com")).status, stripe.requests.filter((r) => r.path.endsWith(`${bill.id}/pay`)).length], ["paid", "active", 2]);
    await go(`gifts.html?card=${id}`);
    await see("We'll use it for your next gift.");
  });
  await step("Managing", "old Stripe messages arriving late change nothing", async () => {
    const session = await give({ dogName: "Rosie", amount: "18", first: "Lee", email: "lee@example.com" });
    const old = stripe.failCard(session);
    await deliver(stripe.renew(session));
    await deliver(old);
    assert.equal((await gift("lee@example.com")).status, "active");
    await deliver(stripe.accountNews({ ...stripe.health, charges_enabled: false, capabilities: { card_payments: "inactive" } }));
    assert.equal((await one("select is_live from public.nonprofits where id = $1", [np])).is_live, true);
  });
  await step("Managing", "someone who gave once asks for their link and gets one", async () => {
    await openMySponsorships("omar@example.com");
    for (const text of ["You gave $50 to Harbor Paws.", "one time", "Certificate", "Receipts and history"]) await see(text);
    assert.equal(await js(`/a month|Ended|Manage gift/.test(document.body.innerText)`), false, "nothing about monthly gifts");
    await fits("a one-time giver's page");
    await js("scrollTo(0, 0)");
    await shot("07-one-time-giver");
  });
  await step("Managing", "an email that never gave gets the same answer and no email", async () => {
    await go("gifts.html");
    await js("sessionStorage.clear()");
    await go("gifts.html");
    await until("the sign-in form", `Boolean(document.querySelector("#email"))`);
    await fill("#email", "stranger@example.com");
    await press("Email me a link");
    await see("Check your email");
    assert.equal(to("stranger@example.com").length, 0);
  });

  // ---------- the owner ----------
  await step("Owner", "the first update reaches monthly, yearly, one-time and gift people once each, in their own words", async () => {
    await db.query("update public.sponsors set item_id = $1 where email in ('mia@example.com', 'yuri@example.com')", [burt]);
    const before = state.emails.length;
    const answer = await asOwner({ action: "post", itemId: burt, text: "Burt learned to sit.", feeling: "Playful", needs: "Nothing right now", photoUrl: `${API}/seed/dog-smile.jpg`, key: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    const got = state.emails.slice(before).filter((e) => e.text.includes("learned to sit"));
    const who = got.map((e) => e.to[0].split("@")[0]).sort();
    assert.deepEqual(who, ["cleo", "grandpa", "lou", "mia", "nell", "omar", "yuri"]);
    assert.match(got.find((e) => e.to[0].startsWith("omar")).text, /You gave Harbor Paws \$50/);
    shownEmail = got.find((e) => e.to[0].startsWith("mia")).html;
    await go("email");
    await until("the photo", "document.images.length > 0");
    await fits("the update email");
    await shot("08-update-email");
  });
  await step("Owner", "the stop link in that email works on a phone, and so does its undo", async () => {
    await openLink(linkIn("mia@example.com", "stop"));
    await see("You won't get more updates");
    assert.equal((await gift("mia@example.com")).updates_off, true);
    await fits("the stop page");
    await press("Turn updates back on");
    await see("Updates are back on");
    assert.equal((await gift("mia@example.com")).updates_off, false);
  });
  await step("Owner", "the update shows up in My sponsorships", async () => { await openMySponsorships("mia@example.com"); await see("Burt learned to sit."); });
  await step("Owner", "someone who signed up a minute ago gets the welcome before their first update", async () => {
    await give({ dogName: "Rosie", amount: "12", first: "Wes", email: "wes@example.com" });
    assert.equal((await asOwner({ action: "post", itemId: rosie, text: "Rosie dug a hole." })).status, 200);
    assert.deepEqual(to("wes@example.com").map((e) => /Welcome to Rosie/.test(e.subject)), [true, false]);
  });
  await step("Owner", "Burt is adopted: tomorrow's update goes first, the news goes out, and Pick a new buddy works", async () => {
    await give({ amount: "30", first: "Gail", email: "gail@example.com", present: { name: "Nana", email: "nana@example.com", message: "", sendOn: new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10) } });
    const tomorrow = await asOwner({ action: "post", itemId: burt, text: "Burt met a family." });
    assert.deepEqual([tomorrow.status, tomorrow.body.sent], [200, false], "one update per dog per day");
    const before = to("mia@example.com").length;
    const answer = await asOwner({ action: "finish", itemId: burt, note: "Burt went home today." });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    await job();
    assert.match(newest("mia@example.com").text, /went home today/);
    assert.match(to("mia@example.com")[before].text, /Burt met a family/);
    assert.equal(to("mia@example.com").length, before + 2);
    const omar = newest("omar@example.com");
    assert.match(omar.text, /You gave to Harbor Paws and picked Burt to follow/);
    assert.doesNotMatch(omar.html, /a=pick/);
    assert.equal(to("nana@example.com").length, 0, "the gift is still a surprise");
    await db.query("update public.sponsors set gift_send_on = current_date where email = 'gail@example.com'");
    await job();
    assert.equal(newest("nana@example.com").subject, "Gail sponsored Harbor Paws for you");
    await openLink(linkIn("nana@example.com", "pick"));
    await see("Rosie");
    shownEmail = newest("mia@example.com").html;
    await openLink(linkIn("mia@example.com", "pick"));
    await see("Gus");
    await fits("the new-buddy page");
    await shot("09-new-buddy");
    await js(`[...document.querySelectorAll("button")].find((b) => b.textContent.includes("Gus")).click()`);
    await later(600);
    assert.equal((await gift("mia@example.com")).item_id, gus);
  });
  await step("Owner", "an adopted dog can't be sponsored any more", async () => {
    await go("sponsor.html?org=harbor-paws");
    await see("Rosie");
    assert.equal(await js(`[...document.querySelectorAll("h3")].some((h) => h.textContent.includes("Burt"))`), false);
    await go("sponsor.html?org=harbor-paws&dog=burt"); // an old link someone saved
    await see("Rosie");
    assert.equal(await js(`[...document.querySelectorAll("button")].some((b) => b.textContent === "Sponsor Burt")`), false);
    assert.equal((await call("create-sponsorship", { slug: "harbor-paws", itemId: burt, firstName: "Al", email: "al@example.com", amountCents: 2500, interval: "month" })).status, 400);
  });

  // ---------- leaving ----------
  await step("Leaving", "cancel: Stripe stops charging, Cover agrees, and nothing more is emailed", async () => {
    await db.exec("delete from private.manage_link_requests");
    await openMySponsorships("mia@example.com");
    await press("Manage gift");
    await press("Cancel this gift");
    await press("Yes, cancel my gift");
    await see("is canceled.");
    await shot("10-canceled");
    const sub = stripe.subscriptions.get(stripe.sessions.get(paid.mia).subscription);
    assert.deepEqual([sub.status, (await gift("mia@example.com")).status], ["canceled", "canceled"]);
    await deliver(stripe.ended(paid.mia));
    const before = to("mia@example.com").length;
    assert.equal((await asOwner({ action: "post", itemId: gus, text: "Gus had a bath." })).status, 200);
    await job();
    assert.equal(to("mia@example.com").length, before);
  });
  await step("Leaving", "a one-time gift refunded in full stops counting; part of it back changes nothing", async () => {
    await deliver(stripe.refund(paid.omar, false));
    assert.equal((await gift("omar@example.com")).status, "gave_once");
    await deliver(stripe.refund(paid.omar));
    assert.equal((await gift("omar@example.com")).status, "canceled");
  });
  await step("Leaving", "a card that never gets fixed: the gift closes and one kind goodbye goes out", async () => {
    await deliver(stripe.failCard(paid.cleo));
    await job();
    await deliver(stripe.ended(paid.cleo, "payment_failed"));
    await job();
    await job();
    assert.deepEqual([(await gift("cleo@example.com")).status, to("cleo@example.com").filter((e) => /\/gifts|restart|again/i.test(e.text)).length > 0], ["canceled", true]);
  });

  await step("Leaving", "canceling while the card is failing cancels the unpaid bill; if Stripe can't, Tanner gets an alert", async () => {
    for (const [first, stuck] of [["Fern", false], ["Hugo", true]]) {
      const email = `${first.toLowerCase()}@example.com`;
      const session = await give({ dogName: "Rosie", amount: "10", first, email });
      await deliver(stripe.failCard(session));
      const bill = stripe.invoices.at(-1);
      stripe.setBillsStuck(stuck);
      const answer = await call("sponsor-portal", { action: "cancel", token: await makeManageToken(LINK_SECRET, email), sponsorId: (await gift(email)).id });
      stripe.setBillsStuck(false);
      const alerts = (await one("select count(*)::int as n from public.cover_alerts where key like 'unpaid_bill:%'")).n;
      assert.deepEqual([answer.status, (await gift(email)).status, bill.status, alerts], [200, "canceled", stuck ? "open" : "void", stuck ? 1 : 0], first);
    }
  });

  // ---------- every email that went out ----------
  await step("Emails", "nothing broken or missing in any of them, and none too long for Gmail", async () => {
    const faults = new Set();
    const setNotes = state.emails.filter((e) => /^Your gift for .* is set$/.test(e.subject));
    assert.ok(setNotes.length >= 2);
    for (const e of setNotes) if (e.headers?.["List-Unsubscribe"]) faults.add(`${e.subject}: the buyer's Unsubscribe would silence the person the gift is for`);
    for (const e of state.emails) {
      const label = `${e.subject} (to ${e.to[0]})`;
      if (/undefined|\bnull\b|NaN|\[object/.test(e.html + e.text + e.subject)) faults.add(`${label}: a blank that wasn't filled in`);
      if (Buffer.byteLength(e.html) > 102_000) faults.add(`${label}: ${Buffer.byteLength(e.html)} bytes, Gmail cuts it off`);
      if (!e.text?.trim()) faults.add(`${label}: no plain-text version`);
      if (/<img(?![^>]*\balt=)/.test(e.html)) faults.add(`${label}: a picture without a description`);
      if (/(src|href)="(?!https:|mailto:|#)/.test(e.html)) faults.add(`${label}: a link that isn't https`);
      if (/<(script|svg|video|form)|display:\s*(flex|grid)|position:\s*(absolute|fixed)/i.test(e.html)) faults.add(`${label}: something Outlook can't show`);
      const words = `${e.subject} ${e.text}`;
      if (/[—·]/.test(words)) faults.add(`${label}: a long dash or dot separator`);
    }
    assert.deepEqual([...faults], []);
    console.log(`      (${state.emails.length} emails checked, ${new Set(state.emails.map((e) => e.subject)).size} different subjects)`);
  });
} finally {
  writeFileSync(join(shots, "emails.json"), JSON.stringify(state.emails, null, 1));
  for (const child of children) if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"]); else child.kill();
  site.close();
  await practice.close();
  await db.close();
}
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length} of ${results.length} passed. Pictures: ${shots}`);
if (failed.length) for (const [name, fn] of Object.entries(functions)) if (/error|failed/i.test(fn.log)) console.log(`\n--- ${name} log ---\n${fn.log.slice(-1200)}`);
await later(500);
process.exit(failed.length ? 1 : 0);
