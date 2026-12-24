// What the page holds from sign-in to sign-out (src/lib/snapshot.ts), with answers given in any order.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createSnapshot, noAccount } from "../src/lib/snapshot.ts";

const settle = () => new Promise((done) => setImmediate(done));
const me = (id: string, pendingApproval = false) => ({ id, pendingApproval }) as never;

function page() {
  const data: Record<string, unknown> = { ...noAccount() };
  const requests: { path: string; answer(body: unknown, status?: number): Promise<unknown>; fail(): Promise<unknown> }[] = [];
  const timers = new Set<() => Promise<void>>();
  let reachable = true;
  const snapshot = createSnapshot({
    fetch: (path) => new Promise((resolve, reject) => requests.push({
      path,
      answer: (body, status = 200) => (resolve(Response.json(body, { status })), settle()),
      fail: () => (reject(new TypeError("offline")), settle()),
    })),
    every: (_ms, run) => {
      timers.add(run);
      return () => void timers.delete(run);
    },
    visible: () => true,
    page: {
      write: (next) => void Object.assign(data, next),
      hydrate: (next) => void Object.assign(data, next),
      reachable: (ok) => void (reachable = ok),
    },
  });
  /** The oldest unanswered request, which must be for `path`. */
  const next = (path: string) => {
    const request = requests.shift();
    assert.equal(request?.path, path);
    return request!;
  };
  /** Runs the one poll there is, and hands back its request. */
  const tick = (path = "/api/dashboard") => {
    assert.equal(timers.size, 1);
    void [...timers][0]!();
    return next(path);
  };
  async function signIn(id: string) {
    const loading = snapshot.signedIn(me(id));
    await next("/api/auth/settings").answer({ passkeys: [], password: true });
    await next("/api/dashboard").answer({ devices: [id] });
    await loading;
  }
  return { data, requests, timers, snapshot, next, tick, signIn, reachable: () => reachable };
}

/** Puts something in every account field, so one that survives an ending shows. */
function fill(data: Record<string, unknown>) {
  for (const key of Object.keys(noAccount())) data[key] = "left over";
}

test("signing out, an expired session and a declined account each clear every account field", async () => {
  const endings = {
    "signed out or deleted": async (p: ReturnType<typeof page>) => {
      await p.signIn("a");
      fill(p.data);
      p.snapshot.end();
    },
    expired: async (p: ReturnType<typeof page>) => {
      await p.signIn("a");
      fill(p.data);
      await p.tick().answer({}, 401);
    },
    declined: async (p: ReturnType<typeof page>) => {
      await p.snapshot.signedIn(me("a", true));
      fill(p.data);
      await p.tick("/api/auth/session").answer({ me: null });
    },
  };
  for (const [name, ending] of Object.entries(endings)) {
    const p = page();
    await ending(p);
    assert.deepEqual(p.data, noAccount(), name);
    assert.equal(p.timers.size, 0, name);
  }
});

test("an approved account is loaded", async () => {
  const p = page();
  await p.snapshot.signedIn(me("a", true));
  await p.tick("/api/auth/session").answer({ me: me("a") });
  await p.next("/api/auth/settings").answer({ passkeys: [] });
  await p.next("/api/dashboard").answer({ devices: ["a"] });
  assert.deepEqual(p.data.devices, ["a"]);
  assert.deepEqual(p.data.me, me("a"));
  assert.equal(p.timers.size, 1);
});

test("answers that arrive after sign-out are dropped", async () => {
  const p = page();
  await p.signIn("a");
  const poll = p.tick();
  const refresh = p.snapshot.refresh();
  const newer = p.next("/api/dashboard");
  let answer!: (value: string) => void;
  const kept = p.snapshot.keep(new Promise<string>((resolve) => (answer = resolve)), () => ({ waiting: 3 }));
  p.snapshot.end();
  await poll.answer({ devices: ["late"] });
  await newer.answer({ devices: ["late"] });
  answer("late");
  await Promise.all([refresh, kept]);
  await p.snapshot.refresh();
  assert.deepEqual(p.data, noAccount());
  assert.equal(p.requests.length, 0);
  assert.equal(p.timers.size, 0);
});

test("signing out while the account loads leaves the page empty", async () => {
  const p = page();
  const loading = p.snapshot.signedIn(me("a"));
  p.snapshot.end();
  await p.next("/api/auth/settings").answer({ passkeys: [], password: true });
  await loading;
  assert.deepEqual(p.data, noAccount());
  assert.equal(p.requests.length, 0);
});

test("the previous account's answers are dropped after a new sign-in", async () => {
  const p = page();
  await p.signIn("a");
  const poll = p.tick();
  const refresh = p.snapshot.refresh();
  const newer = p.next("/api/dashboard");
  p.snapshot.end();
  await p.signIn("b");
  await poll.answer({}, 401);
  await newer.answer({ devices: ["a"] });
  await refresh;
  assert.deepEqual(p.data.devices, ["b"]);
  assert.equal(p.timers.size, 1);
});

test("an older answer that arrives after a newer one is dropped", async () => {
  const p = page();
  await p.signIn("a");
  const poll = p.tick();
  const first = p.snapshot.refresh();
  const older = p.next("/api/dashboard");
  const second = p.snapshot.refresh();
  await p.next("/api/dashboard").answer({ devices: ["new"] });
  await older.answer({ devices: ["older"] });
  await poll.answer({ devices: ["oldest"] });
  await Promise.all([first, second]);
  assert.deepEqual(p.data.devices, ["new"]);
});

test("an outage keeps the last snapshot until the server answers again", async () => {
  const p = page();
  await p.signIn("a");
  await p.tick().fail();
  assert.equal(p.reachable(), false);
  assert.deepEqual(p.data.devices, ["a"]);
  await p.tick().answer({}, 502);
  assert.equal(p.reachable(), false);
  await p.tick().answer({ devices: ["back"] });
  assert.equal(p.reachable(), true);
  assert.deepEqual(p.data.devices, ["back"]);
});

test("a change loads the dashboard again and says why it could not", async () => {
  const p = page();
  await p.signIn("a");
  const refresh = p.snapshot.refresh();
  await p.next("/api/dashboard").answer({ devices: ["changed"] });
  await refresh;
  assert.deepEqual(p.data.devices, ["changed"]);
  const failed = assert.rejects(p.snapshot.refresh(), /Try later/);
  await p.next("/api/dashboard").answer({ error: "Try later" }, 503);
  await failed;
  assert.equal(p.timers.size, 1);
});
