// owner-update.js - the one-minute owner update (update.html?item=<dog>), made for a phone.
//   1. A photo and three short questions (only the first is needed).
//   2. The real email one of their sponsors would get, written by Cover's server. Nothing is sent yet.
//   3. Send, then the next dog still waiting this month.
// Opened from the "Write update" buttons in Cover's reminder emails and from the dashboard. Someone who isn't
// signed in goes through the normal sign-in first and comes back to the same dog; what they typed is kept.
// Everything typed is shown with textContent only. The email preview sits in a frame that can't run scripts.

import { photoPath, photoProblem, updateAudience } from "./dashboard-logic.js?v=20261226a";
import { DEMO, demoDashboard } from "./dashboard-demo.js";
import { isItemId, rememberWantedUpdate, updatePageUrl } from "./next-update.js";
import {
  clearDraft, doneWords, FEELING_MAX, keyFor, loadDraft, monthName, NEEDS_MAX, people, questionsFor, saveDraft, stillToWrite, TEXT_MAX, whenLater,
} from "./owner-update-logic.js?v=20261226a";
import { safeImageUrl } from "./brand.js";
import { shrinkPhoto } from "./photos.js";
import { callServer, pageUrl, supabase } from "./supabase.js";

const $ = (id) => document.getElementById(id);
const SCREENS = ["loading", "message", "write", "preview", "done"];
const OWN = "Write my own";
const state = { item: null, kind: "animal", rows: [], photoUrl: "", uploading: false, sentAs: null, finished: false };

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function show(screen) {
  for (const id of SCREENS) $(id).hidden = id !== screen;
  scrollTo(0, 0);
}

/** A plain message instead of the page. button: { text, href } or nothing. */
function showMessage(title, text, button = null, rows = []) {
  $("message-title").textContent = title;
  $("message-text").textContent = text;
  $("message-button").hidden = !button;
  if (button) Object.assign($("message-button"), { textContent: button.text, href: button.href });
  $("message-rows").replaceChildren(...rows.map(dogRow));
  show("message");
}

/** One dog still waiting: photo, name, how many sponsors, and its own button. */
function dogRow(row) {
  const line = el("div", "dog");
  const src = safeImageUrl(row.photo_url);
  if (src) {
    const photo = el("img");
    photo.src = src;
    photo.alt = "";
    photo.style.objectPosition = `${row.photo_focus_x ?? 50}% ${row.photo_focus_y ?? 38}%`;
    line.append(photo);
  }
  const words = el("div");
  words.append(el("b", "", row.name), el("span", "", people(row.readers)));
  const link = el("a", "btn", "Write update");
  link.href = updatePageUrl(row.item_id);
  link.setAttribute("aria-label", `Write an update about ${row.name}`);
  line.append(words, link);
  return line;
}

// ---------- signing in ----------

function goSignIn(itemId) {
  rememberWantedUpdate(itemId);
  location.replace(pageUrl("signin.html"));
}

const isSignedOut = (error) => /sign in again/i.test(error?.message ?? "");

/** The sign-in ran out while they were writing. Their words are saved on this device. */
function signedOutHere() {
  rememberWantedUpdate(state.item.id);
  showMessage("You've been signed out", "Sign in again and your update will be right where you left it.", { text: "Sign in", href: pageUrl("signin.html") });
}

// ---------- 1. the photo and three questions ----------

/** One "tap an answer or write your own" question. */
function tapQuestion(name, max) {
  const taps = $(`${name}-taps`);
  const own = $(`${name}-own`);
  own.maxLength = max;
  let picked = "";
  const draw = () => {
    for (const tap of taps.children) tap.setAttribute("aria-pressed", String(tap.textContent === picked));
    own.hidden = picked !== OWN;
  };
  own.addEventListener("input", keepDraft);
  return {
    fill(question, options, answer) {
      $(`${name}-label`).textContent = question;
      own.setAttribute("aria-label", question);
      taps.replaceChildren(...[...options, OWN].map((option) => {
        const tap = el("button", "tap", option);
        tap.type = "button";
        tap.addEventListener("click", () => {
          picked = picked === option ? "" : option; // tap again to clear it
          draw();
          if (picked === OWN) own.focus();
          keepDraft();
        });
        return tap;
      }));
      picked = !answer ? "" : options.includes(answer) ? answer : OWN;
      own.value = picked === OWN ? answer : "";
      draw();
    },
    answer: () => (picked === OWN ? own.value.trim() : picked),
  };
}

const feeling = tapQuestion("feeling", FEELING_MAX);
const needs = tapQuestion("needs", NEEDS_MAX);
const answers = () => ({ text: $("did").value.trim(), feeling: feeling.answer(), needs: needs.answer(), photoUrl: state.photoUrl });

function keepDraft() {
  if (state.item && !DEMO) saveDraft(state.item.id, { ...answers(), sentAs: state.sentAs });
}

