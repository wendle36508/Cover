// home-motion.js - covergiving.com's scroll story in the "Night" look (Tanner picked it, Nov 29, 2026).
// Plain JavaScript, no libraries.
//   * Words and blocks fade up as they come into view.
//   * "Pinned" scenes: a tall section whose stage sticks to the screen; scrolling plays the story.
//     Scene 1: a field of hearts, one is picked, Cover's C wraps around it (the real logo file, lined up).
//     Scene 2: a sponsor card builds itself piece by piece.
//     Money: a line draws from the donor to the nonprofit.
//   * The giant logo rises at the bottom. Reduced-motion settings show everything finished.

const theme = document.body.dataset.theme;
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const span = (p, a, b) => clamp((p - a) / (b - a)); // 0..1 between a and b
const ease = (t) => 1 - Math.pow(1 - t, 3);
const COLORS = theme === "night"
  ? { heart: "236,172,182", pick: "236,172,182", mark: "47,58,36" } // light page: pink hearts (Dec 1), green mark
  : { heart: "75,90,42", pick: "75,90,42", mark: "47,58,36" };

// The heart in Cover's mark file (mark.png, 1200 x 917 since the Dec 1 shape): its center and width, as fractions of the file.
const MARK_HEART = { cx: 744 / 1200, cy: 658.5 / 917, w: 572 / 1200, aspect: 917 / 1200 };

/** A heart shaped like the logo's: centered on 0,0, 1 wide, 0.9 tall. */
const HEART = new Path2D("M0 0.45 C-0.12 0.29 -0.5 0.11 -0.5 -0.135 C-0.5 -0.324 -0.34 -0.45 -0.17 -0.45 C-0.06 -0.45 0 -0.342 0 -0.243 C0 -0.342 0.06 -0.45 0.17 -0.45 C0.34 -0.45 0.5 -0.324 0.5 -0.135 C0.5 0.11 0.12 0.29 0 0.45 Z");
function drawHeart(ctx, x, y, size, rgb, alpha) {
  if (alpha <= 0.002 || size <= 0.2) return;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(size, size);
  ctx.fillStyle = `rgba(${rgb},${alpha})`;
  ctx.fill(HEART);
  ctx.restore();
}

/** Size a canvas to its box at the screen's sharpness. */
function fit(canvas) {
  const ratio = Math.min(2, window.devicePixelRatio || 1);
  const { width, height } = canvas.getBoundingClientRect();
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const ctx = canvas.getContext("2d");
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  return { ctx, w: width, h: height };
}

/** How far the page has scrolled through a pinned section: 0 at its top, 1 when its stage is about to leave. */
function progressOf(section) {
  const r = section.getBoundingClientRect();
  return clamp(-r.top / Math.max(1, r.height - innerHeight));
}

// ---------- reveal on scroll ----------

function splitWords(node) {
  let i = 0;
  const walk = (el) => {
    for (const child of [...el.childNodes]) {
      if (child.nodeType === 3) {
        const parts = child.textContent.split(/(\s+)/);
        const frag = document.createDocumentFragment();
        for (const part of parts) {
          if (!part) continue;
          if (/^\s+$/.test(part)) { frag.append(part); continue; }
          const w = document.createElement("span");
          w.className = "w";
          const inner = document.createElement("span");
          inner.textContent = part;
          inner.style.setProperty("--i", i++);
          w.append(inner);
          frag.append(w);
        }
        child.replaceWith(frag);
      } else if (child.nodeType === 1 && child.tagName !== "BR") walk(child);
    }
  };
  walk(node);
}
document.querySelectorAll(".words").forEach(splitWords);
const revealer = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) {
    e.target.classList.add("in");
    revealer.unobserve(e.target);
  }
}, { threshold: 0.18, rootMargin: "0px 0px -6% 0px" });
document.querySelectorAll("[data-reveal], .words, .updates").forEach((el) => (reduced ? el.classList.add("in") : revealer.observe(el)));

// ---------- top bar ----------

const nav = document.querySelector(".nav");
const navCheck = () => nav.classList.toggle("solid", scrollY > 40);

// ---------- hero: hearts drifting up, slower the farther away (night) ----------

