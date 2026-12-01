// home-light.test.js - the homepage and /nonprofits in the light look (Tanner, Nov 30, 2026):
// warm off-white background, the logo in its own green with a rose heart, and every heart rose.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

import { contrast } from "../docs/js/brand.js";

const ROSE = "#ECACB6"; // the heart pink (Tanner, Dec 1; was #E27D8E)
const css = readFileSync(new URL("../docs/css/home-light.css", import.meta.url), "utf8");
const page = (name) => readFileSync(new URL(`../docs/${name}`, import.meta.url), "utf8");
const value = (name) => css.match(new RegExp(`${name}: (#[0-9A-Fa-f]{6})`))?.[1];

test("both pages load the light look after the dark one and use the green logo", () => {
  for (const name of ["index.html", "nonprofits.html"]) {
    const html = page(name);
    assert.ok(html.indexOf("css/home-light.css") > html.indexOf("css/home-night.css"), `${name}: light look loads last`);
    assert.match(html, /class="logo"[^>]*><img src="brand\/logo\.png"/, `${name}: the green logo in the top bar`);
    assert.match(html, /brand\/logo-large\.png/, `${name}: the big green logo at the bottom`);
    assert.match(html, /<meta name="theme-color" content="#F6F1E7">/, `${name}: the phone's top bar matches the page`);
  }
});

test("text and buttons stay readable on the off-white background", () => {
  const bg = value("--bg"), fg = value("--fg"), soft = value("--fg-soft");
  assert.equal(bg, "#F6F1E7");
  assert.ok(contrast(fg, bg) >= 7, "headlines and body text");
  assert.ok(contrast(soft, bg) >= 4.5, "smaller grey text");
  assert.ok(contrast("#FBF7EF", "#2F3A24") >= 7, "off-white text on the green buttons");
});

test("every heart is rose", () => {
  assert.match(css, new RegExp(`--rose: ${ROSE}`));
  for (const heart of [".flow .traveler", ".facts-line span::before", ".waffle i.on", ".mini .toast::before, .plain-ticks li::before"]) {
    assert.ok(css.includes(`${heart} { background: var(--rose); }`), `${heart} is rose`);
  }
  const motion = readFileSync(new URL("../docs/js/home-motion.js", import.meta.url), "utf8");
  assert.match(motion, /heart: "236,172,182", pick: "236,172,182"/, "the drifting hearts are rose");
  for (const file of ["logo.png", "logo-large.png", "mark.png", "drawings/covered-heart-rose.png"]) {
    assert.ok(existsSync(new URL(`../docs/brand/${file}`, import.meta.url)), `${file} exists`);
  }
});
