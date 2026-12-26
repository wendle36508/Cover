// sponsor-email - Cover's sponsor emails (approved plan, Nov 14).
//
// For a nonprofit's signed-in team:
//   { action: "finish", itemId, note }
//     "Mark adopted / Mark finished": marks it finished, sets its sponsors back to following the
//     whole nonprofit, and emails the ones with updates on, asking if they'd like to pick a new
//     buddy. (Tanner's call: never move sponsors to a new buddy automatically.)
//
// For sponsors, from the links in their emails (no account needed; the link's signed token says
// which sponsorship it is and what it may do):
//   { action: "lookup", token }      what the updates page shows
//   { action: "stop" | "resume", token }   turn this sponsorship's emails off or back on
//   { action: "move", token, itemId }      follow a new buddy at the same nonprofit
//   { action: "wall_off" | "wall_on", token }   take their name off the thank-you wall, or put it back
// Email apps' one-click unsubscribe also POSTs here with ?a=stop&t=TOKEN.
//
// Owner updates (a photo and up to three short answers about a dog or program; docs/update.html):
//   { action: "preview", itemId, text, photoUrl, feeling, needs }   (signed-in team) the real email one
//     of its sponsors would get, with nothing saved or sent
//   { action: "post", ...the same, key }   (signed-in team) sends now, or schedules it for the next free
//     morning (max one update email per dog per day, Eastern time). key: the same key never posts twice
//   { action: "send_due" }   (the database's 15-minute job, with the x-cron-secret header)
//     sends every scheduled update whose time has come, plus welcome emails (with the photo
//     certificate) and gift emails whose day has come, and the card emails that are due
//     (didn't go through, the 7-day reminder, the goodbye when a gift ends for the card)
//   { action: "reminders" }  (a daily job, same header) emails owners: a week before each update
//     month they picked in their settings; 5 days before each month ends (when they didn't pick months)
//     for the dogs with sponsors and no update yet that month; and when a new sponsor has had no first
//     photo after 5 days (the welcome pack promises one in the first week)
//
// The photo certificate page: { action: "certificate", token } (a "cert" link) returns what it shows.
//
// Gifts: until the gift email reaches the person it's for, nobody gets that sponsorship's updates.
// From then on, updates and adoption notes go to them, not the giver (the giver still manages billing).
//
// Money never moves: every gift goes to the nonprofit's general fund. Only the follow changes.

import { createClient } from "npm:@supabase/supabase-js@2";

import { adminDatabase, json, requireSetting } from "../_shared/clients.ts";
import { certificateView, cleanUpdateMonths, recipientFor, remindersDue } from "../_shared/after-signup.js";
import {
  adoptionEmail, CARD_NOTICE_KINDS, cardNoticeEmail, certificateUrl, coverAlertEmail, firstUpdateNudgeEmail, fromLine, giftEmail, giftSetEmail,
  giveUrl, linkUrl, makeManageToken, makeToken, manageUrl, monthlyReminderEmail, readToken, reminderEmail, SITE_URL, updateEmail, welcomeEmail,
} from "../_shared/email.js";
import { deliverQueue } from "../_shared/outbox.js";
import { chosenGiftCents, FIRST_UPDATE_WINDOW_DAYS, monthlyReminderDue, needsFirstUpdate, pageBasics } from "../_shared/pack.js";
import { corsHeaders, parseList } from "../_shared/sponsorship.js";

class Problem extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAYING = ["pending", "active", "past_due"];
const DAY_MS = 86400000;

/** Where a photo should be centered ("50% 38%"), from the owner's saved focus point. */
function focusOf(item: { photo_focus_x?: number | null; photo_focus_y?: number | null } | null | undefined): string {
  return `${item?.photo_focus_x ?? 50}% ${item?.photo_focus_y ?? 38}%`;
}

/** What the welcome letter quotes about a dog: the first paragraph of its story, or its short description. */
function aboutOf(item: { story?: string | null; note?: string | null } | null | undefined): string {
  const story = String(item?.story ?? "").split(/\n\s*\n/).map((part) => part.replace(/\s+/g, " ").trim()).find(Boolean);
  return story || String(item?.note ?? "").trim();
}

function readId(value: unknown, what: string): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new Problem(`Missing or invalid ${what}.`);
  return value;
}

/** One email ready for the waiting line (queued_emails). */
type NewEmail = {
  nonprofit_id: string | null; sponsor_id: string | null; item_id: string | null; kind: string; to_email: string; from_line: string;
  subject: string; html: string; text_body: string; stop_url: string; was_stage?: number; stage?: number;
};
type Written = { subject: string; html: string; text: string };

const emailsAreOn = () => Boolean(Deno.env.get("RESEND_API_KEY"));

/** Send what's waiting, within today's limit. Everything Cover sends to sponsors and owners goes through here. */
function deliver() {
  return deliverQueue({ db: adminDatabase(), apiKey: Deno.env.get("RESEND_API_KEY") ?? "", supabaseUrl: requireSetting("SUPABASE_URL") });
}

/** Tell Cover's admins about a problem (once per key). Never breaks the work it's reporting on. */
async function alertCover(key: string, message: string) {
  const { error } = await adminDatabase().rpc("raise_alert", { alert_key: key, alert_message: message });
  if (error) console.error("Couldn't raise an alert", key, error.message);
}

/**
 * Write each email by itself, so one that can't be written never holds up everyone else's.
 * The ones that fail are reported and left out (after: what the alert says happens to them).
 */
async function writeEach<T extends { id: string }>(rows: T[], what: string, write: (row: T) => Promise<NewEmail>, after = "It keeps trying."): Promise<NewEmail[]> {
  const written = await Promise.all(rows.map(async (row) => {
    try {
      return await write(row);
    } catch (failure) {
      console.error(`Couldn't write a ${what} email`, row.id, failure);
      await alertCover(`write:${what}:${row.id}`, `Cover couldn't write a ${what} email for sponsorship ${row.id}: ${failure instanceof Error ? failure.message : failure}. ${after}`);
      return null;
    }
  }));
  return written.filter((email): email is NewEmail => email !== null);
}

