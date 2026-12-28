// Run with node dashboard/tests/transfer-ui.mjs. Fake sockets and in-memory files only: no host, no
// dashboard, and the system clipboard is never read or written.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const bundle = await build({
  absWorkingDir: root, bundle: true, write: false, jsx: "automatic", jsxImportSource: "preact",
  alias: { react: "preact/compat", "react-dom": "preact/compat", "react/jsx-runtime": "preact/jsx-runtime" },
  define: { "process.env.NODE_ENV": '"production"' },
  stdin: { resolveDir: root, contents: `
    import { render, h } from "preact";
    import { SessionPage } from "./src/pages/session";
    import { connectBackend } from "./src/lib/backend";
    import { mountStream } from "./src/lib/stream";
    import { setState, toasts } from "./src/lib/store";
    window.toastTitles = [];
    const add = toasts.add.bind(toasts);
    toasts.add = t => (window.toastTitles.push(t.title), add(t));
    import { defaultDeviceSettings, defaultSessionSettings } from "./src/lib/types";
    connectBackend({ mountStream });
    const device = { id: "test", name: "Office PC", type: "desktop", access: "full", path: "Relayed", settings: defaultDeviceSettings, displays: [] };
    setState({ devices: [device], sessionDefaults: { ...defaultSessionSettings, video_enhancement: "off" } });
    render(h(SessionPage, { id: "test", requestedAccess: "full" }), document.body);
  ` },
});

