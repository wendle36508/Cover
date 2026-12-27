// stripe-script.js - waits for Stripe's card-form script, which must come from Stripe's own site (card security rules).
// The page starts loading it in the background, so a slow or blocked Stripe never holds the page itself back.

const STRIPE_SCRIPT = "https://js.stripe.com/endive/stripe.js"; // the same one sponsor.html and give.html load
const LONGEST_WAIT_MS = 15000;

const ready = () => typeof globalThis.Stripe === "function";

/** Resolves when this script tag has loaded, failed, or taken too long. */
function settled(script) {
  return new Promise((done) => {
    script.addEventListener("load", done);
    script.addEventListener("error", done);
    setTimeout(done, LONGEST_WAIT_MS);
  });
}

/** Resolves to true once Stripe is ready, or false if it didn't load (one more try if the page's copy failed). */
export async function loadStripe() {
  if (ready()) return true;
  const first = document.querySelector(`script[src="${STRIPE_SCRIPT}"]`); // a failed one takes itself off the page
  if (first) await settled(first);
  if (ready()) return true;
  if (first?.isConnected) return false; // still stuck: the page asks the donor to refresh
  const again = document.createElement("script");
  again.src = STRIPE_SCRIPT;
  const loaded = settled(again);
  document.head.append(again);
  await loaded;
  if (!ready()) again.remove();
  return ready();
}
