import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { arrived, CHECK_PATH, type Outcome, type Question } from "../dashboard/server/domain-check.ts";
import { defaultSettings, primaryLanAddress, readSettings, writeSettings } from "../dashboard/server/server-config.ts";
import { findLinks } from "../dashboard/server/links.ts";
import { connectDomain, disconnectDomain, domainOrigin, forgetDomain, forgettable, inUse } from "./domain.ts";
import { serverState, startServer, stopServer, type Paths } from "./lifecycle.ts";

const PORT = 5396, LOCAL = `http://localhost:${PORT}`, DOMAIN = "https://remote.example.com";
const deps = (check: (q: Question) => Promise<Outcome>, sleep = async () => {}) => ({ check: (_o: string, q: Question) => check(q), sleep });
const none = { look: async () => [] };
const failed: Outcome = { state: "failed", detail: "remote.example.com opens something else." };

test("people type a domain with or without https", () => {
  for (const v of ["remote.example.com", " https://remote.example.com/ ", "https://remote.example.com"]) assert.equal(domainOrigin(v), DOMAIN);
  assert.equal(domainOrigin("remote.example.com:8443"), DOMAIN + ":8443");
  for (const v of ["", "remote", "localhost", "192.168.1.20", "http://remote.example.com", "remote.example.com/app", "https://[::1]"])
    assert.throws(() => domainOrigin(v), /Enter your domain/, v);
});

test("a domain is saved only once it reached this server", { timeout: 180_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-domain-cli-"));
  const paths: Paths = { authFile: join(dir, "auth.json"), dataDir: dir };
  const mode = () => readSettings(dir).settings.mode;
  writeSettings(dir, { ...defaultSettings("local"), port: PORT });
  try {
    await startServer(paths);
    const pid = serverState(dir).pid;
    await assert.rejects(connectDomain(paths, "remote.example.com", {}, deps(async () => failed)), /something else/);
    assert.equal(mode(), "local");
    assert.equal(serverState(dir).pid, pid, "a refused domain leaves the running server alone");

    // Behind a sign-in page: the first try hands out the address, the second waits for a browser to bring it.
    let asked = "";
    const guarded = async (q: Question): Promise<Outcome> => { asked = q.id; return { state: "sign-in", by: "Cloudflare Access" }; };
    const first = await connectDomain(paths, "remote.example.com", {}, deps(guarded));
    assert.ok(first.state === "sign-in" && first.url === DOMAIN + CHECK_PATH + asked);
    assert.equal(mode(), "local");
    const id = asked;
    const browser = async () => { await fetch(LOCAL + CHECK_PATH + id, { headers: { "x-forwarded-for": "203.0.113.9" } }); };
    writeFileSync(join(dir, "auth.json"), JSON.stringify({ schema: 5, owner: { id: "x", name: "O", username: "o" }, passkeys: [{ id: "k" }], sessions: {}, devices: [], members: [] }));
    const done = await connectDomain(paths, "remote.example.com", { wait: true }, deps(guarded, browser)).finally(() => rmSync(join(dir, "auth.json"), { force: true }));
    assert.equal(asked, id, "waiting goes on with the same address");
    assert.ok(done.state === "connected");
    assert.ok(done.notes.length === 1 && done.notes[0]!.includes("passkeys"), done.notes.join());
    assert.deepEqual([mode(), readSettings(dir).settings.publicUrl], ["proxy", DOMAIN]);
    assert.equal(serverState(dir).state, "running");
    assert.equal((await fetch(LOCAL + "/api/auth/session")).status, 200, "this computer still opens it locally");
    assert.ok(!arrived(dir, { id, answer: "", until: 0 }), "the question is gone");

    assert.equal((await disconnectDomain(paths)).origin, `https://localhost:${PORT}`);
    assert.equal(mode(), "local");

    // Deleting the one in use disconnects it, and it is gone from the list it was remembered in.
    assert.deepEqual((await findLinks(dir, PORT, none)).map((l) => [l.origin, l.detected]), [[DOMAIN, false]]);
    await connectDomain(paths, "remote.example.com", { skipCheck: true });
    assert.ok(inUse(paths, DOMAIN));
    assert.deepEqual(await forgetDomain(paths, forgettable("remote.example.com")), { origin: DOMAIN, disconnected: true });
    assert.deepEqual([mode(), serverState(dir).state], ["local", "running"]);
    assert.deepEqual(await findLinks(dir, PORT, none), []);
    for (const own of ["localhost", `https://localhost:${PORT}/`, "127.0.0.1:5173", "http://[::1]:5173"]) assert.throws(() => forgettable(own), /can't be deleted/, own);

    // On the home network a tunnel reaches the same address on this computer, so the check changes nothing.
    if (primaryLanAddress()) {
      await stopServer(paths);
      writeSettings(dir, { ...defaultSettings("lan"), port: PORT });
      const before = readFileSync(join(dir, "server.json"), "utf8");
      let during = "";
      let page = 0;
      await assert.rejects(connectDomain(paths, "remote.example.com", {}, deps(async (q) => {
        during = mode();
        page = (await fetch(LOCAL + CHECK_PATH + q.id, { headers: { "x-forwarded-for": "203.0.113.9" } })).status;
        return failed;
      })), /something else/);
      assert.deepEqual([during, page], ["lan", 200]);
      assert.equal(readFileSync(join(dir, "server.json"), "utf8"), before);
      assert.equal(serverState(dir).state, "stopped", "it wasn't running before");
    }
  } finally {
    await stopServer(paths).catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});
