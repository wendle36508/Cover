// outbox.js - takes emails out of the waiting line (queued_emails) and hands them to Resend.
// Plain code with the database and fetch passed in, so Node can test it, including what happens when
// Resend is slow, full, refusing, or dies halfway (Dec 23, 2026).
//
// The rule: when we know an email didn't go out, it's tried again. When we can't tell (no answer), the
// same batch is asked again under the same key, and Resend ignores the repeat. Never sent twice.

import { nextBudgetDay, REPLY_TO } from "./email.js";

const BATCH_URL = "https://api.resend.com/emails/batch";
const ONE_URL = "https://api.resend.com/emails";
const TIMEOUT_MS = 30000;
const ONE_BY_ONE_PAUSE_MS = 150; // Resend allows 10 requests a second
const KEY_LIFE_MS = 23 * 3600000; // Resend remembers a key for 24 hours; after that a repeat would be a second email
const FULL_BATCHES_PER_RUN = 6;
const NO_ANSWERS_TO_STOP = 2; // two different batches in a row without an answer: Resend is down, stop for now
const TELL_SOMEONE_MS = 3600000; // a batch without an answer for an hour is worth a person's look

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Email apps' one-click unsubscribe goes straight to the sponsor-email function (no page to load). */
export function oneClickUrl(stopUrl, supabaseUrl) {
  const token = new URL(stopUrl).searchParams.get("t") ?? "";
  return `${supabaseUrl}/functions/v1/sponsor-email?a=stop&t=${encodeURIComponent(token)}`;
}

