// Builds the Remote dashboard into dist/.
//   node build.mjs          production build
//   node build.mjs --serve  rebuild on change and serve the app and its auth API on http://localhost:5173
//   --channel-stamp <stable|dev|development> [--prerelease <N>]
//                           what the build is made as, written to dist/build-info.json with its version (1.2.3, or
//                           1.2.3-dev.N). Also REMOTE_CHANNEL_STAMP and REMOTE_PRERELEASE. Without either, a checkout
//                           of a release tag (v1.2.3 or v1.2.3-dev.N) is stamped as that release,
//                           a build on the dev branch as dev (packages/shared/local-stamp.mjs), and anything else
//                           is a development build, which is never offered updates.
import * as esbuild from "esbuild";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { localStamp } from "../packages/shared/local-stamp.mjs";

const serve = process.argv.includes("--serve");
const root = new URL(".", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const dist = join(root, "dist");
const assets = join(dist, "assets");
const require = createRequire(import.meta.url);

// Kumo is written for React. Preact's compat layer runs it at a fraction of the size.
const alias = {
  react: "preact/compat",
  "react-dom": "preact/compat",
  "react-dom/client": "preact/compat/client",
  "react/jsx-runtime": "preact/jsx-runtime",
  "react/jsx-dev-runtime": "preact/jsx-runtime",
};

const tailwindCli = join(dirname(require.resolve("@tailwindcss/cli/package.json")), "dist/index.mjs");

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: root, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(err))));
  });
}

const hash = (buf) => createHash("sha256").update(buf).digest("hex").slice(0, 10);

// The logo, in the browser tab and in the app. Browsers keep assets for a year, so its name changes with its contents.
const icon = `favicon-${hash(await readFile(join(root, "src/favicon.svg")))}.svg`;

// Tailwind only scans the Kumo files that actually ended up in the bundle, not all of Kumo's dist.
async function buildCss(metafile) {
  const kumo = Object.keys(metafile.inputs).filter((f) => f.includes("node_modules/@cloudflare/kumo/dist/"));
  const input = join(root, ".tailwind-input.css");
  await writeFile(input, ['@import "./src/app.css";', ...kumo.map((f) => `@source "./${f}";`)].join("\n"));
  const tmp = join(assets, "app.tmp.css");
  try {
    await run(process.execPath, [tailwindCli, "-i", input, "-o", tmp, ...(serve ? [] : ["--minify"])]);
  } finally {
    await rm(input, { force: true });
  }
  const css = await readFile(tmp);
  await rm(tmp);
  const name = serve ? "app.css" : `app-${hash(css)}.css`;
  await writeFile(join(assets, name), css);
  return name;
}

