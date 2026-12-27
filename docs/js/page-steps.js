// page-steps.js - Cover's site analytics (PostHog, US cloud). Loads on every public page except HQ,
// and only when config.js has PostHog's project key (empty = off). The privacy rules (what's masked,
// what's never sent) live in page-steps-rules.js. Pages report the funnel with track():
//   nonprofit_viewed -> dog_viewed -> sponsor_clicked -> checkout_started -> paid (sent by Cover's server)
// Named "page-steps", not "analytics", on purpose: ad blockers block files called analytics.js, and the donor
// pages import this one, so a blocked file would stop the whole page (Dec 27, 2026). With PostHog itself blocked, nothing breaks.
// Nothing personal goes in an event: Cover's own ids (nonprofit, dog) and page names only.

import { POSTHOG_HOST, POSTHOG_KEY } from "./config.js?v=20261228b";
import { analyticsAllowed, hasSecretCode, pageKind, posthogOptions } from "./page-steps-rules.js";

let on = false;

/** PostHog's own loader (copied from posthog.com/docs/libraries/js, Nov 25, 2026). */
function loadPostHog() {
  // eslint-disable-next-line
  !function(t,e){var o,n,p,r;e.__SV||(window.posthog=e,e._i=[],e.init=function(i,s,a){function g(t,e){var o=e.split(".");2==o.length&&(t=t[o[0]],e=o[1]),t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}}(p=t.createElement("script")).type="text/javascript",p.crossOrigin="anonymous",p.async=!0,p.src=s.api_host.replace(".i.posthog.com","-assets.i.posthog.com")+"/static/array.js",(r=t.getElementsByTagName("script")[0]).parentNode.insertBefore(p,r);var u=e;for(void 0!==a?u=e[a]=[]:a="posthog",u.people=u.people||[],Object.defineProperty(u,"toString",{configurable:!0,enumerable:!0,writable:!0,value:function(t){var e="posthog";return"posthog"!==a&&(e+="."+a),t||(e+=" (stub)"),e}}),Object.defineProperty(u.people,"toString",{configurable:!0,enumerable:!0,writable:!0,value:function(){return u.toString(1)+".people (stub)"}}),o="init capture register register_once register_for_session unregister unregister_for_session getFeatureFlag getFeatureFlagResult isFeatureEnabled reloadFeatureFlags updateEarlyAccessFeatureEnrollment getEarlyAccessFeatures on onFeatureFlags onSessionId getSurveys getActiveMatchingSurveys renderSurvey canRenderSurvey getNextSurveyStep identify setPersonProperties group resetGroups setPersonPropertiesForFlags resetPersonPropertiesForFlags setGroupPropertiesForFlags resetGroupPropertiesForFlags reset get_distinct_id getGroups get_session_id get_session_replay_url alias set_config startSessionRecording stopSessionRecording sessionRecordingStarted captureException loadToolbar get_property getSessionProperty createPersonProfile opt_in_capturing opt_out_capturing has_opted_in_capturing has_opted_out_capturing clear_opt_in_out_capturing debug".split(" "),n=0;n<o.length;n++)g(u,o[n]);e._i.push([i,s,a])},e.__SV=1)}(document,window.posthog||[]);
}

function start() {
  try {
    const allowed = analyticsAllowed({
      key: POSTHOG_KEY,
      pathname: location.pathname,
      nav: { doNotTrack: navigator.doNotTrack, globalPrivacyControl: navigator.globalPrivacyControl },
      windowDnt: globalThis.doNotTrack ?? null,
    });
    if (!allowed || hasSecretCode(location.href) || hasSecretCode(document.referrer)) return;
    loadPostHog();
    globalThis.posthog.init(POSTHOG_KEY, posthogOptions(pageKind(location.pathname), POSTHOG_HOST));
    on = true;
  } catch (error) {
    console.warn("Analytics didn't start", error); // never breaks the page
  }
}

/** Record one step (no names, emails or anything typed: ids and short labels only). */
export function track(event, properties = {}) {
  if (!on) return;
  try {
    globalThis.posthog.capture(event, properties);
  } catch {
    // analytics never breaks the page
  }
}

/** This visitor's anonymous PostHog id, so Cover's server can send "paid" for the same visit. Null when off. */
export function analyticsId() {
  if (!on) return null;
  try {
    const id = globalThis.posthog.get_distinct_id?.();
    return typeof id === "string" && /^[A-Za-z0-9._:-]{1,200}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** On the owner dashboard: tie events to Cover's own ids for the owner and their nonprofit (never an email). */
export function identifyOwner(userId, nonprofitId) {
  if (!on || !userId) return;
  try {
    globalThis.posthog.identify(userId, { nonprofit_id: nonprofitId ?? null, role: "owner" });
  } catch {
    // analytics never breaks the page
  }
}

start();