/** One waiting row in the shape Resend wants. The same row always gives the same result (needed for retries). */
export function resendPayload(row, supabaseUrl) {
  const payload = { from: row.from_line, to: [row.to_email], reply_to: REPLY_TO, subject: row.subject, html: row.html, text: row.text_body };
  if (row.stop_url) {
    payload.headers = { "List-Unsubscribe": `<${oneClickUrl(row.stop_url, supabaseUrl)}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" };
  }
  return payload;
}

/**
 * What Resend's answer means:
 *   ok       it took the email(s)
 *   refused  something is wrong with the email itself (usually the address)
 *   full     today's or this month's limit is used up
 *   busy     too many requests this second
 *   blocked  our key or domain has a problem (nothing will go out until a person fixes it)
 *   mixed_up the key was already used for a different email, so we can't tell what went out
 *   unknown  no clear answer; it may or may not have gone out
 */
export function readAnswer(status, body) {
  if (status >= 200 && status < 300) return "ok";
  if (status === 429) return /quota/.test(String(body?.name ?? "")) ? "full" : "busy";
  if (status === 401 || status === 403) return "blocked";
  if (status === 409) return body?.name === "invalid_idempotent_request" ? "mixed_up" : "unknown";
  if (status >= 400 && status < 500) return "refused";
  return "unknown";
}

async function ask(fetchImpl, url, apiKey, key, payload) {
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = await response.json().catch(() => ({}));
    const answer = readAnswer(response.status, body);
    if (answer !== "ok") console.error("Resend said no", response.status, body?.name, body?.message);
    return { answer, body, error: String(body?.message ?? body?.name ?? response.status) };
  } catch (failure) {
    const error = failure instanceof Error ? failure.message : String(failure);
    console.error("Couldn't reach Resend", error);
    return { answer: "unknown", body: {}, error };
  }
}

/** When to come back after an answer that wasn't about the email itself. */
function comeBackAt(answer, now) {
  if (answer === "full") return nextBudgetDay(now);
  return new Date(now.getTime() + (answer === "blocked" ? 60 : 10) * 60000);
}

/**
 * Send one claimed batch. Returns { outcomes, retryAt, trouble }: rows missing from outcomes stay claimed
 * and are asked about again under the same key. trouble says why to stop for now (null = keep going).
 */
export async function sendClaimed({ rows, apiKey, supabaseUrl, fetchImpl = fetch, sendAlone, now = new Date(), pauseMs = ONE_BY_ONE_PAUSE_MS }) {
  const batch = rows[0].batch_key;
  // Asked before and never got a clear answer? Then "busy", "full" or "blocked" now says nothing about whether
  // the first try went out, so the batch keeps its key and stays claimed. Only a brand-new batch may be let go.
  const firstTry = new Date(rows[0].claimed_at).getTime() === new Date(rows[0].batch_started_at).getTime();
  const asIs = (answer, error, some = rows) => (answer !== "mixed_up" && !firstTry ? { outcomes: [], retryAt: null, trouble: answer, error } : {
    outcomes: some.map((row) => ({ id: row.id, outcome: answer === "mixed_up" ? "lost" : "wait", error })),
    retryAt: comeBackAt(answer, now), trouble: answer === "mixed_up" ? null : answer, error,
  });

  if (!rows[0].send_alone) {
    const { answer, body, error } = await ask(fetchImpl, BATCH_URL, apiKey, `batch:${batch}`, rows.map((row) => resendPayload(row, supabaseUrl)));
    if (answer === "unknown") return { outcomes: [], retryAt: null, trouble: "unknown", error };
    if (answer === "ok") {
      const ids = Array.isArray(body?.data) ? body.data : [];
      return { outcomes: rows.map((row, i) => (ids[i]?.id ? { id: row.id, outcome: "sent", provider_id: ids[i].id } : { id: row.id, outcome: "lost" })), retryAt: null, trouble: null };
    }
    if (answer !== "refused") return asIs(answer, error);
    // One bad email makes Resend refuse all of them, so send each by itself. Saved first: if this run
    // stops halfway, the next one also goes one by one, with the same keys.
    await sendAlone(batch);
  }

  const outcomes = [];
  for (const [i, row] of rows.entries()) {
    if (i) await wait(pauseMs);
    const { answer, body, error } = await ask(fetchImpl, ONE_URL, apiKey, `one:${batch}:${row.id}`, resendPayload(row, supabaseUrl));
    if (answer === "ok") outcomes.push(body?.id ? { id: row.id, outcome: "sent", provider_id: body.id } : { id: row.id, outcome: "lost" });
    else if (answer === "refused") outcomes.push({ id: row.id, outcome: "retry", error });
    else if (answer === "mixed_up") outcomes.push({ id: row.id, outcome: "lost", error });
    else if (answer === "unknown") return { outcomes, retryAt: null, trouble: "unknown", error }; // the rest stay claimed
    else {
      const rest = asIs(answer, error, rows.slice(i));
      return { ...rest, outcomes: [...outcomes, ...rest.outcomes] };
    }
  }
  return { outcomes, retryAt: null, trouble: null };
}

const TROUBLE_TEXT = {
  blocked: "Resend is refusing Cover's emails, so none are going out. Check the API key and the covergiving.com domain in Resend. Waiting emails go out by themselves once it's fixed.",
  full: "Cover hit its Resend email limit, so the rest wait for the next day. A paid Resend plan removes the daily limit.",
};

async function must(promise) {
  const { data, error } = await promise;
  if (error) throw error;
  return data;
}

/** Send what's due, batch by batch, until the line is empty, today's room is used, or Resend has trouble. */
export async function deliverQueue({ db, apiKey, supabaseUrl, fetchImpl = fetch, now = () => new Date(), pauseMs = ONE_BY_ONE_PAUSE_MS, maxBatches = FULL_BATCHES_PER_RUN }) {
  const total = { sent: 0, waiting: 0, gaveUp: 0 };
  if (!apiKey) return total; // emails off: they keep waiting
  let noAnswers = 0;
  for (let i = 0; i < maxBatches; i += 1) {
    const rows = await must(db.rpc("claim_queued_emails", { max_rows: 100 })) ?? [];
    if (!rows.length) break;
    const age = now().getTime() - new Date(rows[0].batch_started_at).getTime();
    const tooOld = age > KEY_LIFE_MS;
    const result = tooOld
      ? { outcomes: rows.map((row) => ({ id: row.id, outcome: "lost" })), retryAt: null, trouble: null }
      : await sendClaimed({
        rows, apiKey, supabaseUrl, fetchImpl, now: now(), pauseMs,
        sendAlone: (batch) => must(db.from("queued_emails").update({ send_alone: true }).eq("batch_key", batch)),
      });
    if (result.outcomes.length) {
      const done = await must(db.rpc("finish_queued_emails", { outcomes: result.outcomes, retry_at: result.retryAt?.toISOString() ?? null }));
      const counts = Array.isArray(done) ? done[0] : done;
      total.sent += counts?.sent ?? 0;
      total.waiting += counts?.waiting ?? 0;
      total.gaveUp += counts?.gave_up ?? 0;
    }
    if (TROUBLE_TEXT[result.trouble]) {
      await must(db.rpc("raise_alert", { alert_key: `resend_${result.trouble}:${now().toISOString().slice(0, 10)}`, alert_message: TROUBLE_TEXT[result.trouble] }));
    }
    if (result.trouble === "unknown") {
      if (age > TELL_SOMEONE_MS) {
        await must(db.rpc("raise_alert", {
          alert_key: `no_answer:${rows[0].batch_key}`,
          alert_message: `Resend hasn't given Cover a clear answer about ${rows.length === 1 ? "an email" : `${rows.length} emails`} for over an hour (first one: "${rows[0].subject}"). Cover keeps asking, and the other emails keep going out.`,
        }));
      }
      noAnswers += 1;
      if (noAnswers >= NO_ANSWERS_TO_STOP) break;
    } else if (result.trouble) break;
    else noAnswers = 0;
  }
  return total;
}
