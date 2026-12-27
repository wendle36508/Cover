// checkout.js - the new checkout pop-up on the new sponsor pages (phase 3, Nov 23, 2026).
// $10, $25, $50 or any amount from $5 a month; any amount for Yearly or One time; for me or (from phase 4) as a gift;
// Cover's 3% fee line and "cover it" box only when the fee is switched on for this nonprofit.
// Then the same robot check and Stripe card form as today's checkout, on the nonprofit's own account.
// The server checks everything again (create-sponsorship).

import { track } from "./page-steps.js";
import {
  buttonText, chosenAmount, dollars, frequency, frequencyNote, FREQUENCIES, GIFTS_READY, latestGiftDay, OTHER_AMOUNT, SUGGESTED_MONTHLY_CENTS, todayIso, typesAmount,
} from "./checkout-logic.js?v=20261228a";
import { STRIPE_PUBLISHABLE_KEY, TURNSTILE_SITE_KEY } from "./config.js";
import { coveredTotalCents, formatCents } from "./fees.js";
import { startSponsorship } from "./live.js?v=20261228a";
import { NO_PHOTO } from "./no-photo.js?v=20261226a";
import { supportDialog } from "./old-dialog.js?v=20261227a";
import { midSentence, validateSponsor } from "./sponsor.js";
import { loadStripe } from "./stripe-script.js?v=20261227a";

const $ = (id) => document.getElementById(id);
const state = { org: null, item: null, interval: "month", picked: null, typed: {}, forGift: false, checkout: null };

// ---------- robot check (same as today's checkout) ----------

const TURNSTILE_SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
let turnstileWidget = null;
let turnstileToken = "";
let turnstileLoading = null;
let turnstileNeedsTap = false; // Cloudflare is showing a box for the donor to tick

function loadTurnstile() {
  if (typeof globalThis.turnstile?.render === "function") return Promise.resolve();
  turnstileLoading ??= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = TURNSTILE_SCRIPT;
    script.async = true;
    script.onload = resolve;
    script.onerror = () => {
      turnstileLoading = null; // so the next try loads it again
      script.remove();
      reject(new Error("The robot check didn't load."));
    };
    document.head.append(script);
  });
  return turnstileLoading;
}

async function startTurnstile() {
  if (!TURNSTILE_SITE_KEY) return;
  try {
    await loadTurnstile();
    turnstileToken = "";
    if (turnstileWidget !== null) return globalThis.turnstile.reset(turnstileWidget);
    turnstileWidget = globalThis.turnstile.render("#co-turnstile", {
      sitekey: TURNSTILE_SITE_KEY,
      appearance: "interaction-only",
      callback: (token) => (turnstileToken = token),
      "expired-callback": () => (turnstileToken = ""),
      "before-interactive-callback": () => (turnstileNeedsTap = true),
      "after-interactive-callback": () => (turnstileNeedsTap = false),
    });
  } catch (error) {
    console.warn(error);
  }
}

/** Wait for the robot check while the form (and the check's box) is still on screen. Returns a problem to show, or "". */
async function robotCheckProblem() {
  if (!TURNSTILE_SITE_KEY || turnstileToken) return "";
  if (turnstileWidget === null) await startTurnstile(); // it didn't load earlier: try again
  for (let waited = 0; !turnstileToken && !turnstileNeedsTap && turnstileWidget !== null && waited < 8000; waited += 250) await new Promise((r) => setTimeout(r, 250));
  if (turnstileToken) return "";
  if (turnstileNeedsTap) return "Tick the box above, then press Continue again.";
  return "The robot check didn't load, so we can't take your gift here yet. Refresh the page, or open it in another browser like Safari or Chrome.";
}

function takeTurnstileToken() {
  const token = turnstileToken;
  turnstileToken = "";
  if (turnstileWidget !== null) globalThis.turnstile?.reset(turnstileWidget);
  return token;
}

// ---------- the form ----------

function step(id) {
  for (const s of ["co-form", "co-pay", "co-done"]) $(s).hidden = s !== id;
}

/** The amount the donor tapped or typed: { cents } or { error }. */
const currentAmount = () => chosenAmount(state.interval, state.picked, $("co-amount").value);

/** Monthly, Yearly and One time each keep their own typed amount, so $25 a month never turns into $25 a year. */
function switchFrequency(key) {
  if (key === state.interval) return;
  state.typed[state.interval] = $("co-amount").value;
  state.interval = key;
  $("co-amount").value = state.typed[key] ?? "";
}

