// Run with node apps/dashboard/tests/permission-prompts.mjs. No host, helper or dashboard account required.
// Covers Windows permission prompts on the page: the prompt over an Administrative session, what others are told, the
// owner's notification and the code. PROMPT_CAPTURE=<dir> saves screenshots.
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
const note = { id: "n1", key: "uac:" + ID, ref: ID, kind: "approval", deviceId: "test", state: "pending", title: "Windows asks for permission on Office PC", body: "A program wants to make changes to this device.", createdAt: Date.now(), read: false };
const browser = await chromium.launch({ headless: true, executablePath: process.env.REMOTE_CHROMIUM });
try {
  const page = await browser.newPage({ reducedMotion: "reduce", viewport: { width: 1280, height: 800 } });
  const errors = [], asked = [];
  let refuse;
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
      start(access, permissions) {
        this.receive({ access, codec: "h264", displayId: 0, permissions, sessionId: "s1" });
        this.onmessage({ data: new Uint8Array(20001).fill(1).buffer });
      }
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
