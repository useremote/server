// Stages what the Remote Server installer carries so a fresh computer needs nothing else (docs/development.md#installer):
//
//   bundle/node/     node.exe from a pinned Node 26 release, and its LICENSE
//   bundle/server/   the dashboard server, its built page, the remote-server CLI, the shared packages, the engine
//                    files they import and only the production packages they load, laid out as `staged` says
//   bundle/bin/      remote-server.cmd, which runs the bundled CLI with the bundled Node. Only this folder goes in PATH
//
// The Node archive is downloaded from nodejs.org once into bundle/cache and checked against the SHA-256 pinned below
// and against the release's SHASUMS256.txt on every download; a cached archive is checked against the pin each run.
// Packages come from this checkout's node_modules (installed by `npm ci`), so the versions are the lockfile's.
//
// node app/scripts/bundle.mjs              stage only
// node app/scripts/bundle.mjs --installer  stage, build the app, then pack the NSIS installer with Tauri's bundler
//
// The app and the installer carry the version and channel the dashboard page was built with (dist/build-info.json, from
// `npm run build -w dashboard -- --channel-stamp ...`). The installer is Remote-Server-Setup-x64.exe for every version.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, relative, sep } from "node:path";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";
import { INSTALLER } from "../../packages/shared/releases.ts";

export const NODE = {
  version: "26.15.1",
  // https://nodejs.org/dist/v26.15.1/SHASUMS256.txt
  sha256: { "win-x64": "d2547f11d5f9b9d227c73ae32ce7c47ea9acfdf1fe77421268909c5e0c37de1e" },
};

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const desktop = join(here, "..");
const out = join(desktop, "bundle");

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The hash SHASUMS256.txt gives for `name`, or undefined. */
export function shasumFor(text, name) {
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(line.trim());
    if (m && m[2] === name) return m[1];
  }
  return undefined;
}

/** The package a bare import names (`@scope/name` or `name`), or undefined for relative, absolute and node: imports. */
export function packageOf(specifier) {
  if (/^(\.|\/|[a-zA-Z]:|node:|data:|file:)/.test(specifier)) return undefined;
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/**
 * What a source file loads: the specifiers of its imports, re-exports, dynamic imports and requires. Comment lines
 * are skipped, so prose like `from "x"` isn't one, and so are type-only imports, which load nothing.
 */
export function importsOf(source) {
  const found = [];
  const patterns = [/\bfrom\s*["']([^"']+)["']\s*;?\s*$/, /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g, /^\s*import\s*["']([^"']+)["']/, /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g];
  let typeOnly = false;
  for (const line of source.split(/\r?\n/)) {
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
    if (/^\s*(import|export)\s+type\s/.test(line)) typeOnly = true;
    for (const re of patterns) {
      for (const m of re.global ? line.matchAll(re) : [re.exec(line)].filter(Boolean)) {
        if (!(typeOnly && re === patterns[0])) found.push(m[1]);
      }
    }
    if (typeOnly && (patterns[0].test(line) || /;\s*$/.test(line))) typeOnly = false;
  }
  return found;
}

/** The packages a source file loads by name. */
export const bareImports = (source) => new Set(importsOf(source).map(packageOf).filter(Boolean));

/**
 * Every package directory the runtime loads, starting from `direct` imported at `from`, resolved the way Node does
 * (the nearest node_modules up the tree). Dependencies come from each package.json; optional ones that aren't
 * installed are skipped, as their packages do at run time. Throws for a required package that isn't installed.
 */
export function runtimeClosure(direct, from, stop) {
  const dirs = new Map();
  const resolveFrom = (name, start) => {
    for (let dir = start; ; dir = dirname(dir)) {
      const candidate = join(dir, "node_modules", ...name.split("/"));
      if (existsSync(join(candidate, "package.json"))) return candidate;
      if (dir === stop || dirname(dir) === dir) return undefined;
    }
  };
  const queue = [...direct].map((name) => ({ name, start: from, optional: false }));
  while (queue.length) {
    const { name, start, optional } = queue.shift();
    const dir = resolveFrom(name, start);
    if (!dir) {
      if (optional) continue;
      throw new Error(`The server imports ${name}, which isn't installed. Run npm ci.`);
    }
    if (dirs.has(dir)) continue;
    dirs.set(dir, name);
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    for (const dep of Object.keys(pkg.dependencies ?? {})) queue.push({ name: dep, start: dir, optional: false });
    for (const dep of Object.keys({ ...pkg.optionalDependencies, ...pkg.peerDependencies })) queue.push({ name: dep, start: dir, optional: true });
  }
  return dirs;
}

function walk(dir, keep, files = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, keep, files);
    else if (keep(path)) files.push(path);
  }
  return files;
}

