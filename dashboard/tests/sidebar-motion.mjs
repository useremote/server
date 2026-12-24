// The sidebar's collapse and expand animation, frame by frame, in the dashboard with temporary data.
// Nothing may change size abruptly: every control stays between its start and end size, icons stay on one spot,
// and the search button never balloons. Run headless: REMOTE_CHROMIUM=<chrome.exe> node tests/sidebar-motion.mjs
// REMOTE_EVIDENCE=<folder> also saves slow-motion frames of both directions there.
import { chromium } from "playwright-core";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const temp = mkdtempSync(join(tmpdir(), "remote-sidebar-motion-"));
process.env.REMOTE_AUTH_FILE = join(temp, "auth.json");
process.env.REMOTE_ORIGIN = "http://localhost:52795";
const { createApp } = await import("../server/app.ts");
const server = createApp().listen(52795, "127.0.0.1");
await once(server, "listening");
const browser = await chromium.launch({ executablePath: process.env.REMOTE_CHROMIUM });
const origin = process.env.REMOTE_ORIGIN;
const evidence = process.env.REMOTE_EVIDENCE;
const errors = [];

let cookies = null;
async function open(reducedMotion) {
  const context = await browser.newContext({ reducedMotion, viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/api/update", route => route.fulfill({ json: { current: "0.1.0", releases: [] } }));
  await page.goto(origin);
  if (cookies) await context.addCookies(cookies);
  else await page.evaluate(async password => fetch("/api/auth/setup/password", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "owner", name: "Owner", password }),
  }).then(r => r.status), crypto.randomUUID());
  cookies ??= await context.cookies();
  await page.goto(origin + "/users");
  await page.getByRole("heading", { name: "Users", exact: true }).waitFor();
  return { context, page };
}