// The build stamp: what this build is and which release channel it came from (server/config.ts reads it).
async function buildStamp() {
  const { channelOfVersion, stampVersion, versionOfTag } = await import("../packages/shared/releases.ts");
  const base = JSON.parse(await readFile(join(root, "package.json"), "utf8")).version;
  const flag = (name) => {
    const i = process.argv.indexOf(name);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const channel = flag("--channel-stamp") ?? process.env.REMOTE_CHANNEL_STAMP;
  const prerelease = flag("--prerelease") ?? process.env.REMOTE_PRERELEASE;
  if (channel) return { channel, version: stampVersion(base, channel, prerelease) };
  if (serve) return { channel: "development", version: base };
  try {
    const tags = execFileSync("git", ["tag", "--points-at", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split(/\s+/);
    for (const tag of tags) {
      const version = versionOfTag(tag);
      const channel = version && channelOfVersion(version);
      if (channel && version.split("-")[0] === base) return { channel, version };
    }
  } catch {}
  const local = localStamp(root);
  return { channel: local.channel, version: stampVersion(base, local.channel, local.prerelease) };
}
const stamp = await buildStamp();
const brand = "Remote";

async function writeHtml(jsName, cssName, preload = []) {
  const html = `<!doctype html>
<html lang="en" data-mode="dark" data-theme="kumo" data-build-channel="${stamp.channel}">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="dark">
    <meta name="theme-color" content="#000000">
    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; media-src 'self' blob:; base-uri 'none'; form-action 'self'; object-src 'none'">
    <title>${brand}</title>
    <link rel="icon" href="/assets/${icon}" type="image/svg+xml">
    <link rel="preload" href="/assets/inter.woff2" as="font" type="font/woff2" crossorigin>
    <link rel="stylesheet" href="/assets/${cssName}">
    <script type="module" src="/assets/${jsName}"></script>${preload.map((p) => `\n    <link rel="modulepreload" href="/assets/${p}">`).join("")}
  </head>
  <body>
    <div id="root"></div>
    <noscript>Remote needs JavaScript.</noscript>
  </body>
</html>
`;
  await writeFile(join(dist, "index.html"), html);
}

async function copyStatic() {
  await copyFile(require.resolve("@fontsource-variable/inter/files/inter-latin-wght-normal.woff2"), join(assets, "inter.woff2"));
  await copyFile(require.resolve("@fontsource-variable/inter/LICENSE"), join(assets, "inter-license.txt"));
  await copyFile(join(root, "src/favicon.svg"), join(assets, icon));
}

// Phosphor ships six weights per icon. The app and Kumo only use regular, bold and fill,
// so drop the other three at build time. This roughly halves the icon payload.
const keepWeights = new Set(["regular", "bold", "fill"]);
const trimPhosphor = {
  name: "trim-phosphor-weights",
  setup(build) {
    build.onLoad({ filter: /@phosphor-icons[\\/]react[\\/]dist[\\/]defs[\\/].*\.es\.js$/ }, async ({ path }) => {
      const src = await readFile(path, "utf8");
      const marks = [...src.matchAll(/\n  \[\n    "(\w+)",/g)];
      if (marks.length !== 6) return { contents: src, loader: "js" };
      const end = src.lastIndexOf("\n]);");
      let out = src.slice(0, marks[0].index);
      marks.forEach((m, i) => {
        if (keepWeights.has(m[1])) out += src.slice(m.index, i + 1 < marks.length ? marks[i + 1].index : end);
      });
      return { contents: out + src.slice(end), loader: "js" };
    });
  },
};

const options = {
  entryPoints: { app: join(root, "src/main.tsx") },
  bundle: true,
  format: "esm",
  target: "es2022",
  jsx: "automatic",
  jsxImportSource: "preact",
  alias,
  outdir: assets,
  entryNames: serve ? "[name]" : "[name]-[hash]",
  chunkNames: "chunk-[hash]",
  splitting: true,
  minify: !serve,
  sourcemap: serve ? "inline" : false,
  legalComments: "linked",
  define: { REMOTE_ICON: JSON.stringify("/assets/" + icon), "process.env.NODE_ENV": serve ? '"development"' : '"production"' },
  metafile: true,
  plugins: [trimPhosphor],
  logLevel: "warning",
};

// The worker Firefox decodes and draws the stream in (src/lib/video-pipeline.ts), one file of its own. The app is told
// its name, which changes with its contents like every other asset's.
const worker = { ...options, entryPoints: { "video-worker": join(root, "src/lib/video-worker.ts") }, splitting: false, plugins: [] };
const named = (url) => ({ ...options, define: { ...options.define, REMOTE_VIDEO_WORKER: JSON.stringify(url) } });

await rm(dist, { recursive: true, force: true });
await mkdir(assets, { recursive: true });
await copyStatic();
await writeFile(join(dist, "build-info.json"), JSON.stringify(stamp, null, 2) + "\n");
console.log(`Remote dashboard ${stamp.version} (${stamp.channel})`);

if (!serve) {
  const built = await esbuild.build(worker);
  const file = Object.keys(built.metafile.outputs).find((f) => f.endsWith(".js"));
  const result = await esbuild.build(named("/assets/" + file.split("/").pop()));
  const outputs = result.metafile.outputs;
  // Lazily loaded pages are entry points too, in whatever order their hashes give: pick the app's own.
  const [entry, meta] = Object.entries(outputs).find(([, o]) => o.entryPoint?.replace(/\\/g, "/").endsWith("src/main.tsx"));
  const base = (f) => f.split("/").pop();
  // Preload what the entry imports up front, so chunks fetch in parallel instead of in a waterfall.
  const preload = meta.imports.filter((i) => i.kind === "import-statement").map((i) => base(i.path));
  const css = await buildCss(result.metafile);
  await writeHtml(base(entry), css, preload);
  const first = [entry, ...meta.imports.filter((i) => i.kind === "import-statement").map((i) => i.path)];
  const files = await readdir(assets);
  for (const f of files) {
    const buf = await readFile(join(assets, f));
    const { gzipSync } = await import("node:zlib");
    console.log(`${f.padEnd(28)} ${(buf.length / 1024).toFixed(1).padStart(7)} KB  ${(gzipSync(buf).length / 1024).toFixed(1).padStart(6)} KB gzip`);
  }
  const { gzipSync } = await import("node:zlib");
  let raw = 0, gz = 0;
  for (const f of [...first.map(base), css]) {
    const buf = await readFile(join(assets, f));
    raw += buf.length;
    gz += gzipSync(buf).length;
  }
  console.log(`\nFirst load (JS and CSS): ${(raw / 1024).toFixed(1)} KB, ${(gz / 1024).toFixed(1)} KB gzip`);
} else {
  const rebuildCss = {
    name: "css",
    setup(build) {
      build.onEnd(async (result) => {
        if (!result.metafile) return;
        try {
          await buildCss(result.metafile);
        } catch (e) {
          console.error(e.message);
        }
      });
    },
  };
  await writeHtml("app.js", "app.css");
  await (await esbuild.context(worker)).watch();
  const ctx = await esbuild.context({ ...named("/assets/video-worker.js"), plugins: [trimPhosphor, rebuildCss] });
  await ctx.watch();
  // The auth server serves dist/ too, so the pages and /api share one origin, as in production.
  const { config } = await import("./server/config.ts");
  const { prepareDataDir } = await import("./server/data-dir.ts");
  const { startServer } = await import("./server/app.ts");
  prepareDataDir(config.authFile);
  await startServer({ dev: true });
  console.log(`Remote dashboard on ${config.origin}`);
}
