// The installer bundle's pure parts: the checksum list, which imports load what, and the package closure.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { bareImports, checkLock, excluded, importsOf, NODE, packageOf, renameTsSpecifiers, runtimeClosure, shasumFor, SHIM, staged, stagedCli } from "./bundle.mjs";

test("the pinned Node is a Node 26 release with a full SHA-256", () => {
  assert.match(NODE.version, /^26\.\d+\.\d+$/);
  assert.match(NODE.sha256["win-x64"], /^[0-9a-f]{64}$/);
});

test("SHASUMS256.txt is read line by line, by exact name", () => {
  const a = "a".repeat(64), b = "b".repeat(64);
  const text = `${a}  node-v26.1.0-win-x64.zip\n${b}  node-v26.1.0-win-x64.zip.sig\r\n${"c".repeat(64)} *node-v26.1.0-x64.msi\n`;
  assert.equal(shasumFor(text, "node-v26.1.0-win-x64.zip"), a);
  assert.equal(shasumFor(text, "node-v26.1.0-x64.msi"), "c".repeat(64));
  assert.equal(shasumFor(text, "node-v26.1.0-win-x64"), undefined);
  assert.equal(shasumFor(`${"g".repeat(64)}  x.zip`, "x.zip"), undefined, "not a hex digest");
});

test("only loading imports count, by package", () => {
  assert.equal(packageOf("@simplewebauthn/server/helpers"), "@simplewebauthn/server");
  assert.equal(packageOf("ws"), "ws");
  for (const local of ["./x.ts", "../a/b.ts", "node:fs", "/abs.js", "C:/x.js"]) assert.equal(packageOf(local), undefined, local);
  const source = [
    'import { WebSocket } from "ws";',
    'import type { Foo } from "type-only";',
    "import type {",
    "  Bar,",
    '} from "multi-line-type";',
    "import {",
    "  baz,",
    '} from "multi-line";',
    'export { qux } from "./local.ts";',
    'const lazy = await import("lazy-pkg");',
    '// The host learns from "stop" that it ended.',
    ' * a doc comment that says from "nothing"',
    'import "side-effect";',
  ].join("\n");
  assert.deepEqual(importsOf(source), ["ws", "multi-line", "./local.ts", "lazy-pkg", "side-effect"]);
  assert.deepEqual([...bareImports(source)].sort(), ["lazy-pkg", "multi-line", "side-effect", "ws"]);
});

test("workspace packages point their relative imports at the stripped .js files", () => {
  assert.equal(renameTsSpecifiers('import { a } from "./transfer.ts";\nexport * from \'../x/y.ts\';\nconst s = "keep.ts";'),
    'import { a } from "./transfer.js";\nexport * from \'../x/y.js\';\nconst s = "keep.ts";');
});

test("the closure follows dependencies the way Node resolves them, skipping missing optional ones", () => {
  const root = mkdtempSync(join(tmpdir(), "remote-bundle-"));
  const pkg = (dir, json) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify(json));
  };
  try {
    const modules = join(root, "node_modules");
    pkg(join(modules, "a"), { name: "a", dependencies: { b: "1" }, optionalDependencies: { "not-installed": "1" } });
    pkg(join(modules, "b"), { name: "b", dependencies: { c: "1" } });
    pkg(join(modules, "c"), { name: "c" });
    pkg(join(modules, "b", "node_modules", "c"), { name: "c", version: "nested" });
    pkg(join(modules, "unused"), { name: "unused" });
    const app = join(root, "dashboard", "server");
    mkdirSync(app, { recursive: true });
    const found = [...runtimeClosure(new Set(["a"]), app, root).keys()].map((d) => d.slice(root.length + 1).replace(/\\/g, "/"));
    assert.deepEqual(found.sort(), ["node_modules/a", "node_modules/b", "node_modules/b/node_modules/c"], "b's own nested c, never the unused package");
    assert.throws(() => runtimeClosure(new Set(["missing"]), app, root), /isn't installed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tests, test helpers, end-to-end and demo scripts never ship", () => {
  for (const name of ["dashboard/server/codec.test.ts", "dashboard/server/pair-for-tests.ts", "dashboard/server/pairing-e2e.ts",
    "dashboard/server/demo-user.ts", "cli/tsconfig.json", "cli/tests/server-state.json", "dashboard/tests/viewer.mjs", "x\\y-tests.ts"]) assert.ok(excluded(name), name);
  for (const name of ["dashboard/server/main.ts", "dashboard/server/pairing.ts", "dashboard/server/reset.ts", "dashboard/src/lib/settings.ts"])
    assert.ok(!excluded(name), name);
});