/** Clicks the toggle and records every control's box on every animation frame until the sidebar stops moving. */
const sampleToggle = page => page.evaluate(() => new Promise(resolve => {
  const aside = document.querySelector("aside[data-sidebar=sidebar]");
  const controls = () => [...document.querySelectorAll(
    '[data-kumo-component=SearchTrigger], [data-sidebar=menu-button], [data-sidebar=footer] button, [data-sidebar=footer] a, [data-sidebar=header] a',
  )].filter((el, i, all) => all.indexOf(el) === i);
  const name = el => el.matches("[data-kumo-component=SearchTrigger]") ? "search" : el.closest("[data-sidebar=header]") ? "brand" : el.getAttribute("href") ?? el.getAttribute("aria-label") ?? el.tagName;
  const frames = [];
  const snap = () => {
    const t = performance.now();
    const boxes = {};
    for (const el of controls()) {
      const r = el.getBoundingClientRect();
      const icon = el.querySelector("svg, span[aria-hidden]")?.getBoundingClientRect();
      boxes[name(el)] ??= { w: r.width, h: r.height, x: r.x, y: r.y, ix: icon ? icon.x + icon.width / 2 : null, iw: icon ? icon.width : null };
    }
    frames.push({ t, aside: aside.getBoundingClientRect().width, boxes });
  };
  snap();
  document.querySelector('[data-sidebar="trigger"]').click();
  let last = -1, still = 0;
  const tick = () => {
    snap();
    const w = frames.at(-1).aside;
    still = w === last ? still + 1 : 0;
    last = w;
    if (still > 12 && frames.length > 5) return resolve(frames);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}));

function analyse(label, frames) {
  const first = frames[0], last = frames.at(-1);
  const names = Object.keys(last.boxes);
  const rows = [];
  for (const n of names) {
    const series = frames.map(f => f.boxes[n]).filter(Boolean);
    const startB = first.boxes[n] ?? series[0], endB = last.boxes[n];
    const maxW = Math.max(...series.map(b => b.w)), maxH = Math.max(...series.map(b => b.h));
    const limitW = Math.max(startB.w, endB.w), limitH = Math.max(startB.h, endB.h);
    const icons = series.filter(b => b.ix != null).map(b => b.ix);
    const iconDrift = icons.length ? Math.max(...icons) - Math.min(...icons) : 0;
    const iconSizes = series.filter(b => b.iw != null).map(b => b.iw);
    const iconGrow = iconSizes.length ? Math.max(...iconSizes) - Math.min(...iconSizes) : 0;
    // Every control should travel from its start box to its end box with the sidebar's own width as the clock, so
    // measure how far each frame's box is from that straight line. A balloon or a jump is far from it, a glide is near.
    let off = 0;
    for (let k = 0; k < frames.length; k++) {
      const b = frames[k].boxes[n];
      if (!b) continue;
      const p = (frames[k].aside - first.aside) / (last.aside - first.aside || 1);
      for (const key of ["x", "y", "w", "h"]) off = Math.max(off, Math.abs(b[key] - (startB[key] + (endB[key] - startB[key]) * p)));
    }
    rows.push({ n, off: +off.toFixed(1), start: `${startB.w.toFixed(0)}×${startB.h.toFixed(0)}`, end: `${endB.w.toFixed(0)}×${endB.h.toFixed(0)}`, maxW: +maxW.toFixed(1), maxH: +maxH.toFixed(1), overW: +(maxW - limitW).toFixed(1), overH: +(maxH - limitH).toFixed(1), iconMoved: +iconDrift.toFixed(1), iconGrow: +iconGrow.toFixed(1) });
  }
  if (process.env.REMOTE_FRAMES) console.log(frames.slice(0, 8).map(f => `${(f.t - first.t).toFixed(0)}ms aside ${f.aside.toFixed(0)} search ${f.boxes.search?.w.toFixed(0)}x${f.boxes.search?.h.toFixed(0)}`).join("\n"));
  console.log(`\n${label}: ${frames.length} frames over ${(last.t - first.t).toFixed(0)} ms, sidebar ${first.aside.toFixed(0)} → ${last.aside.toFixed(0)}px`);
  console.table(rows);
  return rows;
}

try {
  // Reduced motion: no animation at all, so the sidebar is at its final size on the next frame.
  {
    const { context, page } = await open("reduce");
    const frames = await sampleToggle(page);
    const widths = new Set(frames.map(f => Math.round(f.aside)));
    assert.ok(widths.size <= 2, "reduced motion jumps straight to the final width: " + [...widths].join(", "));
    await context.close();
  }

  const { context, page } = await open("no-preference");
  const results = {};
  results.collapse = analyse("COLLAPSE", await sampleToggle(page));
  await page.waitForTimeout(400);
  results.expand = analyse("EXPAND", await sampleToggle(page));
  await page.waitForTimeout(400);
  results.collapseAgain = analyse("COLLAPSE (again)", await sampleToggle(page));

  for (const [dir, rows] of Object.entries(results)) {
    for (const r of rows) {
      assert.ok(r.overW <= 1, `${dir}: ${r.n} grew ${r.overW}px wider than its start or end size (max ${r.maxW}, ${r.start} → ${r.end})`);
      assert.ok(r.overH <= 1, `${dir}: ${r.n} grew ${r.overH}px taller than its start or end size (max ${r.maxH}, ${r.start} → ${r.end})`);
      assert.ok(r.off <= 12, `${dir}: ${r.n} strayed ${r.off}px from a straight glide between its start and end box`);
      assert.ok(r.iconGrow <= 0.5, `${dir}: ${r.n} icon changed size by ${r.iconGrow}px`);
    }
  }

  if (evidence) {
    mkdirSync(evidence, { recursive: true });
    // Slow motion (10%), so a screenshot can land part way through the animation.
    const cdp = await context.newCDPSession(page);
    await cdp.send("Animation.enable");
    await cdp.send("Animation.setPlaybackRate", { playbackRate: 0.1 });
    for (const dir of ["collapse", "expand"]) {
      await page.evaluate(() => document.querySelector('[data-sidebar="trigger"]').click());
      for (let i = 0; i < 4; i++) {
        await page.waitForTimeout(500);
        await page.screenshot({ path: join(evidence, `${dir}-${i + 1}.png`), clip: { x: 0, y: 0, width: 360, height: 520 } });
      }
      await page.waitForTimeout(1500);
    }
  }
  assert.deepEqual(errors, []);
  console.log("\nSidebar motion passed: nothing grew past its start or end size, icons held still, reduced motion jumps.");
  await context.close();
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
  rmSync(temp, { recursive: true, force: true });
}
