// Tests for the Nov 27-28, 2026 code review fixes on the donor pages and the owner dashboard. Run with: npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

import { finishSummary, whenText } from "../docs/js/dashboard-logic.js";
import { readDollars } from "../docs/js/gifts-logic.js";

const read = (path) => readFileSync(new URL(`../docs/${path}`, import.meta.url), "utf8");

test("wording: one hour, adopted, and amounts with commas", () => {
  const now = new Date("2026-11-28T12:00:00Z");
  assert.equal(whenText("2026-11-28T10:59:00Z", now), "1 hour ago");
  assert.equal(whenText("2026-11-28T09:00:00Z", now), "3 hours ago");
  assert.equal(finishSummary("Bella", { moved: 0 }, true), "Bella was adopted.");
  assert.equal(finishSummary("Homework Help", { moved: 0 }), "Homework Help marked finished.");
  assert.equal(finishSummary("Bella", { moved: 2, emailed: 2, emailsOn: true }, true), "Bella was adopted. 2 sponsors got the news and can pick a new buddy.");
  assert.deepEqual(readDollars("1,000"), { cents: 100000 });
  assert.deepEqual(readDollars("$1,000"), { cents: 100000 });
  assert.match(readDollars("1,001").error, /largest/);
});

test("checkout: a payment form that comes back late (after Go back or close) is thrown away", () => {
  for (const [file, mount] of [["js/checkout.js", "state.checkout = form;"], ["js/give.js", "checkout = form;"]]) {
    const js = read(file);
    assert.match(js, /let payRun = 0;/, file);
    assert.match(js, /function removeCardForm\(\) \{\r?\n {2}payRun \+= 1;/, `${file}: leaving the payment step cancels it`);
    assert.ok((js.match(/if \(run !== payRun\) return/g) ?? []).length >= 3, `${file}: checked after every wait`);
    assert.ok(js.indexOf("if (run !== payRun) return form.destroy?.();") < js.indexOf(mount), `${file}: checked before mounting`);
  }
  const co = read("js/checkout.js");
  assert.match(co, /\$\("checkout"\)\.addEventListener\("close", \(\) => \{[^\n]*\n\s*removeCardForm\(\);/, "Esc and the back gesture cancel it too");
  assert.match(co, /\$\("co-e-gift"\)\.textContent = giftError;/, "the gift error clears when they switch to For me");
  assert.match(co, /lastInitial: "", \.\.\.checked\.errors/);
  assert.match(co, /const charged = values\.chargedCents \?\? values\.amountCents;/, "the receipt line names what was charged");
});

test("My sponsorships: a change that worked isn't reported as failed, and ended gifts show their note", () => {
  const js = read("js/gifts.js");
  const act = js.slice(js.indexOf("async function act("), js.indexOf("async function updateCard("));
  assert.ok(act.indexOf('await call(action') < act.indexOf("} catch") && act.indexOf("} catch") < act.indexOf('data = await call("overview")'),
    "the refresh has its own try, after the change");
  assert.match(act, /Refresh the page to see the latest\./);
  assert.match(js, /const note = !gift\.canChange \? notes\.get\(gift\.id\) : null;/);
  assert.match(js, /turnstileToken = ""; \/\/ that pass was used up/);
  assert.match(js, /You're signed in, but the page didn't load/);
});

test("updates links don't say 'monthly' to yearly sponsors", () => {
  assert.doesNotMatch(read("js/updates.js"), /Your monthly gift/);
});

test("dashboard: unsaved typing is kept, closing asks first, uploads stay with their dog", () => {
  const js = read("js/dashboard.js");
  assert.match(js, /if \(!pageDirty\) fillPageForm\(\);/, "a reload doesn't wipe Your page");
  assert.match(js, /\$\("item-dialog"\)\.addEventListener\("cancel"/, "Esc and the back gesture ask too");
  assert.match(js, /if \(itemDirty && !confirm\(DISCARD_TEXT\)\) return;/);
  assert.match(js, /if \(session !== itemSession\) return;/, "a slow upload can't land on another dog");
  assert.match(js, /window\.addEventListener\("beforeunload"/);
  assert.match(js, /function showSignedOut\(\)/);
  assert.match(js, /Remove \$\{item\.name\} from your page\? This can't be undone\./, "Remove asks first");
  assert.match(js, /!state\.sponsors\.some\(\(s\) => s\.item_id === item\.id\)/, "only ones nobody sponsored");
  assert.match(js, /if \(view === "overview" && state\.nonprofit\) drawIncome\(\);/, "the chart redraws at the right size");
  const html = read("dashboard.html");
  assert.match(html, /<option value="admin" selected>Helper<\/option>/, "invites start as Helper");
  assert.match(html, /Save and copy invite/);
  assert.doesNotMatch(html, /Your new sponsor page/);
  assert.doesNotMatch(html, /<input id="i-photo" name="photo" type="file" accept="image\/\*">/, "no plain file box");
});

test("the chart's readout stays up after a tap and inside the chart", () => {
  const js = read("js/income-chart.js");
  assert.match(js, /if \(event\.pointerType === "mouse"\) hide\(\);/);
  assert.match(js, /if \(share > 0\.5\) \{/);
});