function drawPhoto(src = safeImageUrl(state.photoUrl)) {
  $("photo").hidden = !src;
  if (src) $("photo").src = src;
  $("photo-box").classList.toggle("has-photo", Boolean(src));
  $("photo-label").textContent = state.uploading ? "Adding your photo…" : src ? "Change photo" : "Add a photo";
}

function drawForm(alreadyDone) {
  const { name } = state.item;
  const month = monthName();
  const words = questionsFor(name, state.kind, state.item.is_group);
  const draft = DEMO ? null : loadDraft(state.item.id);
  document.title = `${name}'s ${month} update | Cover`;
  $("write-name").textContent = `${name}'s`;
  $("write-month").textContent = `${month} update`;
  $("write-note").hidden = !alreadyDone;
  $("write-note").textContent = `${name}'s sponsors already got an update this month. You can still send another.`;
  $("did-label").textContent = words.did;
  $("did").maxLength = TEXT_MAX;
  $("did").value = draft?.text ?? "";
  feeling.fill(words.feeling, words.feelings, draft?.feeling);
  needs.fill(words.needs, words.needsPicks, draft?.needs);
  state.photoUrl = safeImageUrl(draft?.photoUrl) || "";
  state.sentAs = draft?.sentAs ?? null;
  drawPhoto();
  show("write");
}

$("did").addEventListener("input", () => {
  $("did-error").textContent = "";
  keepDraft();
});

$("photo-file").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  event.target.value = "";
  if (!file || state.uploading) return;
  $("photo-error").textContent = photoProblem(file);
  if ($("photo-error").textContent) return;
  state.uploading = true;
  $("see-email").disabled = true;
  drawPhoto();
  try {
    const small = await shrinkPhoto(file);
    if (DEMO) throw new Error("This is a sample rescue, so photos can't be added here.");
    const path = photoPath(state.item.nonprofit_id, small, crypto.randomUUID());
    const { error } = await supabase.storage.from("photos").upload(path, small, { contentType: small.type, upsert: false });
    if (error) throw new Error("The photo didn't upload. Check your connection and try again.");
    state.photoUrl = supabase.storage.from("photos").getPublicUrl(path).data.publicUrl;
  } catch (error) {
    $("photo-error").textContent = error.message;
  }
  state.uploading = false;
  $("see-email").disabled = false;
  drawPhoto();
  keepDraft();
});

// ---------- 2. exactly what they'll get ----------

$("write").addEventListener("submit", async (event) => {
  event.preventDefault();
  const typed = answers();
  $("write-error").textContent = "";
  $("did-error").textContent = typed.text ? "" : "Write a sentence or two here first.";
  if (!typed.text) return $("did").focus();
  if (DEMO) {
    $("write-error").textContent = "This is a sample rescue, so there's no real email to show.";
    return;
  }
  $("see-email").disabled = true;
  $("see-email").textContent = "Writing the email…";
  $("write").inert = true; // no edits while it's written, so what's sent is exactly what they saw
  try {
    const email = await callServer("sponsor-email", { action: "preview", itemId: state.item.id, ...typed });
    if (!email.html) return showNoSponsors();
    state.sentAs = keyFor(typed, state.sentAs);
    keepDraft();
    drawPreview(email);
    history.pushState({ screen: "preview" }, ""); // the phone's back button returns to the questions
  } catch (error) {
    if (isSignedOut(error)) return signedOutHere();
    $("write-error").textContent = error.message;
  } finally {
    $("see-email").disabled = false;
    $("see-email").textContent = "See the email";
    $("write").inert = false;
  }
});

