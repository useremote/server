// Run with node dashboard/tests/viewer.mjs. No host or dashboard account required.
// Covers the stream transport (requested and granted access, permissions, approval, retries), adaptation,
// personal controls, statistics, and the per-frame cost of the viewer. VIEWER_CAPTURE=<dir> saves screenshots.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const bundle = await build({
  absWorkingDir: root, bundle: true, write: false, metafile: true, jsx: "automatic", jsxImportSource: "preact",
  alias: { react: "preact/compat", "react-dom": "preact/compat", "react-dom/client": "preact/compat/client", "react/jsx-runtime": "preact/jsx-runtime" },
  define: { "process.env.NODE_ENV": '"production"' },
  stdin: { resolveDir: root, contents: `
    import { render, h } from "preact";
    import { SessionPage } from "./src/pages/session";
    import { connectBackend } from "./src/lib/backend";
    import { connectStream, mountStream, selectDisplay } from "./src/lib/stream";
    import { timing } from "./src/lib/stream-adapt";
    import { WebGlRenderer } from "../engine/backend/headless/stream/renderers/WebGlRenderer.js";
    import { getState, setState } from "./src/lib/store";
    import { defaultDeviceSettings, defaultSessionSettings } from "./src/lib/types";
    connectBackend({ mountStream });
    const device = { id: "test", name: "Office PC", type: "desktop", access: "full", path: "Relayed",
      settings: defaultDeviceSettings, health: { virtualDisplay: { state: "on", modes: [], screens: [
        { id: 7, stream: 0, virtualized: true, x: 0, y: 0, width: 1920, height: 1080, hz: 60, rotation: 0 },
        { id: 4, stream: 2, virtualized: false, x: 1920, y: 0, width: 1920, height: 1080, hz: 60, rotation: 0 }
      ] } }, displays: [
        { id:"0", label:"Desk", virtual:true, x:0, y:0, width:1920, height:1080, rotation:0 },
        { id:"2", label:"Wide", virtual:false, x:1920, y:0, width:1920, height:1080, rotation:0 }] };
    setState({ me: { id: "owner", name: "Owner", initials: "O", email: "o@example.test", role: "User" }, devices: [device], sessionDefaults: defaultSessionSettings });
    // Headless draws without a GPU: the plain canvas, except where a test brings its own renderer.
    WebGlRenderer.create = async () => { throw new Error("no GPU"); };
    // A computer with a mouse until a test turns the page into a phone.
    const media = window.matchMedia.bind(window);
    window.phone = false;
    window.matchMedia = query => query === "(pointer: coarse)" ? { matches: window.phone } : media(query);
    Object.defineProperty(navigator, "maxTouchPoints", { get: () => window.phone ? 1 : 0 });
    window.timing = timing;
    window.WebGlRenderer = WebGlRenderer;
    window.setState = setState;
    window.connectBackend = connectBackend;
    window.mountStream = mountStream;
    window.getDevice = () => getState().devices[0];
    window.setOwner = owner => setState(s => ({ me: { ...s.me, role: owner ? "Owner" : "User", primaryOwner: owner } }));
    window.defaults = defaultSessionSettings;
    window.settings = () => getState().sessionSettings.test ?? getState().sessionDefaults;
    window.stats = () => getState().streamStats.test;
    window.selectDisplay = selectDisplay;
    window.connect = (access, phases) => connectStream("test", access, undefined, p => phases?.push(p));
    const app = document.getElementById("root");
    window.mount = access => render(h(SessionPage, {id:"test", requestedAccess: access}), app);
    window.unmount = () => render(null, app);
  ` },
});
// Compile the CSS from this test's sources using the production build's Tailwind inputs.
const require = createRequire(import.meta.url);
const tailwind = resolve(dirname(require.resolve("@tailwindcss/cli/package.json")), "dist/index.mjs");
const kumoSources = Object.keys(bundle.metafile.inputs).filter(file => file.includes("node_modules/@cloudflare/kumo/dist/"));
const css = execFileSync(process.execPath, [tailwind, "-i", "-", "-o", "-", "--minify"], {
  cwd: root, encoding: "utf8",
  input: ['@import "./src/app.css";', ...kumoSources.map(file => `@source "./${file}";`)].join("\n"),
});
const all = { input: true, elevated: true, displays: true, clipboard: false, files: false, audio: true };
const browser = await chromium.launch({ headless: true, executablePath: process.env.REMOTE_CHROMIUM });
viewerChecks: try {
  const page = await browser.newPage({ reducedMotion: "reduce", hasTouch: true });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(8000);
  await page.route("https://viewer.test/**", route => route.fulfill({ contentType: "text/html",
    body: '<!doctype html><html lang="en" data-mode="dark" data-theme="kumo"><body><div id="root"></div></body></html>' }));
  await page.goto("https://viewer.test/");
  await page.addStyleTag({ content: css });
  await page.evaluate(() => {
    window.sockets = [];
    window.configured = 0;
    window.autoPong = undefined;
    const picture = new OffscreenCanvas(640, 360).getContext("2d").canvas;
    // connectStream asks the browser what it decodes before it opens the socket.
    window.opened = async () => {
      const n = sockets.length;
      while (sockets.length === n) await new Promise(r => setTimeout(r, 5));
      return ws;
    };
    window.WebSocket = class {
      static OPEN = 1;
      readyState = 1;
      sent = [];
      constructor() { sockets.push(this); window.ws = this; queueMicrotask(() => this.onopen()); }
      send(text) {
        this.sent.push(text);
        if (text === "ping" && autoPong !== undefined) setTimeout(() => this.readyState === 1 && this.receive({ pong: true }), autoPong);
      }
      close(code) { this.closeCode = code; this.readyState = 3; }
      get hello() { return JSON.parse(this.sent[0]); }
      receive(message) { this.onmessage({ data: JSON.stringify(message) }); }
      frame() { this.onmessage({data:new Uint8Array(125001).fill(1).buffer}); }
      start(access, permissions) { this.receive({access, codec:"h264", displayId:0, permissions, sessionId:"s1"}); this.frame(); }
      drop(code) { this.readyState = 3; this.onclose({code}); }
    };
    window.AudioDecoder = undefined;
    window.VideoDecoder = class {
      decodeQueueSize = 0;
      static isConfigSupported(config) { return Promise.resolve({ supported: true, config }); }
      constructor({output, error}) { this.output = output; window.failDecoder = error; }
      configure(config) { configured++; window.activeCodec = config.codec; }
      reset() {}
      decode(chunk) { this.output(new VideoFrame(picture, { timestamp: chunk.timestamp })); }
      close() {}
    };
  });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  // Pings go out every second on their own, so they are left out of comparisons.
  const sent = () => page.evaluate(() => ws.sent.filter(x => x !== "ping"));
  const sockets = () => page.evaluate(() => sockets.length);

  async function checkColor() {
    // A linked host describes the actual profile before the first encoded keyframe.
    await page.evaluate(() => {
      localStorage.removeItem("remote.codec_failed");
      setState({ me: { id: "owner", name: "Owner", initials: "O", username: "owner", role: "Owner", primaryOwner: true },
        devices: [{ ...getDevice(), health: { enabled: true } }] });
    });
    const advanced = await sockets();
    await page.evaluate(() => mount("full"));
    await page.waitForFunction(n => sockets.length === n + 1, advanced);
    assert.ok(await page.evaluate(() => ws.hello.decoders.hevcHdr && ws.hello.decoders.hevc444));
    await page.evaluate(all => {
      ws.receive({ access: "full", codec: "hevc", permissions: all, sessionId: "advanced" });
      ws.receive({ colorFormat: "hdr" });
      ws.frame();
    }, all);
    await page.locator("canvas").waitFor();
    assert.match(await page.evaluate(() => activeCodec), /^hev1[.]2[.]/);
    await page.evaluate(() => { ws.receive({ colorFormat: "444" }); ws.frame(); });
    assert.match(await page.evaluate(() => activeCodec), /^hev1[.]4[.]/);
    await page.evaluate(() => failDecoder());
    await page.waitForFunction(n => sockets.length === n + 2, advanced);
    assert.equal(await page.evaluate(() => ws.hello.decoders.hevc444), undefined);
    await page.evaluate(all => ws.start("full", all), all);
    await page.locator("canvas").waitFor();
    assert.match(await page.evaluate(() => activeCodec), /^avc1[.]/);
    await page.evaluate(() => unmount());
  }

  if (process.argv.includes("--color")) {
    await checkColor();
    assert.deepEqual(errors, []);
    console.log("Viewer color checks passed");
    break viewerChecks;
  }

  await page.evaluate(() => localStorage.setItem("remote.monitors.test", "{}"));
  // Loading: the page says it is connecting until the first picture.
  await page.evaluate(() => mount("user"));
  await page.getByRole("status").getByText("Connecting").waitFor();
  await page.waitForFunction(() => window.ws);
  assert.equal(await page.evaluate(() => ws.hello.access), "user", "the handshake carries the mode asked for");
  await page.evaluate(all => ws.start("user", all), all);
  await page.locator("canvas").waitFor();
  assert.equal(await page.getByText("Connecting").count(), 0);
  assert.equal(await page.locator("canvas").getAttribute("data-decoded-size"), "640x360");

  assert.equal(await page.evaluate(() => localStorage.getItem("remote.monitors.test")), null);
  assert.equal("touch" in await page.evaluate(() => ws.hello), false, "the stream no longer announces a touch screen");

  // The top bar: the device icon, its name and state, then the stream numbers. Nothing else on the left.
  {
    const bar = page.locator("header");
    await page.waitForFunction(() => /fps/.test(document.querySelector("header")?.textContent ?? ""));
    const left = await bar.evaluate(h => [...h.children].slice(0, 4).map(c => c.textContent?.trim()));
    assert.deepEqual(left.slice(0, 3), ["", "Office PC", "Connected"], "device icon, name and state");
    assert.match(left[3], /\d+ x \d+.*\d+ fps/, "then resolution and frame rate");
    const text = await bar.textContent();
    for (const gone of ["Relayed", "Dashboard", "RTT", "Remote", "Stable", "Beta", "Dev"]) assert.equal(text.includes(gone), false, `the bar no longer shows ${gone}`);
    // Every button on the right is one step from the next. Only the two dividers add room.
    const gaps = await bar.evaluate(h => {
      // The group sits inside the `contents` wrapper that keeps the access timer and the buttons together.
      const group = h.querySelector('button[aria-label="Select monitor"]').closest("div.flex.items-center.gap-1");
      const boxes = [...group.querySelectorAll("button")].filter(el => el.offsetWidth && el.offsetHeight && !el.closest("[data-base-ui-portal]")).map(el => el.getBoundingClientRect()).sort((a, b) => a.left - b.left);
      return boxes.slice(1).map((b, i) => Math.round(b.left - boxes[i].right));
    });
    assert.equal(gaps.filter(g => g > 4).length, 2, `two dividers, got gaps ${gaps}`);
    assert.ok(gaps.every(g => g === 4 || g === 17), `buttons sit one step apart: ${gaps}`);
    assert.equal(await bar.locator("span.h-5.w-px").count(), 2, "the bar keeps its two dividers");
    // The area around the picture is plain black.
    const screen = page.getByRole("application");
    assert.deepEqual(await screen.evaluate(el => [getComputedStyle(el).backgroundColor, getComputedStyle(el).backgroundImage]), ["rgb(0, 0, 0)", "none"]);
  }
  if (process.env.VIEWER_CAPTURE) await page.screenshot({path: resolve(process.env.VIEWER_CAPTURE, "toolbar.png")});

  // Monitors and input under the granted permissions.
  const picker = page.getByRole("button", {name:"Select monitor"});
  await picker.focus();
  await page.keyboard.press("Enter");
  await page.getByText("Primary monitor", {exact:true}).waitFor();
  await page.getByText("Wide", {exact:true}).click();
  assert.ok((await sent()).includes("display 2"));
  assert.equal(await page.evaluate(() => stats().displayId), 0);
  await page.evaluate(() => {
    selectDisplay("test","7");
    selectDisplay("test","2\ndown 1");
    ws.receive({displayId:2});
    ws.frame();
  });
  await page.evaluate(() => ws.receive({ pong: true, hostRttMs: 12 }));
  await page.waitForFunction(() => {
    if (stats().telemetry?.rttMs !== undefined && stats().fps >= 1) return true;
    ws.frame();
    return false;
  }, undefined, { polling: 100 });
  const stats = await page.evaluate(() => window.stats());
  assert.equal(stats.displayId, 2);
  assert.equal(stats.access, "user");
  assert.deepEqual(stats.permissions, all);
  assert.ok(stats.fps >= 1);
  assert.ok(parseFloat(stats.bitrate) > 0);
  assert.ok(stats.latencyMs >= 0);
  assert.equal(stats.telemetry.hostRttMs, 12);
  assert.equal(stats.droppedFrames, "0");
  assert.equal(stats.hardwareDecode, true);
  assert.ok(stats.startupMs >= 0);
  assert.equal(await page.evaluate(() => configured), 1);
  assert.deepEqual((await sent()).filter(x => x.startsWith("display")), ["display 2"]);
  await page.evaluate(() => { autoPong = 12; ws.receive({ pong: true, hostRttMs: 12 }); });
  // Who is in the session: whoever may end someone's session can disconnect them, and the controller lets viewers in.
  {
    const asked = [];
    await page.route("**/api/sessions/**", async route => { asked.push([route.request().method(), new URL(route.request().url()).pathname, route.request().postData()]); await route.fulfill({ status: 204 }); });
    const people = (you, ends) => page.evaluate(([you, ends]) => ws.receive({ restricted: false, participants: [{ id: "s1", name: "Matthew", seat: "control" }, { id: "s2", name: "Bartholomew Featherstonehaugh-Cholmondeley", seat: "view" }, { id: "s3", name: "Bo", seat: "view" }]
      .map(p => ({ ...p, you: p.id === you || undefined, ends: ends.includes(p.id) || undefined })) }), [you, ends]);
    await people("s1", ["s2", "s3"]);
    await page.getByRole("button", { name: "3 in this session" }).click();
    const panel = page.getByRole("dialog");
    await panel.getByText("Bo", { exact: true }).waitFor();
    assert.equal(await panel.getByText("Bo", { exact: true }).evaluate(el => { let o = 1; for (let e = el; e; e = e.parentElement) o *= Number(getComputedStyle(e).opacity); return o; }), 1, "names aren't dimmed");
    if (process.env.VIEWER_CAPTURE) await page.screenshot({path: resolve(process.env.VIEWER_CAPTURE, "people-control.png")});
    assert.equal(await panel.getByRole("button", { name: /^Disconnect/ }).count(), 2, "not yourself");
    await panel.getByRole("button", { name: "Disconnect Bo" }).click();
    await page.waitForFunction(() => !document.querySelector('[aria-label="Allow more viewers"]').hasAttribute("data-disabled"));
    await panel.getByRole("switch", { name: "Allow more viewers" }).click();
    await page.waitForTimeout(100);
    assert.deepEqual(asked, [["DELETE", "/api/sessions/s3", null], ["POST", "/api/sessions/s1/viewers", '{"allow":false}']]);
    await people("s3", []);
    await panel.getByText("Bo (you)").waitFor();
    assert.equal(await panel.getByRole("button", { name: /^Disconnect/ }).count() + await panel.getByRole("switch").count(), 0, "a viewer only sees who is there");
    if (process.env.VIEWER_CAPTURE) await page.screenshot({path: resolve(process.env.VIEWER_CAPTURE, "people-watching.png")});
    await page.keyboard.press("Escape");
    await page.evaluate(() => ws.receive({ participants: [] }));
    await page.unroute("**/api/sessions/**");
  }
  // The monitor groups and display management controls.
  await page.evaluate(() => setOwner(true));
  await picker.click();
  const menu = page.getByRole("menu");
  await menu.getByText("Add virtual display", { exact:true }).waitFor();
  assert.equal(await page.getByText("Advanced", { exact:true }).count(), 0);
  assert.deepEqual(await menu.getByRole("group").evaluateAll(groups => groups.map(g => g.getAttribute("aria-labelledby") && document.getElementById(g.getAttribute("aria-labelledby")).textContent)), ["Monitors", "Virtual displays"]);
  const order = await menu.getByText(/^(Primary monitor|Wide|Virtual display 1|Add virtual display)$/).evaluateAll(els =>
    els.map(el => [el.textContent, el.getBoundingClientRect().top]));
  assert.deepEqual(order.map(x => x[0]), ["Primary monitor", "Wide", "Virtual display 1", "Add virtual display"]);
  assert.deepEqual(order.map(x => x[1]), [...order.map(x => x[1])].sort((a, b) => a - b), "listed top to bottom in that order");
  const wide = await menu.getByText("Wide", { exact:true }).boundingBox();
  const virtualTitle = await menu.getByText("Virtual displays", { exact:true }).boundingBox();
  assert.ok(wide.y < virtualTitle.y && virtualTitle.y < (await menu.getByText("Virtual display 1", { exact:true }).boundingBox()).y, "physical first, then the virtual group");
  const x = menu.getByRole("button", { name: /delete Virtual display 1/i });
  const rowBox = await menu.locator("[data-monitor-row]").boundingBox();
  const xBox = await x.boundingBox();
  assert.ok(rowBox.x + rowBox.width - (xBox.x + xBox.width) < 16, "the remove control is at the row's right edge");
  assert.equal(await menu.getByRole("button", { name: /Delete/ }).count(), 1, "only a virtual display can be removed");
  // The checkmark of the streamed monitor sits to the left of its name.
  {
    const wide = menu.getByRole("menuitem", { name: "Wide" });
    assert.equal(await wide.getAttribute("aria-current"), "true");
    const check = await wide.locator("svg").boundingBox();
    const name = await wide.getByText("Wide", { exact: true }).boundingBox();
    assert.ok(check.x + check.width <= name.x, "the checkmark is left of the monitor name");
    assert.equal(await menu.getByRole("menuitem", { name: "Virtual display 1" }).getAttribute("aria-current"), null);
  }
  if (process.env.VIEWER_CAPTURE) await page.screenshot({path: resolve(process.env.VIEWER_CAPTURE, "monitor-menu.png")});

  // Quick edits of a virtual display, from its row. Edit is a button of its own, left of Delete.
  {
    const edit = menu.getByRole("button", { name: "Edit Virtual display 1" });
    const editBox = await edit.boundingBox();
    assert.ok(editBox.x + editBox.width <= xBox.x, "Edit sits left of Delete");
    assert.equal(await menu.getByRole("button", { name: /^Edit/ }).count(), 1, "only a virtual display can be edited");
    await edit.click();
    const dialog = page.getByRole("dialog", { name: "Edit Virtual display 1" });
    await dialog.waitFor();
    assert.equal(await page.getByRole("menu").count(), 0, "the menu closes behind the popup");
    assert.equal(await dialog.getByRole("combobox", { name: "Resolution" }).textContent(), "1920 × 1080");
    assert.equal(await dialog.getByRole("combobox", { name: "Refresh rate" }).textContent(), "60 Hz");
    assert.equal(await dialog.getByRole("combobox", { name: "Orientation" }).textContent(), "Landscape");
    assert.equal(await dialog.getByRole("button", { name: "Apply" }).isDisabled(), true, "nothing to apply yet");
    if (process.env.VIEWER_CAPTURE) await page.screenshot({path: resolve(process.env.VIEWER_CAPTURE, "monitor-edit.png")});
    assert.equal(await dialog.getByRole("button", { name: "Advanced" }).count(), 0, "the popup holds everything it edits");
    // A bad custom size cannot be applied.
    await dialog.getByRole("combobox", { name: "Resolution" }).click();
    await page.getByRole("option", { name: "Custom" }).click();
    const size = dialog.getByRole("textbox", { name: "Resolution, custom size" });
    const apply = dialog.getByRole("button", { name: "Apply" });
    await size.fill("100 x 100");
    assert.equal(await apply.isDisabled(), true);
    // A virtual display is remade only at an even size.
    await size.fill("1601 x 900");
    assert.equal(await apply.isDisabled(), true, "an odd width cannot be applied");
    assert.match(await dialog.getByText(/even number of pixels/).textContent(), /even number of pixels on each side/);
    await size.fill("2560 x 1440");
    assert.equal(await apply.isDisabled(), false, "a custom size can be applied");
    // A refresh rate from the list, or typed in inside the host's bounds.
    await dialog.getByRole("combobox", { name: "Refresh rate" }).click();
    await page.getByRole("option", { name: "144 Hz" }).click();
    assert.equal(await dialog.getByRole("combobox", { name: "Refresh rate" }).textContent(), "144 Hz");
    await dialog.getByRole("combobox", { name: "Refresh rate" }).click();
    await page.getByRole("option", { name: "Custom" }).click();
    const hz = dialog.getByRole("spinbutton", { name: "Refresh rate, custom" });
    for (const bad of ["300", "12", "59.94", ""]) {
      await hz.fill(bad);
      assert.equal(await apply.isDisabled(), true, `${bad || "an empty rate"} cannot be applied`);
    }
    await hz.fill("300");
    if (process.env.VIEWER_CAPTURE) await page.screenshot({path: resolve(process.env.VIEWER_CAPTURE, "monitor-edit-custom-invalid.png")});
    assert.match(await dialog.getByText(/from 24 to 240/).textContent(), /Enter a whole number from 24 to 240/);
    await hz.fill("100");
    assert.equal(await apply.isDisabled(), false);
    // Size, refresh rate and orientation go out in one change.
    await dialog.getByRole("combobox", { name: "Orientation" }).click();
    await page.getByRole("option", { name: "Portrait" }).click();
    if (process.env.VIEWER_CAPTURE) await page.screenshot({path: resolve(process.env.VIEWER_CAPTURE, "monitor-edit-custom.png")});
    await apply.click();
    await dialog.waitFor({ state: "detached" });
    assert.equal((await sent()).at(-1), "virtual edit " + JSON.stringify({ arrange: [{ id: 7, virtualized: true, x: 0, y: 0, width: 1440, height: 2560, hz: 100, rotation: 1 }] }));
    // The picker waits for the host before it takes another change.
    await page.waitForFunction(() => !document.querySelector('[aria-label="Select monitor"][aria-expanded="true"]'));
    await page.waitForTimeout(2400);
    await picker.click();
    await menu.waitFor();
  }
  const trashColor = () => x.locator("svg").evaluate(icon => getComputedStyle(icon).color);
  const idleColor = await trashColor();
  const initialEdits = (await sent()).filter(line => line.startsWith("virtual edit")).length;
  await x.click();
  assert.equal(await x.getAttribute("aria-label"), "Click again to delete Virtual display 1");
  assert.equal((await sent()).filter(line => line.startsWith("virtual edit")).length, initialEdits);
  assert.notEqual(await trashColor(), idleColor, "the armed icon changes color");
  if (process.env.VIEWER_CAPTURE) await page.screenshot({path: resolve(process.env.VIEWER_CAPTURE, "monitor-delete-armed.png")});
  await menu.getByText("Wide", { exact: true }).hover();
  assert.equal(await x.getAttribute("aria-label"), "Delete Virtual display 1");
  await x.click();
  await page.waitForFunction(() => document.querySelector('button[aria-label="Delete Virtual display 1"]'));
  assert.equal((await sent()).filter(line => line.startsWith("virtual edit")).length, initialEdits);
  await x.tap();
  assert.equal(await x.getAttribute("aria-label"), "Click again to delete Virtual display 1");
  assert.notEqual(await trashColor(), idleColor, "the armed icon also changes color on touch");
  await x.tap();
  assert.equal((await sent()).at(-1), "virtual edit " + JSON.stringify({ remove:7 }));
  assert.equal(await menu.count(), 1, "removing keeps the menu open");
  await menu.getByText("Add virtual display", { exact:true }).click();
  assert.equal((await sent()).at(-1), "virtual edit " + JSON.stringify("add"));
  // The member menu hides display management.
  await page.evaluate(() => setOwner(false));
  await picker.click();
  await menu.getByText("Wide", { exact:true }).waitFor();
  assert.equal(await menu.getByText("Add virtual display", { exact:true }).count(), 0);
  assert.equal(await menu.getByRole("button", { name: /Delete/ }).count(), 0);
  await page.keyboard.press("Escape");
  await page.evaluate(() => setOwner(true));

  // A failed driver disables Add and points to the local recovery action.
  {
    const healthy = await page.evaluate(() => getDevice());
    await page.evaluate(() => setState(s => ({ devices: s.devices.map(d => ({ ...d, displays: d.displays.filter(x => !x.virtual),
      health: { ...d.health, virtualDisplay: { ...d.health.virtualDisplay, screens: d.health.virtualDisplay.screens.filter(x => !x.virtualized),
        state: "unavailable", driver: "failed", restart: true, reason: "The driver stopped working." } } })) })));
    await picker.click();
    const add = menu.getByRole("menuitem", { name: "Add virtual display" });
    await add.waitFor();
    assert.equal(await add.getAttribute("aria-disabled"), "true");
    assert.equal(await add.innerText(), "Add virtual display");
    const reason = "The driver stopped. Restart it in Remote Connect on the computer.";
    await page.waitForFunction(text => [...document.querySelectorAll("[role=menuitem]")].some(el => el.getAttribute("aria-description") === text), reason);
    await add.hover();
    await page.getByText(reason, { exact: true }).waitFor();
    assert.equal(await add.getAttribute("aria-description"), reason);
    assert.equal(await menu.getByRole("menuitem", { name: "Restart driver" }).count(), 0);
    if (process.env.VIEWER_CAPTURE) await page.screenshot({path: resolve(process.env.VIEWER_CAPTURE, "monitor-driver-failed.png")});
    await page.keyboard.press("Escape");
    await page.evaluate(healthy => setState(s => ({ devices: s.devices.map(d => ({ ...d, displays: healthy.displays, health: healthy.health })) })), healthy);
  }

  await page.locator("canvas").press("a");
  assert.ok((await sent()).includes("down 65"));

  // A live revoke: input stops at once and nothing is sent, not even releases. A grant brings it back.
  await page.evaluate(all => ws.receive({ permissions: { ...all, input: false, displays: false } }), all);
  const before = (await sent()).length;
  await page.locator("canvas").press("b");
  await page.locator("canvas").click();
  await page.evaluate(() => selectDisplay("test", "0"));
  assert.equal((await sent()).length, before, "nothing crosses after a revoke");
  assert.equal(await page.evaluate(() => stats().permissions.input), false);
  await picker.click();
  await page.getByRole("menu").waitFor();
  assert.equal(await page.getByText("Add virtual display", { exact:true }).getAttribute("aria-disabled"), "true");
  {
    const add = page.getByRole("menuitem", { name: "Add virtual display" });
    await add.hover();
    await page.getByText("Display changes are not allowed.", { exact: true }).filter({ visible: true }).waitFor();
    assert.equal(await add.getAttribute("aria-description"), "Display changes are not allowed.");
  }
  assert.equal(await page.getByRole("button", { name: "Delete Virtual display 1" }).isDisabled(), true);
  assert.equal(await page.getByRole("button", { name: "Edit Virtual display 1" }).isDisabled(), true);
  await page.keyboard.press("Escape");
  await page.evaluate(all => ws.receive({ permissions: all }), all);
  await page.locator("canvas").press("c");
  assert.ok((await sent()).includes("down 67"));
  await page.evaluate(() => setOwner(false));

  // Statistics show measurements and reveal host counters only for the owner.
  {
    await page.getByRole("button",{name:"Statistics", exact:true}).click();
    const simple = page.getByTestId("stats-simple");
    await simple.waitFor();
    const row = label => page.getByText(label, { exact: true }).locator("xpath=following-sibling::dd").textContent();
    for (const label of ["Connection", "Round trip", "Picture", "Smoothness"]) await simple.getByText(label, { exact: true }).waitFor();
    assert.match(await row("Connection"), /^\d+(\.\d+)? Mbps$/);
    assert.match(await row("Round trip"), /^\d+ ms$/);
    assert.match(await row("Picture"), /^640 × 360, H\.264$/);
    assert.match(await row("Smoothness"), /^\d+ FPS$/);
    if (process.env.VIEWER_CAPTURE) await page.screenshot({path: resolve(process.env.VIEWER_CAPTURE, "viewer-stats-simple.png")});
    assert.equal(await page.getByText("Dropped frames", { exact: true }).count(), 0);
    await page.getByRole("switch", { name:"Advanced" }).click();
    await page.getByText("Dropped frames", { exact: true }).waitFor();
    assert.equal(await page.getByText("Host capture", { exact: true }).count(), 0);
    assert.equal(await page.getByText("Host encode", { exact: true }).count(), 0);
    // Host engine statistics: only the owner asks, about once a second while the overlay is open.
    await page.waitForTimeout(1200);
    assert.ok(!(await sent()).includes("stats"), "only the owner polls the engine");
    // Same person, now the owner: stream choices are kept per person, so a different id would reload them and close this panel.
    await page.evaluate(() => setState(s => ({ me: { ...s.me, role: "Owner", primaryOwner: true } })));
    await page.getByText("Host encode", { exact: true }).waitFor();
    assert.equal(await row("Host encode"), "—");
    await page.waitForFunction(() => ws.sent.includes("stats"));
    await page.evaluate(() => ws.receive({ engineStats: { version: 1, displayId: 2, windowMs: 1000, captured: 3000, encoded: 3010,
      capturedFps: 59.6, encodedFps: 60, captureMissed: 7, captureDuplicates: 0, captureTimeouts: 3, encodedRepeats: 10,
      preEncodeDrops: 1, cadenceSkips: 1, encoderDrops: 2, encoderQueueOverflows: 4, encoderQueueDepth: 1, encodeSamples: 60,
      encodeMsAvg: 3.24, encodeMsP95: 5.06, hostInputToEncodeMs: 21.5 } }));
    await page.getByText("3.2 ms", { exact: true }).waitFor();
    assert.equal(await row("Host input to encode"), "21.5 ms");
    assert.equal(await row("Host capture"), "60 FPS");
    assert.equal(await row("Host encoder drops"), "2");
    // A malformed report changes nothing; missing measurements show a dash.
    await page.evaluate(() => ws.receive({ engineStats: { version: 1, displayId: 2, encodedFps: "fast" } }));
    assert.equal(await row("Host input to encode"), "21.5 ms");
    if (process.env.VIEWER_CAPTURE) await page.screenshot({path: resolve(process.env.VIEWER_CAPTURE,"viewer-stats.png")});
    await page.getByRole("switch", { name:"Advanced" }).click();
    await simple.waitFor();
    await page.getByRole("button",{name:"Close statistics"}).click();
    await page.evaluate(() => setState({ me: null }));
  }

  // 4005: access changed. The retry asks for no more than was granted, and the server may lower it.
  await page.evaluate(() => ws.drop(4005));
  await page.getByText(/Connection lost/).waitFor();
  await page.waitForFunction(() => sockets.length === 2);
  assert.equal(await page.evaluate(() => ws.hello.access), "user");
  await page.evaluate(all => ws.start("view", { ...all, input: false, elevated: false }), all);
  await page.locator("canvas").waitFor();
  const quiet = (await sent()).length;
  await page.locator("canvas").press("a");
  assert.equal((await sent()).length, quiet, "view only sends no input");
  assert.equal(await page.getByRole("button", { name: "Lock mouse" }).isDisabled(), true, "view only cannot lock the mouse");
  await page.evaluate(() => ws.drop(4012));
  await page.getByText(/Connection lost/).waitFor();
  assert.equal(await page.evaluate(() => window.stats().fps), undefined);
  await page.waitForFunction(() => sockets.length === 3);
  assert.equal(await page.evaluate(() => ws.hello.access), "view", "retries keep the lowered mode");
  // An intro granting more than was asked for is refused.
  await page.evaluate(() => ws.start("full"));
  await page.getByText("The device sent something this page can't read. Reload the page, then try again.").waitFor();
  await page.evaluate(() => unmount());

  // Approval: the owner has to approve, and the page waits without timing out.
  const phases = await page.evaluate(async all => {
    const phases = [];
    const pending = connect("full", phases);
    await opened();
    ws.receive({ pending: "approval" });
    const waiting = window.stats().phase;
    ws.start("full", all);
    await pending;
    return [...phases, waiting];
  }, all);
  assert.deepEqual(phases, ["connecting", "approval", "connecting", "Approval"]);
  await page.evaluate(() => mount("full"));
  await page.locator("canvas").waitFor();
  assert.equal(await sockets(), 4, "mounting reuses the approved stream");
  // A shortcut saved by an older version does nothing: the key goes to the computer as itself.
  await page.evaluate(() => setState({ sessionSettings: { test: { ...settings(), shortcut_key: "F8", shortcut_action: "Alt+Tab" } } }));
  const beforeShortcut = (await sent()).length;
  await page.locator("canvas").press("F8");
  assert.deepEqual((await sent()).slice(beforeShortcut), ["down 119", "up 119"]);
  await page.evaluate(() => unmount());
  await page.evaluate(async () => {
    const pending = connect("full").catch(e => e.message);
    await opened();
    ws.receive({ pending: "approval" });
    ws.drop(4003);
    window.declined = await pending;
  });
  assert.equal(await page.evaluate(() => window.declined), "The request to connect was declined.");

  // A terminal close between the Connect page and Session page must survive mounting.
  await page.evaluate(async all => {
    const pending = connect("full");
    await opened();
    ws.start("full", all);
    await pending;
    selectDisplay("test", "2");
    ws.drop(4003);
    mount("full");
  }, all);
  await page.getByText(/don't have access/).waitFor();
  assert.ok((await sent()).includes("display 2"));
  await page.evaluate(() => unmount());

  // Adaptation: queueing lowers the bitrate by reconnecting and keeps the old picture until approval or new video.
  await page.evaluate(() => {
    Object.assign(timing, { graceMs: 0, window: 2, downAfter: 2, cooldownMs: 0, applyMs: 1e9 });
    setState({ streamStats: {}, sessionSettings: { test: { ...defaults, stream_bitrate_auto: false, stream_bitrate: 20000 } } });
    autoPong = 0;
    mount("full");
  });
  await page.waitForFunction(() => sockets.length === 7);
  await page.evaluate(all => ws.start("user", all), all);
  await page.locator("canvas").waitFor();
  await page.waitForFunction(() => window.stats().telemetry?.rttBaseMs !== undefined);
  await page.evaluate(() => { autoPong = 400; });
  await page.waitForFunction(() => sockets.length === 8, null, { timeout: 15000 });
  await page.getByText("Adjusting the stream to this connection.").waitFor();
  assert.equal(await page.locator("canvas").count(), 1, "the last picture stays while the new stream starts");
  const adapted = await page.evaluate(() => ws.hello);
  assert.equal(adapted.stream_bitrate_auto, false);
  assert.equal(adapted.stream_bitrate, 14000);
  assert.equal(adapted.access, "user", "adaptation keeps the granted access cap");
  assert.equal(await page.evaluate(() => sockets.at(-2).closeCode), 4008, "the old socket identifies a planned restart");
  await page.evaluate(() => ws.receive({ pending: "approval" }));
  await page.getByText("Waiting for someone who manages this device to approve.").waitFor();
  assert.equal(await page.locator("canvas").count(), 0, "approval hides the old picture");
  assert.deepEqual(await sent(), [JSON.stringify(adapted)], "approval sends neither input nor telemetry pings");
  await page.evaluate(all => { autoPong = 0; ws.start("user", all); }, all);
  await page.waitForFunction(() => window.stats().phase === "Connected");
  assert.equal(await page.locator("canvas").count(), 1, "the old picture is gone once the new one shows");
  await page.waitForFunction(() => window.stats().adapt?.held === "14 Mbps");
  assert.equal(await page.evaluate(() => stats().adapt.ceilingKbps), 20000, "telemetry reports the applied ceiling");
  await page.evaluate(() => { autoPong = 0; });
  await page.evaluate(() => Object.assign(timing, { graceMs: 1e9 }));

  // Personal controls: a change the stream takes only at its start restarts it once the choice has settled.
  {
    await page.getByRole("button", { name: "Stream settings" }).click();
    assert.equal(await page.getByRole("button", { name: /Apply|Advanced|Session settings/ }).count(), 0, "nothing to apply and no other settings window");
    assert.equal(await page.getByRole("slider", { name: "Maximum bitrate" }).count(), 0);
    // Frame rate lists common rates and ends in Custom.
    await page.getByRole("combobox", { name: "Frame rate" }).click();
    for (const rate of [24, 48, 50, 75, 100, 165, 240]) await page.getByRole("option", { name: rate + " fps" }).waitFor();
    await page.getByRole("option", { name: "165 fps" }).click();
    assert.equal(await page.evaluate(() => settings().stream_fps), 165);
    await page.getByRole("combobox", { name: "Frame rate" }).click();
    await page.getByRole("option", { name: "Custom" }).click();
    await page.getByRole("spinbutton", { name: "Frame rate, custom" }).fill("85");
    assert.equal(await page.evaluate(() => settings().stream_fps), 85);
    // A manual frame rate says so and resets to Automatic on its own.
    await page.getByRole("button", { name: "Set Frame rate to Automatic" }).waitFor();
    await page.getByRole("button", { name: "Set Frame rate to Automatic" }).click();
    assert.equal(await page.evaluate(() => settings().stream_fps), 0);
    await page.getByRole("combobox", { name: "Frame rate" }).getByText("Automatic", { exact: true }).waitFor();
    assert.equal(await page.getByRole("spinbutton", { name: "Frame rate, custom" }).count(), 0);
    await page.getByRole("combobox", { name: "Frame rate" }).click();
    await page.getByRole("option", { name: "60 fps" }).click();
    await page.getByRole("combobox", { name: "Frame rate" }).click();
    await page.getByRole("option", { name: "Automatic" }).click();
    assert.equal(await page.evaluate(() => settings().stream_fps), 0);
    // Automatic says what the running stream uses.
    await page.getByRole("combobox", { name: "Resolution", exact: true }).getByText("Automatic", { exact: true }).waitFor();
    await page.getByRole("group", { name: "Resolution" }).getByText("Streaming 640 × 360", { exact: true }).waitFor();
    // Optimize for steers Automatic and leaves manual values alone. Reset to automatic leaves the preset.
    const presets = page.getByRole("group", { name: "Preset", exact: true });
    assert.equal(await presets.getByRole("button", { name: "Balanced" }).getAttribute("aria-pressed"), "true");
    await page.evaluate(() => setState({ sessionSettings: { test: { ...settings(), stream_latency: "lowest" } } }));
    await presets.getByRole("button", { name: "Quality" }).click();
    assert.deepEqual(await page.evaluate(() => [settings().stream_preset, settings().stream_latency]), ["quality", "lowest"]);
    // What the presets do waits behind the info button, for the pointer and the keyboard.
    await page.getByRole("button", { name: "About Optimize for" }).focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await page.getByText(/Quality keeps at least 1080p and gives up frame rate first/).waitFor();
    await page.getByRole("button", { name: "Reset to automatic" }).click();
    assert.deepEqual(await page.evaluate(() => [settings().stream_preset, settings().stream_latency]), ["quality", "auto"]);
    assert.equal(await page.getByRole("button", { name: "Reset to automatic" }).count(), 0);
    await presets.getByRole("button", { name: "Balanced" }).click();
    // Watch only asks for View only and back again, without a question.
    const watch = page.getByRole("switch", { name: "Watch only" });
    assert.equal(await watch.isChecked(), false);
    await page.evaluate(() => { window.accessAsked = []; connectBackend({ mountStream, setSessionAccess: async (id, level) => { accessAsked.push([id, level]); } }); });
    await watch.click();
    await page.waitForFunction(() => accessAsked.length === 1);
    assert.deepEqual(await page.evaluate(() => accessAsked[0]), ["s1", "view"]);
    await page.evaluate(() => setState({ sessionSettings: { test: { ...settings(), stream_bitrate_auto: false, stream_bitrate: 19000 } } }));
    // Both controls use equal segments across the full field width.
    const groups = ["Scaling mode", "Preset"].map(name => page.getByRole("group", { name, exact: true }));
    const [scalingBox, presetBox] = await Promise.all(groups.map(group => group.boundingBox()));
    assert.ok(Math.abs(scalingBox.width - presetBox.width) <= 1);
    for (const group of groups) {
      const widths = await group.getByRole("button").evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().width));
      assert.ok(Math.max(...widths) - Math.min(...widths) <= 1, `Segment widths: ${widths.join(", ")}`);
      assert.equal(await group.getByRole("button", { pressed: true }).count(), 1);
    }
    assert.deepEqual(await groups[0].getByRole("button").allTextContents(), ["Fit", "Actual size"]);
    assert.deepEqual(await groups[1].getByRole("button").allTextContents(), ["Performance", "Balanced", "Quality"]);
    await page.getByRole("switch", { name: "Reverse scrolling" }).click();
    assert.equal(await page.evaluate(() => settings().invert_wheel), true);
    await page.getByRole("switch", { name: "Reverse scrolling" }).click();
    // Bitrate set by hand above can go back to Automatic.
    await page.getByRole("button", { name: "Set Bitrate to Automatic" }).waitFor();
    if (process.env.VIEWER_CAPTURE) {
      await page.screenshot({path: resolve(process.env.VIEWER_CAPTURE, "stream-panel.png")});
      const viewport = page.viewportSize();
      await page.setViewportSize({ width: 390, height: 780 });
      await page.screenshot({path: resolve(process.env.VIEWER_CAPTURE, "stream-panel-mobile.png")});
      await page.setViewportSize(viewport);
    }
    // Orientation starts as the display's own. A physical monitor cannot be turned from here, and says why.
    {
      const orientation = page.getByRole("combobox", { name: "Orientation" });
      await page.evaluate(() => ws.receive({ displayId: 2 }));
      await page.waitForFunction(() => stats().displayId === 2);
      assert.equal(await orientation.count(), 0, "a physical monitor is not turned from here");
      // A virtual display, for the owner while the stream may change displays, can be turned and made any size.
      await page.evaluate(() => { setOwner(true); ws.receive({ displayId: 0 }); });
      await page.waitForFunction(() => stats().displayId === 0);
      assert.equal(await orientation.isDisabled(), false);
      const editsAtStart = (await sent()).filter(line => line.startsWith("virtual edit")).length;
      await orientation.click();
      const portrait = page.getByRole("option", { name: "Portrait", exact: true });
      await portrait.waitFor();
      assert.equal(await page.getByRole("option").count(), 2);
      await portrait.click();
      const turn = JSON.parse((await sent()).filter(line => line.startsWith("virtual edit ")).at(-1).slice(13));
      assert.deepEqual(turn, { arrange: [{ id: 7, virtualized: true, x: 0, y: 0, width: 1080, height: 1920, hz: 60, rotation: 1 }] });
      await page.getByRole("combobox", { name: "Resolution" }).click();
      await page.getByRole("option", { name: "2560 × 1440" }).click();
      const sized = JSON.parse((await sent()).filter(line => line.startsWith("virtual edit ")).at(-1).slice(13));
      assert.deepEqual([sized.arrange[0].width, sized.arrange[0].height, sized.arrange[0].rotation], [2560, 1440, 0], "the virtual display itself is remade at the size, with no limit to the list");
      assert.equal((await sent()).filter(line => line.startsWith("virtual edit")).length, editsAtStart + 2);
      assert.equal(await page.evaluate(() => settings().stream_resolution), "2560x1440");
      // Someone who may not change displays only streams at the size.
      await page.evaluate(() => { setOwner(false); ws.receive({ displayId: 2 }); });
      await page.waitForFunction(() => stats().displayId === 2);
      await page.getByRole("combobox", { name: "Resolution" }).click();
      await page.getByRole("option", { name: "1920 × 1080" }).click();
      assert.equal((await sent()).filter(line => line.startsWith("virtual edit")).length, editsAtStart + 2, "a physical monitor is never remade");
    }
    await page.getByRole("button", { name: "Actual size", exact: true }).click();
    await page.waitForFunction(() => !document.querySelector("canvas").classList.contains("size-full"));
    await page.getByRole("button", { name: "Fit", exact: true }).click();
    // Resolution: Custom reveals its box to the right of the select, never disabled, and every size is kept.
    const resolution = page.getByRole("combobox", { name: "Resolution" });
    await resolution.click();
    for (const size of ["854 × 480", "1920 × 1080", "2560 × 1440", "3840 × 2160", "Custom"]) await page.getByRole("option", { name: size }).waitFor();
    await page.getByRole("option", { name: "Custom" }).click();
    const typed = page.getByRole("textbox", { name: "Resolution, custom size" });
    assert.equal(await typed.isDisabled(), false);
    const [selectBox, typedBox] = [await resolution.boundingBox(), await typed.boundingBox()];
    assert.ok(typedBox.x >= selectBox.x + selectBox.width - 1, "the box is to the right of the select");
    assert.ok(Math.abs(typedBox.y - selectBox.y) < 8, "and on the same line");
    await typed.fill("1600 x 900");
    assert.deepEqual(await page.evaluate(() => [settings().stream_custom_width, settings().stream_custom_height]), [1600, 900]);
    await typed.fill("100 x 100");
    await page.getByText("Streams start at 360 pixels on a side.").waitFor();
    await typed.fill("5000 x 900");
    await page.getByText("The encoder and browsers stop at 4096 pixels on a side.").waitFor();
    await typed.fill("sideways");
    await page.getByText("Enter a size such as 2560 x 1440.").waitFor();
    assert.deepEqual(await page.evaluate(() => [settings().stream_custom_width, settings().stream_custom_height]), [1600, 900], "an unusable size is never saved");
    assert.equal(await sockets(), 8, "a choice still being made leaves the stream running");
    await page.evaluate(() => { timing.applyMs = 100; });
    await typed.fill("1920 x 1080");
    if (process.env.VIEWER_CAPTURE) await page.screenshot({path: resolve(process.env.VIEWER_CAPTURE,"viewer-controls.png")});
    await page.waitForFunction(() => sockets.length === 9);
    const applied = await page.evaluate(() => ws.hello);
    assert.equal(applied.stream_bitrate, 19000, "the new manual ceiling goes out with the restart");
    assert.equal(applied.stream_resolution, "custom");
    assert.equal(applied.stream_custom_width, 1920);
    assert.equal(applied.stream_custom_height, 1080);
    assert.equal(applied.access, "user");
    await page.evaluate(all => ws.start("user", all), all);
    await page.waitForFunction(() => window.stats().phase === "Connected");
    await page.keyboard.press("Escape");
    // ? opens the reference outside the picture; inside the picture it is typed on the computer instead.
    await page.getByRole("dialog").waitFor({ state: "detached" });
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press("?");
    await page.getByRole("dialog", { name: "Keyboard shortcuts" }).waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog", { name: "Keyboard shortcuts" }).waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "Keyboard shortcuts" }).click();
    await page.getByRole("dialog", { name: "Keyboard shortcuts" }).waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog", { name: "Keyboard shortcuts" }).waitFor({ state: "hidden" });
    await page.locator("canvas").focus();
    await page.keyboard.press("?");
    assert.equal(await page.getByRole("dialog", { name: "Keyboard shortcuts" }).count(), 0);
    await page.setViewportSize({ width: 700, height: 700 });
    const disconnect = page.getByRole("button", { name: "Disconnect", exact: true });
    const disconnectBounds = await disconnect.boundingBox();
    assert.ok(disconnectBounds.x + disconnectBounds.width <= 700);
    await page.setViewportSize({ width: 375, height: 667 });
    const streamControls = page.getByRole("button", { name: "Stream settings" });
    await streamControls.tap();
    const controls = page.getByRole("dialog", { name: "Stream", exact: true });
    await controls.waitFor();
    const bounds = await controls.boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 375 && bounds.y + bounds.height <= 667);
    if (process.env.VIEWER_CAPTURE) await page.screenshot({path: resolve(process.env.VIEWER_CAPTURE,"viewer-mobile.png")});
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Stream settings");
    await page.setViewportSize({ width: 1280, height: 720 });
  }

  // The mouse is the normal one until Lock mouse is pressed. Pressing the button again gives it back.
  {
    assert.equal(await page.evaluate(() => !!document.pointerLockElement), false);
    // Nothing but the Lock mouse button locks the mouse: not clicking, focusing, double-clicking or typing in the picture.
    await page.evaluate(() => {
      window.lockRequests = 0;
      for (const proto of [Element.prototype, HTMLCanvasElement.prototype, HTMLElement.prototype]) {
        const original = proto.requestPointerLock;
        if (Object.hasOwn(proto, "requestPointerLock")) proto.requestPointerLock = function (...a) { window.lockRequests++; return original.apply(this, a); };
      }
    });
    const canvas = page.locator("canvas");
    await canvas.click();
    await canvas.dblclick();
    await canvas.click({ button: "right" });
    await canvas.focus();
    await page.keyboard.press("a");
    await page.keyboard.press("Escape");
    assert.equal(await page.evaluate(() => window.lockRequests), 0, "clicking, focusing and typing never request pointer lock");
    assert.equal(await page.evaluate(() => !!document.pointerLockElement), false);
    assert.equal(await page.evaluate(() => document.querySelector("[aria-label^='Remote screen']")?.className.includes("cursor-none")), false, "the cursor stays visible");
    assert.equal(await page.getByRole("button", { name: "Gaming mode" }).count(), 0);
    const lock = page.getByRole("button", { name: "Lock mouse" });
    assert.equal(await lock.isDisabled(), false);
    await lock.click();
    await page.getByRole("button", { name: "Unlock mouse" }).waitFor();
    assert.equal(await page.evaluate(() => !!document.pointerLockElement), true);
    // Headless refuses unadjusted movement, so the button asks a second time without it.
    assert.ok(await page.evaluate(() => window.lockRequests) <= 2, "only the button asked");
    // A locked mouse cannot click the toolbar. Esc, or the browser, gives it back.
    await page.evaluate(() => document.exitPointerLock());
    await page.getByRole("button", { name: "Lock mouse" }).waitFor();
    assert.equal(await page.evaluate(() => !!document.pointerLockElement), false);
  }

  // Per-frame cost of receive, decode hand-off, draw and measurement on the main thread.
  const perFrame = await page.evaluate(() => {
    for (let i = 0; i < 30; i++) ws.frame();
    const t = performance.now();
    for (let i = 0; i < 300; i++) ws.frame();
    return (performance.now() - t) / 300;
  });
  console.log(`Viewer main thread: ${perFrame.toFixed(3)} ms per 125 kB frame, mock decoder included`);
  assert.ok(perFrame < 4, `per-frame cost ${perFrame} ms`);

  await page.evaluate(() => unmount());
  await page.waitForTimeout(1200);
  assert.equal(await sockets(), 9, "nothing reconnects after leaving the page");

  // A lower intro must cap retries even if the connection drops before showing a frame.
  await page.evaluate(() => mount("full"));
  await page.waitForFunction(() => sockets.length === 10);
  await page.evaluate(all => {
    ws.receive({ access: "user", codec: "h264", permissions: all });
    ws.drop(4012);
  }, all);
  await page.waitForFunction(() => sockets.length === 11);
  assert.equal(await page.evaluate(() => ws.hello.access), "user");
  await page.evaluate(() => unmount());

  // A phone: a button brings up the keyboard, and fingers work as the mouse.
  {
    await page.evaluate(() => { phone = true; mount("full"); });
    await page.waitForFunction(() => sockets.length === 12);
    await page.evaluate(all => ws.start("user", all), all);
    await page.locator("canvas").waitFor();
    const field = page.getByRole("textbox", { name: "Type on the computer" });
    await page.getByRole("button", { name: "Show keyboard" }).tap();
    assert.equal(await field.evaluate(el => el === document.activeElement), true);
    let from = (await sent()).length;
    const since = async () => (await sent()).slice(from).filter(line => !line.startsWith("focus"));
    await page.keyboard.insertText("Hi!");
    assert.deepEqual(await since(), ["down 16", "down 72", "up 72", "up 16", "down 73", "up 73", "down 16", "down 49", "up 49", "up 16"]);
    from = (await sent()).length;
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Enter");
    assert.deepEqual(await since(), ["down 8", "up 8", "down 13", "up 13"]);
    from = (await sent()).length;
    await field.dispatchEvent("compositionstart");
    await page.keyboard.insertText("a");
    assert.deepEqual(await since(), [], "unfinished composition sends no provisional keys");
    await field.dispatchEvent("compositionend");
    assert.deepEqual(await since(), ["down 65", "up 65"], "committed composition is sent once");
    from = (await sent()).length;
    const touch = (type, id, x, y) => page.locator("canvas").dispatchEvent(type, { pointerType: "touch", pointerId: id, clientX: x, clientY: y, button: 0, isPrimary: id === 1 });
    await page.evaluate(() => { document.querySelector("canvas").setPointerCapture = () => {}; });
    // A tap clicks; holding still right-clicks; a drag holds the left button.
    await touch("pointerdown", 1, 200, 300);
    await touch("pointerup", 1, 200, 300);
    assert.deepEqual((await since()).slice(1), ["press 1", "release 1"]);
    assert.equal(await field.evaluate(el => el === document.activeElement), true, "a tap leaves the keyboard up");
    from = (await sent()).length;
    await touch("pointerdown", 1, 200, 300);
    await page.waitForTimeout(700);
    await touch("pointerup", 1, 200, 300);
    assert.deepEqual((await since()).slice(1), ["press 3", "release 3"]);
    from = (await sent()).length;
    await touch("pointerdown", 1, 200, 300);
    await touch("pointermove", 1, 260, 300);
    await touch("pointerup", 1, 260, 300);
    assert.deepEqual((await since()).filter(line => !line.startsWith("move")), ["press 1", "release 1"]);
    // Two fingers scroll, and click nothing.
    from = (await sent()).length;
    await touch("pointerdown", 1, 200, 400);
    await touch("pointerdown", 2, 240, 400);
    await touch("pointermove", 1, 200, 300);
    await touch("pointermove", 2, 240, 300);
    await touch("pointerup", 1, 200, 300);
    await touch("pointerup", 2, 240, 300);
    assert.deepEqual((await since()).filter(line => !line.startsWith("move")), ["wheel -120", "wheel -120"]);
    // Windows' secure screen: said plainly, with a way to ask for help.
    await page.evaluate(() => ws.receive({ secureDesktop: "uac" }));
    await page.getByText("Waiting for approval", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Ask for help" }).waitFor();
    await page.evaluate(() => ws.receive({ secureDesktop: null }));
    await page.getByText("Waiting for approval", { exact: true }).waitFor({ state: "detached" });
    await field.press("Escape");
    assert.equal(await page.getByRole("button", { name: "Show keyboard" }).evaluate(el => el === document.activeElement), true);
    // View only offers no keyboard.
    await page.evaluate(all => ws.receive({ access: "view", permissions: { ...all, input: false } }), all);
    await page.getByRole("button", { name: /keyboard$/ }).waitFor({ state: "detached" });
    await page.evaluate(() => { unmount(); phone = false; });
  }

  // WebGL can skip a frame without rejecting draw(). The picture is ready only when afterDraw fires.
  await page.evaluate(() => {
    WebGlRenderer.create = async () => ({
      setAlgo() {}, setOutputSize() {}, dispose() {},
      async draw(frame) {
        frame.close();
        if (window.drawSucceeds) this.afterDraw?.();
      },
    });
    mount("view");
  });
  await page.waitForFunction(() => sockets.length === 13);
  await page.evaluate(() => ws.start("view"));
  await page.getByRole("status").getByText("Connecting").waitFor();
  assert.equal(await page.locator("canvas").count(), 0);
  await page.evaluate(() => { window.drawSucceeds = true; ws.frame(); });
  await page.locator("canvas").waitFor();
  await page.evaluate(() => unmount());

  // Stop, then Start on the computer: the stream ends for good (4001, "Engine stopped"), and the page offers a new
  // stream to the same device at the same access level instead of staying blank.
  const base = await sockets();
  await page.evaluate(() => mount("user"));
  await page.waitForFunction(n => sockets.length === n + 1, base);
  await page.evaluate(all => ws.start("user", all), all);
  await page.locator("canvas").waitFor();
  await page.evaluate(() => ws.drop(4001));
  await page.getByText("The stream ended").waitFor();
  await page.getByTestId("stream-ended-reason").getByText(/session ended/).waitFor();
  assert.equal(await page.locator("canvas").count(), 0);
  // The computer is stopped: say so, and still offer the button.
  await page.evaluate(() => setState({ devices: [{ ...getDevice(), status: "offline" }] }));
  await page.getByText("The computer isn't ready yet.").waitFor();
  // The computer starts again.
  await page.evaluate(() => setState({ devices: [{ ...getDevice(), status: "online", health: { enabled: true } }] }));
  await page.getByText("The computer isn't ready yet.").waitFor({ state: "detached" });
  assert.equal(await sockets(), base + 1, "nothing reconnects by itself");
  await page.getByRole("button", { name: "Reconnect" }).click();
  await page.waitForFunction(n => sockets.length === n + 2, base);
  assert.equal(await page.evaluate(() => ws.hello.access), "user", "the new stream asks for the same access");
  await page.getByText("The stream ended").waitFor({ state: "detached" });
  await page.evaluate(all => ws.start("user", all), all);
  await page.locator("canvas").waitFor();
  await page.evaluate(() => unmount());
  // Recovery, focus and live tuning (stream-focus.ts): a host that adapts live is retuned over the open socket, a tab that
  // stays away is paused by the server and resumes by itself, and a drop shows a countdown instead of an error.
  {
    const front = on => page.evaluate(on => { document.hasFocus = () => on; window.dispatchEvent(new Event(on ? "focus" : "blur")); }, on);
    const live = { ...all };
    await page.evaluate(() => setState({ streamStats: {}, sessionSettings: { test: { ...defaults, stream_bitrate_auto: false, stream_bitrate: 20000, stream_adaptive: true } },
      devices: [{ ...getDevice(), status: "online", health: { enabled: true, liveTune: true } }] }));
    const base = await sockets();
    await page.evaluate(() => mount("user"));
    await page.waitForFunction(n => sockets.length === n + 1, base);
    await page.evaluate(all => { ws.receive({ access: "user", codec: "h264", displayId: 0, permissions: all, sessionId: "s9", liveTune: true }); ws.frame(); }, live);
    await page.locator("canvas").waitFor();
    assert.equal(await page.evaluate(() => stats().liveTune), true, "the host says it adapts without a reconnect");

    // Telling the server the tab left the front, and that it is back.
    assert.ok(!(await sent()).includes("focus 0"), "in front by default: nothing to report");
    await front(false);
    await page.waitForFunction(() => ws.sent.includes("focus 0"));
    await page.evaluate(() => ws.receive({ throttled: true }));
    await page.waitForFunction(() => stats().throttled === true);
    await page.getByRole("button", { name: "Statistics", exact: true }).click();
    await page.getByTestId("stats-simple").getByText("Smoothness", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Close statistics" }).click();
    await front(true);
    await page.waitForFunction(() => ws.sent.at(-1) === "focus 1" || ws.sent.includes("focus 1"));
    await page.evaluate(() => ws.receive({ throttled: false }));
    await page.waitForFunction(() => stats().throttled === false);

    // Adaptation on a live host: a congested link lowers the stream with a `tune` line, without a new socket.
    await page.evaluate(() => { Object.assign(timing, { graceMs: 0, window: 2, downAfter: 2, cooldownMs: 0 }); autoPong = 0; });
    await page.waitForFunction(() => stats().telemetry?.rttBaseMs !== undefined);
    await page.evaluate(() => { autoPong = 400; });
    await page.waitForFunction(() => ws.sent.some(x => x.startsWith("tune ")), null, { timeout: 15000 });
    const line = (await sent()).find(x => x.startsWith("tune ")).split(" ").map(Number);
    assert.ok(line[1] <= 20000 && line[1] >= 500 && line[3] >= 25 && line[3] <= 100, "a bitrate, fps and scale inside the limits: " + line);
    assert.equal(await sockets(), base + 1, "no reconnect, no new socket");
    await page.evaluate(() => { autoPong = 0; Object.assign(timing, { graceMs: 1e9 }); });

    // The server ended the stream because the tab stayed away: paused, and nothing reconnects while it is still away.
    await front(false);
    await page.evaluate(() => ws.drop(4013));
    await page.getByText(/Paused while this tab was in the background/).first().waitFor();
    assert.equal(await page.evaluate(() => stats().phase), "Paused");
    await page.waitForTimeout(1500);
    assert.equal(await sockets(), base + 1, "a paused stream stays down while the tab is away");
    // Back in front: it reconnects as the same person with the same access, and the picture returns.
    await front(true);
    await page.waitForFunction(n => sockets.length === n + 2, base);
    assert.equal(await page.evaluate(() => ws.hello.access), "user");
    await page.evaluate(all => ws.start("user", all), live);
    await page.locator("canvas").waitFor();
    // The same by the button when the window stays unfocused.
    await front(false);
    await page.evaluate(() => ws.drop(4013));
    await page.getByRole("button", { name: "Resume now" }).click();
    await page.waitForFunction(n => sockets.length === n + 3, base);
    await page.evaluate(all => ws.start("user", all), live);
    await page.locator("canvas").waitFor();
    await front(true);

    // A dropped link: "Reconnecting…" with its attempt, and coming back online retries at once, not after the wait.
    await page.evaluate(() => ws.drop(1006));
    await page.getByText(/Reconnecting… \(attempt 1 of 8\)/).waitFor();
    await page.evaluate(() => ws.drop(4012));
    await page.evaluate(() => unmount());
  }

  await checkColor();
  assert.deepEqual(errors, []);
  console.log("Viewer checks passed");
} finally {
  await browser.close();
}