const heroCanvas = document.querySelector(".hero canvas");
let hero = null;
function setUpHero() {
  if (!heroCanvas) return;
  const { ctx, w, h } = fit(heroCanvas);
  const count = Math.round((w * h) / 19000); // sparse: a few hearts drifting, not wallpaper
  const hearts = Array.from({ length: count }, () => {
    const depth = Math.random();
    return { x: Math.random() * w, y: Math.random() * h, size: 5 + depth * 22, depth, alpha: 0.025 + depth * 0.08, pick: Math.random() < 0.03 };
  });
  hero = { ctx, w, h, hearts, mx: 0, my: 0 };
}
function drawHero(t) {
  if (!hero) return;
  const { ctx, w, h, hearts } = hero;
  ctx.clearRect(0, 0, w, h);
  for (const p of hearts) {
    if (!reduced) p.y -= 0.12 + p.depth * 0.38;
    if (p.y < -40) { p.y = h + 40; p.x = Math.random() * w; }
    const px = p.x + hero.mx * p.depth * 18;
    const py = p.y + hero.my * p.depth * 12 + Math.sin(t / 1400 + p.x) * 4;
    const pulse = p.pick ? 0.35 + 0.2 * Math.sin(t / 900 + p.x) : p.alpha;
    drawHeart(ctx, px, py, p.size, p.pick ? COLORS.pick : COLORS.heart, pulse);
  }
}
addEventListener("pointermove", (e) => {
  if (!hero) return;
  hero.mx = e.clientX / innerWidth - 0.5;
  hero.my = e.clientY / innerHeight - 0.5;
});

// ---------- scene 1: the field of hearts, one picked, the C covers it ----------

const fieldSection = document.querySelector(".scene-field");
const fieldCanvas = fieldSection?.querySelector("canvas");
const mark = fieldSection?.querySelector(".mark");
const fieldSteps = fieldSection ? [...fieldSection.querySelectorAll(".step")] : [];
let field = null;
function setUpField() {
  if (!fieldCanvas) return;
  const { ctx, w, h } = fit(fieldCanvas);
  const phone = w < 860;
  const gap = phone ? 46 : 68;
  const size = phone ? 20 : 26;
  const cols = Math.ceil(w / gap) + 1;
  const rows = Math.ceil(h / gap) + 1;
  const ox = (w - (cols - 1) * gap) / 2;
  const oy = (h - (rows - 1) * gap) / 2;
  const cells = [];
  for (let r = 0; r < rows; r += 1) for (let c = 0; c < cols; c += 1) cells.push({ x: ox + c * gap + (r % 2 ? gap / 2 : 0), y: oy + r * gap, seed: Math.random() * 6.28 });
  // The one that gets picked: the heart nearest a spot up and to the right of the words.
  const want = { x: w * (phone ? 0.5 : 0.64), y: h * (phone ? 0.3 : 0.4) };
  let picked = 0;
  cells.forEach((cell, i) => {
    if (Math.hypot(cell.x - want.x, cell.y - want.y) < Math.hypot(cells[picked].x - want.x, cells[picked].y - want.y)) picked = i;
  });
  const target = { x: w * (phone ? 0.5 : 0.66), y: h * (phone ? 0.34 : 0.44), size: Math.min(w, h) * (phone ? 0.3 : 0.27) };
  field = { ctx, w, h, cells, picked, size, target };
}
function drawField(t) {
  if (!field) return;
  const p = reduced ? 1 : progressOf(fieldSection);
  const { ctx, w, h, cells, picked, size, target } = field;
  ctx.clearRect(0, 0, w, h);
  const appear = ease(span(p, 0, 0.12));
  const choose = ease(span(p, 0.22, 0.4));   // the picked heart lights up, the rest dim
  const travel = ease(span(p, 0.42, 0.68));  // it moves to center stage and grows
  const cover = ease(span(p, 0.6, 0.86));    // the C wraps around it
  const lift = (1 - appear) * 40 + p * -30;
  for (let i = 0; i < cells.length; i += 1) {
    if (i === picked) continue;
    const cell = cells[i];
    const shimmer = 0.5 + 0.5 * Math.sin(t / 1100 + cell.seed);
    const base = (0.12 + shimmer * 0.12) * appear;
    const alpha = base * (1 - choose * 0.7) * (1 - travel);
    // As the picked one travels, the others drift outward from it and shrink.
    const dx = cell.x - target.x;
    const dy = cell.y - target.y;
    const push = 1 + travel * 0.5;
    drawHeart(ctx, target.x + dx * push, target.y + dy * push + lift, size * (1 - travel * 0.4), COLORS.heart, alpha);
  }
  const me = cells[picked];
  const x = me.x + (target.x - me.x) * travel;
  const y = me.y + lift * (1 - travel) + (target.y - me.y) * travel;
  const s = size + (target.size - size) * travel;
  const beat = choose > 0 && travel < 1 ? 1 + 0.08 * Math.sin(t / 260) * (1 - travel) : 1;
  const color = travel > 0.5 ? COLORS.mark : COLORS.pick;
  drawHeart(ctx, x, y, s * beat, choose > 0.02 ? color : COLORS.heart, Math.max(appear * 0.24, choose) * (1 - span(cover, 0.05, 0.35))); // hands off to the logo's own heart
  // The real logo, placed so its heart sits exactly on ours, revealed in a circle growing from the heart.
  if (mark) {
    const markW = s / MARK_HEART.w;
    const markH = markW * MARK_HEART.aspect;
    mark.style.width = `${markW}px`;
    mark.style.left = `${x - MARK_HEART.cx * markW}px`;
    mark.style.top = `${y - MARK_HEART.cy * markH}px`;
    mark.style.opacity = cover > 0 ? 1 : 0;
    mark.style.clipPath = `circle(${cover * 120}% at ${MARK_HEART.cx * 100}% ${MARK_HEART.cy * 100}%)`;
  }
  const step = p < 0.3 ? 0 : p < 0.62 ? 1 : 2;
  fieldSteps.forEach((el, i) => el.classList.toggle("on", i === step));
}