function drawPreview({ firstName, html, sponsors, scheduledFor }) {
  $("preview-title").textContent = `This is ${firstName}'s email`;
  $("preview-sub").textContent = sponsors > 1 ? "Each sponsor gets their own name and details." : "";
  $("preview-note").hidden = !scheduledFor;
  if (scheduledFor) $("preview-note").textContent = `You already sent one about ${state.item.name} today, so this one goes out ${whenLater(scheduledFor)}.`;
  $("send").textContent = `Send to ${people(sponsors)}`;
  $("send").disabled = false;
  $("change").disabled = false;
  $("send-error").textContent = "";
  show("preview");
  const frame = $("email");
  frame.onload = () => {
    const page = frame.contentDocument;
    const fit = () => (frame.style.height = `${page.body.scrollHeight}px`);
    fit();
    for (const img of page.images) img.addEventListener("load", fit);
    page.fonts?.ready.then(fit);
    new ResizeObserver(fit).observe(page.body);
  };
  frame.srcdoc = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>body{margin:0}</style>${html}`;
}

$("change").addEventListener("click", () => history.back());
addEventListener("popstate", () => {
  if (!state.finished && !$("preview").hidden) show("write");
});

// ---------- 3. send ----------

$("send").addEventListener("click", async () => {
  $("send").disabled = true;
  $("change").disabled = true;
  const label = $("send").textContent;
  $("send").textContent = "Sending…";
  $("send-error").textContent = "";
  try {
    const result = await callServer("sponsor-email", { action: "post", itemId: state.item.id, ...answers(), key: state.sentAs.key });
    state.finished = true;
    clearDraft(state.item.id);
    drawDone(result);
  } catch (error) {
    if (isSignedOut(error)) return signedOutHere();
    $("send").textContent = label;
    $("send").disabled = false;
    $("change").disabled = false;
    $("send-error").textContent = error.message;
  }
});

function drawDone(result) {
  const words = doneWords(state.item.name, result);
  $("done-name").textContent = `${state.item.name}'s update`;
  $("done-end").textContent = words.end;
  $("done-text").textContent = words.text;
  const { waiting, title } = stillToWrite(state.rows, state.item.id);
  $("done-more").hidden = !waiting.length;
  $("more-title").textContent = title;
  $("more-rows").replaceChildren(...waiting.map(dogRow));
  $("done-link").textContent = waiting.length ? "I'll do it later" : "Go to my dashboard";
  document.title = "Update sent | Cover";
  history.replaceState({ screen: "done" }, "");
  show("done");
}

// ---------- start ----------

const toDashboard = () => ({ text: "Go to my dashboard", href: `dashboard.html${DEMO ? "?demo=1" : ""}` });

function showNoSponsors() {
  const { waiting } = stillToWrite(state.rows, state.item.id);
  showMessage(`${state.item.name} has no sponsors to email yet`, `Once someone picks ${state.item.name}, Cover reminds you when it's time to write.`, toDashboard(), waiting);
}

/** The nonprofit's dogs or programs, with how many people each update reaches. Null if this person isn't on its team. */
async function loadRows(nonprofitId) {
  const { data, error } = await supabase.rpc("updates_to_write", { target_nonprofit: nonprofitId });
  if (error?.code === "42501") return null;
  if (error) throw error;
  return data ?? [];
}

/** No dog in the link: list everyone still waiting this month. */
async function showList() {
  const { data, error } = await supabase.from("staff").select("nonprofit_id").order("created_at");
  if (error) throw error;
  if (!data.length) return showMessage("There's no sponsor page on this account yet", "Sign in with the email your nonprofit uses with Cover.", toDashboard());
  let remembered = null;
  try {
    remembered = localStorage.getItem("cover.currentNonprofit");
  } catch {
    // private browsing
  }
  const current = data.find((s) => s.nonprofit_id === remembered) ?? data[0];
  const { waiting } = stillToWrite(await loadRows(current.nonprofit_id));
  if (!waiting.length) return showMessage("You're all caught up", `No one is waiting for a ${monthName()} update.`, toDashboard());
  showMessage(`Time for ${monthName()} updates`, "Each one takes about a minute.", null, waiting);
}

function startDemo(itemId) {
  const sample = demoDashboard();
  state.kind = sample.nonprofit.kind;
  state.rows = sample.items.map((i) => ({ ...i, item_id: i.id, readers: updateAudience(sample.sponsors, i.id), done: false }));
  state.item = sample.items.find((i) => i.id === itemId) ?? sample.items[0];
  drawForm(false);
}

async function start() {
  const itemId = new URLSearchParams(location.search).get("item");
  if (DEMO) return startDemo(itemId);
  const { data } = await supabase.auth.getSession();
  if (!data.session) return goSignIn(itemId);
  if (!isItemId(itemId)) return showList();
  const { data: item, error } = await supabase.from("follow_items").select("id, nonprofit_id, name, status, is_group").eq("id", itemId).maybeSingle();
  if (error) throw error;
  const rows = item && await loadRows(item.nonprofit_id);
  if (!rows) {
    return showMessage("This one isn't on your account", `You're signed in as ${data.session.user?.email ?? "someone else"}. If your nonprofit uses a different email with Cover, sign out on your dashboard and sign in with that one.`, toDashboard());
  }
  state.item = item;
  state.rows = rows;
  if (item.status !== "active") {
    return showMessage(`${item.name} isn't on your page anymore`, "It was marked adopted or finished, so there's no update to write.", toDashboard(), stillToWrite(rows).waiting);
  }
  const mine = rows.find((r) => r.item_id === item.id);
  if (!mine?.readers) return showNoSponsors();
  const { data: nonprofit, error: npError } = await supabase.from("nonprofits").select("kind").eq("id", item.nonprofit_id).single();
  if (npError) throw npError;
  state.kind = nonprofit.kind;
  drawForm(mine.done);
}

start().catch((error) => {
  console.error(error);
  showMessage("This page didn't load", "Check your connection, then try again.", { text: "Try again", href: location.href });
});
