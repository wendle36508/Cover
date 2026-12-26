// Tests for the last pages moved to Cover's new look (Nov 26, 2026): the made-up sample pages now use the
// new sponsor page, the printable sign, HQ, and the Terms page's "My sponsorships" name. Run with: npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

import { ORGS } from "../docs/js/orgs.js";
import { readView, sampleOrg } from "../docs/js/sponsor-page-logic.js";
import { pageSettings } from "../docs/js/templates.js";

const read = (path) => readFileSync(new URL(`../docs/${path}`, import.meta.url), "utf8");

test("each sample nonprofit becomes a new sponsor page, clearly marked as a sample", () => {
  for (const slug of ["rescue", "pantry", "youth"]) {
    const org = sampleOrg(slug, ORGS);
    assert.equal(org.sample, true, slug);
    assert.equal(org.live, false);
    assert.equal(org.id, null, "no real nonprofit behind it, so nothing can be charged");
    assert.equal(org.slug, slug);
    assert.equal(org.name, ORGS[slug].name);
    assert.equal(org.items.length, ORGS[slug].items.length);
    for (const item of org.items) {
      assert.match(item.photo, /^photos\/[\w-]+\.jpg$/, "the site's own sample photos");
      assert.match(item.id, /^sample-\d+$/);
      assert.deepEqual(item.facts, {});
    }
    assert.ok(org.faq.every((q) => typeof q.q === "string" && typeof q.a === "string"), "questions in the new page's shape");
    assert.doesNotThrow(() => pageSettings(org));
  }
  assert.equal(sampleOrg("rescue", ORGS).items[0].name, "Bella");
  assert.equal(readView("?org=rescue&dog=bella", sampleOrg("rescue", ORGS).items).item.name, "Bella", "profile links work");
});

test("anything that isn't a sample stays null", () => {
  assert.equal(sampleOrg("lucky-pup-rescue", ORGS), null);
  assert.equal(sampleOrg("", ORGS), null);
  assert.equal(sampleOrg("toString", ORGS), null, "not fooled by built-in names");
  assert.equal(sampleOrg("__proto__", ORGS), null);
  assert.equal(sampleOrg("rescue", null), null);
});

test("sample data never uses a real nonprofit's name", () => {
  const names = Object.values(ORGS).map((o) => o.name);
  assert.deepEqual(names.sort(), ["Eastside Community Pantry", "Harbor Paws Rescue", "Northside Youth Club"]);
  assert.ok(!names.some((n) => /lucky pup/i.test(n)));
});

test("on a sample page, Sponsor explains instead of opening checkout", () => {
  const js = read("js/sponsor-page.js");
  assert.match(js, /org\.sample \? showSampleNote\(item\) : openCheckout\(org, item\)/);
  assert.equal((js.match(/openCheckout\(/g) ?? []).length, 1, "no other way into checkout");
  assert.match(js, /org = sampleOrg\(slug, ORGS\); \/\/ the "See a sample page" links/, "samples only open by name");
  assert.match(js, /Sample page\. This nonprofit is made up, so nothing here is charged\./);
  assert.match(read("sponsor.html"), /js\/sponsor-page\.js\?v=20261226a/);
  assert.match(read("sponsor.html"), /css\/sponsor\.css\?v=20261226a/);
});

test("the sample links go straight to the new page, and old sample links forward there", () => {
  const nonprofits = read("nonprofits.html");
  for (const slug of ["rescue", "youth", "pantry"]) assert.match(nonprofits, new RegExp(`href="sponsor\\.html\\?org=${slug}"`));
  assert.doesNotMatch(nonprofits, /give\.html\?org=/);
  assert.match(read("js/give.js"), /forward = Object\.hasOwn\(ORGS, requestedSlug\) \|\|/);
  assert.match(read("give.html"), /js\/give\.js\?v=20261226a/);
});

test("the printable sign: new look, the nonprofit's color, and any amount", () => {
  const html = read("sign.html");
  assert.match(html, /css\/brand\.css/);
  assert.doesNotMatch(html, /css\/cover\.css/);
  assert.doesNotMatch(html, /border-radius|box-shadow/, "square edges, no shadows");
  assert.match(html, /js\/sign\.js\?v=20261126a/);
  const js = read("js/sign.js");
  assert.match(js, /applyTheme\(document\.body, org\.brandColor\)/);
  assert.match(js, /from "\.\/brand\.js\?v=/, "a version tag, so an old saved brand.js can't break it");
  assert.match(js, /Any amount, monthly or one time\./);
  assert.doesNotMatch(js, /a month\. Every gift/, "no fixed price: checkout takes any amount");
});

test("HQ uses the dashboard's new look", () => {
  const html = read("hq.html");
  assert.match(html, /css\/dashboard-look\.css\?v=/);
  assert.match(html, /family=Space\+Grotesk/);
  assert.doesNotMatch(html, /border-radius: (999px|1[0-9]px|8px)/);
});

test("Terms call the page My sponsorships", () => {
  const terms = read("terms.html");
  assert.doesNotMatch(terms, /My gifts/);
  assert.equal((terms.match(/<a href="gifts\.html">My sponsorships<\/a>/g) ?? []).length, 2);
});
