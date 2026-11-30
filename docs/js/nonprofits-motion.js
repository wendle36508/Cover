// nonprofits-motion.js - the scenes on covergiving.com/nonprofits in the "Night" look (Nov 29, 2026).
// js/home-motion.js runs the shared parts (top bar, word reveals, drifting hearts, giant logo); this adds:
//   * The problem: the page holds while three real survey numbers count up and a grid of 100 hearts fills.
//   * Your page: a sponsor page builds itself on a phone, then a new sponsor arrives.
//   * Updates in one click: an update types itself and is sent.
//   * Money in: an example chart draws itself as it scrolls into view.

(() => {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
  const progressOf = (section) => {
    const r = section.getBoundingClientRect();
    return clamp(-r.top / Math.max(1, r.height - innerHeight));
  };

  // ---------- the problem ----------
  const problem = document.querySelector(".scene-problem");
  const STATS = [36, 52, 81];
  const number = problem?.querySelector(".big-stat b");
  const texts = problem ? [...problem.querySelectorAll(".stat-text p")] : [];
  const dots = problem ? [...problem.querySelectorAll(".stat-dots span")] : [];
  const waffle = problem?.querySelector(".waffle");
  let cells = [];
  if (waffle) {
    cells = Array.from({ length: 100 }, (_, i) => {
      const cell = document.createElement("i");
      cell.style.setProperty("--n", String(i));
      return cell;
    });
    waffle.replaceChildren(...cells);
  }
  let shown = 0;
  let target = 0;
  let stage = -1;
  function drawProblem() {
    if (!problem) return;
    const p = reduced ? 1 : progressOf(problem);
    const now = p < 0.36 ? 0 : p < 0.7 ? 1 : 2;
    if (now !== stage) {
      stage = now;
      target = STATS[now];
      texts.forEach((t, i) => t.classList.toggle("on", i === now));
      dots.forEach((d, i) => d.classList.toggle("on", i <= now));
      cells.forEach((c, i) => c.classList.toggle("on", i < target));
    }
    // The number rolls toward its target a little each frame.
    if (shown !== target) {
      shown += Math.sign(target - shown) * Math.max(1, Math.round(Math.abs(target - shown) / 6));
      if (Math.abs(target - shown) < 1) shown = target;
      number.textContent = String(shown);
    }
  }

  // ---------- your page builds itself ----------
  const pageScene = document.querySelector(".scene-page");
  const mini = pageScene?.querySelector(".mini");
  const pageTicks = pageScene ? [...pageScene.querySelectorAll(".ticks li")] : [];
  const STEPS = [0.08, 0.28, 0.48, 0.7];
  function drawPage() {
    if (!mini) return;
    const p = reduced ? 1 : progressOf(pageScene);
    STEPS.forEach((at, i) => mini.classList.toggle(`s${i + 1}`, p >= at));
    const on = p < 0.36 ? 0 : p < 0.66 ? 1 : 2;
    pageTicks.forEach((li, i) => li.classList.toggle("on", i <= on));
  }

  // ---------- an update types itself ----------
  const panel = document.querySelector(".panel-ui");
  function typeUpdate() {
    const box = panel.querySelector(".box .text");
    const words = box.dataset.text;
    const button = panel.querySelector(".btnlike");
    const sent = panel.querySelector(".sent");
    if (reduced) {
      box.textContent = words;
      sent.classList.add("on");
      return;
    }
    let i = 0;
    const tick = () => {
      box.textContent = words.slice(0, ++i);
      if (i < words.length) return setTimeout(tick, 34 + Math.random() * 40);
      setTimeout(() => {
        button.classList.add("press");
        setTimeout(() => {
          button.classList.remove("press");
          sent.classList.add("on");
        }, 220);
      }, 500);
    };
    tick();
  }
  if (panel) {
    const watch = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        watch.disconnect();
        typeUpdate();
      }
    }, { threshold: 0.5 });
    watch.observe(panel);
  }

  // ---------- the example chart draws itself ----------
  const chart = document.querySelector(".chart-ui");
  const line = chart?.querySelector(".line");
  let lineLength = 0;
  function drawChart() {
    if (!line) return;
    if (!lineLength) {
      lineLength = line.getTotalLength();
      line.style.strokeDasharray = String(lineLength);
    }
    const r = chart.getBoundingClientRect();
    const p = reduced ? 1 : clamp((innerHeight - r.top) / (innerHeight * 0.8));
    line.style.strokeDashoffset = String(lineLength * (1 - p));
    chart.classList.toggle("in", p > 0.95);
  }

  function frame() {
    drawProblem();
    drawPage();
    drawChart();
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