function chargedCents() {
  const cents = currentAmount().cents ?? null;
  if (cents === null) return null;
  return state.org.feeOn && $("co-cover-fee").checked ? coveredTotalCents(cents) : cents;
}

/** Everything that changes as they type or tap: labels, fee line, button, the wall box. */
function redraw() {
  const f = frequency(state.interval);
  for (const button of $("co-freq").children) button.setAttribute("aria-pressed", String(button.dataset.key === state.interval));
  $("co-amount-label").textContent = state.interval === "once" ? "How much" : `How much ${f.per}`;
  $("co-per").textContent = f.per;
  $("co-amount-note").textContent = frequencyNote(state.interval, state.item.name);
  $("co-suggested").hidden = state.interval !== "month";
  for (const button of $("co-suggested").children) button.setAttribute("aria-pressed", String(button.dataset.amount === String(state.picked)));
  $("co-amount-box").hidden = !typesAmount(state.interval, state.picked);
  const { cents } = currentAmount();
  $("co-fee").hidden = !state.org.feeOn;
  if (state.org.feeOn) {
    const extra = cents ? coveredTotalCents(cents) - cents : null;
    $("co-cover-text").textContent = extra ? `Add ${formatCents(extra)} so ${state.org.name} gets your full gift` : `Add 3% so ${state.org.name} gets your full gift`;
  }
  for (const button of $("co-who").children) button.setAttribute("aria-pressed", String((button.dataset.key === "gift") === state.forGift));
  $("co-gift").hidden = !state.forGift;
  // Only ongoing sponsors show on the thank-you wall.
  $("co-wall-row").hidden = state.interval === "once";
  $("co-submit").textContent = buttonText(chargedCents(), state.interval);
  $("co-fine").textContent = `Every gift goes into one fund for ${midSentence(state.org.everyone)}.${state.interval === "once" ? "" : " Cancel anytime."}`;
}

function drawChoices() {
  $("co-freq").replaceChildren(...FREQUENCIES.map((f) => {
    const b = document.createElement("button");
    b.type = "button";
    b.dataset.key = f.key;
    b.textContent = f.label;
    b.addEventListener("click", () => {
      switchFrequency(f.key);
      $("co-amount-error").textContent = "";
      redraw();
    });
    return b;
  }));
  $("co-suggested").replaceChildren(...[...SUGGESTED_MONTHLY_CENTS, OTHER_AMOUNT].map((amount) => {
    const b = document.createElement("button");
    b.type = "button";
    b.dataset.amount = amount;
    b.textContent = amount === OTHER_AMOUNT ? "Other amount" : dollars(amount);
    b.addEventListener("click", () => {
      state.picked = amount;
      $("co-amount-error").textContent = "";
      redraw();
      if (amount === OTHER_AMOUNT) $("co-amount").focus();
    });
    return b;
  }));
  $("co-who-wrap").hidden = !GIFTS_READY;
  for (const button of $("co-who").children) {
    button.onclick = () => {
      state.forGift = button.dataset.key === "gift";
      redraw();
    };
  }
}

/** Open the checkout for one dog, group or program. */
export function openCheckout(org, item) {
  state.org = org;
  state.item = item;
  state.interval = "month"; // Monthly is picked first (Tanner)
  state.picked = null; // no monthly amount is picked for them
  state.typed = {};
  state.forGift = false;
  removeCardForm();
  $("co-form").reset();
  $("co-business-group").hidden = true; // reset() unticks the boxes but doesn't close what they opened
  $("co-initial-group").hidden = true;
  for (const e of document.querySelectorAll("#co-form .field-error")) e.textContent = "";
  $("co-photo").src = item.photo || NO_PHOTO;
  $("co-photo").style.objectPosition = item.focus ?? "";
  $("co-title").textContent = `Sponsor ${item.name}`;
  $("co-sub").textContent = org.name;
  $("co-send-on").min = todayIso();
  $("co-send-on").max = latestGiftDay();
  $("co-send-on").value = todayIso();
  drawChoices();
  redraw();
  step("co-form");
  $("checkout").showModal();
  history.pushState({ coverCheckout: true }, ""); // so the phone's Back button closes the pop-up, not the page
  $("co-title").focus(); // not an amount: a ring around $10 would look like it's already picked
  track("sponsor_clicked", { org: org.slug, nonprofit_id: org.id ?? null, dog_id: item.id, page: "sponsor" });
  startTurnstile();
}