test("the server and CLI keep the installed copies' paths, and the CLI finds the dashboard there", () => {
  assert.equal(staged("dashboard\\server\\main.ts"), "apps/dashboard/server/main.ts");
  assert.equal(staged("cli/main.ts"), "apps/server/cli/main.ts");
  assert.equal(staged("cli/package.json"), "apps/server/package.json");
  assert.equal(staged("node_modules/ws"), "node_modules/ws");
  assert.equal(staged("dashboard/node_modules/ws"), "apps/dashboard/node_modules/ws");
  assert.equal(stagedCli('import { a } from "../dashboard/server/a.ts";\nnew URL("../dashboard/", import.meta.url);\nimport "./lifecycle.ts";'),
    'import { a } from "../../dashboard/server/a.ts";\nnew URL("../../dashboard/", import.meta.url);\nimport "./lifecycle.ts";');
});

test("staged packages must match package-lock.json", () => {
  const root = mkdtempSync(join(tmpdir(), "remote-lock-"));
  try {
    const at = (rel, version) => {
      mkdirSync(join(root, ...rel.split("/")), { recursive: true });
      writeFileSync(join(root, ...rel.split("/"), "package.json"), JSON.stringify({ version }));
      return join(root, ...rel.split("/"));
    };
    const ws = at("node_modules/ws", "8.0.0"), nested = at("node_modules/a/node_modules/b", "2.0.0");
    const lock = { packages: { "node_modules/ws": { version: "8.0.0" }, "node_modules/a/node_modules/b": { version: "2.0.0" } } };
    checkLock([ws, nested], lock, root);
    assert.throws(() => checkLock([ws], { packages: { "node_modules/ws": { version: "8.0.1" } } }, root), /package-lock.json says 8.0.1/);
    assert.throws(() => checkLock([ws], { packages: {} }, root), /isn't in package-lock.json/);
    assert.throws(() => checkLock([ws], { packages: { "node_modules/ws": { version: "8.0.0", dev: true } } }, root), /development dependency/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("remote-server.cmd runs by name from any folder and passes on arguments and the exit code", { skip: process.platform !== "win32" }, () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "remote-shim-")));
  try {
    // An install folder with the characters cmd treats specially.
    const dir = join(root, "Remote Server & (x86) 100% ^ \u00fc!");
    const bin = join(dir, "bin"), cli = join(dir, "server", "apps", "server", "cli"), node = join(dir, "node", "node.exe"), elsewhere = join(root, "some where");
    for (const d of [bin, cli, join(dir, "node"), elsewhere]) mkdirSync(d, { recursive: true });
    try { linkSync(process.execPath, node); } catch { copyFileSync(process.execPath, node); }
    writeFileSync(join(bin, "remote-server.cmd"), SHIM);
    writeFileSync(join(cli, "main.ts"), "console.log(JSON.stringify({ args: process.argv.slice(2), exe: process.execPath, main: process.argv[1] })); process.exit(7);");
    const path = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH");
    // First on PATH, so an installed remote-server is never the one that runs.
    const env = { ...process.env, [path]: bin + delimiter + process.env[path] };
    const cmd = (line) => spawnSync("cmd.exe", ["/d", "/s", "/c", `"${line}"`], { cwd: elsewhere, env, encoding: "utf8", windowsVerbatimArguments: true });
    const powershell = (line) => spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `${line}; exit $LASTEXITCODE`], { cwd: elsewhere, env, encoding: "utf8" });
    const args = ["backup", "export", "a b", "C:\\My files\\x & y (1).rsbak", "--public-url=https://a.example/?b=c"];
    const quoted = args.map((a) => `"${a}"`).join(" ");
    const single = args.map((a) => `'${a}'`).join(" ");
    const full = join(bin, "remote-server.cmd");
    for (const [what, r] of Object.entries({
      "cmd by name": cmd(`remote-server ${quoted}`), "cmd by quoted name": cmd(`"remote-server" ${quoted}`),
      "PowerShell by name": powershell(`remote-server ${single}`), "PowerShell by path": powershell(`& '${full}' ${single}`),
    })) {
      assert.equal(r.status, 7, `${what}: ${r.stderr}`);
      assert.deepEqual(JSON.parse(r.stdout), { args, exe: node, main: join(cli, "main.ts") }, what);
    }
    assert.equal(cmd("remote-server || echo failed").stdout.trim().split(/\r?\n/).pop(), "failed", "a failure is one for && and || too");
    assert.deepEqual(JSON.parse(cmd("remote-server").stdout).args, [], "no arguments");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
