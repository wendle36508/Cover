// hq.js - Cover HQ: live numbers for Cover admins. Refreshes every minute.
// The database only answers admins (admin_overview), so this page shows nothing to anyone else.

import { amountLabel, whenText } from "./dashboard-logic.js?v=20261226a";
import { dollars, einCheckText, eventLabel, healthItems, hqAlerts, hqTiles, sourceRow, syncIssueText, validateBenchmark } from "./hq-logic.js?v=20261224a";
import { SUPABASE_URL } from "./config.js";
import { pageUrl, supabase } from "./supabase.js";

const $ = (id) => document.getElementById(id);
const REFRESH_MS = 60000;
const STATUS_TEXT = { active: "Active", pending: "Waiting on payment", past_due: "Card failed", canceled: "Canceled", gave_once: "Gave once" };

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function row(cells, header = false) {
  const tr = el("tr");
  for (const cell of cells) {
    const td = el(header ? "th" : "td");
    if (cell instanceof Node) td.append(cell);
    else td.textContent = cell;
    tr.append(td);
  }
  return tr;
}

function yesNo(value, yes = "Yes", no = "No") {
  return el("span", value ? "yes" : "no", value ? yes : no);
}

/** Cover's 3% fee switch for one nonprofit (off for everyone during the pilot). New gifts only. */
function feeSwitch(n) {
  const box = el("span");
  const state = yesNo(n.cover_fee_on, "On (3%)", "Off");
  const button = el("button", "linklike", n.cover_fee_on ? "Turn off" : "Turn on");
  button.type = "button";
  button.style.marginLeft = "8px";
  button.addEventListener("click", async () => {
    const turnOn = !n.cover_fee_on;
    const question = turnOn
      ? `Turn on Cover's 3% fee for ${n.name}? It applies to new gifts from now on. Existing sponsors keep what they pay today.`
      : `Turn off Cover's fee for ${n.name}? New gifts won't have it. Gifts that started with the fee keep it.`;
    if (!confirm(question)) return;
    button.disabled = true;
    const { error } = await supabase.rpc("admin_set_cover_fee", { target: n.id, turn_on: turnOn });
    if (error) alert(`That didn't work: ${error.message}`);
    await load();
  });
  box.append(state, button);
  return box;
}

/** Which sponsor page a nonprofit uses. "New page" makes the old link open the new one. */
function pageSwitch(n) {
  const box = el("span");
  const state = yesNo(n.new_page, "New page", "Old page");
  const button = el("button", "linklike", n.new_page ? "Use old" : "Switch");
  button.type = "button";
  button.style.marginLeft = "8px";
  button.addEventListener("click", async () => {
    const turnOn = !n.new_page;
    const question = turnOn
      ? `Switch ${n.name} to the new sponsor page? Their current link, QR codes and signs will open the new page.`
      : `Switch ${n.name} back to the old sponsor page?`;
    if (!confirm(question)) return;
    button.disabled = true;
    const { error } = await supabase.rpc("admin_set_new_page", { target: n.id, turn_on: turnOn });
    if (error) alert(`That didn't work: ${error.message}`);
    await load();
  });
  box.append(state, button);
  return box;
}