function readForm() {
  const form = $("co-form");
  const values = {
    firstName: form.elements.firstName.value,
    email: form.elements.email.value,
    showName: state.interval !== "once" && form.elements.showName.checked,
    lastInitial: form.elements.lastInitial?.value ?? "",
    isBusiness: form.elements.isBusiness.checked,
    businessName: form.elements.businessName.value,
  };
  return values;
}

/** Bring the first thing that needs fixing into view, with the cursor in it (the pop-up may be scrolled past it). */
function showFirstProblem() {
  const box = [...$("co-form").querySelectorAll(".field-error")].find((e) => e.textContent && e.offsetParent);
  if (!box) return;
  const amountField = typesAmount(state.interval, state.picked) ? $("co-amount") : $("co-suggested").firstElementChild;
  if (box.id === "co-amount-error") amountField.focus({ preventScroll: true });
  const field = { "co-e-firstName": "co-first", "co-e-email": "co-email", "co-e-businessName": "co-business", "co-e-lastInitial": "co-initial",
    "co-e-gift": $("co-gift-name").value.trim() ? "co-gift-email" : "co-gift-name" }[box.id];
  if (field) $(field).focus({ preventScroll: true });
  box.scrollIntoView({ block: "center" });
}

async function submit(event) {
  event.preventDefault();
  if ($("co-submit").disabled) return;
  $("co-check-error").textContent = "";
  const amount = currentAmount();
  $("co-amount-error").textContent = amount.error ?? "";
  const values = readForm();
  const checked = validateSponsor(values);
  for (const [key, message] of Object.entries({ firstName: "", email: "", businessName: "", lastInitial: "", ...checked.errors })) {
    const box = $(`co-e-${key}`);
    if (box) box.textContent = message;
  }
  let gift = null;
  let giftError = "";
  if (state.forGift) {
    gift = { name: $("co-gift-name").value.trim(), email: $("co-gift-email").value.trim(), message: $("co-gift-message").value.trim(), sendOn: $("co-send-on").value };
    giftError = !gift.name || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(gift.email) ? "Add their name and email." : "";
  }
  $("co-e-gift").textContent = giftError; // cleared when they switch back to "For me"
  if (amount.error || !checked.ok || giftError) return showFirstProblem();
  const button = $("co-submit");
  const words = button.textContent;
  button.disabled = true;
  button.textContent = "One moment…";
  const run = payRun;
  const problem = await robotCheckProblem();
  button.disabled = false;
  button.textContent = words;
  if (run !== payRun || !$("checkout").open) return; // they closed it while waiting
  $("co-check-error").textContent = problem;
  if (problem) return showFirstProblem();
  // What the card is charged (with the fee if they chose to cover it), for the receipt line on the thank-you.
  await pay({ ...checked.values, amountCents: amount.cents, chargedCents: chargedCents(), gift });
}

// ---------- paying (Stripe's secure card form, inside the pop-up) ----------

let payRun = 0; // bumped whenever the payment step is left, so a slow request that comes back late is ignored

function removeCardForm() {
  payRun += 1;
  state.checkout?.destroy?.();
  state.checkout = null;
  $("co-pay-mount").replaceChildren();
}

function payError(message) {
  $("co-pay-status").textContent = message;
  $("co-pay-status").classList.add("error");
  $("co-pay-status").hidden = false;
}

// The card form that was opened last, until it's paid: { id, values, interval, item }. If the donor leaves it and
// asks for another, Cover's server first checks whether this one was paid, so nobody pays twice by accident.
let lastForm = null;

