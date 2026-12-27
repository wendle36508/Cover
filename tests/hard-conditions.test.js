// Old phones, stalled services, mistyped links and odd typing: a donor should always see something useful.
// Regressions found by /qa on 2026-12-27.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { readAmount } from "../docs/js/checkout-logic.js";
import { readDollars } from "../docs/js/gifts-logic.js";
import { loadLiveOrg } from "../docs/js/live.js";
import { supportDialog } from "../docs/js/old-dialog.js";
import { sampleOrg } from "../docs/js/sponsor-page-logic.js";
import { loadStripe } from "../docs/js/stripe-script.js";
import { ORGS } from "../docs/js/orgs.js";

const DOCS = new URL("../docs/", import.meta.url);
const page = (name) => readFileSync(new URL(name, DOCS), "utf8");
const DONOR_PAGES = ["index.html", "sponsor.html", "give.html", "gifts.html", "updates.html", "certificate.html", "privacy.html", "terms.html", "404.html"];

test("Stripe or Google's fonts being stuck can't keep a donor's page blank", () => {
  for (const name of DONOR_PAGES) {
    const html = page(name);
    for (const [tag] of html.matchAll(/<link rel="stylesheet" href="https:[^>]+>/g)) assert.match(tag, /media="print" onload="this\.media='all'"/, name);
    for (const [tag] of html.matchAll(/<script[^>]+src="https:[^>]+>/g)) assert.match(tag, /\basync\b/, name);
  }
});

test("pages that load something say so when they can't, instead of staying on Loading", () => {
  for (const name of ["sponsor.html", "gifts.html", "updates.html", "certificate.html"]) {
    assert.match(page(name), /onerror="coverStuck\(\)"/, name);
    assert.match(page(name), /setTimeout\(coverStuck, 20000\)/, name);
  }
});

test("an older phone without Object.hasOwn can still open a page", () => {
  const { hasOwn } = Object;
  delete Object.hasOwn;
  try {
    assert.equal(sampleOrg("lucky-pup-rescue", ORGS), null);
    assert.equal(sampleOrg("rescue", ORGS).sample, true);
  } finally {
    Object.defineProperty(Object, "hasOwn", { value: hasOwn, writable: true, configurable: true });
  }
  for (const file of readdirSync(new URL("js/", DOCS)).filter((name) => name.endsWith(".js"))) assert.doesNotMatch(readFileSync(new URL(`js/${file}`, DOCS), "utf8"), /Object\.hasOwn/, file);
});

test("an older phone without pop-ups gets working open and close; newer ones are left alone", () => {
  const fake = () => Object.assign(new EventTarget(), {
    attributes: new Set(), classList: { add() {} },
    setAttribute(name) { this.attributes.add(name); }, removeAttribute(name) { this.attributes.delete(name); },
  });
  const old = fake();
  let closed = 0;
  old.addEventListener("close", () => (closed += 1));
  supportDialog(old);
  assert.equal(old.open, false);
  old.showModal();
  assert.deepEqual([old.open, old.attributes.has("open")], [true, true]);
  old.close();
  old.close(); // a second close does nothing
  assert.deepEqual([old.open, old.attributes.has("open"), closed], [false, false, 1]);

  const builtIn = () => {};
  const modern = Object.assign(fake(), { showModal: builtIn });
  supportDialog(modern);
  assert.equal(modern.showModal, builtIn);
});

test("a comma for cents is never read as thousands", () => {
  for (const typed of ["25,50", "1,00", "1,0000", ",5"]) {
    assert.match(readAmount(typed, "once").error ?? "", /like 25/, typed);
    assert.match(readDollars(typed).error ?? "", /like 25/, typed);
  }
  assert.deepEqual(readAmount("$1,000.50", "once"), { cents: 100050 });
  assert.deepEqual(readAmount("10,000", "once"), { cents: 1000000 });
  assert.deepEqual(readDollars("1,000"), { cents: 100000 });
});

test("a database that never answers ends in an error, so the page can offer Try again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(globalThis, "fetch", (_url, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
  const loading = assert.rejects(loadLiveOrg("lucky-pup-rescue"), /abort/i);
  t.mock.timers.tick(15000);
  await loading;
});

/** A page with (or without) Stripe's script tag on it; `added` runs when a new tag goes on. */
function fakePage(first, added = () => {}) {
  globalThis.document = {
    querySelector: () => first,
    createElement: () => Object.assign(new EventTarget(), { remove() {} }),
    head: { append: added },
  };
}

test("Stripe's script: waits for the page's copy, tries again after a failure, and gives up when it's stuck", async (t) => {
  t.after(() => { delete globalThis.document; delete globalThis.Stripe; });
  const first = Object.assign(new EventTarget(), { isConnected: true });
  fakePage(first, () => assert.fail("no second copy needed"));
  let waiting = loadStripe();
  globalThis.Stripe = () => {};
  first.dispatchEvent(new Event("load"));
  assert.equal(await waiting, true);

  delete globalThis.Stripe;
  fakePage(null, (script) => { globalThis.Stripe = () => {}; script.dispatchEvent(new Event("load")); });
  assert.equal(await loadStripe(), true, "the failed tag removed itself, so it loads a fresh one");

  delete globalThis.Stripe;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  fakePage(first, () => assert.fail("a stuck one isn't loaded twice"));
  waiting = loadStripe();
  t.mock.timers.tick(15000);
  assert.equal(await waiting, false);
});

test("a mistyped address gets a Cover page with a way on, however deep the address", () => {
  const html = page("404.html");
  assert.match(html, /<base href="\/">/);
  assert.ok(html.indexOf("<base") < html.indexOf("<link"), "base comes before anything it should apply to");
  assert.match(html, /We couldn't find that page\./);
  assert.match(html, /href="index\.html#nonprofits"/);
  assert.match(html, /href="gifts\.html"/);
});