const isTest = (path) => /\.test\.[cm]?[jt]s$/.test(path) || path.split(sep).includes("tests");

/**
 * Where a file of this repository goes in bundle/server. The dashboard is in apps/dashboard and the CLI in
 * apps/server/cli, as every installed copy has them: upgrades, uninstallers and sign-in entries name those paths.
 */
export function staged(rel) {
  const path = rel.split(/[\\/]/).join("/");
  if (path === "cli/package.json") return "apps/server/package.json";
  return path.replace(/^cli\//, "apps/server/cli/").replace(/^dashboard\//, "apps/dashboard/");
}

/** A CLI source for its place in the bundle, where the dashboard is one folder further up. */
export const stagedCli = (code) => code.replace(/(["'])\.\.\/dashboard\//g, "$1../../dashboard/");

/**
 * Files the installer never carries though git tracks them: tests, test helpers, end-to-end and demo scripts, and
 * TypeScript project files. `rel` is relative to the repository, either separator.
 */
export function excluded(rel) {
  const parts = rel.split(/[\\/]/);
  const name = parts.at(-1) ?? "";
  return parts.includes("tests") || parts.includes("test") || name === "tsconfig.json" || name === "demo-user.ts"
    || /(\.test|-tests?|-for-tests|-e2e|\.e2e)\.[cm]?[jt]s$/.test(name);
}

/** The files git tracks under `dirs`, as absolute paths. Untracked work in the checkout never ships. */
export function trackedFiles(dirs, cwd = root) {
  const out = spawnSync("git", ["ls-files", "-z", "--", ...dirs], { cwd, encoding: "utf8" });
  if (out.status !== 0) throw new Error(`git ls-files failed: ${out.stderr || out.error?.message}`);
  return new Set(out.stdout.split("\0").filter(Boolean).map((f) => join(cwd, ...f.split("/"))));
}

/**
 * Checks each staged package against package-lock.json: listed at that path, the same version, and not a
 * development-only package. `dirs` are absolute package folders under `root`.
 */
export function checkLock(dirs, lock, base = root) {
  const wrong = [];
  for (const dir of dirs) {
    const key = relative(base, dir).split(sep).join("/");
    const entry = lock.packages?.[key];
    const version = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
    if (!entry) wrong.push(`${key} isn't in package-lock.json`);
    else if (entry.version !== version) wrong.push(`${key} is ${version}, package-lock.json says ${entry.version}`);
    else if (entry.dev) wrong.push(`${key} is a development dependency`);
  }
  if (wrong.length) throw new Error(`node_modules doesn't match package-lock.json (run npm ci): ${wrong.join("; ")}.`);
}

function copyTree(from, to, keep = (p) => !isTest(p)) {
  for (const file of walk(from, keep)) {
    const target = join(to, relative(from, file));
    mkdirSync(dirname(target), { recursive: true });
    cpSync(file, target);
  }
}

/** A workspace package as plain JavaScript: types stripped, `./x.ts` imports and exports renamed to `.js`. */
export function stagePackage(from, to, tracked = trackedFiles([relative(root, from).split(sep).join("/")])) {
  for (const file of [...tracked].filter((p) => !excluded(relative(root, p)))) {
    const rel = relative(from, file);
    let target = join(to, rel);
    mkdirSync(dirname(target), { recursive: true });
    if (rel === "package.json") {
      writeFileSync(target, readFileSync(file, "utf8").replace(/(\.\/[^"]+)\.ts"/g, '$1.js"'));
    } else if (file.endsWith(".ts") && !file.endsWith(".d.ts")) {
      target = target.slice(0, -3) + ".js";
      writeFileSync(target, renameTsSpecifiers(stripTypeScriptTypes(readFileSync(file, "utf8"), { mode: "strip" })));
    } else cpSync(file, target);
  }
}

/** Relative `.ts` import specifiers renamed to `.js`. */
export const renameTsSpecifiers = (code) => code.replace(/(["'])(\.\.?\/[^"'\n]+)\.ts\1/g, "$1$2.js$1");

async function download(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Couldn't download ${url}: HTTP ${res.status}.`);
  return Buffer.from(await res.arrayBuffer());
}

/** node.exe and its LICENSE in bundle/node, from a checked archive. */
async function stageNode(platform = "win-x64") {
  const name = `node-v${NODE.version}-${platform}`;
  const archive = `${name}.zip`;
  const pinned = NODE.sha256[platform];
  if (!pinned) throw new Error(`No pinned Node archive for ${platform}.`);
  const cache = join(out, "cache");
  mkdirSync(cache, { recursive: true });
  const cached = join(cache, archive);
  if (!existsSync(cached) || sha256(readFileSync(cached)) !== pinned) {
    const base = `https://nodejs.org/dist/v${NODE.version}/`;
    console.log(`Downloading ${base}${archive}`);
    const sums = (await download(base + "SHASUMS256.txt")).toString("utf8");
    const listed = shasumFor(sums, archive);
    if (listed !== pinned) throw new Error(`SHASUMS256.txt lists ${listed ?? "nothing"} for ${archive}, not the pinned ${pinned}.`);
    const bytes = await download(base + archive);
    const actual = sha256(bytes);
    if (actual !== pinned) throw new Error(`${archive} has SHA-256 ${actual}, not the pinned ${pinned}.`);
    writeFileSync(cached, bytes);
  }
  const node = join(out, "node");
  rmSync(node, { recursive: true, force: true });
  mkdirSync(node, { recursive: true });
  // Windows' own bsdtar reads zip files. Only the runtime and its license are taken; npm isn't needed.
  const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  const extract = spawnSync(tar, ["-xf", cached, "-C", node, "--strip-components", "1", `${name}/node.exe`, `${name}/LICENSE`], { stdio: "inherit" });
  if (extract.status !== 0 || !existsSync(join(node, "node.exe"))) throw new Error(`Couldn't extract node.exe from ${cached}.`);
  return join(node, "node.exe");
}

/** The server payload in bundle/server. */
function stageServer() {
  const server = join(out, "server");
  rmSync(server, { recursive: true, force: true });
  const dist = join(root, "dashboard", "dist");
  if (!existsSync(join(dist, "index.html"))) throw new Error("The dashboard page isn't built. Run npm run build -w dashboard first.");
  // The server and CLI files, and every file of this repository they load by a relative path (page modules they
  // share, such as dashboard/src/lib/settings.ts). Packages and the engine are staged below.
  const tracked = trackedFiles(["dashboard", "cli"]);
  const sources = new Set([...trackedFiles(["dashboard/server", "dashboard/package.json", "cli"])].filter((p) => !excluded(relative(root, p))));
  const queue = [...sources];
  while (queue.length) {
    const file = queue.pop();
    if (!/\.[cm]?[jt]s$/.test(file)) continue;
    for (const spec of importsOf(readFileSync(file, "utf8")).filter((s) => s.startsWith("."))) {
      const target = join(dirname(file), spec);
      const rel = relative(root, target);
      if (rel.startsWith("..") || /^(node_modules|engine|packages)[\\/]/.test(rel)) throw new Error(`${relative(root, file)} loads ${spec}, outside what the installer carries.`);
      if (!existsSync(target)) throw new Error(`${relative(root, file)} loads ${spec}, which doesn't exist.`);
      if (!tracked.has(target)) throw new Error(`${relative(root, file)} loads ${spec}, which git doesn't track.`);
      if (excluded(rel)) throw new Error(`${relative(root, file)} loads ${spec}, a test or demo file.`);
      if (!sources.has(target)) {
        sources.add(target);
        queue.push(target);
      }
    }
  }
  for (const file of sources) {
    const rel = relative(root, file);
    const target = join(server, staged(rel));
    mkdirSync(dirname(target), { recursive: true });
    if (/^cli[\\/].*\.ts$/.test(rel)) writeFileSync(target, stagedCli(readFileSync(file, "utf8")));
    else cpSync(file, target);
  }
  copyTree(dist, join(server, "apps", "dashboard", "dist"), () => true);
  writeFileSync(join(server, "package.json"), JSON.stringify({ name: "remote-server-bundle", private: true, license: "MIT" }, null, 2) + "\n");
  cpSync(join(root, "LICENSE"), join(server, "LICENSE"));

  // Workspace packages are copies, not links: the installer can't carry links. Node strips types only outside
  // node_modules, so their TypeScript is stripped here (erasable syntax only, as Node runs it in the checkout) and
  // their .ts specifiers and exports point at the .js files.
  const modules = join(server, "node_modules");
  for (const name of ["shared", "engine-client"]) stagePackage(join(root, "packages", name), join(modules, "@remote", name));
  // engine-client imports the engine's own JavaScript by a relative path (../../engine/backend/headless), which
  // from node_modules/@remote/engine-client lands in node_modules/engine. The engine is GPL-3.0: its notices go too.
  const engineImports = [...readFileSync(join(root, "packages", "engine-client", "index.ts"), "utf8").matchAll(/["']\.\.\/\.\.\/engine\/([^"']+)["']/g)].map((m) => m[1]);
  for (const file of [...engineImports, "LICENSE", "COPYRIGHT"]) {
    const target = join(modules, "engine", ...file.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(root, "engine", ...file.split("/")), target);
  }

  // Only the packages the server code loads, and what they need.
  const direct = new Set();
  for (const file of [...sources, ...walk(join(modules, "@remote"), () => true)].filter((p) => /\.[cm]?[jt]s$/.test(p))) {
    for (const name of bareImports(readFileSync(file, "utf8"))) direct.add(name);
  }
  for (const name of [...direct]) if (name.startsWith("@remote/")) direct.delete(name);
  const closure = runtimeClosure(direct, join(root, "dashboard", "server"), root);
  checkLock([...closure.keys()], JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")));
  // Where the repository has them, so each package finds the same versions it does here.
  for (const [dir] of closure) {
    const real = realpathSync(dir);
    // A package's own node_modules holds nested versions the closure lists separately when they are needed.
    copyTree(real, join(server, staged(relative(root, dir))), (p) => !relative(real, p).split(sep).includes("node_modules"));
  }
  return { server, packages: [...closure.values()].sort() };
}

/**
 * bin/remote-server.cmd: the bundled CLI with the bundled Node, from any folder, with its arguments and exit code. The
 * install folder is found in a subroutine because %~dp0 is the current folder when a quoted "remote-server" comes from PATH.
 */
export const SHIM = [
  "@echo off",
  "setlocal",
  "call :folder",
  '"%REMOTE_SERVER_DIR%\\node\\node.exe" "%REMOTE_SERVER_DIR%\\server\\apps\\server\\cli\\main.ts" %*',
  "exit /b %errorlevel%",
  ":folder",
  'for %%I in ("%~dp0..") do set "REMOTE_SERVER_DIR=%%~fI"',
  "exit /b",
  "",
].join("\r\n");

function writeShim() {
  rmSync(join(out, "bin"), { recursive: true, force: true });
  mkdirSync(join(out, "bin"));
  writeFileSync(join(out, "bin", "remote-server.cmd"), SHIM);
}

/** The bundled Node loads the CLI and the server's modules from the payload alone. */
function smokeTest(node, server) {
  const data = join(out, "cache", "smoke-data");
  rmSync(data, { recursive: true, force: true });
  mkdirSync(data, { recursive: true });
  const env = { ...process.env, REMOTE_AUTH_FILE: join(data, "auth.json"), NODE_PATH: "" };
  const cli = spawnSync(node, [join(server, "apps", "server", "cli", "main.ts"), "version", "--json", "--data-dir", data], { env, encoding: "utf8", cwd: data });
  const answer = (cli.stdout ?? "").trim().split(/\r?\n/).pop() ?? "";
  if (cli.status !== 0 || !answer.includes('"ok":true')) throw new Error(`The bundled CLI didn't run: ${cli.stderr || answer}`);
  const app = new URL("file:///" + join(server, "apps", "dashboard", "server", "app.ts").replace(/\\/g, "/")).href;
  const load = spawnSync(node, ["--input-type=module", "-e", `await import(${JSON.stringify(app)}); process.exit(0)`], { env, encoding: "utf8", cwd: data });
  if (load.status !== 0) throw new Error(`The bundled server didn't load: ${load.stderr}`);
  rmSync(data, { recursive: true, force: true });
}

async function main() {
  const installer = process.argv.includes("--installer");
  if (process.platform !== "win32") throw new Error("The Remote Server installer is built on Windows.");
  mkdirSync(out, { recursive: true });
  const node = await stageNode();
  const { server, packages } = stageServer();
  writeShim();
  smokeTest(node, server);
  console.log(`Staged Node ${NODE.version} and the server with ${packages.length} packages: ${packages.join(", ")}.`);
  if (!installer) return;
  // rustup's cargo even when this shell's PATH lacks it.
  const cargoBin = join(process.env.USERPROFILE ?? "", ".cargo", "bin");
  if (!process.env.PATH?.split(delimiter).includes(cargoBin)) process.env.PATH = cargoBin + delimiter + process.env.PATH;
  // The same stamp the server reports, so the app, its installer and its updates agree.
  const { version, channel } = JSON.parse(readFileSync(join(root, "dashboard", "dist", "build-info.json"), "utf8"));
  process.env.REMOTE_BUILD_CHANNEL = channel === "development" ? "" : channel;
  const productName = channel === "dev" ? "Remote Server (Dev)" : "Remote Server";
  process.env.TAURI_CONFIG = JSON.stringify({ version, productName });
  const stamp = join(desktop, "target", "installer", "version.conf.json");
  mkdirSync(dirname(stamp), { recursive: true });
  writeFileSync(stamp, process.env.TAURI_CONFIG + "\n");
  // The window is native (view/), so cargo builds the app and Tauri's bundler only packs the installer.
  const app = spawnSync("cargo", ["build", "--release", "--locked"], { cwd: desktop, stdio: "inherit" });
  if (app.status !== 0) throw new Error("The app didn't build.");
  // The bundler packs mainBinaryName. Without this copy it fails, or packs one left by an older build.
  copyFileSync(join(desktop, "target", "release", "remote-server-app.exe"), join(desktop, "target", "release", "Remote Server.exe"));
  const tauri = join(root, "node_modules", "@tauri-apps", "cli", "tauri.js");
  const build = spawnSync(process.execPath, [tauri, "bundle", "--bundles", "nsis", "--config", "tauri.installer.conf.json", "--config", stamp, "--ci"], { cwd: desktop, stdio: "inherit" });
  if (build.status !== 0) throw new Error("The installer didn't build.");
  // Releases and the updater use a name without spaces or a version (crates/update).
  const dir = join(desktop, "target", "release", "bundle", "nsis");
  const setup = join(dir, INSTALLER);
  renameSync(join(dir, `${productName}_${version}_x64-setup.exe`), setup);
  console.log(`Built ${setup} (${channel}).`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