async function pay(values) {
  removeCardForm(); // anything left from an earlier try
  const run = payRun;
  step("co-pay");
  $("co-pay-status").textContent = "Loading the secure payment form…";
  $("co-pay-status").classList.remove("error");
  $("co-pay-status").hidden = false;
  if (!STRIPE_PUBLISHABLE_KEY) return payError("Payments aren't switched on yet. Please check back soon.");
  await loadStripe();
  if (run !== payRun) return;
  if (typeof globalThis.Stripe !== "function") return payError("The secure card form didn't load. Refresh the page, or open it in another browser like Safari or Chrome. You haven't been charged.");
  try {
    const { clientSecret, sessionId, stripeAccount, alreadyPaid } = await startSponsorship({
      earlierSession: lastForm?.id,
      slug: state.org.slug,
      itemId: state.item.id,
      firstName: values.firstName,
      email: values.email,
      showName: values.showName,
      lastInitial: values.lastInitial,
      isBusiness: values.isBusiness,
      businessName: values.businessName,
      amountCents: values.amountCents,
      interval: state.interval,
      gift: values.gift,
      coverFee: state.org.feeOn === true && $("co-cover-fee").checked,
      returnTo: "sponsor",
      turnstileToken: takeTurnstileToken(),
    });
    if (alreadyPaid) {
      const paid = lastForm;
      lastForm = null;
      if (run !== payRun || !paid) return;
      Object.assign(state, { interval: paid.interval, item: paid.item });
      removeCardForm();
      showThanks(paid.values);
      $("co-done-fine").textContent = `Your first payment went through, so you weren't charged again. ${$("co-done-fine").textContent}`;
      return;
    }
    lastForm = { id: sessionId, values, interval: state.interval, item: state.item };
    if (run !== payRun) return; // they went back or closed the pop-up while this loaded
    const stripe = globalThis.Stripe(STRIPE_PUBLISHABLE_KEY, { stripeAccount });
    const form = await stripe.createEmbeddedCheckoutPage({
      fetchClientSecret: () => Promise.resolve(clientSecret),
      onComplete: () => {
        lastForm = null;
        removeCardForm();
        showThanks(values);
      },
    });
    if (run !== payRun) return form.destroy?.();
    state.checkout = form;
    $("co-pay-status").hidden = true;
    state.checkout.mount("#co-pay-mount");
    track("checkout_started", { org: state.org.slug, nonprofit_id: state.org.id ?? null, dog_id: state.item.id, interval: state.interval, gift: Boolean(values.gift) });
  } catch (error) {
    if (run !== payRun) return;
    payError(error instanceof Error ? error.message : "Something went wrong. Please try again.");
  }
}

function showThanks(values) {
  step("co-done");
  $("co-thanks-title").textContent = `Thank you, ${values.firstName}!`;
  $("co-thanks-body").textContent = state.org.thanks
    ? String(state.org.thanks)
    : `Your gift helps ${state.item.name} and ${midSentence(state.org.everyone)}.`;
  $("co-thanks-sig").textContent = state.org.name;
  const charged = values.chargedCents ?? values.amountCents;
  $("co-done-fine").textContent = state.interval === "once"
    ? `${state.org.name} will email your receipt for ${dollars(charged)} to ${values.email}.`
    : `${state.org.name} will email your receipt to ${values.email}. You can change or cancel anytime at covergiving.com/gifts.html.`;
}

/** Coming back from a payment method that had to leave the page (like a bank app). */
export function showReturnThanks(org) {
  state.org = org;
  step("co-done");
  $("co-title").textContent = "Thank you!";
  $("co-sub").textContent = org.name;
  $("co-photo").src = org.items[0]?.photo || NO_PHOTO;
  $("co-thanks-title").textContent = "Your gift is on its way.";
  $("co-thanks-body").textContent = `We're confirming it with ${org.name}. Your receipt will arrive by email.`;
  $("co-thanks-sig").textContent = org.name;
  $("co-done-fine").textContent = "";
  $("checkout").showModal();
}

// ---------- the Back button ----------

let steppingBack = false; // the pop-up closed some other way, and we're taking its history step back out

/** The browser went back: was that about the pop-up (closing it), and not about the page behind it? */
export function backWasForCheckout() {
  if (steppingBack) {
    steppingBack = false;
    return true;
  }
  if (!$("checkout").open) return false;
  $("checkout").close();
  return true;
}

// ---------- wiring ----------

export function setUpCheckout() {
  supportDialog($("checkout"));
  $("co-form").addEventListener("submit", submit);
  $("co-amount").addEventListener("input", () => {
    $("co-amount-error").textContent = "";
    redraw();
  });
  $("co-cover-fee").addEventListener("change", redraw);
  $("co-is-business").addEventListener("change", (e) => ($("co-business-group").hidden = !e.target.checked));
  $("co-show-name").addEventListener("change", (e) => ($("co-initial-group").hidden = !e.target.checked));
  $("co-close").addEventListener("click", () => {
    removeCardForm();
    $("checkout").close();
  });
  $("co-back").addEventListener("click", () => {
    removeCardForm();
    step("co-form");
  });
  $("checkout").addEventListener("close", () => { // Esc or the Back button closes it too
    removeCardForm();
    if (!history.state?.coverCheckout) return;
    steppingBack = true;
    history.back();
  });
  $("co-done-close").addEventListener("click", () => $("checkout").close());
}