/** A database client acting as the signed-in person, so the database itself checks they run this nonprofit. */
function asSignedInUser(request: Request) {
  const jwt = (request.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!jwt) throw new Problem("Sign in again.", 401);
  return createClient(requireSetting("SUPABASE_URL"), requireSetting("SUPABASE_ANON_KEY"), {
    global: { headers: { Authorization: `Bearer ${jwt}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/** Turn the database's friendly refusals (not allowed, bad input, gone) into a message for the owner. */
function friendly(error: { code?: string; message: string }): never {
  if (!["P0002", "42501", "22023"].includes(error.code ?? "")) throw error;
  throw new Problem(error.message, error.code === "42501" ? 403 : 400);
}

/** The "Manage my gift" link for a sponsor's email address (null if the address can't make one). */
async function manageLinkFor(secret: string, email: string): Promise<string | null> {
  try {
    return manageUrl(await makeManageToken(secret, email));
  } catch {
    return null; // the email still goes out, with the old "reply to change or cancel" line
  }
}

// ---------- "Mark adopted / Mark finished" (the nonprofit's team) ----------

/**
 * An update about this one that's waiting for tomorrow would reach nobody once they're adopted, because no
 * one follows them anymore. So it's written now, ahead of the "went home" note. The signed-in person only
 * sees their own nonprofit's updates, so nobody else can set one off.
 */
async function sendScheduledUpdates(request: Request, itemId: string) {
  const { data, error } = await asSignedInUser(request).from("item_updates").select("id").eq("item_id", itemId).eq("status", "queued").order("created_at");
  if (error) throw error;
  for (const update of data ?? []) await queueUpdate(update.id);
}

async function finish(request: Request, body: Record<string, unknown>) {
  const itemId = readId(body.itemId, "item");
  const note = typeof body.note === "string" ? body.note.trim().slice(0, 300) : "";
  if (emailsAreOn()) await sendScheduledUpdates(request, itemId);
  const { data: moved, error: moveError } = await asSignedInUser(request).rpc("finish_item", {
    target_item: itemId, next_item: null, finish_note: note || null,
  });
  if (moveError) friendly(moveError);

  // The adoption is saved, and so is who's owed a note. If writing them fails here, the 15-minute job does it.
  const everyone = (moved ?? []).length;
  const emailsOn = emailsAreOn();
  let written: { queued: number; muted: number } | null = null;
  try {
    written = await queueAdoptionNotes(itemId);
  } catch (failure) {
    console.error("Couldn't write the adoption notes yet", itemId, failure);
  }
  if (!emailsOn) return { moved: everyone, emailed: 0, muted: everyone, failed: 0, emailsOn };
  if (!written) return { moved: everyone, emailed: 0, queued: everyone, muted: 0, failed: 0, emailsOn };
  if (!written.queued) return { moved: everyone, emailed: 0, muted: written.muted, failed: 0, emailsOn };
  await deliverNow("adoption notes");
  const waiting = await stillWaiting(adminDatabase().from("queued_emails").select("id", { count: "exact", head: true }).eq("item_id", itemId).eq("kind", "adopted"));
  // Notes that didn't go out yet are in the line, so they don't count as failed here.
  return { moved: everyone, emailed: Math.max(0, written.queued - waiting), queued: waiting, waitDays: await waitDays(waiting), muted: written.muted, failed: 0, emailsOn };
}

type NoteSponsor = {
  id: string; first_name: string; email: string; updates_off: boolean; show_name: boolean;
  gift_name: string | null; gift_email: string | null; gift_sent_at: string | null; status: string;
};
const IDS_PER_REQUEST = 100; // more than this and the web address of the request gets too long

/** Write the note about a finished dog or program to everyone who's still owed one. */
async function queueAdoptionNotes(itemId: string): Promise<{ queued: number; muted: number }> {
  const db = adminDatabase();
  const [{ data: owed, error: owedError }, { data: item, error: itemError }] = await Promise.all([
    db.from("notes_owed").select("sponsor_id").eq("item_id", itemId).order("sponsor_id").limit(1000),
    db.from("follow_items").select("id, name, nonprofit_id, finished_note").eq("id", itemId).single(),
  ]);
  if (owedError ?? itemError) throw owedError ?? itemError;
  if (!owed?.length) return { queued: 0, muted: 0 };
  const [{ data: nonprofit, error: npError }, { data: active, error: activeError }] = await Promise.all([
    db.from("nonprofits").select("id, name, kind").eq("id", item!.nonprofit_id).single(),
    db.from("follow_items").select("id").eq("nonprofit_id", item!.nonprofit_id).eq("status", "active").limit(1),
  ]);
  if (npError ?? activeError) throw npError ?? activeError;
  const canPick = (active?.length ?? 0) > 0;
  const sponsors: NoteSponsor[] = [];
  for (let start = 0; start < owed.length; start += IDS_PER_REQUEST) {
    const { data, error } = await db.from("sponsors").select("id, first_name, email, updates_off, show_name, gift_name, gift_email, gift_sent_at, status")
      .in("id", owed.slice(start, start + IDS_PER_REQUEST).map((o) => o.sponsor_id));
    if (error) throw error;
    sponsors.push(...(data ?? []) as NoteSponsor[]);
  }
  // Each note goes to whoever gets this sponsorship's emails: the sponsor, or the person it was given to.
  const readers = emailsAreOn() ? sponsors.filter((s) => !s.updates_off && recipientFor(s)) : [];
  const secret = requireSetting("EMAIL_LINK_SECRET");
  const emails = await writeEach(readers, "adoption", async (s) => {
    const to = recipientFor(s)!;
    const stopToken = await makeToken(secret, s.id, "stop");
    const stopUrl = linkUrl("stop", stopToken);
    const once = s.status === "gave_once";
    return newEmail({ nonprofit_id: nonprofit!.id, sponsor_id: s.id, item_id: itemId, kind: "adopted", to_email: to.to, from_line: fromLine(nonprofit!.name), stop_url: stopUrl }, adoptionEmail({
      nonprofitName: nonprofit!.name, kind: nonprofit!.kind, firstName: to.firstName, finishedName: item!.name,
      ownerNote: item!.finished_note ?? "", once,
      pickUrl: canPick && !once ? linkUrl("pick", await makeToken(secret, s.id, "pick")) : null, stopUrl,
      wallUrl: !to.giftFrom && s.show_name ? linkUrl("wall", stopToken) : null,
      manageUrl: to.giftFrom || once ? null : await manageLinkFor(secret, s.email), giftFrom: to.giftFrom,
    }));
  });
  const reading = new Set(readers.map((s) => s.id));
  const skipped = sponsors.filter((s) => !reading.has(s.id)).map((s) => s.id);
  const { data: queued, error: queueError } = await db.rpc("queue_adoption_notes", { target_item: itemId, emails, skipped });
  if (queueError) throw queueError;
  return { queued: queued ?? 0, muted: skipped.length };
}

/** Send now if we can. The emails are already saved, so a problem here only means the 15-minute job sends them. */
async function deliverNow(what: string) {
  try {
    await deliver();
  } catch (failure) {
    console.error(`Couldn't send ${what} right away; the next run will`, failure);
  }
}

async function stillWaiting(query: PromiseLike<{ count: number | null; error: unknown }>): Promise<number> {
  const { count, error } = await query;
  if (error) throw error;
  return count ?? 0;
}

/** About how many days until everything in the line has gone out: Resend's free plan has a daily limit, and 30 of it is kept for sign-in links. */
async function waitDays(waiting: number): Promise<number> {
  if (!waiting) return 0;
  const db = adminDatabase();
  const [line, { data: settings, error }] = await Promise.all([
    stillWaiting(db.from("queued_emails").select("id", { count: "exact", head: true })),
    db.from("cover_settings").select("resend_daily_limit").single(),
  ]);
  if (error) throw error;
  return settings.resend_daily_limit ? Math.ceil(line / Math.max(1, settings.resend_daily_limit - 30)) : 1;
}

function newEmail(row: Omit<NewEmail, "subject" | "html" | "text_body">, email: Written): NewEmail {
  return { ...row, subject: email.subject, html: email.html, text_body: email.text };
}

// ---------- Owner updates ----------

/** What the owner typed, ready for the database to check. */
function readUpdate(body: Record<string, unknown>) {
  const text = (value: unknown) => typeof value === "string" && value.trim() ? value : null;
  return {
    target_item: readId(body.itemId, "item"), update_text: text(body.text) ?? "", update_photo: text(body.photoUrl),
    update_feeling: text(body.feeling), update_needs: text(body.needs),
  };
}

/** How many of this update's emails went out, and how many are still in the line. */
async function updateCounts(updateId: string) {
  const db = adminDatabase();
  const [waiting, emailed] = await Promise.all([
    stillWaiting(db.from("queued_emails").select("id", { count: "exact", head: true }).eq("update_id", updateId)),
    stillWaiting(db.from("sponsor_emails").select("id", { count: "exact", head: true }).eq("update_id", updateId).eq("status", "sent")),
  ]);
  return { waiting, emailed };
}

async function post(request: Request, body: Record<string, unknown>) {
  const answers = readUpdate(body);
  const key = body.key === undefined ? null : readId(body.key, "update");
  const { data, error } = await asSignedInUser(request).rpc("post_update", { ...answers, update_key: key });
  if (error) friendly(error);
  const saved = (data ?? [])[0] as { update_id: string; send_after: string; send_now: boolean };
  if (!saved.send_now) return { sent: false, scheduledFor: saved.send_after, emailed: 0 };
  const emailsOn = emailsAreOn();
  if (!emailsOn) return { sent: true, scheduledFor: null, emailed: 0, waiting: 0, sponsors: 0, emailsOn };
  let sponsors: number | null;
  await queueNewcomers(); // someone who just signed up gets their welcome before their first update
  try {
    sponsors = await queueUpdate(saved.update_id); // null: this one was already handed over ("Send" tapped twice)
  } catch (failure) {
    // It's saved, and the 15-minute job tries again, so the owner doesn't need to post it twice.
    console.error("Couldn't prepare an update", saved.update_id, failure);
    return { sent: true, scheduledFor: null, emailed: 0, waiting: null, sponsors: null, emailsOn };
  }
  await deliverNow("an update");
  const { waiting, emailed } = await updateCounts(saved.update_id);
  return { sent: true, scheduledFor: null, emailed, waiting, waitDays: await waitDays(waiting), sponsors: sponsors ?? emailed + waiting, emailsOn };
}

type UpdateReader = {
  id: string; first_name: string; email: string; show_name: boolean; gift_name: string | null; gift_email: string | null; gift_sent_at: string | null;
  created_at: string; item_since: string; interval: string | null; amount_cents: number | null; monthly_cents: number | null;
  covers_fee: boolean | null; fee_percent: number | null; had_update: boolean; status: string;
};
type UpdateAnswers = { nonprofit_id: string; item_id: string; body: string; photo_url: string | null; feeling: string | null; needs: string | null };

/** Everyone an update about this one reaches (the database decides who), newest sponsor first. */
async function updateReaders(itemId: string): Promise<UpdateReader[]> {
  const { data, error } = await adminDatabase().rpc("update_readers", { target_item: itemId });
  if (error) throw error;
  return (data ?? []) as UpdateReader[];
}

/** When this reader's time with this dog or program began. For a gift, not before the day it arrived. */
function followingSince(s: UpdateReader): string {
  const arrived = s.gift_email ? s.gift_sent_at : null;
  return arrived && new Date(arrived) > new Date(s.item_since) ? arrived : s.item_since;
}

/** Returns a function that writes this update for one reader. Used for the real emails and for the owner's preview. */
async function updateWriter(update: UpdateAnswers) {
  const db = adminDatabase();
  const [{ data: item, error: itemError }, { data: nonprofit, error: npError }] = await Promise.all([
    db.from("follow_items").select("name, is_group, photo_url, photo_focus_x, photo_focus_y").eq("id", update.item_id).single(),
    db.from("nonprofits").select("name, kind, page").eq("id", update.nonprofit_id).single(),
  ]);
  if (itemError ?? npError) throw itemError ?? npError;
  const basics = pageBasics(nonprofit!.page, nonprofit!.kind);
  const write = (s: UpdateReader, links: { stopUrl: string; wallUrl: string | null; manageUrl: string | null }): Written => {
    const to = recipientFor(s)!;
    return updateEmail({
      nonprofitName: nonprofit!.name, kind: nonprofit!.kind, firstName: to.firstName, itemName: item!.name, isGroup: item!.is_group,
      body: update.body, feeling: update.feeling, needs: update.needs, photoUrl: update.photo_url,
      // The saved focus point belongs to the profile photo; a new photo is centered the usual way.
      photoFocus: update.photo_url === item!.photo_url ? focusOf(item) : undefined,
      ...links, giftFrom: to.giftFrom, startedAt: followingSince(s), givenAt: s.created_at, firstUpdate: !s.had_update,
      amountCents: chosenGiftCents(s), interval: s.interval, helps: basics.helps, one: basics.one, pastDue: s.status === "past_due",
    });
  };
  return { write, nonprofitName: nonprofit!.name as string };
}

/** The real email one of this dog's sponsors would get, for the owner to look at. Nothing is saved or sent. */
async function preview(request: Request, body: Record<string, unknown>) {
  const answers = readUpdate(body);
  const { data, error } = await asSignedInUser(request).rpc("check_update", answers);
  if (error) friendly(error);
  const checked = (data ?? [])[0] as UpdateAnswers & { send_after: string; send_now: boolean };
  const readers = (await updateReaders(answers.target_item)).filter((s) => recipientFor(s));
  const schedule = { sponsors: readers.length, scheduledFor: checked.send_now ? null : checked.send_after };
  const reader = readers.find((s) => !s.gift_email) ?? readers[0];
  if (!reader) return { ...schedule, firstName: null, html: null };
  const { write } = await updateWriter({ ...checked, item_id: answers.target_item });
  // The links in this copy go nowhere: the real ones would let whoever opens them change the sponsor's gift.
  const gift = Boolean(reader.gift_email);
  const email = write(reader, { stopUrl: "#", wallUrl: !gift && reader.show_name ? "#" : null, manageUrl: gift ? null : "#" });
  return { ...schedule, firstName: recipientFor(reader)!.firstName, html: email.html };
}

/**
 * Write one update to each of its sponsors and put those emails in the waiting line. Marking the update
 * as handed over and saving everyone's email happen in one step in the database, so it can't half-happen
 * or happen twice. Returns how many were queued (null = another run already did it).
 */
async function queueUpdate(updateId: string): Promise<number | null> {
  const db = adminDatabase();
  const { data: update, error } = await db.from("item_updates")
    .select("id, nonprofit_id, item_id, body, photo_url, feeling, needs").eq("id", updateId).eq("status", "queued").maybeSingle();
  if (error) throw error;
  if (!update) return null;
  const [readers, { write, nonprofitName }] = await Promise.all([updateReaders(update.item_id), updateWriter(update)]);
  const secret = requireSetting("EMAIL_LINK_SECRET");
  const emails = await writeEach(readers.filter((s) => recipientFor(s)), "update", async (s) => {
    const to = recipientFor(s)!;
    const stopToken = await makeToken(secret, s.id, "stop");
    const stopUrl = linkUrl("stop", stopToken);
    return newEmail({ nonprofit_id: update.nonprofit_id, sponsor_id: s.id, item_id: update.item_id, kind: "update", to_email: to.to, from_line: fromLine(nonprofitName), stop_url: stopUrl },
      write(s, {
        stopUrl, wallUrl: !to.giftFrom && s.show_name ? linkUrl("wall", stopToken) : null,
        manageUrl: to.giftFrom || s.interval === "once" ? null : await manageLinkFor(secret, s.email),
      }));
  }, "Everyone else got theirs.");
  // Not one could be written: leave the update waiting, so the next run tries again.
  if (!emails.length && readers.some((s) => recipientFor(s))) throw new Error("None of this update's emails could be written.");
  const { data: queued, error: queueError } = await db.rpc("queue_update_emails", { target_update: updateId, emails });
  if (queueError) throw queueError;
  return queued;
}

/** Only the database's scheduled jobs may call send_due and reminders. */
function requireCron(request: Request) {
  const expected = Deno.env.get("CRON_SECRET") ?? "";
  const given = request.headers.get("x-cron-secret") ?? "";
  if (expected.length < 32 || given !== expected) throw new Problem("Not allowed.", 403);
}

/** One part of the job. A problem in it is reported, and the other parts still run. */
async function part<T>(name: string, work: () => Promise<T>): Promise<T | null> {
  try {
    return await work();
  } catch (failure) {
    console.error("Email job problem:", name, failure);
    const why = failure instanceof Error ? failure.message : String((failure as { message?: string })?.message ?? failure);
    await alertCover(`job:${name}:${new Date().toISOString().slice(0, 10)}`, `Cover's email job had a problem with ${name}: ${why}. It tries again every 15 minutes.`);
    return null;
  }
}

/** Welcome emails and gift emails that are due. Always before updates, so nobody's first email is an update. */
async function queueNewcomers() {
  const welcomes = await part("welcome emails", () => queueAfterSignup("welcome"));
  const gifts = await part("gift emails", () => queueAfterSignup("gift"));
  return { welcomes, gifts };
}

/** The database's 15-minute job: put everything that's due in the waiting line, then send what fits today. */
async function sendDue(request: Request) {
  requireCron(request);
  if (!emailsAreOn()) return { emailsOn: false }; // leave everything due rather than marking it handled
  const db = adminDatabase();
  const { welcomes, gifts } = await queueNewcomers();
  const updates = await part("owner updates", async () => {
    const { data: due, error } = await db.from("item_updates")
      .select("id").eq("status", "queued").lte("send_after", new Date().toISOString()).order("send_after").limit(50);
    if (error) throw error;
    let queued = 0;
    for (const row of due ?? []) {
      if (await part(`update ${row.id}`, () => queueUpdate(row.id)) !== null) queued += 1;
    }
    return queued;
  });
  await part("adoption notes", async () => {
    const { data: owed, error } = await db.from("notes_owed").select("item_id").order("created_at").limit(1000);
    if (error) throw error;
    for (const itemId of new Set((owed ?? []).map((o) => o.item_id as string))) await part(`adoption notes ${itemId}`, () => queueAdoptionNotes(itemId));
  });
  const cardNotices = await part("card emails", queueCardNotices);
  await part("alerts", queueAlertEmail);
  const delivered = await part("sending", deliver);
  if (delivered) { // the health check goes red when these stop
    const { error } = await db.rpc("note_send_run", {});
    if (error) console.error("Couldn't note that the email job ran", error.message);
  }
  return { updates, cardNotices, welcomes, gifts, delivered };
}

/** Everything new that a person at Cover should look at, in one email to Cover's admins. */
async function queueAlertEmail(): Promise<number> {
  const db = adminDatabase();
  const { error: overdueError } = await db.rpc("raise_overdue_alerts");
  if (overdueError) throw overdueError;
  const { data: alerts, error } = await db.from("cover_alerts").select("id, message").is("emailed_at", null).order("created_at").limit(20);
  if (error) throw error;
  if (!alerts?.length) return 0;
  const { data: admins, error: adminError } = await db.from("cover_admins").select("user_id");
  if (adminError) throw adminError;
  const emails = await emailsOf((admins ?? []).map((a) => a.user_id));
  if (!emails.length) throw new Error("No Cover admin has an email address.");
  const email = coverAlertEmail({ messages: alerts.map((a) => a.message), hqUrl: `${SITE_URL}/hq.html` });
  const queued = await queueOwnerEmails(emails, email, { nonprofitId: null, kind: "cover_alert", alerts: alerts.map((a) => a.id) });
  return queued ? alerts.length : 0;
}

/** Put one email to owners (or Cover's admins) in the line, and mark what it's about as handled, in one step. */
async function queueOwnerEmails(emails: string[], email: Written, about: { nonprofitId: string | null; kind: "reminder" | "cover_alert"; dueOn?: string; nudged?: string[]; alerts?: number[] }): Promise<boolean> {
  const { data, error } = await adminDatabase().rpc("queue_owner_emails", {
    emails: emails.map((to) => newEmail({ nonprofit_id: about.nonprofitId, sponsor_id: null, item_id: null, kind: about.kind, to_email: to, from_line: fromLine("Cover"), stop_url: "" }, email)),
    reminder_due: about.dueOn ?? null, nudged: about.nudged ?? null, alerts: about.alerts ?? null,
  });
  if (error) throw error;
  return data === true;
}

// ---------- Card emails (payment recovery) ----------

type CardSponsor = {
  id: string; nonprofit_id: string; item_id: string | null; first_name: string; email: string; status: string; interval: string | null;
  amount_cents: number | null; monthly_cents: number | null; covers_fee: boolean | null; fee_percent: number | null;
  card_notice: number;
};

/**
 * Card emails: "didn't go through", the 7-day reminder, and the goodbye. The database says which are due
 * (card_notices_due), and queue_sponsor_emails moves each sponsor to its stage in the same step that saves
 * the email, so two runs never write the same one. They go out even if the sponsor turned updates off.
 */
async function queueCardNotices(): Promise<number> {
  const db = adminDatabase();
  const { data: due, error } = await db.rpc("card_notices_due", { max_rows: 60 });
  if (error) throw error;
  const stages = new Map(((due ?? []) as { sponsor_id: string; stage: number }[]).map((row) => [row.sponsor_id, row.stage]));
  if (!stages.size) return 0;
  const { data: found, error: findError } = await db.from("sponsors")
    .select("id, nonprofit_id, item_id, first_name, email, status, interval, amount_cents, monthly_cents, covers_fee, fee_percent, card_notice")
    .in("id", [...stages.keys()]);
  if (findError) throw findError;
  const rows = (found ?? []) as CardSponsor[];
  const [{ data: nonprofits, error: npError }, { data: items, error: itemError }] = await Promise.all([
    db.from("nonprofits").select("id, name, kind, slug, page").in("id", [...new Set(rows.map((s) => s.nonprofit_id))]),
    db.from("follow_items").select("id, name").in("id", rows.map((s) => s.item_id).filter(Boolean) as string[]),
  ]);
  if (npError ?? itemError) throw npError ?? itemError;
  const npById = new Map((nonprofits ?? []).map((n) => [n.id, n]));
  const itemById = new Map((items ?? []).map((i) => [i.id, i]));
  const secret = requireSetting("EMAIL_LINK_SECRET");
  const emails = await writeEach(rows, "card", async (s) => {
    const np = npById.get(s.nonprofit_id)!;
    const stage = stages.get(s.id)!;
    const email = cardNoticeEmail({
      stage, nonprofitName: np.name, kind: np.kind, one: pageBasics(np.page, np.kind).one, firstName: s.first_name,
      itemName: s.item_id ? itemById.get(s.item_id)?.name ?? null : null, amountCents: chosenGiftCents(s), interval: s.interval,
      manageUrl: await manageLinkFor(secret, s.email), restartUrl: giveUrl(np.slug),
    });
    return { // no unsubscribe link: it's about a payment
      ...newEmail({ nonprofit_id: s.nonprofit_id, sponsor_id: s.id, item_id: s.item_id, kind: CARD_NOTICE_KINDS[stage - 1], to_email: s.email, from_line: fromLine(np.name), stop_url: "" }, email),
      was_stage: s.card_notice, stage,
    };
  });
  return queueForSponsors("card", emails);
}

/** Mark these sponsors as handled and put their emails in the line, in one step in the database. */
async function queueForSponsors(claim: "welcome" | "gift" | "card", emails: NewEmail[]): Promise<number> {
  if (!emails.length) return 0;
  const db = adminDatabase();
  const { data, error } = await db.rpc("queue_sponsor_emails", { claim, emails });
  if (!error) return data ?? 0;
  if (emails.length === 1) throw error;
  // One of them can't be saved. Save them one at a time, so it doesn't hold back the others.
  let queued = 0;
  for (const email of emails) {
    const { data: saved, error: oneError } = await db.rpc("queue_sponsor_emails", { claim, emails: [email] });
    if (oneError) {
      console.error(`Couldn't save a ${claim} email`, email.sponsor_id, oneError.message);
      await alertCover(`save:${claim}:${email.sponsor_id}`, `Cover couldn't save a ${claim} email for sponsorship ${email.sponsor_id}: ${oneError.message}. It keeps trying.`);
    } else queued += saved ?? 0;
  }
  return queued;
}

type SignupRow = {
  id: string; nonprofit_id: string; item_id: string | null; first_name: string; email: string; interval: string | null;
  gift_name: string | null; gift_email: string | null; gift_message: string | null; gift_send_on: string | null;
  last_initial: string | null; business_name: string | null; amount_cents: number | null; monthly_cents: number | null;
  covers_fee: boolean | null; fee_percent: number | null;
};

/**
 * Welcome emails (with the certificate) to new sponsors, or gift emails to the people gifts are for.
 * Marking each sponsor and saving their email happen in one step, so nobody is written to twice or missed.
 */
async function queueAfterSignup(kind: "welcome" | "gift"): Promise<number> {
  const db = adminDatabase();
  const { data: due, error } = await db.rpc(kind === "welcome" ? "welcome_emails_due" : "gift_emails_due", { max_rows: 200 });
  if (error) throw error;
  const rows = (due ?? []) as SignupRow[];
  if (!rows.length) return 0;

  const [{ data: nonprofits, error: npError }, { data: items, error: itemError }] = await Promise.all([
    db.from("nonprofits").select("id, name, kind, page").in("id", [...new Set(rows.map((r) => r.nonprofit_id))]),
    db.from("follow_items").select("id, name, photo_url, photo_focus_x, photo_focus_y, note, story, is_group")
      .in("id", [...new Set(rows.map((r) => r.item_id).filter(Boolean))] as string[]),
  ]);
  if (npError ?? itemError) throw npError ?? itemError;
  const npById = new Map((nonprofits ?? []).map((n) => [n.id, n]));
  const itemById = new Map((items ?? []).map((i) => [i.id, i]));
  const secret = requireSetting("EMAIL_LINK_SECRET");
  const canPick = kind === "gift" ? await withSomeoneToPick(rows.filter((r) => !r.item_id).map((r) => r.nonprofit_id)) : new Set<string>();

  const emails = await writeEach(rows, kind, async (r) => {
    const np = npById.get(r.nonprofit_id)!;
    const item = r.item_id ? itemById.get(r.item_id) ?? null : null;
    const itemName = item?.name || np.name;
    const holderName = r.business_name || (r.last_initial ? `${r.first_name} ${r.last_initial}.` : r.first_name);
    const cert = certificateUrl(await makeToken(secret, r.id, "cert"));
    const stopUrl = linkUrl("stop", await makeToken(secret, r.id, "stop"));
    // The welcome job also covers gifts: their buyer gets "your gift is set" (the person it's for gets the
    // gift email on the chosen day, from the gift job).
    const email = kind === "welcome" && r.gift_name
      ? giftSetEmail({ nonprofitName: np.name, giverName: r.first_name, recipientName: r.gift_name, itemName, sendOn: r.gift_send_on,
        today: easternToday(), message: r.gift_message, certificateUrl: cert, interval: r.interval,
        manageUrl: r.interval === "once" ? null : await manageLinkFor(secret, r.email) })
      : kind === "welcome"
      ? welcomeEmail({ nonprofitName: np.name, kind: np.kind, firstName: r.first_name, itemName, interval: r.interval, certificateUrl: cert,
        manageUrl: r.interval === "once" ? null : await manageLinkFor(secret, r.email), isItem: Boolean(item), isGroup: item?.is_group === true, about: aboutOf(item),
        photoUrl: item?.photo_url ?? null, photoFocus: focusOf(item), amountCents: chosenGiftCents(r), holderName, page: np.page })
      : giftEmail({ nonprofitName: np.name, kind: np.kind, recipientName: r.gift_name ?? "", giverName: r.first_name, itemName, interval: r.interval,
        message: r.gift_message, certificateUrl: cert, stopUrl, photoUrl: item?.photo_url ?? null, photoFocus: focusOf(item),
        pickUrl: !item && canPick.has(np.id) ? linkUrl("pick", await makeToken(secret, r.id, "pick")) : null });
    return newEmail({
      nonprofit_id: r.nonprofit_id, sponsor_id: r.id, item_id: r.item_id, kind: kind === "welcome" && r.gift_name ? "gift_set" : kind,
      to_email: kind === "welcome" ? r.email : r.gift_email!, from_line: fromLine(np.name),
      // The stop link is the recipient's. In the buyer's email it would switch off the recipient's updates.
      stop_url: kind === "welcome" && r.gift_name ? "" : stopUrl,
    }, email);
  });
  return queueForSponsors(kind, emails);
}

/** Which of these nonprofits have someone on their page to follow. */
async function withSomeoneToPick(nonprofitIds: string[]): Promise<Set<string>> {
  if (!nonprofitIds.length) return new Set();
  const { data, error } = await adminDatabase().from("follow_items").select("nonprofit_id").in("nonprofit_id", [...new Set(nonprofitIds)]).eq("status", "active");
  if (error) throw error;
  return new Set((data ?? []).map((i) => i.nonprofit_id as string));
}

// ---------- Owner reminders before each scheduled update ----------

/** Today's date in Eastern time, "YYYY-MM-DD" (where Cover's pilots are). */
function easternToday(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** The daily job: a week before each update month an owner picked, email them a reminder (once). */
async function reminders(request: Request) {
  requireCron(request);
  const db = adminDatabase();
  const today = easternToday();
  const monthly = monthlyReminderDue(today);
  const { data: nonprofits, error } = await db.from("nonprofits").select("id, name, kind, page").eq("is_test", false);
  if (error) throw error;
  let sent = 0;
  let monthlySent = 0;
  let firstUpdate = 0;
  for (const np of nonprofits ?? []) {
    const page = (np.page ?? {}) as Record<string, unknown>;
    for (const due of remindersDue(page.updateMonths, today)) {
      try {
        if (await remindOwners(np, due)) sent += 1;
      } catch (failure) {
        console.error("Couldn't send reminder", np.id, failure);
        await alertCover(`reminder:${np.id}:${today}`, `Cover couldn't send the reminder to ${np.name}'s owner. It tries again tomorrow.`);
      }
    }
    // Nonprofits that picked their own update months get the reminder above instead of the monthly one.
    if (monthly && !cleanUpdateMonths(page.updateMonths).length) {
      try {
        if (await remindMonthly(np, monthly)) monthlySent += 1;
      } catch (failure) {
        console.error("Couldn't send the monthly reminder", np.id, failure);
        await alertCover(`reminder:${np.id}:${today}`, `Cover couldn't send the monthly reminder to ${np.name}'s owner. It tries again tomorrow.`);
      }
    }
    try {
      if (await nudgeFirstUpdates(np)) firstUpdate += 1;
    } catch (failure) {
      console.error("Couldn't send the first-update reminder", np.id, failure);
      await alertCover(`reminder:${np.id}:${today}`, `Cover couldn't send the first-photo reminder to ${np.name}'s owner. It tries again tomorrow.`);
    }
  }
  await part("sending", deliver);
  return { sent, monthly: monthlySent, firstUpdate };
}

/** The addresses of a nonprofit's owners (or, if none is marked owner, its whole team). */
async function ownerEmails(nonprofitId: string): Promise<string[]> {
  const db = adminDatabase();
  const { data: staff, error } = await db.from("staff").select("user_id, role").eq("nonprofit_id", nonprofitId);
  if (error) throw error;
  const owners = (staff ?? []).filter((s) => s.role === "owner");
  const people = owners.length ? owners : staff ?? [];
  return emailsOf(people.map((s) => s.user_id));
}

/** The sign-in addresses of these people. */
async function emailsOf(userIds: string[]): Promise<string[]> {
  const db = adminDatabase();
  const found = await Promise.all(userIds.map(async (id) => {
    const { data, error } = await db.auth.admin.getUserById(id);
    if (error) throw error;
    return data.user?.email ?? null;
  }));
  return found.filter((email): email is string => Boolean(email));
}

type UpdateRow = {
  item_id: string; name: string; photo_url: string | null; photo_focus_x: number | null; photo_focus_y: number | null; readers: number; done: boolean;
};

/** This nonprofit's dogs or programs that have sponsors to write to, in the shape the reminder emails list them. */
async function rowsToWrite(nonprofitId: string) {
  const { data, error } = await adminDatabase().rpc("update_rows", { target_nonprofit: nonprofitId });
  if (error) throw error;
  return ((data ?? []) as UpdateRow[]).filter((r) => r.readers > 0)
    .map((r) => ({ id: r.item_id, name: r.name, photoUrl: r.photo_url, photoFocus: focusOf(r), sponsors: r.readers, done: r.done }));
}

type Nonprofit = { id: string; name: string; kind: string; page: unknown };

/** 5 days before the month ends: remind owners about every dog with sponsors and no update yet this month (once a month). */
async function remindMonthly(np: Nonprofit, due: { dueOn: string; label: string }) {
  const rows = (await rowsToWrite(np.id)).filter((r) => !r.done);
  if (!rows.length) return false; // no sponsors to write to, or every dog already had its update
  const emails = await ownerEmails(np.id);
  if (!emails.length) return false;
  return queueOwnerEmails(emails, monthlyReminderEmail({ nonprofitName: np.name, monthLabel: due.label, one: pageBasics(np.page, np.kind).one, rows }),
    { nonprofitId: np.id, kind: "reminder", dueOn: due.dueOn });
}

/** A new sponsor with no first photo after 5 days: remind the owners (once per sponsor). */
async function nudgeFirstUpdates(np: Nonprofit) {
  const db = adminDatabase();
  const rows = await rowsToWrite(np.id);
  if (!rows.length) return false;
  const since = new Date(Date.now() - (FIRST_UPDATE_WINDOW_DAYS + 1) * DAY_MS).toISOString();
  const readers = await Promise.all(rows.map(async (r) => (await updateReaders(r.id))
    .map((s) => ({ id: s.id, item_id: r.id, created_at: followingSince(s) }))));
  const recent = readers.flat().filter((s) => new Date(s.created_at).toISOString() >= since);
  if (!recent.length) return false;
  const [{ data: updates, error: updateError }, { data: nudged, error: nudgedError }] = await Promise.all([
    db.from("item_updates").select("item_id, status, sent_at, created_at").in("item_id", [...new Set(recent.map((s) => s.item_id))]).gte("created_at", since),
    db.from("first_update_nudges").select("sponsor_id").eq("nonprofit_id", np.id),
  ]);
  if (updateError ?? nudgedError) throw updateError ?? nudgedError;
  const waiting = needsFirstUpdate(recent, updates ?? [], new Set((nudged ?? []).map((n) => n.sponsor_id))) as typeof recent;
  if (!waiting.length) return false;
  const emails = await ownerEmails(np.id);
  if (!emails.length) return false;
  const waitingFor = new Set(waiting.map((s) => s.item_id));
  return queueOwnerEmails(emails, firstUpdateNudgeEmail({ nonprofitName: np.name, rows: rows.filter((r) => waitingFor.has(r.id)) }),
    { nonprofitId: np.id, kind: "reminder", nudged: waiting.map((s) => s.id) });
}

/** A week before an update month the owner picked. */
async function remindOwners(np: Nonprofit, due: { dueOn: string; label: string }) {
  const [emails, rows] = await Promise.all([ownerEmails(np.id), rowsToWrite(np.id)]);
  if (!emails.length || !rows.length) return false; // no one to remind, or no sponsors to write to
  return queueOwnerEmails(emails, reminderEmail({ nonprofitName: np.name, dueLabel: due.label, one: pageBasics(np.page, np.kind).one, rows }),
    { nonprofitId: np.id, kind: "reminder", dueOn: due.dueOn });
}

// ---------- The photo certificate page ----------

async function certificate(body: Record<string, unknown>) {
  const link = await readToken(requireSetting("EMAIL_LINK_SECRET"), body.token, ["cert"]);
  if (!link) throw new Problem("This certificate link isn't valid. Open the link in your email again.", 403);
  const db = adminDatabase();
  const { data: sponsor, error } = await db.from("sponsors")
    .select("id, first_name, last_initial, business_name, gift_name, interval, created_at, nonprofit_id, item_id, status")
    .eq("id", link.sponsorId).maybeSingle();
  if (error) throw error;
  if (!sponsor || sponsor.status === "pending") throw new Problem("We couldn't find that certificate.", 404);
  const [{ data: nonprofit }, { data: item }] = await Promise.all([
    db.from("nonprofits").select("name, kind, page").eq("id", sponsor.nonprofit_id).single(),
    sponsor.item_id
      ? db.from("follow_items").select("name, photo_url, photo_focus_x, photo_focus_y").eq("id", sponsor.item_id).maybeSingle()
      : Promise.resolve({ data: null }),
  ]);
  return certificateView({ sponsor, nonprofit, item });
}

// ---------- Links in sponsors' emails ----------

async function sponsorFromToken(token: unknown, purposes: string[]) {
  const link = await readToken(requireSetting("EMAIL_LINK_SECRET"), token, purposes);
  if (!link) throw new Problem("This link isn't valid anymore. Use the newest email, or open covergiving.com/gifts.html to get a fresh link.", 403);
  const db = adminDatabase();
  const { data: sponsor, error } = await db
    .from("sponsors")
    .select("id, first_name, nonprofit_id, item_id, status, updates_off, show_name")
    .eq("id", link.sponsorId)
    .maybeSingle();
  if (error) throw error;
  if (!sponsor) throw new Problem("We couldn't find that sponsorship.", 404);
  return { db, sponsor, purpose: link.purpose };
}

async function lookup(body: Record<string, unknown>) {
  const { db, sponsor, purpose } = await sponsorFromToken(body.token, ["stop", "pick"]);
  const [{ data: nonprofit }, { data: current }, { data: items }] = await Promise.all([
    db.from("nonprofits").select("name, slug, kind, page").eq("id", sponsor.nonprofit_id).single(),
    sponsor.item_id ? db.from("follow_items").select("id, name").eq("id", sponsor.item_id).maybeSingle() : Promise.resolve({ data: null }),
    purpose === "pick"
      ? db.from("follow_items").select("id, name, photo_url, photo_focus_x, photo_focus_y").eq("nonprofit_id", sponsor.nonprofit_id)
        .eq("status", "active").order("sort_order").order("created_at")
      : Promise.resolve({ data: [] }),
  ]);
  const page = (nonprofit?.page ?? {}) as Record<string, unknown>;
  return {
    firstName: sponsor.first_name,
    nonprofit: { name: nonprofit?.name ?? "", slug: nonprofit?.slug ?? "", kind: nonprofit?.kind ?? "program", brandColor: page.brandColor ?? null, logo: page.logo ?? null },
    current: current ?? null,
    updatesOff: sponsor.updates_off,
    onWall: sponsor.show_name,
    canMove: PAYING.includes(sponsor.status),
    items: items ?? [],
  };
}

async function setUpdates(token: unknown, off: boolean) {
  const { db, sponsor } = await sponsorFromToken(token, ["stop", "pick"]);
  const { error } = await db.from("sponsors").update({ updates_off: off }).eq("id", sponsor.id);
  if (error) throw error;
  return { updatesOff: off };
}

/** The sponsor's own switch for the thank-you wall (from the link in their emails). */
async function setWall(token: unknown, show: boolean) {
  const { db, sponsor } = await sponsorFromToken(token, ["stop", "pick"]);
  const { error } = await db.from("sponsors").update({ show_name: show }).eq("id", sponsor.id);
  if (error) throw error;
  return { onWall: show };
}

async function move(body: Record<string, unknown>) {
  const itemId = readId(body.itemId, "buddy");
  const { db, sponsor } = await sponsorFromToken(body.token, ["pick"]);
  if (!PAYING.includes(sponsor.status)) throw new Problem("This sponsorship has ended, so there's no one to follow.");
  const { data: item, error } = await db.from("follow_items").select("id, name, nonprofit_id, status").eq("id", itemId).maybeSingle();
  if (error) throw error;
  if (!item || item.nonprofit_id !== sponsor.nonprofit_id || item.status !== "active") throw new Problem("Pick someone who's still on the page.");
  const { error: updateError } = await db.from("sponsors").update({ item_id: item.id }).eq("id", sponsor.id);
  if (updateError) throw updateError;
  return { current: { id: item.id, name: item.name } };
}

/** For the uptime monitor: is any email stuck? Says nothing private. It works even when Cover's own email doesn't. */
async function health(cors: Record<string, string>): Promise<Response> {
  try {
    const { data, error } = await adminDatabase().rpc("email_health");
    if (error) throw error;
    return json({ service: "sponsor-email", ...data }, data?.ok ? 200 : 503, cors);
  } catch (failure) {
    console.error("Email health check failed", failure);
    return json({ service: "sponsor-email", ok: false }, 503, cors);
  }
}

Deno.serve(async (request) => {
  const cors = corsHeaders(request.headers.get("Origin") ?? "", parseList(Deno.env.get("ALLOWED_ORIGINS")));
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (request.method === "GET") return await health(cors);
  if (request.method !== "POST") return json({ error: "Use POST." }, 405, cors);

  try {
    // One-click unsubscribe from an email app: POST ?a=stop&t=TOKEN (form body, no JSON).
    const url = new URL(request.url);
    if (url.searchParams.get("a") === "stop" && url.searchParams.get("t")) {
      await setUpdates(url.searchParams.get("t"), true);
      return new Response(null, { status: 200, headers: cors });
    }

    const body = await request.json().catch(() => ({})) as Record<string, unknown>;
    switch (body.action) {
      case "finish": return json(await finish(request, body), 200, cors);
      case "preview": return json(await preview(request, body), 200, cors);
      case "post": return json(await post(request, body), 200, cors);
      case "send_due": return json(await sendDue(request), 200, cors);
      case "reminders": return json(await reminders(request), 200, cors);
      case "certificate": return json(await certificate(body), 200, cors);
      case "lookup": return json(await lookup(body), 200, cors);
      case "stop": return json(await setUpdates(body.token, true), 200, cors);
      case "resume": return json(await setUpdates(body.token, false), 200, cors);
      case "move": return json(await move(body), 200, cors);
      case "wall_off": return json(await setWall(body.token, false), 200, cors);
      case "wall_on": return json(await setWall(body.token, true), 200, cors);
      default: throw new Problem("Unknown action.");
    }
  } catch (error) {
    if (error instanceof Problem) return json({ error: error.message }, error.status, cors);
    console.error("sponsor-email failed", error);
    return json({ error: "Something went wrong. Please try again." }, 500, cors);
  }
});
