// analytics.test.js - Cover's site analytics (PostHog, Nov 25, 2026): what runs where, what's never
// sent, the server's "paid" step, and the source tags on share links. Run with: npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

import {
  analyticsAllowed, hasSecretCode, maskNetworkRequest, pageKind, pageName, posthogOptions, PUBLIC_MASK, scrubEvent, scrubUrl,
} from "../docs/js/page-steps-rules.js";
import { cleanAnalyticsId, paidEvent, POSTHOG_CAPTURE_URL, sendEvents } from "../supabase/functions/_shared/analytics.js";
import { readSignup } from "../supabase/functions/_shared/sponsorship.js";
import { campaignParams, cardFor, destinationUrl } from "../cloudflare/share/card.js";
import { freshDatabase } from "./support/database.js";

const KEY = "phc_TestKey123";
const DOCS = new URL("../docs/", import.meta.url);

// ---------- where it runs ----------

test("analytics runs on public pages, hides everything on private ones, and never on HQ", () => {
  assert.equal(pageName("/"), "home");
  assert.equal(pageName("/gifts.html"), "gifts");
  assert.equal(pageName("/gifts/"), "gifts");
  assert.equal(pageKind("/hq.html"), "off");
  for (const page of ["/gifts.html", "/dashboard.html", "/updates.html", "/certificate.html", "/signin.html", "/sign.html"]) {
    assert.equal(pageKind(page), "private", page);
  }
  for (const page of ["/", "/index.html", "/sponsor.html", "/give.html", "/nonprofits.html", "/privacy.html"]) {
    assert.equal(pageKind(page), "public", page);
  }
});

test("analytics needs a real key and stays off for Do Not Track, Global Privacy Control and HQ", () => {
  assert.equal(analyticsAllowed({ key: "", pathname: "/" }), false, "no key yet: off");
  assert.equal(analyticsAllowed({ key: "not-a-key", pathname: "/" }), false);
  assert.equal(analyticsAllowed({ key: KEY, pathname: "/" }), true);
  assert.equal(analyticsAllowed({ key: KEY, pathname: "/hq.html" }), false);
  assert.equal(analyticsAllowed({ key: KEY, pathname: "/", nav: { doNotTrack: "1" } }), false);
  assert.equal(analyticsAllowed({ key: KEY, pathname: "/", windowDnt: "1" }), false);
  assert.equal(analyticsAllowed({ key: KEY, pathname: "/", nav: { globalPrivacyControl: true } }), false);
  assert.equal(analyticsAllowed({ key: KEY, pathname: "/", nav: { doNotTrack: "0" } }), true);
});

// Never on: HQ (Cover's own numbers), the owner's "write an update" page, and the "page not found" page.
const NO_ANALYTICS = ["hq.html", "update.html", "404.html"];

test("every public page loads analytics, and the pages that don't need it never do", () => {
  const pages = readdirSync(DOCS).filter((name) => name.endsWith(".html"));
  for (const page of pages) {
    const html = readFileSync(new URL(page, DOCS), "utf8");
    if (NO_ANALYTICS.includes(page)) assert.doesNotMatch(html, /page-steps|posthog/i, `${page} has no analytics`);
    else assert.match(html, /<script type="module" src="js\/page-steps\.js"><\/script>/, page);
  }
  const config = readFileSync(new URL("js/config.js", DOCS), "utf8");
  assert.match(config, /export const POSTHOG_KEY = "(phc_[A-Za-z0-9]+)?";/);
  assert.match(config, /export const POSTHOG_HOST = "https:\/\/us\.i\.posthog\.com";/);
});

test("no page file has a name ad blockers block, because a blocked file would stop the donor page", () => {
  for (const name of readdirSync(new URL("js/", DOCS))) assert.doesNotMatch(name, /analytics|posthog|track|telemetry|metrics/i, name);
});

// ---------- what's never sent ----------

test("analytics doesn't start on, or right after, an address with a secret code", () => {
  const site = "https://covergiving.com";
  for (const secret of ["/gifts.html?t=a.b", "/gifts.html?card=1", "/updates.html?a=stop&t=a.b", "/certificate.html?t=a.b", "/dashboard.html?token_hash=x&type=email",
    "/dashboard.html#access_token=x&refresh_token=y", "/sponsor.html?org=lucky&session_id=cs_1"]) assert.equal(hasSecretCode(site + secret), true, secret);
  for (const plain of ["/", "/sponsor.html?org=lucky&dog=burt&utm_source=qr", "/sponsor.html?org=lucky#dogs", "/dashboard.html#payments"]) assert.equal(hasSecretCode(site + plain), false, plain);
  assert.equal(hasSecretCode(""), false, "no page they came from");
  const js = readFileSync(new URL("js/page-steps.js", DOCS), "utf8");
  assert.match(js, /if \(!allowed \|\| hasSecretCode\(location\.href\) \|\| hasSecretCode\(document\.referrer\)\) return;/);
});

