// resend-webhook - Resend calls this with news about each email: delivered, delayed, bounced, marked as
// spam, or failed (Dec 23, 2026). Before this, "sent" only meant Resend had accepted the email.
// Each message's signature is checked first. Dead or complaining addresses go on the do-not-email list,
// and Cover's admins hear about it. A repeat of the same message changes nothing.

import { adminDatabase, json, requireSetting } from "../_shared/clients.ts";
import { isFromResend, readDeliveryEvent } from "../_shared/resend-events.js";

Deno.serve(async (request) => {
  if (request.method === "GET") { // uptime monitor: without the secret, every message from Resend is turned away
    const ready = Boolean(Deno.env.get("RESEND_WEBHOOK_SECRET"));
    return json({ ok: ready, service: "resend-webhook" }, ready ? 200 : 503);
  }
  if (request.method !== "POST") return json({ error: "Use POST." }, 405);
  try {
    const body = await request.text();
    const headers = {
      id: request.headers.get("svix-id"), timestamp: request.headers.get("svix-timestamp"), signature: request.headers.get("svix-signature"),
    };
    if (!await isFromResend({ secret: requireSetting("RESEND_WEBHOOK_SECRET"), headers, body })) return json({ error: "Bad signature." }, 400);

    const news = readDeliveryEvent(JSON.parse(body));
    if (!news) return json({ received: true, ignored: true }, 200);
    const db = adminDatabase();
    // The address and the alert first, the log last: each step can safely repeat, and only a logged
    // message counts as done, so if this stops halfway Resend's retry finishes it.
    if (news.stop && news.to) {
      const { error } = await db.from("email_suppressions")
        .upsert({ email: news.to, reason: news.stop, detail: news.detail }, { onConflict: "email", ignoreDuplicates: true });
      if (error) throw error;
    }
    if (news.alert) {
      const { error } = await db.rpc("raise_alert", { alert_key: `delivery:${news.type}:${news.providerId ?? headers.id}`, alert_message: news.alert });
      if (error) throw error;
    }
    const { error } = await db.from("email_events").upsert({
      id: headers.id, type: news.type, provider_id: news.providerId, to_email: news.to, detail: news.detail,
      ...(news.happenedAt ? { happened_at: news.happenedAt } : {}),
    }, { onConflict: "id", ignoreDuplicates: true });
    if (error) throw error;
    return json({ received: true }, 200);
  } catch (failure) {
    console.error("resend-webhook failed", failure);
    return json({ error: "Try again." }, 500); // Resend retries for about a day
  }
});
