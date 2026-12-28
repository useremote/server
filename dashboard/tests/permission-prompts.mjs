// Run with node dashboard/tests/permission-prompts.mjs. No host, helper or dashboard account required.
// Covers Windows permission prompts on the page: the prompt over an Administrative session, what others are told, the
// owner's notification and the code. Also the lock screen, which takes input the same way. PROMPT_CAPTURE=<dir> saves screenshots.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const root = resolve(import.meta.dirname, "..");
const bundle = await build({
  absWorkingDir: root, bundle: true, write: false, metafile: true, jsx: "automatic", jsxImportSource: "preact",
  alias: { react: "preact/compat", "react-dom": "preact/compat", "react-dom/client": "preact/compat/client", "react/jsx-runtime": "preact/jsx-runtime" },
  define: { "process.env.NODE_ENV": '"production"' },
  stdin: { resolveDir: root, contents: `
    import { render, h } from "preact";
    import { SessionPage } from "./src/pages/session";
    import { NotificationBell } from "./src/components/notifications";
    import { PermissionPromptCode } from "./src/components/permission-prompts";
    import { connectBackend } from "./src/lib/backend";
    import { call } from "./src/lib/remote-backend";
    import { mountStream } from "./src/lib/stream";
    import { setState } from "./src/lib/store";
    import { defaultDeviceSettings, defaultSessionSettings } from "./src/lib/types";
    connectBackend({ mountStream,
      answerPrompt: (device, id, approve) => call("POST", "/api/devices/" + device + "/prompt", { id, approve }),
      confirmPermissionPrompts: (device, code) => call("POST", "/api/devices/" + device + "/permission-prompts", { code }) });
    const device = { id: "test", name: "Office PC", type: "desktop", access: "full", path: "Relayed", permissionPrompts: "code", settings: defaultDeviceSettings, health: { enabled: true }, displays: [] };
    setState({ me: { id: "owner", name: "Owner", initials: "O", username: "owner", role: "User" }, devices: [device], sessionDefaults: defaultSessionSettings });
    const app = document.getElementById("root");
    window.session = access => render(h(SessionPage, { id: "test", requestedAccess: access }), app);
    window.bell = () => render(h("div", { className: "flex justify-end p-4" }, h(NotificationBell)), app);
    window.code = () => render(h("div", { className: "p-6" }, h(PermissionPromptCode, { device })), app);
    window.clear = () => render(null, app);
  ` },
});
const require = createRequire(import.meta.url);
const tailwind = resolve(dirname(require.resolve("@tailwindcss/cli/package.json")), "dist/index.mjs");
const kumo = Object.keys(bundle.metafile.inputs).filter(file => file.includes("node_modules/@cloudflare/kumo/dist/"));
const css = execFileSync(process.execPath, [tailwind, "-i", "-", "-o", "-", "--minify"], { cwd: root, encoding: "utf8",
  input: ['@import "./src/app.css";', ...kumo.map(file => `@source "./${file}";`)].join("\n") });

const ID = "a1".repeat(16);
const all = { input: true, elevated: true, displays: true, clipboard: false, files: false, audio: true };
const PICTURE = `<svg xmlns="http://www.w3.org/2000/svg" width="456" height="380"><rect width="456" height="380" fill="#f3f3f3"/><rect width="456" height="90" fill="#0067c0"/>
  <text x="24" y="40" font-family="Segoe UI" font-size="14" fill="#fff">User Account Control</text><text x="24" y="70" font-family="Segoe UI" font-size="18" fill="#fff">Do you want to allow this app to</text>
  <text x="24" y="140" font-family="Segoe UI" font-size="18">Example Setup</text><rect x="24" y="320" width="196" height="36" fill="#0067c0"/><rect x="236" y="320" width="196" height="36" fill="#ddd"/></svg>`;
const LOCK = "b2".repeat(16);
/** The sign-in screen as the helper would send it: 1280 wide, with the picture's version in a corner. */
const lockPicture = version => `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="#12355b"/><stop offset="1" stop-color="#5b7fa6"/></linearGradient></defs>
  <rect width="1280" height="720" fill="url(#g)"/><circle cx="640" cy="230" r="80" fill="#dfe7ef"/><text x="640" y="370" font-family="Segoe UI" font-size="32" fill="#fff" text-anchor="middle">Example person</text>
  <rect x="500" y="410" width="280" height="40" rx="4" fill="#fff"/><text x="514" y="437" font-family="Segoe UI" font-size="18" fill="#666">${"\u25cf".repeat(version - 1) || "PIN"}</text></svg>`;