test("secret link codes and #parts never leave the browser", () => {
  assert.equal(scrubUrl("https://covergiving.com/gifts.html?t=abc.def"), "https://covergiving.com/gifts.html");
  assert.equal(scrubUrl("https://covergiving.com/updates.html?a=stop&t=xyz"), "https://covergiving.com/updates.html?a=stop");
  assert.equal(scrubUrl("https://covergiving.com/dashboard.html#access_token=x&refresh_token=y"), "https://covergiving.com/dashboard.html");
  assert.equal(scrubUrl("https://covergiving.com/sponsor.html?org=lucky&session_id=cs_123&email=a%40b.co&utm_source=qr"),
    "https://covergiving.com/sponsor.html?org=lucky&utm_source=qr", "campaign tags stay, secrets go");
  assert.equal(scrubUrl("https://covergiving.com/gifts.html?t=abc&w=wait1"), "https://covergiving.com/gifts.html", "the sign-in-from-your-phone link");
  assert.equal(scrubUrl("https://covergiving.com/gifts.html?card=gift1"), "https://covergiving.com/gifts.html", "the new-card link");
  assert.equal(pageKind("/update.html"), "private", "if it's ever turned on there, every word is hidden");
  assert.equal(scrubUrl("not a url"), "not a url");
  assert.equal(scrubUrl(42), 42);
});

test("before_send cleans every web address in an event", () => {
  const event = scrubEvent({
    event: "$pageview",
    properties: { $current_url: "https://covergiving.com/gifts.html?t=secret", $referrer: "https://covergiving.com/updates.html?t=s2", org: "lucky" },
    $set_once: { $initial_current_url: "https://covergiving.com/certificate.html?t=s3" },
  });
  assert.equal(event.properties.$current_url, "https://covergiving.com/gifts.html");
  assert.equal(event.properties.$referrer, "https://covergiving.com/updates.html");
  assert.equal(event.$set_once.$initial_current_url, "https://covergiving.com/certificate.html");
  assert.equal(event.properties.org, "lucky");
  assert.equal(event.properties.$geoip_disable, true, "no guessing the visitor's city or zip");
  assert.equal(scrubEvent(null), null);
});

test("replays hide every input, keep no server traffic, and hide all words on private pages", () => {
  const priv = posthogOptions("private", "https://us.i.posthog.com");
  const pub = posthogOptions("public", "https://us.i.posthog.com");
  for (const options of [priv, pub]) {
    assert.equal(options.api_host, "https://us.i.posthog.com");
    assert.equal(options.person_profiles, "identified_only");
    assert.equal(options.mask_all_text, true);
    assert.equal(options.mask_all_element_attributes, true);
    assert.equal(options.before_send, scrubEvent);
    assert.equal(options.session_recording.maskAllInputs, true);
    assert.equal(options.session_recording.recordBody, false);
    assert.equal(options.session_recording.recordHeaders, false);
    assert.equal(options.session_recording.streamNetworkBody, false);
    assert.equal(options.capture_performance, false);
    assert.equal(options.enable_recording_console_log, false);
  }
  assert.equal(priv.disable_session_recording, true, "pages with someone's own details are never recorded");
  assert.equal(pub.disable_session_recording, false);
  assert.equal(priv.session_recording.maskTextSelector, "*");
  assert.equal(pub.session_recording.maskTextSelector, PUBLIC_MASK);
  assert.match(PUBLIC_MASK, /dialog/, "the checkout pop-up");
  assert.match(PUBLIC_MASK, /\.ph-private/, "the thank-you wall and recent-sponsor note");
  assert.equal(maskNetworkRequest({ name: "https://x.supabase.co/functions/v1/create-sponsorship", requestBody: "{\"email\":\"a@b.co\"}" }), null);
  assert.deepEqual(maskNetworkRequest({ isInitial: true, name: "https://covergiving.com/gifts.html?t=s", requestBody: "x", responseBody: "y" }),
    { isInitial: true, name: "https://covergiving.com/gifts.html", requestBody: null, responseBody: null });
});

test("names on the sponsor pages are marked private for replays", () => {
  const give = readFileSync(new URL("give.html", DOCS), "utf8");
  assert.match(give, /class="section thanks-wall ph-private" id="thanks-wall"/);
  assert.match(give, /class="float new shadow ph-private" id="toast"/);
  assert.match(readFileSync(new URL("js/sponsor-page.js", DOCS), "utf8"), /"thanks-wall sp-wall ph-private"/);
});

// ---------- the server's "paid" step ----------

test("checkout keeps only a real-looking anonymous id", () => {
  assert.equal(cleanAnalyticsId("019a7c2e-1b2c-7d3e-8f90-123456789abc"), "019a7c2e-1b2c-7d3e-8f90-123456789abc");
  assert.equal(cleanAnalyticsId("sarah@example.com"), null, "never an email");
  assert.equal(cleanAnalyticsId("<script>"), null);
  assert.equal(cleanAnalyticsId("x".repeat(201)), null);
  assert.equal(cleanAnalyticsId(undefined), null);
  const base = { slug: "lucky-pup-rescue", itemId: "11111111-1111-1111-1111-111111111111", firstName: "Sarah", email: "sarah@example.com" };
  assert.equal(readSignup({ ...base, analyticsId: "019a7c2e-1b2c" }).analyticsId, "019a7c2e-1b2c");
  assert.equal(readSignup({ ...base, analyticsId: "a b" }).analyticsId, null);
  assert.equal(readSignup(base).analyticsId, null);
});

