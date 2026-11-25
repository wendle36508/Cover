// analytics.js - the server's side of Cover's site analytics (PostHog, US cloud), plain JavaScript so
// Node can test it. The last step of the sponsor funnel, "paid", is sent from here when Stripe confirms
// a payment, so it counts real money, not a browser's guess.
//
// The browser sends its anonymous PostHog id with the checkout (never a name or email); Cover keeps it on
// the sponsor row (analytics_id) and uses it here so "paid" joins the same visit. Nothing personal is sent:
// Cover's own ids, how often, and the amount. Off when POSTHOG_PROJECT_KEY isn't set. Never throws.

export const POSTHOG_CAPTURE_URL = "https://us.i.posthog.com/i/v0/e/";
const ANALYTICS_ID = /^[A-Za-z0-9._:-]{1,200}$/;
const SEND_TIMEOUT_MS = 3000;

/** The browser's anonymous id if it looks right, else null (it's only ever an id, never anything typed). */
export function cleanAnalyticsId(value) {
  return typeof value === "string" && ANALYTICS_ID.test(value) ? value : null;
}

/** PostHog's public project key if it looks right, else null (analytics off). */
export function cleanProjectKey(value) {
  return typeof value === "string" && /^phc_[A-Za-z0-9]+$/.test(value) ? value : null;
}

/**
 * The "paid" event for one sponsor whose checkout just completed. Null without an id or key.
 * sponsor: { id, nonprofit_id, item_id, interval, amount_cents, analytics_id }
 */
export function paidEvent(apiKey, sponsor, now = new Date()) {
  const key = cleanProjectKey(apiKey);
  const distinctId = cleanAnalyticsId(sponsor?.analytics_id);
  if (!key || !distinctId) return null;
  return {
    api_key: key,
    event: "paid",
    distinct_id: distinctId,
    timestamp: now.toISOString(),
    properties: {
      $process_person_profile: false, // donors stay anonymous
      sponsor_id: sponsor.id,
      nonprofit_id: sponsor.nonprofit_id,
      dog_id: sponsor.item_id ?? null,
      interval: sponsor.interval ?? null,
      amount_cents: Number(sponsor.amount_cents) || null,
      source: "server",
    },
  };
}

/** Send events to PostHog. Returns how many it accepted. Never throws: a payment never fails over analytics. */
export async function sendEvents(events, fetchFn = fetch) {
  let sent = 0;
  for (const event of events.filter(Boolean)) {
    try {
      const response = await fetchFn(POSTHOG_CAPTURE_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(event),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (response.ok) sent += 1;
      else console.warn("PostHog refused an event", response.status);
    } catch (error) {
      console.warn("Couldn't reach PostHog", error instanceof Error ? error.message : error);
    }
  }
  return sent;
}