// ---------- scene 2: the sponsor card builds itself ----------

const cardSection = document.querySelector(".scene-card");
const pcard = cardSection?.querySelector(".pcard");
const ticks = cardSection ? [...cardSection.querySelectorAll(".ticks li")] : [];
const mobileStep = cardSection?.querySelector(".mobile-step");
const CARD_STEPS = [0.08, 0.24, 0.4, 0.56, 0.74];
function drawCard() {
  if (!pcard) return;
  const p = reduced ? 1 : progressOf(cardSection);
  CARD_STEPS.forEach((at, i) => pcard.classList.toggle(`s${i + 1}`, p >= at));
  const stage = p < 0.36 ? 0 : p < 0.7 ? 1 : 2;
  ticks.forEach((li, i) => li.classList.toggle("on", i <= stage));
  if (mobileStep && ticks[stage]) mobileStep.textContent = ticks[stage].querySelector("span").textContent;
}

// ---------- where the money goes: draw the line ----------

const moneySection = document.querySelector(".money");
const pen = moneySection?.querySelector(".pen");
const nodes = moneySection ? [...moneySection.querySelectorAll(".nodes div")] : [];
const dots = moneySection ? [...moneySection.querySelectorAll(".flow .dot")] : [];
const traveler = moneySection?.querySelector(".traveler");
let penLength = 0;
function drawMoney() {
  if (!pen) return;
  if (!penLength) {
    penLength = pen.getTotalLength();
    pen.style.strokeDasharray = `${penLength}`;
  }
  const p = reduced ? 1 : ease(span(progressOf(moneySection), 0.05, 0.8));
  pen.style.strokeDashoffset = `${penLength * (1 - p)}`;
  nodes.forEach((n, i) => n.classList.toggle("on", p >= i * 0.48 + 0.02));
  dots.forEach((d, i) => d.classList.toggle("on", p >= i * 0.48 + 0.02));
  // A heart rides the front of the line, from you to everyone the nonprofit helps.
  if (traveler) {
    const svg = pen.ownerSVGElement.getBoundingClientRect();
    const at = pen.getPointAtLength(penLength * p);
    traveler.style.transform = `translate(${(at.x / 1200) * svg.width}px, ${(at.y / 140) * svg.height}px)`;
  }
}

// ---------- day hero: the photos spread apart ----------