const browser = await chromium.launch({ executablePath: process.env.REMOTE_CHROMIUM });
try {
  const context = await browser.newContext({ reducedMotion: "reduce", acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(5000);
  // TRANSFER_SHOTS=<folder> saves screenshots of each step at the current width.
  const shot = async name => process.env.TRANSFER_SHOTS && await page.waitForTimeout(400) === undefined && page.screenshot({ path: resolve(process.env.TRANSFER_SHOTS, `${name}-${page.viewportSize().width}.png`) });
  await page.setViewportSize({ width: Number(process.env.TRANSFER_WIDTH) || 1280, height: 800 });
  await page.route("https://viewer.test/**", route => route.fulfill({ contentType: "text/html", body: "<!doctype html><body></body>" }));
  await page.goto("https://viewer.test/");
  const assets = resolve(root, "dist/assets");
  const css = existsSync(assets) && readdirSync(assets).find(name => /^app.*\.css$/.test(name));
  if (css) await page.addStyleTag({ path: resolve(assets, css) });
  await page.evaluate(() => {
    // The clipboard is never touched: any use fails the test.
    Object.defineProperty(navigator, "clipboard", { value: { readText: () => { window.clipboardUsed = true; return Promise.reject(); }, writeText: () => { window.clipboardUsed = true; return Promise.reject(); } } });
    window.WebSocket = class {
      static OPEN = 1;
      readyState = 1;
      bufferedAmount = 0;
      sent = [];
      listeners = [];
      constructor() { window.ws = this; queueMicrotask(() => this.onopen()); }
      send(data) { this.sent.push(typeof data === "string" ? data : Array.from(data)); }
      close() { this.readyState = 3; }
      addEventListener(type, fn) { if (type === "close") this.listeners.push(fn); }
      receive(message) { this.onmessage({ data: JSON.stringify(message) }); }
      binary(bytes) { this.onmessage({ data: new Uint8Array(bytes).buffer }); }
      transfers() { return this.sent.filter(s => typeof s === "string" && s.startsWith('{"transfer"')).map(s => JSON.parse(s).transfer); }
      frames() { return this.sent.filter(s => typeof s !== "string"); }
    };
    window.AudioDecoder = undefined;
    window.VideoDecoder = class {
      static isConfigSupported() { return Promise.resolve({ supported: false }); }
      constructor({ output }) { this.output = output; }
      get decodeQueueSize() { return 0; }
      configure() {}
      decode() { this.output(new VideoFrame(new OffscreenCanvas(640, 360).getContext("2d").canvas, { timestamp: 0 })); }
      close() {}
    };
  });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.waitForFunction(() => window.ws);
  const permissions = { input: true, elevated: true, displays: true, clipboard: true, files: true, audio: true };
  await page.evaluate(p => {
    ws.receive({ access: "full", codec: "h264", displayId: 0, permissions: p });
    ws.binary([1, ...new Array(64).fill(1)]);
  }, permissions);
  await page.locator("canvas").waitFor();

  const menu = page.getByRole("button", { name: "Clipboard", exact: true });
  await menu.click();
  const send = page.getByRole("menuitem", { name: "Send text to the computer" });
  await send.hover();
  await page.getByText("Receiving text is off in Remote Connect.", { exact: true }).waitFor();
  assert.equal(await send.innerText(), "Send text to the computer");
  await shot("menu-off");
  assert.equal(await page.getByRole("menuitem", { name: "Send text to the computer" }).getAttribute("aria-disabled"), "true", "off until the host says so");
  await page.keyboard.press("Escape");

  await page.evaluate(() => ws.receive({ transfer: { t: "hello", v: 1, clipboardIn: true, clipboardOut: true, filesIn: true, filesOut: true } }));

  // Text to the computer: typed into the dialog, sent only on Send.
  await menu.click();
  await page.getByRole("menuitem", { name: "Send text to the computer" }).click();
  const dialog = page.getByRole("dialog", { name: "Send text to the computer" });
  await dialog.getByLabel("Text").fill("line one\nline two");
  await shot("send-text");
  assert.equal(await page.evaluate(() => ws.transfers().length), 0);
  await dialog.getByRole("button", { name: "Send" }).click();
  assert.deepEqual(await page.evaluate(() => ws.transfers().at(-1)), { t: "clip-put", text: "line one\nline two" });
  await page.evaluate(() => ws.receive({ transfer: { t: "clip-done" } }));
  await page.waitForFunction(() => toastTitles.includes("Text sent to the computer's clipboard"));

  // The computer's clipboard: shown for the person to copy, never written by itself.
  await menu.click();
  await page.getByRole("menuitem", { name: "Get the computer's clipboard" }).click();
  assert.deepEqual(await page.evaluate(() => ws.transfers().at(-1)), { t: "clip-get" });
  await page.evaluate(() => ws.receive({ transfer: { t: "clip", text: "from the host" } }));
  const shown = page.getByRole("dialog", { name: "Clipboard of Office PC" });
  assert.equal(await shown.getByLabel("Text").inputValue(), "from the host");
  await shot("clipboard");
  await shown.getByRole("button", { name: "Close", exact: true }).click();
  await shown.waitFor({ state: "hidden" });

  // Files are not part of a stream any more (the Files tab has the file manager): no menu item, and an offer from
  // the computer is declined without asking, and nothing downloads.
  await menu.click();
  assert.equal(await page.getByRole("menuitem", { name: "Send a file" }).count(), 0);
  await page.keyboard.press("Escape");
  await page.evaluate(() => ws.receive({ transfer: { t: "offer", xid: "aaaaaaaaaaaaaaaa", name: "setup.exe", size: 10 } }));
  assert.deepEqual(await page.evaluate(() => ws.transfers().at(-1)), { t: "reject", xid: "aaaaaaaaaaaaaaaa", reason: "unavailable" });
  assert.equal(await page.getByRole("dialog", { name: "Download a file from Office PC?" }).count(), 0);

  // A lost permission hides the menu.
  await page.evaluate(p => ws.receive({ permissions: { ...p, clipboard: false, files: false } }), permissions);
  await menu.waitFor({ state: "detached" });

  assert.equal(await page.evaluate(() => !!window.clipboardUsed), false, "the system clipboard was not used");
  assert.deepEqual(errors, []);
  console.log("transfer UI: ok");
} finally {
  await browser.close();
}