test("the paid event: Cover's ids and the amount, nothing personal, and only with a key and an id", () => {
  const sponsor = { id: "s1", nonprofit_id: "n1", item_id: "i1", interval: "month", amount_cents: 2500, analytics_id: "019a7c2e", email: "sarah@example.com", first_name: "Sarah" };
  const event = paidEvent(KEY, sponsor, new Date("2026-12-01T15:00:00Z"));
  assert.deepEqual(event, {
    api_key: KEY, event: "paid", distinct_id: "019a7c2e", timestamp: "2026-12-01T15:00:00.000Z",
    properties: { $process_person_profile: false, sponsor_id: "s1", nonprofit_id: "n1", dog_id: "i1", interval: "month", amount_cents: 2500, source: "server" },
  });
  assert.doesNotMatch(JSON.stringify(event), /sarah/i, "no name or email");
  assert.equal(paidEvent("", sponsor), null, "no key: off");
  assert.equal(paidEvent(KEY, { ...sponsor, analytics_id: null }), null, "no id (blocked or Do Not Track): nothing sent");
});

test("sending never throws, even when PostHog is down", async () => {
  const calls = [];
  const ok = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200 };
  };
  assert.equal(await sendEvents([{ event: "paid" }, null], ok), 1);
  assert.equal(calls[0].url, POSTHOG_CAPTURE_URL);
  assert.equal(POSTHOG_CAPTURE_URL, "https://us.i.posthog.com/i/v0/e/");
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(await sendEvents([{ event: "paid" }], async () => ({ ok: false, status: 500 })), 0);
    assert.equal(await sendEvents([{ event: "paid" }], async () => { throw new Error("offline"); }), 0);
  } finally {
    console.warn = warn;
  }
});

test("the database keeps only a tidy anonymous id on the sponsor row", async () => {
  const db = await freshDatabase();
  try {
    const np = (await db.query("insert into public.nonprofits (slug, name, kind) values ('lucky', 'Lucky Pup', 'animal') returning id")).rows[0].id;
    const insert = (id) => db.query(
      "insert into public.sponsors (nonprofit_id, first_name, email, monthly_cents, status, analytics_id) values ($1, 'Sarah', 's@example.com', 2500, 'pending', $2)", [np, id]);
    await insert("019a7c2e-1b2c-7d3e");
    await insert(null);
    await assert.rejects(insert("sarah@example.com"), /check constraint/);
  } finally {
    await db.close();
  }
});

// ---------- where people came from ----------

test("share links say where they were shared, and the sign's QR code is tagged", async () => {
  const { shareLink, SHARE_SOURCES } = await import("../docs/js/share.js");
  assert.equal(shareLink("lucky-pup-rescue", "Falkor"), "https://go.covergiving.com/lucky-pup-rescue/falkor");
  assert.equal(shareLink("lucky-pup-rescue", "Falkor", "facebook"), "https://go.covergiving.com/lucky-pup-rescue/falkor?utm_source=facebook");
  assert.equal(shareLink("lucky-pup-rescue", null, "qr_sign"), "https://go.covergiving.com/lucky-pup-rescue?utm_source=qr_sign");
  assert.equal(shareLink("lucky-pup-rescue", null, "made-up"), "https://go.covergiving.com/lucky-pup-rescue", "only known tags");
  assert.deepEqual(SHARE_SOURCES, ["copied_link", "facebook", "phone_share", "qr", "qr_sign", "sponsor_share"]);
  assert.match(readFileSync(new URL("js/sign.js", DOCS), "utf8"), /shareLink\(org\.slug, item\?\.name \?\? null, "qr_sign"\)/);
});

test("the share helper passes the tags on to the sponsor page, and the old page keeps them", async () => {
  assert.deepEqual(campaignParams("?utm_source=qr&utm_medium=sign&foo=1&utm_term=<x>"), [["utm_source", "qr"], ["utm_medium", "sign"]]);
  assert.equal(destinationUrl("lucky-pup-rescue", "Falkor", [["utm_source", "facebook"]]),
    "https://covergiving.com/give.html?org=lucky-pup-rescue&dog=falkor&utm_source=facebook");
  assert.equal(destinationUrl("lucky-pup-rescue"), "https://covergiving.com/give.html?org=lucky-pup-rescue", "no tags: same as before");
  const org = { slug: "lucky-pup-rescue", name: "Lucky Pup Rescue", items: [{ name: "Falkor" }] };
  assert.match(cardFor(org, "falkor", [["utm_source", "qr"]]).destination, /utm_source=qr$/);
  assert.match(cardFor(org, null, [["utm_source", "qr"]]).destination, /utm_source=qr$/);
  const { newPageLink } = await import("../docs/js/sponsor-page-logic.js");
  assert.equal(newPageLink("?org=lucky-pup-rescue&dog=falkor&utm_source=facebook&t=secret"), "sponsor.html?org=lucky-pup-rescue&dog=falkor&utm_source=facebook");
});
