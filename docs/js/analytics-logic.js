// analytics-logic.js - the privacy rules for Cover's site analytics (PostHog), kept apart from the
// page code so Node can test them. Used by analytics.js.
//
//   * Off entirely: no key yet, HQ (Cover's own admin page), and visitors whose browser says
//     "Do Not Track" or "Global Privacy Control".
//   * Never sent: anything typed (every input is masked), secret link codes in page addresses (the
//     My sponsorships link, unsubscribe links, sign-in links), Stripe's card form (its own frame).
//   * Pages that show people's names, emails or gifts ("private" pages) have ALL their text hidden
//     in replays. Public pages hide the checkout pop-up, the thank-you wall and anything marked
//     with the "ph-private" class.

/** Pages where analytics never runs. */
const OFF_PAGES = new Set(["hq"]);
/** Pages that show someone's own details: every word is hidden in replays. */
const PRIVATE_PAGES = new Set(["gifts", "dashboard", "updates", "certificate", "signin", "sign"]);

/** Query parts that are secret or personal and must never leave the browser. */
export const SECRET_PARAMS = ["t", "token", "session_id", "email", "code", "access_token", "refresh_token", "token_hash"];

/** On public pages, replays hide these: pop-ups (checkout, thanks), the thank-you wall, recent sponsor names. */
export const PUBLIC_MASK = "dialog, .ph-private";

/** "gifts" for /gifts.html, /gifts/ or /gifts; "home" for /. */
export function pageName(pathname) {
  const clean = String(pathname ?? "/").replace(/\/index\.html$/, "/").replace(/\.html$/, "").replace(/\/+$/, "");
  const last = clean.split("/").filter(Boolean).pop();
  return last || "home";
}

/** "off", "private" or "public" for this page. */
export function pageKind(pathname) {
  const name = pageName(pathname);
  if (OFF_PAGES.has(name)) return "off";
  return PRIVATE_PAGES.has(name) ? "private" : "public";
}

/**
 * Should analytics load here? Only with a key, off HQ, and when the visitor hasn't asked not to be tracked.
 * nav: { doNotTrack, globalPrivacyControl } from the browser (window.doNotTrack counts too).
 */
export function analyticsAllowed({ key, pathname, nav = {}, windowDnt = null }) {
  if (typeof key !== "string" || !/^phc_[A-Za-z0-9]+$/.test(key)) return false;
  if (pageKind(pathname) === "off") return false;
  const dnt = [nav.doNotTrack, windowDnt].some((value) => value === "1" || value === "yes");
  return !dnt && nav.globalPrivacyControl !== true;
}

/** A page address with secret codes and the #part removed. Anything that isn't a web address comes back as it was. */
export function scrubUrl(value) {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value)) return value;
  let url;
  try {
    url = new URL(value);
  } catch {
    return value;
  }
  for (const name of SECRET_PARAMS) url.searchParams.delete(name);
  url.hash = "";
  return url.href;
}

function scrubObject(object) {
  if (!object || typeof object !== "object") return object;
  for (const [key, value] of Object.entries(object)) {
    if (typeof value === "string") object[key] = scrubUrl(value);
  }
  return object;
}

/** PostHog's before_send step: every web address in the event loses its secret codes. Returns the event. */
export function scrubEvent(event) {
  if (!event || typeof event !== "object") return event;
  scrubObject(event.properties);
  scrubObject(event.$set);
  scrubObject(event.$set_once);
  return event;
}

/**
 * Replays never keep what the page sends or gets back from servers (that would include emails and names
 * on checkout). The first page load keeps its timing, with a cleaned address; everything else is dropped.
 */
export function maskNetworkRequest(request) {
  if (!request || typeof request !== "object") return null;
  if (request.isInitial === true) return { ...request, name: scrubUrl(request.name), requestBody: null, responseBody: null };
  return null;
}

/** Everything PostHog is told for this kind of page. key and host come from config.js. */
export function posthogOptions(kind, host) {
  return {
    api_host: host,
    defaults: "2026-08-30",
    person_profiles: "identified_only", // visitors stay anonymous; only nonprofit owners are identified (by Cover's own ID)
    autocapture: true,
    mask_all_text: true, // clicks are counted, but the words on what was clicked aren't sent
    mask_all_element_attributes: true,
    disable_capture_url_hashes: true,
    capture_performance: false,
    respect_dnt: true,
    before_send: scrubEvent,
    session_recording: {
      maskAllInputs: true,
      maskInputOptions: { password: true, email: true, text: true, tel: true, number: true, search: true, textarea: true, select: true },
      maskTextSelector: kind === "private" ? "*" : PUBLIC_MASK,
      recordBody: false,
      recordHeaders: false,
      streamNetworkBody: false,
      maskCapturedNetworkRequestFn: maskNetworkRequest,
    },
  };
}
