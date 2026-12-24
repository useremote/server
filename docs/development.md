# Development

How to build Remote Server, run it from a checkout and test it. Channels, signing and publishing are in [releases](releases.md).

## Prerequisites

- Node 26. CI and the author use it. The dashboard server runs TypeScript directly with `node server/main.ts`.
- Git with submodule support.
- For the Remote Server app, on Windows: Visual Studio Build Tools with the C++ workload, and rustup. `app/rust-toolchain.toml` pins the MSVC toolchain `stable-x86_64-pc-windows-msvc`, which rustup installs on first use.

## Checkout

```sh
git clone --recurse-submodules https://github.com/useremote/server.git
cd server
npm ci
```

Use `git submodule update --init` if the clone was not recursive. The dashboard imports modules from `engine/backend/headless` through `packages/engine-client`, so `npm run check` and `npm run build` need the submodule. See [streaming engine](engine.md).

## Commands

Run from the repository root unless noted.

| Command | What it does |
| --- | --- |
| `npm ci` | Installs the workspaces `dashboard`, `cli` and `packages/*` |
| `npm run check` | `tsc` for the dashboard page, the dashboard server and the `remote-server` CLI |
| `node --test dashboard/server/*.test.ts` | The dashboard server tests, see [Tests](#tests) |
| `npm run build` | Builds the dashboard into `dashboard/dist` |
| `npm run server -- <command>` | The `remote-server` CLI, see [commands](commands.md) |
| `node --test cli/*.test.ts` | CLI tests: starts a real server on port 5394 in a temporary data folder |
| `node app/scripts/bundle.mjs --installer` | Builds the Windows installer, after `npm run build`. See [installer](#installer) |
| `node --test app/scripts/*.test.mjs` | Tests of what the installer carries, and of `remote-server.cmd` on Windows |
| `npm run dashboard` | Runs `node build.mjs --serve`: rebuilds on change and serves the page and API on `http://localhost:5173` |
| `npm run start -w dashboard` | Serves a built dashboard. Run `npm run build` first |
| `npm run reset-passkeys -w dashboard -- --yes` | Removes the owner account and every sign-in method, see [account recovery](security.md#account-recovery) |

In `app/`: `cargo check --locked`, `cargo test --locked`, `cargo build --release --locked`. Debug builds use `REMOTE_SERVER_NODE` when set, then bundled Node if present, then Node from `PATH`. Release builds use only bundled Node.

The window is native: `app/view` holds its pages and behavior over `crates/remote-ui` and the Kumo port in `kumo/`. `cargo test` there runs it with fixed answers, and its parity test draws each scenario to PNG files when `REMOTE_PARITY_OUT` names a folder. `kumo/`, `crates/remote-ui` and `crates/update` have tests of their own. Where no `rust-toolchain.toml` applies, set `RUSTUP_TOOLCHAIN=stable-x86_64-pc-windows-msvc`.

### Shared folders

`kumo/`, `crates/remote-ui/`, `crates/update/` and `protocol/` are byte for byte the same in [useremote/connect](https://github.com/useremote/connect). Copy a change to both. `.github/scripts/shared-folders.sh` compares the committed folders with the other repository's branch of the same name, or `main`. A difference is a warning in CI and stops a release. The dashboard's tests check its constants, limits and message names against `protocol/`.

## Installer

The installer carries everything the server needs, so a fresh computer needs nothing else installed:

```sh
npm ci
npm run build
node app/scripts/bundle.mjs --installer
```

It is written to `app/target/release/bundle/nsis/Remote-Server-Setup-x64.exe`. The version and channel come from `dist/build-info.json`, see [versions](releases.md#versions).

`bundle.mjs` stages `app/bundle/` (never committed) and `--installer` then builds the app with cargo and runs Tauri's bundler (`tauri bundle`) with `tauri.installer.conf.json`, which adds the staged folders as resources. Without `--installer` it only stages.

- `node/`: `node.exe` and its license from a pinned Node 26 release (`NODE` in the script). The zip is downloaded from nodejs.org once into `bundle/cache`. A download must match both the SHA-256 pinned in the script and the release's `SHASUMS256.txt`, and a cached zip is checked against the pin on every run. To move to a newer Node 26, change the version and hash together from that release's `SHASUMS256.txt`.
- `server/`: the dashboard server and the CLI, every repository file they load by a relative path, `dashboard/dist`, and in `node_modules` only the packages the server code imports and their dependencies, copied from this checkout's `npm ci` install. Source files come only from what git tracks (their working copies), never tests, test helpers (`*-for-tests.ts`), end-to-end or demo scripts; a runtime import of an untracked or test file fails the build. Each package must match `package-lock.json` (path, version, not a development dependency), or the build fails and says to run `npm ci`. The workspace packages `@remote/shared` and `@remote/engine-client` are copied with their types stripped, since Node doesn't strip types inside `node_modules`, and the engine's JavaScript they import comes along with the engine's GPL notices. The dashboard is in `apps/dashboard` and the CLI in `apps/server/cli` there, the paths every installed copy has had, because upgrades, the uninstaller and sign-in entries name them.
- `bin/`: `remote-server.cmd`, which runs the bundled CLI with the bundled Node.

Before building, the script runs the bundled CLI (`version`) and loads the server's modules with the bundled Node, so a missing file or package fails the build rather than the installed app. The app finds `node\node.exe` and `server\apps\server\cli\main.ts` beside itself; the CLI starts the server with the Node that runs it, so the bundled one throughout.

It installs to `%LOCALAPPDATA%\Remote Server`, for the current Windows user, and adds only its `bin` folder to that user's PATH. The app edits PATH through the registry, since NSIS cuts long values short. The uninstaller removes exactly that entry. Accounts and backups are in the [data folder](configuration.md#data-folder).

## Tests

Run `node --test dashboard/server/*.test.ts` from the root. The tests use temporary data and simulated hosts, and cover sign-in and account recovery (with a simulated identity provider), access modes and permissions, invitations, the activity journal and history, the device relay and stream viewer, power, Wake-on-LAN, the owner terminal and its re-verification, transfer, native touch, shortcuts, viewer preference backup and the release check. Single files work too, for example `node --test dashboard/server/terminal.test.ts`.

`dashboard/tests/*.mjs` are Playwright scripts and benchmarks that drive a running dashboard, most of them one they start themselves with temporary data. They are run by hand and not by CI. Set `REMOTE_CHROMIUM` to a Chromium executable.

Three scripts need Remote Connect too. They use a checkout of [useremote/connect](https://github.com/useremote/connect) beside this repository, or the folder in `REMOTE_CONNECT_DIR`:

- `node dashboard/server/pairing-e2e.ts` pairs Remote Connect's own code with this server over HTTPS. It needs Rust.
- `node dashboard/tests/engine-bench.mjs` measures the engine on this computer's GPU. Build Remote Connect first.
- `node dashboard/tests/desktop-flow.mjs` drove the old webview window and stops at once until it has a native driver.

`cargo test` in `app/` covers how the app reads the CLI's answers and restarts the server. `node app/tests/update-verification/run.mjs` puts signed, tampered and mismatched releases through the app's verifier and the dashboard's, with keys it makes itself.

## Continuous integration

The project uses two long-lived branches, `dev` for Dev pre-releases and `main` for Stable releases. CI runs on pushes to those branches and on every pull request.

`.github/workflows/ci.yml`:

| Job | Runner | Steps |
| --- | --- | --- |
| Dashboard | Ubuntu | `npm ci`, `npm run check`, the dashboard server and installer bundle tests, `npm run build` |
| Remote Server app | Windows | Updater, release verification, Kumo, shared window, CLI and app tests |
| Installer | Windows | Builds the installer, then installs, starts, upgrades and uninstalls it silently |
| Engine submodule | Ubuntu | No missing or modified submodule, and the [pin check](engine.md#updating-the-engine) |
| Shared folders | Ubuntu | Warns when a [shared folder](#shared-folders) differs from Remote Connect's |

`.github/workflows/release.yml` is run by hand, see [make a release](releases.md#make-a-release).

### Security scans

`.github/workflows/security.yml` runs these scans. CodeQL default setup, secret scanning with push protection, and Dependabot alerts and security updates are on in the repository settings.

| Scan | Notes |
| --- | --- |
| `npm audit --omit=dev --audit-level=high` | Fails on high or critical advisories in production dependencies, which are what the dashboard server and the bundled pages run. A second, non-blocking run covers build tools too |
| `cargo audit` on the app's `Cargo.lock` | Fails on known vulnerabilities. Warnings such as unmaintained crates are listed only. The binary is downloaded from the RustSec release and checked against a pinned SHA-256 |
| `gitleaks git` over the full history | The CLI from the gitleaks release, checked against a pinned SHA-256 and the release checksum file. `gitleaks-action` is not used because it needs a license for organizations. Reviewed false positives are allowed in `.github/gitleaks.toml` |
| CodeQL default setup | A CodeQL job in a workflow is refused while it is on |

The scans also run every Monday. To run them locally, use `npm audit`, `cargo audit --file app/Cargo.lock` and `gitleaks git --config .github/gitleaks.toml .`.

## Conventions

UI follows the Kumo design system with real `@cloudflare/kumo` components. Theme tokens live in `packages/ui/theme.css`. UI copy avoids dot separators, bullets and dashes as text separators. Never commit settings, credentials, `.data/` or tunnel configuration.