const fan = [...document.querySelectorAll(".photo-fan figure")];
function drawFan() {
  if (!fan.length) return;
  const r = fan[0].parentElement.getBoundingClientRect();
  const p = reduced ? 1 : clamp(1 - (r.top - innerHeight * 0.15) / (innerHeight * 0.75));
  const e = ease(p);
  const spread = innerWidth < 860 ? 0.55 : 1;
  const mid = (fan.length - 1) / 2;
  fan.forEach((fig, i) => {
    const k = i - mid;
    const x = k * 104 * e * spread;            // percent of its own width
    const rot = k * 5 * (1 - e);
    const y = Math.abs(k) * 6 * (1 - e) + Math.abs(k) * 2 * e;
    fig.style.transform = `translate(${x}%, ${y}%) rotate(${rot}deg)`;
    fig.style.zIndex = String(10 - Math.abs(k));
  });
}

// ---------- the giant logo rises into place ----------

const giant = document.querySelector(".giant");
function drawGiant() {
  if (!giant) return;
  const r = giant.getBoundingClientRect();
  const p = reduced ? 1 : ease(clamp(1 - (r.top - innerHeight * 0.35) / (innerHeight * 0.65)));
  giant.style.setProperty("--rise", `${(1 - p) * 40}%`);
  giant.style.setProperty("--glow", String(0.25 + p * 0.75));
}

// ---------- one loop ----------

function frame(t) {
  navCheck();
  if (heroCanvas && heroCanvas.getBoundingClientRect().bottom > 0) drawHero(t);
  if (fieldSection) {
    const r = fieldSection.getBoundingClientRect();
    if (r.bottom > 0 && r.top < innerHeight) drawField(t);
  }
  drawCard();
  drawMoney();
  drawFan();
  drawGiant();
  requestAnimationFrame(frame);
}
function setUp() {
  setUpHero();
  setUpField();
  penLength = 0;
}
let resizeTimer;
addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(setUp, 150);
});
setUp();
requestAnimationFrame(frame);

// ---------- a real dog on the "How it works" card and the example inbox ----------
// js/home-nonprofits.js loads the live nonprofits and announces them; the first nonprofit's first dog fills
// the card (a link to that dog's page) and the example inbox. With none live, the sample stays, marked "Example".

function fillWithRealDog(nonprofits) {
  const np = nonprofits?.[0];
  const item = np?.items?.[0];
  if (!np || !item || !pcard) return;
  const link = (name) => `give.html?${new URLSearchParams({ org: np.slug, dog: name })}`;
  const photo = pcard.querySelector(".ph img");
  photo.src = item.photo;
  photo.alt = item.name;
  photo.style.objectPosition = item.focus;
  pcard.querySelector("h3").textContent = `Meet ${item.name}`;
  pcard.querySelector(".tag").textContent = `Waiting for sponsors at ${np.name}`;
  const chips = pcard.querySelector(".chips");
  chips.replaceChildren(...[np.place, `Sponsor a ${np.one}`].filter(Boolean).map((text) => {
    const chip = document.createElement("span");
    chip.textContent = text;
    return chip;
  }));
  const go = pcard.querySelector(".go");
  go.textContent = `Sponsor ${item.name}`;
  go.href = link(item.name);
  pcard.querySelector(".example-tag")?.remove();
  // The example inbox: the emails Cover really sends, about this dog.
  const mails = [...document.querySelectorAll(".phone .mail")];
  const lines = [
    [`New photos of ${item.name}`, `Photos and news from ${np.name}.`],
    [`Your certificate: ${item.name}`, `You're ${item.name}'s sponsor. Here's your photo certificate to keep or print.`],
    [`Welcome to ${item.name}'s team`, "Thank you for sponsoring. Here's what happens next."],
  ];
  mails.forEach((mail, i) => {
    mail.querySelector("b").textContent = np.name;
    mail.querySelector(".sub").textContent = lines[i][0];
    mail.querySelector(".pre").textContent = lines[i][1];
    const av = mail.querySelector(".av img");
    av.src = (np.items[i] ?? item).photo;
    av.style.objectPosition = (np.items[i] ?? item).focus;
  });
  const open = document.querySelector(".open-mail");
  if (open) {
    open.querySelector("img").src = item.photo;
    open.querySelector("img").style.objectPosition = item.focus;
    open.querySelector("p").replaceChildren(Object.assign(document.createElement("b"), { textContent: `New photos of ${item.name}` }), `From ${np.name}`);
  }
}
document.addEventListener("cover:nonprofits", (event) => fillWithRealDog(event.detail));
if (window.coverNonprofits) fillWithRealDog(window.coverNonprofits);
