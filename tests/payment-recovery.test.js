// Tests for payment recovery (piece 2): the three card emails, how many fit today's email budget,
// and the nightly check's card rules. Run with: npm test
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  CARD_NOTICE_KINDS, cardNoticeEmail, giveUrl,
} from "../supabase/functions/_shared/email.js";
import { alreadyEnded, CARD_CLOSE_AFTER_DAYS, syncAction } from "../supabase/functions/_shared/sponsorship.js";

const BASE = {
  nonprofitName: "Harbor Paws", kind: "animal", one: "dog", firstName: "Sarah", itemName: "Bella", amountCents: 2500, interval: "month",
  manageUrl: "https://covergiving.com/gifts.html?t=abc", restartUrl: "https://covergiving.com/give.html?org=harbor-paws",
};
const ALL_STAGES = [1, 2, 3].map((stage) => cardNoticeEmail({ ...BASE, stage }));

test("first notice: says what happened, that the card is tried again by itself, and one button to update it", () => {
  const email = cardNoticeEmail({ ...BASE, stage: 1 });
  assert.equal(email.subject, "Your gift to Harbor Paws didn't go through");
  assert.match(email.text, /Your \$25 monthly gift to Harbor Paws didn't go through this time\./);
  assert.match(email.text, /This usually means a card expired or the bank paused the charge\./);
  assert.match(email.text, /Your card will be tried again by itself/);
  assert.match(email.text, /Update my card: https:\/\/covergiving\.com\/gifts\.html\?t=abc/);
  assert.match(email.text, /Thank you for sponsoring Bella\./);
  assert.match(email.html, /href="https:\/\/covergiving\.com\/gifts\.html\?t=abc"[^>]*>Update my card</);
  assert.equal((email.html.match(/<a /g) ?? []).length, 1, "one button, nothing else to click");
  assert.doesNotMatch(email.text, /Stop these updates|unsubscribe/i, "a payment email has nothing to unsubscribe from");
});

test("reminder: still failing, about a week left, and the easy way to stop next to the update button", () => {
  const email = cardNoticeEmail({ ...BASE, stage: 2 });
  assert.equal(email.subject, "Still having trouble with your gift to Harbor Paws");
  assert.match(email.text, /about another week/);
  assert.match(email.text, /If you'd like to keep sponsoring Bella, update your card\. If you'd rather stop the gift, you can do that on the same page\./);
  assert.match(email.text, /Update my card: https:\/\/covergiving\.com\/gifts\.html\?t=abc\nStop this gift: https:\/\/covergiving\.com\/gifts\.html\?t=abc/);
  assert.match(email.html, />Update my card<\/a>&nbsp;&nbsp;&nbsp;<a href="https:\/\/covergiving\.com\/gifts\.html\?t=abc"[^>]*>Stop this gift</);
});

test("goodbye: no more charges, thanks for what they gave, and one link to sponsor again", () => {
  const email = cardNoticeEmail({ ...BASE, stage: 3 });
  assert.equal(email.subject, "Your monthly gift to Harbor Paws has ended");
  assert.match(email.text, /your \$25 monthly gift to Harbor Paws has ended\. You won't be charged again\./);
  assert.match(email.text, /Thank you for everything you gave\. It helped Bella and every dog at Harbor Paws\./);
  assert.match(email.text, /Sponsor again: https:\/\/covergiving\.com\/give\.html\?org=harbor-paws/);
  assert.doesNotMatch(email.text, /gifts\.html/, "the goodbye points to the nonprofit's page, not the old gift");
  assert.equal((email.html.match(/<a /g) ?? []).length, 1);
});

test("card emails work for whole-nonprofit sponsors, programs, yearly gifts and a missing amount", () => {
  const whole = cardNoticeEmail({ ...BASE, stage: 1, itemName: null, kind: "program", nonprofitName: "Pantry", amountCents: 3050 });
  assert.match(whole.text, /Your \$30\.50 monthly gift to Pantry/);
  assert.match(whole.text, /Thank you for supporting Pantry\./);
  assert.match(cardNoticeEmail({ ...BASE, stage: 3, itemName: null, kind: "program", nonprofitName: "Pantry" }).text, /It helped everyone at Pantry\./);
  assert.match(cardNoticeEmail({ ...BASE, stage: 3, one: null }).text, /It helped Bella and every animal at Harbor Paws\./);
  const yearly = cardNoticeEmail({ ...BASE, stage: 3, interval: "year", amountCents: 30000 });
  assert.equal(yearly.subject, "Your yearly gift to Harbor Paws has ended");
  assert.match(yearly.text, /your \$300 yearly gift/);
  assert.match(cardNoticeEmail({ ...BASE, stage: 1, amountCents: null }).text, /Your monthly gift to Harbor Paws didn't go through/, "never \"$0\"");
  assert.match(cardNoticeEmail({ ...BASE, stage: 1, manageUrl: null }).text, /Update my card: https:\/\/covergiving\.com\/gifts\.html$/m,
    "without a link, it points to My sponsorships where they can get one");
  assert.match(cardNoticeEmail({ ...BASE, stage: 1, firstName: "" }).text, /^Hi,$/m);
});

test("card emails follow the donor-email rules: no dots or em dashes, no alarm words, no bank codes", () => {
  for (const email of ALL_STAGES) {
    for (const part of [email.subject, email.text, email.html]) {
      assert.doesNotMatch(part, /·|&middot;|—|&mdash;/, "no dot separators or em dashes");
      assert.doesNotMatch(part, /action required|urgent|final notice|overdue|counting on you|decline|insufficient/i);
    }
    assert.match(email.html, /Sent by Cover for Harbor Paws\./);
    assert.match(email.html, /Questions\? Just reply to this email\./);
    assert.ok(email.subject.length <= 60, `short enough for a phone: ${email.subject}`);
  }
});

test("card emails use the same look as the other donor emails", () => {
  for (const email of ALL_STAGES) {
    assert.match(email.html, /fonts\.googleapis\.com/, "the shared frame loads the brand fonts");
    assert.match(email.html, /background:#4B5A2A;color:#F4EFE6/, "the moss button");
  }
});

test("names and links are escaped in the HTML", () => {
  const email = cardNoticeEmail({ ...BASE, stage: 1, nonprofitName: "Tom & <Jerry>", firstName: "<b>Sam</b>", manageUrl: 'https://x/"y' });
  assert.match(email.html, /Tom &amp; &lt;Jerry&gt;/);
  assert.doesNotMatch(email.html, /<b>Sam<\/b>/);
  assert.match(email.html, /https:\/\/x\/&quot;y/);
});

test("the card emails, in order", () => {
  assert.deepEqual(CARD_NOTICE_KINDS, ["card_failed", "card_reminder", "card_closed"]);
});

test("the link to sponsor again", () => {
  assert.equal(giveUrl("harbor-paws"), "https://covergiving.com/give.html?org=harbor-paws");
  assert.equal(giveUrl("a b"), "https://covergiving.com/give.html?org=a%20b");
});

test("nightly check: a gift Stripe ended for the card gets the goodbye; others just match Stripe", () => {
  const now = new Date("2026-11-20T12:00:00Z");
  assert.deepEqual(syncAction({ status: "past_due" }, { subscriptionStatus: "canceled", cancelReason: "payment_failed" }, now).set,
    { status: "canceled", ended_reason: "card_failed" });
  assert.deepEqual(syncAction({ status: "active" }, { subscriptionStatus: "canceled", cancelReason: "cancellation_requested" }, now).set,
    { status: "canceled" });
  assert.equal(CARD_CLOSE_AFTER_DAYS, 16, "Stripe's default retries run 2 weeks; Cover waits 2 more days");
});

test("closing a gift that's already gone at Stripe isn't an error", () => {
  assert.equal(alreadyEnded({ code: "resource_missing" }), true);
  assert.equal(alreadyEnded({ statusCode: 404 }), true);
  assert.equal(alreadyEnded({ message: "This subscription is already canceled." }), true);
  assert.equal(alreadyEnded({ message: "Your card was declined." }), false);
  assert.equal(alreadyEnded(null), false);
});

test("card emails are saved together with the sponsor's stage, and carry no unsubscribe header", () => {
  const ts = readFileSync(new URL("../supabase/functions/sponsor-email/index.ts", import.meta.url), "utf8");
  const body = ts.slice(ts.indexOf("async function queueCardNotices"), ts.indexOf("type SignupRow"));
  assert.match(body, /was_stage: s\.card_notice, stage,/);
  assert.match(body, /return queueForSponsors\("card", emails\);/);
  assert.match(body, /stop_url: ""/);
});