function draw(data) {
  $("updated").textContent = `Updated ${new Date(data.generated_at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
  $("tiles").replaceChildren(...hqTiles(data.totals).map((tile) => {
    const box = el("div", `hq-tile${tile.warn ? " warn" : ""}`);
    box.append(el("span", "", tile.label), el("b", "", tile.value));
    return box;
  }));

  const nonprofits = data.nonprofits ?? [];
  $("nonprofits").replaceChildren(row(["Nonprofit", "Live", "Owner", "Payouts", "Following", "Sponsors", "Monthly", "One-time (30 days)", "Cover fee", "Page"], true),
    ...(nonprofits.length ? nonprofits.map((n) => {
      const name = el("a", "", n.name);
      name.href = `${pageUrl("give.html")}?org=${n.slug}`;
      name.target = "_blank";
      return row([
        name,
        yesNo(n.is_live, "Live", "Not yet"),
        yesNo(n.owner_joined, "Joined", n.invite_pending ? "Invited" : "None"),
        n.stripe_alert ? el("span", "no", "Stripe needs something") : yesNo(n.payouts_started, "Started", "Not started"),
        `${n.things_to_follow} (${n.with_photos} with photos)`,
        String(n.active_sponsors),
        dollars(n.monthly_cents),
        `${n.one_time_30d ?? 0} (${dollars(n.one_time_cents_30d)})`,
        feeSwitch(n),
        pageSwitch(n),
      ]);
    }) : [row(["No nonprofits yet. Create one from your dashboard."])]));

  const sponsors = data.recent_sponsors ?? [];
  $("sponsors").replaceChildren(row(["Sponsor", "Nonprofit", "Following", "Gift", "Status", "When"], true),
    ...(sponsors.length ? sponsors.map((s) => row([
      `${s.name}${s.business ? " (business)" : ""}`,
      s.nonprofit,
      s.following ?? "—",
      amountLabel(s), // "$25", "$300/yr" or "$10 once"
      STATUS_TEXT[s.status] ?? s.status,
      whenText(s.created_at),
    ])) : [row(["No sponsors yet."])]));

  $("alerts").replaceChildren(...hqAlerts(data).map((alert) => el("li", alert.level, alert.text)));

  const events = data.review_events ?? [];
  $("events").replaceChildren(...(events.length
    ? events.map((e) => row([eventLabel(e.type), whenText(e.received_at)]))
    : [row(["Nothing to review."])]));
}

// ---------- Status line ----------

/** Does this address answer? (Website: the homepage. Checkout server: its health answer.) */
async function answers(url, needsJson) {
  try {
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) return false;
    return needsJson ? (await response.json()).ok === true : true;
  } catch {
    return false;
  }
}

async function loadHealth() {
  const [site, checkout, { data: health }] = await Promise.all([
    answers(pageUrl("index.html"), false),
    answers(`${SUPABASE_URL}/functions/v1/create-sponsorship`, true),
    supabase.rpc("admin_reliability"),
  ]);
  $("health").replaceChildren(...healthItems({ site, checkout }, health).map((item) => {
    const chip = el("span", item.tone, `${item.label}: `);
    chip.append(el("b", "", item.value));
    return chip;
  }));
  const issues = (health?.open_issues ?? []).map((issue) => ({
    text: syncIssueText(issue), tone: issue.kind === "status_fixed" || issue.kind === "missed_payment_update" ? "warn" : "bad",
    done: () => supabase.rpc("admin_resolve_sync_issue", { issue_id: issue.id }),
  }));
  const alerts = (health?.open_alerts ?? []).map((alert) => ({
    text: alert.message, tone: "bad", done: () => supabase.rpc("admin_resolve_alert", { alert_id: alert.id }),
  }));
  const all = [...alerts, ...issues];
  $("issues-panel").hidden = all.length === 0;
  $("issues").replaceChildren(...all.map((problem) => {
    const li = el("li", problem.tone, problem.text);
    const done = el("button", "mini-btn", "Got it");
    done.type = "button";
    done.addEventListener("click", async () => {
      await problem.done();
      await loadHealth();
    });
    li.append(done);
    return li;
  }));
}

// ---------- Nonprofit data ----------

let benchmarks = [];

function drawData(status) {
  $("data-panel").hidden = false;
  const n = (value) => Number(value ?? 0).toLocaleString("en-US");
  $("data-counts").textContent = `${n(status.orgs)} public charities on file · ${n(status.prospects)} with $50K to $10M revenue · ${n(status.revocations)} revoked`;
  $("data-sources").replaceChildren(row(["Source", "IRS file", "Rows", "Last run", "Status"], true),
    ...(status.sources ?? []).map((source) => {
      const r = sourceRow(source);
      const badge = el("span", `tone-${r.status.tone}`, r.status.text);
      if (r.note) badge.title = r.note;
      return row([r.name, r.fileDate, r.rows, r.lastRun, badge]);
    }));
  benchmarks = status.benchmarks ?? [];
  $("benchmarks").replaceChildren(row(["Benchmark", "Number", "Source", "As of", ""], true), ...benchmarks.map((b) => {
    const label = el("div", "", b.label);
    label.append(el("small", "", b.definition));
    const link = el("a", "", b.source_name);
    link.href = b.source_url;
    link.target = "_blank";
    link.rel = "noopener";
    const edit = el("button", "mini-btn", "Edit");
    edit.type = "button";
    edit.addEventListener("click", () => openBenchmark(b));
    return row([label, b.value, link, b.as_of, edit]);
  }));
}

async function loadData() {
  const { data, error } = await supabase.rpc("admin_insights_status");
  if (error) {
    console.warn("Couldn't load nonprofit data", error.message);
    return;
  }
  drawData(data);
}

function openBenchmark(b) {
  const form = $("bench-form");
  for (const [name, value] of Object.entries(b)) if (form.elements[name]) form.elements[name].value = value ?? "";
  form.querySelectorAll("[data-err]").forEach((node) => (node.textContent = ""));
  $("bench-error").textContent = "";
  $("bench-dialog").showModal();
}

$("bench-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  const result = validateBenchmark(Object.fromEntries(new FormData(form)));
  form.querySelectorAll("[data-err]").forEach((node) => (node.textContent = result.errors[node.dataset.err] ?? ""));
  if (!result.ok) return;
  const { error } = await supabase.rpc("admin_save_benchmark", { item: result.values });
  if (error) {
    $("bench-error").textContent = "That didn't save. Check the link and date, then try again.";
    return;
  }
  $("bench-dialog").close();
  await loadData();
});
$("bench-close").addEventListener("click", () => $("bench-dialog").close());

$("ein-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const box = $("ein-result");
  box.hidden = false;
  box.className = "ein-result";
  box.textContent = "Checking…";
  const { data, error } = await supabase.rpc("admin_check_ein", { target_ein: $("ein-input").value });
  const result = error ? { tone: "bad", text: "Couldn't check right now. Try again." } : einCheckText(data);
  box.className = `ein-result tone-${result.tone}`;
  box.textContent = result.text;
});

let loadedOnce = false;

async function load() {
  const { data, error } = await supabase.rpc("admin_overview");
  if (error && loadedOnce && error.code !== "42501") {
    // A wifi blip: keep the numbers on screen and say the refresh didn't work.
    $("updated").textContent = "Couldn't refresh. Trying again in a minute.";
    return;
  }
  if (error) {
    $("hq").hidden = true;
    $("denied").hidden = false;
    $("denied-text").textContent = error.code === "42501"
      ? "This account isn't a Cover admin."
      : "Couldn't load HQ. Refresh to try again.";
    return;
  }
  $("denied").hidden = true;
  $("hq").hidden = false;
  loadedOnce = true;
  draw(data);
  await Promise.all([loadData(), loadHealth()]);
}

async function start() {
  const { data } = await supabase.auth.getSession();
  $("loading").hidden = true;
  if (!data.session) {
    $("denied").hidden = false;
    $("denied-text").textContent = "Sign in with your admin email to see HQ.";
    return;
  }
  await load();
  setInterval(load, REFRESH_MS);
}

$("refresh").addEventListener("click", load);
start();
