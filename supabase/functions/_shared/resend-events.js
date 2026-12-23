// resend-events.js - checks and reads the messages Resend sends about Cover's emails (Dec 23, 2026).
// Resend signs them the Svix way: HMAC-SHA256 over "id.timestamp.body" with the webhook's own secret.
// Plain code, so Node can test it.

const MAX_AGE_SECONDS = 5 * 60; // an old message with a good signature could be a replay

function fromBase64(text) {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

/** Is this message really from Resend? headers: { id, timestamp, signature }; body: the raw text. */
export async function isFromResend({ secret, headers, body, nowMs = Date.now() }) {
  const { id, timestamp, signature } = headers;
  if (!secret || !id || !signature || !/^\d{1,12}$/.test(timestamp ?? "")) return false;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > MAX_AGE_SECONDS) return false;
  const key = await crypto.subtle.importKey("raw", fromBase64(secret.replace(/^whsec_/, "")), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const signed = new TextEncoder().encode(`${id}.${timestamp}.${body}`);
  for (const part of signature.split(" ")) { // more than one while a secret is being changed
    const [version, value] = part.split(",");
    if (version !== "v1" || !value) continue;
    try {
      if (await crypto.subtle.verify("HMAC", key, fromBase64(value), signed)) return true;
    } catch {
      // not valid base64: not a match
    }
  }
  return false;
}

/**
 * What Cover does with one message:
 *   { type, providerId, to, detail, happenedAt, stop, alert }
 * stop: why this address should never be emailed again (null = keep emailing it).
 * alert: what to tell a person (null = nothing). Null for messages Cover doesn't use.
 */
export function readDeliveryEvent(event) {
  const type = event?.type;
  const data = event?.data ?? {};
  if (typeof type !== "string" || !type.startsWith("email.")) return null;
  const to = String((Array.isArray(data.to) ? data.to[0] : data.to) ?? "").trim().toLowerCase();
  const subject = String(data.subject ?? "an email").slice(0, 150);
  const base = { type, providerId: data.email_id ?? null, to: to || null, detail: null, happenedAt: event.created_at ?? null, stop: null, alert: null };
  switch (type) {
    case "email.delivered":
    case "email.delivery_delayed":
      return base;
    case "email.bounced": {
      const why = String(data.bounce?.message ?? "no reason given").slice(0, 250);
      // Only a permanent bounce means the address is dead. A full mailbox today may be fine tomorrow.
      const dead = data.bounce?.type === "Permanent";
      return { ...base, detail: `${data.bounce?.type ?? "Unknown"}: ${why}`, stop: dead ? "bounced" : null,
        alert: `An email bounced: "${subject}" to ${to}. ${dead ? "That address doesn't work, so Cover stops emailing it. Ask them for the right one." : `It may work next time (${why}).`}` };
    }
    case "email.complained":
      return { ...base, stop: "complained", alert: `${to} marked "${subject}" as spam, so Cover stops emailing them. Their gift keeps going.` };
    case "email.suppressed":
      return { ...base, detail: String(data.suppressed?.message ?? "").slice(0, 300) || null, stop: "suppressed",
        alert: `Resend won't send to ${to} because it bounced or complained before ("${subject}"). Ask them for another address.` };
    case "email.failed":
      return { ...base, detail: String(data.failed?.reason ?? "").slice(0, 300) || null,
        alert: `Resend took "${subject}" for ${to} but couldn't send it (${data.failed?.reason ?? "no reason given"}).` };
    default:
      return null; // sent, opened, clicked: not needed
  }
}