const note = { id: "n1", key: "uac:" + ID, ref: ID, kind: "approval", deviceId: "test", state: "pending", title: "Windows asks for permission on Office PC", body: "A program wants to make changes to this device.", createdAt: Date.now(), read: false };
const browser = await chromium.launch({ headless: true, executablePath: process.env.REMOTE_CHROMIUM });
try {
  const page = await browser.newPage({ reducedMotion: "reduce", viewport: { width: 1280, height: 800 } });
  const errors = [], asked = [], pictures = [];
  let refuse, held, failOnce = false;
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(8000);
  await page.route("https://prompt.test/**", route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    const feed = { contentType: "application/json", body: JSON.stringify({ items: [note], unread: 1 }) };
    if (path.startsWith("/api/notifications") && !path.endsWith("/stream")) return route.fulfill(feed);
    if (request.method() === "POST") {
      asked.push([path, request.postDataJSON()]);
      const error = refuse;
      refuse = undefined;
      return route.fulfill(error ? { status: 409, contentType: "application/json", body: JSON.stringify({ error }) } : { status: 204 });
    }
    if (path.includes("/prompt/")) return route.fulfill({ contentType: "image/svg+xml", body: PICTURE });
    if (path.includes("/lock-screen/")) {
      const version = Number(new URL(request.url()).searchParams.get("v"));
      pictures.push([path, version]);
      if (failOnce) { failOnce = false; return route.fulfill({ status: 404, contentType: "application/json", body: "{}" }); }
      const answer = () => route.fulfill({ contentType: "image/svg+xml", body: lockPicture(version) });
      return held ? held.push(answer) : answer();
    }
    if (path.startsWith("/api/")) return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
    return route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="en" data-mode="dark" data-theme="kumo"><body><div id="root"></div></body></html>' });
  });
  await page.goto("https://prompt.test/");
  await page.addStyleTag({ content: css });
  await page.evaluate(() => {
    const picture = new OffscreenCanvas(640, 360).getContext("2d").canvas;
    window.WebSocket = class {
      static OPEN = 1;
      readyState = 1;
      sent = [];
      constructor() { window.ws = this; queueMicrotask(() => this.onopen()); }
      send(text) { this.sent.push(text); }
      close() { this.readyState = 3; }
      receive(message) { this.onmessage({ data: JSON.stringify(message) }); }
      intro(access, permissions, more) { this.receive({ access, codec: "h264", displayId: 0, permissions, sessionId: "s1", ...more }); }
      frame() { this.onmessage({ data: new Uint8Array(20001).fill(1).buffer }); }
      start(access, permissions) { this.intro(access, permissions); this.frame(); }
    };
    window.AudioDecoder = undefined;
    window.VideoDecoder = class {
      decodeQueueSize = 0;
      static isConfigSupported(config) { return Promise.resolve({ supported: true, config }); }
      constructor({ output }) { this.output = output; }
      configure() {}
      reset() {}
      decode(chunk) { this.output(new VideoFrame(picture, { timestamp: chunk.timestamp })); }
      close() {}
    };
  });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const shot = async name => { if (process.env.PROMPT_CAPTURE) await page.screenshot({ path: resolve(process.env.PROMPT_CAPTURE, name + ".png") }); };
  const lines = () => page.evaluate(() => ws.sent.splice(0).filter(l => l !== "ping" && !l.startsWith("{") && !l.startsWith("focus")));
  const receive = message => page.evaluate(m => ws.receive(m), message);

  // An Administrative session: the prompt takes the mouse and keyboard, and gives them back.
  await page.evaluate(() => { window.ws = undefined; session("full"); });
  await page.waitForFunction(() => window.ws?.sent.length);
  await page.evaluate(all => ws.start("full", all), all);
  await page.locator("canvas").waitFor();
  await page.locator("canvas").focus();
  await lines();
  await receive({ secureDesktop: "uac", permissionPrompts: true });
  await receive({ uacPrompt: { id: ID, kind: "other", version: 1, expires: Date.now() + 120_000 } });
  const prompt = page.getByRole("application", { name: /^Windows permission prompt/ });
  await prompt.locator("img").waitFor();
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label")?.startsWith("Windows permission prompt"));
  assert.equal(await page.getByText("Waiting for approval", { exact: true }).count(), 0);
  await lines();
  await page.keyboard.press("a");
  await page.keyboard.press("Tab");
  assert.deepEqual(await lines(), ["down 65", "up 65", "down 9", "up 9"].map(l => `uac ${ID} ${l}`));
  const box = await prompt.locator("img").boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  const clicked = await lines();
  assert.match(clicked[0], new RegExp(`^uac ${ID} move (49|50)\\d\\d (49|50)\\d\\d$`));
  assert.deepEqual(clicked.slice(-2), [`uac ${ID} press 1`, `uac ${ID} release 1`]);
  await shot("session-prompt");
  await receive({ uacPrompt: { id: ID, kind: "other", version: 2, expires: Date.now() + 120_000 } });
  await page.waitForFunction(() => document.querySelector('[role="application"] img')?.src.endsWith("v=2"));
  await page.setViewportSize({ width: 390, height: 700 });
  await shot("session-prompt-phone");
  await page.setViewportSize({ width: 1280, height: 800 });
  await receive({ uacPrompt: null });
  await receive({ secureDesktop: null, permissionPrompts: true });
  await prompt.waitFor({ state: "detached" });
  await page.waitForFunction(() => document.activeElement?.tagName === "CANVAS");
  await lines();
  await page.keyboard.press("b");
  assert.deepEqual(await lines(), ["down 66", "up 66"]);

  // Everyone else hears that it waits, for whom, and what to do when it isn't turned on.
  await receive({ secureDesktop: "uac", permissionPrompts: true });
  await receive({ uacPrompt: { kind: "consent" } });
  await page.getByText("The device's owner can approve or deny it from their notifications.").waitFor();
  assert.equal(await prompt.count(), 0);
  await shot("waiting");
  await receive({ uacPrompt: { kind: "other" } });
  await page.getByText(/It needs a password or can't be read/).waitFor();
  await receive({ uacPrompt: null });
  await receive({ secureDesktop: "uac", permissionPrompts: false });
  await page.getByText(/turn on "Answer Windows permission prompts remotely"/).waitFor();
  await page.evaluate(() => clear());

  // A computer that locks in the middle of a session: its lock screen takes the picture's place, mouse and keyboard.
  const lock = page.getByRole("application", { name: /^Lock screen/ });
  const drawn = () => page.evaluate(() => { const c = document.querySelector('[aria-label^="Lock screen"] canvas'); return c && !c.hidden ? [c.width, c.height] : null; });
  await page.evaluate(() => { window.ws = undefined; session("full"); });
  await page.waitForFunction(() => window.ws?.sent.length);
  await page.evaluate(all => ws.start("full", all), all);
  await page.locator("canvas").waitFor();
  await page.locator("canvas").focus();
  await receive({ secureDesktop: "locked", permissionPrompts: true, lockNeeds: null });
  await page.getByText("Getting the lock screen.").waitFor();
  held = [];
  await receive({ lockScreen: { id: LOCK, version: 1 } });
  await lock.waitFor();
  await page.getByText("Getting the lock screen", { exact: true }).waitFor();
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label")?.startsWith("Lock screen"));
  // Pictures that come faster than they load are skipped, not queued.
  await page.waitForTimeout(100);
  for (const version of [2, 3, 4]) await receive({ lockScreen: { id: LOCK, version } });
  await page.waitForTimeout(100);
  assert.deepEqual(pictures, [["/api/devices/test/lock-screen/" + LOCK, 1]]);
  const waiting = held;
  held = undefined;
  for (const answer of waiting) await answer();
  await page.waitForFunction(() => document.querySelector('[aria-label^="Lock screen"] canvas')?.width === 1280);
  await page.waitForTimeout(200);
  assert.deepEqual(pictures.map(p => p[1]), [1, 4]);
  assert.deepEqual(await drawn(), [1280, 720]);
  assert.equal(await page.getByText("Getting the lock screen", { exact: true }).count(), 0);
  await lines();
  await page.keyboard.press("1");
  await page.keyboard.press("Enter");
  assert.deepEqual(await lines(), ["down 49", "up 49", "down 13", "up 13"].map(l => `uac ${LOCK} ${l}`));
  const area = await lock.boundingBox();
  assert.ok(Math.abs(area.width / area.height - 16 / 9) < 0.01, "it keeps its shape");
  await page.mouse.click(area.x + area.width / 4, area.y + area.height / 4);
  const tapped = await lines();
  assert.match(tapped[0], new RegExp(`^uac ${LOCK} move (249|250)\\d (249|250)\\d$`));
  assert.deepEqual(tapped.slice(-2), [`uac ${LOCK} press 1`, `uac ${LOCK} release 1`]);
  await shot("lock-screen");
  // A key held when the keyboard goes elsewhere is let go.
  await page.keyboard.down("Shift");
  await page.evaluate(() => document.activeElement.blur());
  assert.deepEqual(await lines(), [`uac ${LOCK} down 16`, `uac ${LOCK} up 16`]);
  await page.keyboard.up("Shift");
  await page.setViewportSize({ width: 390, height: 700 });
  await shot("lock-screen-phone");
  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForTimeout(100);
  const wide = await lock.boundingBox();
  assert.ok(wide.y + wide.height <= 390.5 && Math.abs(wide.width / wide.height - 16 / 9) < 0.02, `it fits a low window: ${JSON.stringify(wide)}`);
  await shot("lock-screen-phone-wide");
  await page.setViewportSize({ width: 1280, height: 800 });
  // Another lock takes its place. What still comes from the element of the one before is dropped, not sent to the new one.
  const NEXT = "c3".repeat(16);
  await lines();
  const late = await page.evaluate(id => {
    const old = document.querySelector('[aria-label^="Lock screen"]'), { x, y } = old.getBoundingClientRect();
    const press = type => old.dispatchEvent(new KeyboardEvent(type, { key: "1", code: "Digit1", keyCode: 49, bubbles: true, cancelable: true }));
    old.setPointerCapture = () => {};
    press("keydown");
    const before = ws.sent.splice(0);
    ws.receive({ lockScreen: { id, version: 1 } });
    press("keyup");
    press("keydown");
    for (const type of ["pointerdown", "pointerup"]) for (const pointerType of ["mouse", "touch"])
      old.dispatchEvent(new PointerEvent(type, { pointerId: 7, pointerType, button: 0, clientX: x + 5, clientY: y + 5, bubbles: true, cancelable: true }));
    return [before, ws.sent.splice(0)];
  }, NEXT);
  assert.deepEqual(late, [[`uac ${LOCK} down 49`], []]);
  await page.waitForTimeout(700);
  assert.deepEqual(await lines(), [], "nor from a gesture that ends later");
  await lock.focus();
  await page.keyboard.press("3");
  assert.deepEqual(await lines(), [`uac ${NEXT} down 51`, `uac ${NEXT} up 51`]);
  await receive({ lockScreen: { id: LOCK, version: 4 } });
  await page.waitForFunction(() => document.querySelector('[aria-label^="Lock screen"] canvas')?.width === 1280);
  // A picture that didn't arrive is asked for again.
  failOnce = true;
  pictures.length = 0;
  await receive({ lockScreen: { id: LOCK, version: 5 } });
  await page.waitForTimeout(1500);
  assert.deepEqual(pictures.map(p => p[1]), [5, 5]);
  await lock.focus();
  await receive({ lockScreen: null });
  await receive({ secureDesktop: null, permissionPrompts: true, lockNeeds: null });
  await lock.waitFor({ state: "detached" });
  await page.waitForFunction(() => document.activeElement?.tagName === "CANVAS");
  await lines();
  await page.keyboard.press("b");
  assert.deepEqual(await lines(), ["down 66", "up 66"], "the desktop has the keyboard again");
  await page.evaluate(() => clear());

  // Locked before anyone connects: a session without a picture, which gets one once the computer is unlocked.
  await page.evaluate(() => { Object.defineProperty(navigator, "maxTouchPoints", { value: 5 }); window.ws = undefined; session("full"); });
  await page.waitForFunction(() => window.ws?.sent.length);
  await page.evaluate(all => ws.intro("full", all, { secureDesktop: "locked" }), all);
  await receive({ secureDesktop: "locked", permissionPrompts: true, lockNeeds: null });
  await page.getByText("Connected", { exact: true }).waitFor();
  await receive({ lockScreen: { id: LOCK, version: 1 } });
  await lock.locator("canvas").waitFor();
  await lines();
  await page.keyboard.press("2");
  assert.deepEqual(await lines(), [`uac ${LOCK} down 50`, `uac ${LOCK} up 50`]);
  // A phone's keyboard types into it too. A word begun before another lock screen came is dropped with it.
  await page.evaluate(() => {
    const field = document.querySelector("[data-touch-keyboard]");
    window.compose = (type, text) => {
      if (text !== undefined) field.value += text;
      field.dispatchEvent(type === "input" ? new InputEvent("input", { bubbles: true }) : new CompositionEvent(type, { bubbles: true }));
    };
    field.focus();
  });
  const compose = async (between = async () => {}) => {
    await page.evaluate(() => { compose("compositionstart"); compose("input", "12"); });
    await between();
    await page.evaluate(() => compose("compositionend"));
    return lines();
  };
  const typed = id => ["down 49", "up 49", "down 50", "up 50"].map(l => `uac ${id} ${l}`);
  assert.deepEqual(await compose(), typed(LOCK));
  assert.deepEqual(await compose(() => receive({ lockScreen: { id: NEXT, version: 1 } })), []);
  assert.deepEqual(await compose(), typed(NEXT), "and the next word is whole");
  assert.deepEqual(await compose(() => receive({ lockScreen: null })), [], "nor does the desktop get it");
  await receive({ lockScreen: { id: LOCK, version: 1 } });
  await lock.locator("canvas").waitFor();
  await page.waitForTimeout(1200);
  await receive({ lockScreen: null });
  await receive({ secureDesktop: null, permissionPrompts: true, lockNeeds: null });
  await page.getByText("Starting the picture", { exact: true }).waitFor();
  await shot("lock-screen-over");
  await page.evaluate(() => ws.frame());
  await page.getByText("Starting the picture", { exact: true }).waitFor({ state: "detached" });
  await page.getByText("640 x 360").first().waitFor();

  // Everyone who can't use it hears what is missing, instead of a dead end.
  for (const [needs, expected] of [["setting", /turn on "Use the lock screen remotely"/], ["helper", /"Answer Windows permission prompts remotely" and then "Use the lock/],
    ["update", /update Remote Connect on that computer/], ["access", /connect again with it to unlock it/], ["control", /Only the person in control/]]) {
    await receive({ secureDesktop: "locked", permissionPrompts: true, lockNeeds: needs });
    await page.getByText(expected).waitFor();
    assert.equal(await lock.count(), 0);
    if (needs === "helper" || needs === "access") await shot("locked-" + needs);
  }
  await page.setViewportSize({ width: 390, height: 700 });
  await receive({ secureDesktop: "locked", permissionPrompts: true, lockNeeds: "helper" });
  await shot("locked-helper-phone");
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.evaluate(() => clear());

  // The owner's notification.
  await page.evaluate(() => bell());
  await page.getByRole("button", { name: "Notifications, 1 unread" }).click();
  await page.getByAltText(/^The Windows permission prompt on the device/).waitFor();
  await page.waitForFunction(() => document.querySelector("li img")?.naturalWidth > 0);
  await shot("notification");
  asked.length = 0;
  await page.getByRole("button", { name: "Deny", exact: true }).click();
  await page.waitForFunction(() => !document.querySelector("li button[disabled]"));
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await page.waitForTimeout(200);
  assert.deepEqual(asked.filter(([path]) => path.endsWith("/prompt")), [["/api/devices/test/prompt", { id: ID, approve: false }], ["/api/devices/test/prompt", { id: ID, approve: true }]]);
  await page.evaluate(() => clear());

  // The code.
  await page.evaluate(() => code());
  await page.getByRole("button", { name: "Enter code" }).click();
  const turnOn = page.getByRole("button", { name: "Turn on" });
  await page.getByLabel("Code").fill("abcd efgh");
  assert.ok(await turnOn.isDisabled());
  await page.getByLabel("Code").fill("abcd efgh jkmn");
  refuse = "That code doesn't match. Check it on the computer.";
  asked.length = 0;
  await turnOn.click();
  await page.getByText(refuse ?? "That code doesn't match. Check it on the computer.").waitFor();
  await shot("code");
  await turnOn.click();
  await page.getByRole("dialog").waitFor({ state: "detached" });
  assert.equal(asked.length, 2);
  assert.deepEqual(asked[1], ["/api/devices/test/permission-prompts", { code: "abcd efgh jkmn" }]);
  assert.deepEqual(errors, []);
  console.log("Permission prompts on the page passed.");
} finally {
  await browser.close();
}
