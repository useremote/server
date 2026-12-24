# Development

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

Use `git submodule update --init` if the clone was not recursive. The dashboard imports modules from `engine/backend/headless` through `packages/engine-client`, so `npm run check` and `npm run build` need the submodule. See [engine.md](engine.md).

## Commands

Run from the repository root unless noted.

| Command | What it does |
| --- | --- |
| `npm ci` | Installs the workspaces `dashboard`, `cli` and `packages/*` |
| `npm run check` | `tsc` for the dashboard page, the dashboard server and the `remote-server` CLI |
| `node --test dashboard/server/*.test.ts` | The dashboard server tests, see [Tests](#tests) |
| `npm run build` | Builds the dashboard into `dashboard/dist` |
| `npm run server -- <command>` | The `remote-server` CLI, see [server.md](server.md#cli-reference) |
| `node --test cli/*.test.ts` | CLI tests: starts a real server on port 5394 in a temporary data folder |
| `node app/scripts/bundle.mjs --installer` | Builds the Windows installer, after `npm run build`. See [installer](server.md#installer) |
| `node --test app/scripts/*.test.mjs` | Tests of what the installer carries |
| `npm run dashboard` | Runs `node build.mjs --serve`: rebuilds on change and serves the page and API on `http://localhost:5173` |
| `npm run start -w dashboard` | Serves a built dashboard. Run `npm run build` first |
| `npm run reset-passkeys -w dashboard -- --yes` | Removes the owner account and every sign-in method, see [security.md](security.md#account-recovery) |

In `app/`: `cargo check --locked`, `cargo test --locked`, `cargo build --release --locked`. Debug builds use `REMOTE_SERVER_NODE` when set, then bundled Node if present, then Node from `PATH`. Release builds use only bundled Node.

The window is native: `app/view` holds its pages and behavior over `crates/remote-ui` and the Kumo port in `kumo/`. `cargo test` there runs it with fixed answers, and its parity test draws each scenario to PNG files when `REMOTE_PARITY_OUT` names a folder. `kumo/`, `crates/remote-ui` and `crates/update` have tests of their own. Where no `rust-toolchain.toml` applies, set `RUSTUP_TOOLCHAIN=stable-x86_64-pc-windows-msvc`.

### Shared folders

`kumo/`, `crates/remote-ui/`, `crates/update/` and `protocol/` are byte for byte the same in [useremote/connect](https://github.com/useremote/connect). Copy a change to both. `.github/scripts/shared-folders.sh` compares the committed folders with the other repository's branch of the same name, or `main`. A difference is a warning in CI and stops a release. The dashboard's tests check its constants, limits and message names against `protocol/`.

### Release channels

Stable builds display **Remote Server** and Dev builds **Remote Server (Dev)** in the window, shortcuts and Add or Remove Programs. Installing one channel replaces the other and keeps accounts, pairings, settings and history.

| Channel | Branch | Releases | Takes |
| --- | --- | --- | --- |
| Stable | `main` | `vX.Y.Z` | stable |
| Dev | `dev` | `vX.Y.Z-dev.N`, a GitHub pre-release | dev and stable |

The version is in `app/tauri.conf.json`, `app/Cargo.toml`, `cli/package.json` and `dashboard/package.json`. Raise it in the README's download link too; a test compares them. The signed manifest records the bridge protocol (`BRIDGE_PROTOCOL` in `packages/shared/releases.ts`), which decides which versions of Remote Connect and this server work together.

The newest version among the channels a person follows wins. The Remote Server app follows its build's channel and installs verified updates. The dashboard's channel is in Settings > Server > Updates (Owner or Admin, saved in `auth.json`, preset by `REMOTE_UPDATE_CHANNEL`), and it only tells about updates. Both show the installed version and build channel. Existing saved Beta and Experimental preferences are read as Dev.

Each build is stamped with what it was made as. `release.yml` derives it from the branch: `main` for Stable, `dev` for Dev (`X.Y.Z-dev.<run number>`), and other branches for Development, which is never offered updates. A local build on the `dev` branch is a Dev build numbered by its commits (`X.Y.Z-dev.<commit count>`, `packages/shared/local-stamp.mjs`), and on any other branch a development build. To stamp it yourself: `npm run build -w dashboard -- --channel-stamp stable`. The app takes its stamp from the dashboard build. A dashboard built from a checkout of a release tag is stamped as that release by itself. The signed release manifest records the channel, and both verifiers refuse a manifest whose channel disagrees with its version's suffix or with GitHub's pre-release flag, so a signed dev can't be passed off as stable.

**Version order.** Versions are `X.Y.Z` with an optional `-dev.N`, with no leading zeros, and both the app and the dashboard refuse any other form. They compare as semantic versions: the numbers first, then a pre-release sorts before the release with the same numbers, and `N` compares as a number (`dev.10` is newer than `dev.9`). Bump `X.Y.Z` on `dev` when work on the next release starts, so subsequent Dev builds sort above it. Each check reads at most the five newest releases of the followed channels.

**Dashboards run from a branch.** A dashboard built from a branch other than `dev`, not a release tag, is a development build and lists no updates, so its owner won't hear of security releases. Stamp it for the channel you follow, for example `REMOTE_CHANNEL_STAMP=dev REMOTE_PRERELEASE=1 npm run build -w dashboard`.

Switching to a more stable channel never downgrades on its own. The current build stays until that channel has a newer version.

### Data versions and rollback

The dashboard records `schema` in `auth.json` (`dashboard/server/data-dir.ts`). At startup, a build that finds newer data refuses to start and says why, so an older build never rewrites data it doesn't understand. A build that finds older data copies `auth.json` to `auth.json.backup-<schema>-<time>` before migrating it, and keeps the newest five. The backups are owner-only on POSIX systems and are deleted after 30 days (see [security](security.md#dashboard-server)). The activity journal (`auth.json.activity.sqlite`) records its schema in SQLite's `user_version`; a build older than the journal refuses to start in the same way. The reset command (`npm run reset-passkeys`) also refuses newer data.

The dashboard also takes `dashboard.lock` in its data folder, so two dashboard servers never use the same `auth.json`. The lock is created atomically and records the process id, the computer and a random value; the running server touches it every 10 seconds. A lock whose process has ended, or that hasn't been touched for 60 seconds (so a process id reused after a crash doesn't keep it), is taken over, by one starting server at a time (`dashboard.lock.takeover` serializes it), so two servers starting together can't both run. A lock written on another computer (a shared folder) is never taken over: the error names that computer, and once no dashboard runs there, delete `dashboard.lock` by hand. A `dashboard.lock.takeover` older than a minute was left by a server that stopped while taking over; delete it when no dashboard is starting. The reset command takes the same lock when no dashboard runs, and otherwise writes beside the running one through the per-write lock.

To roll back, install the previous version. If it refuses to start because the data is newer, either install the newer version again, or stop the server and copy the backup made before the upgrade over `auth.json`, then start the older version. Changes made since that backup are lost.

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

`.github/workflows/release.yml` is manual: choose the branch. It builds the installer on Windows Server 2022. The signing job uses independent Stable and pre-release keys in protected environments. On public repositories it verifies build provenance before signing. A successful signed build prepares a draft for manual publication, whose only file is the installer, and puts the signed record for the update check on the `updates` branch. Publish right after merging to `main`, since the README links the new version. See [release signing](security.md#release-signing).

### Security scans

The repository workflow records GitHub settings for CodeQL default setup, secret scanning with push protection and Dependabot alerts and security updates. [Repository workflow](../.github/workflows/security.yml)

| Scan | Notes |
| --- | --- |
| `npm audit --omit=dev --audit-level=high` | Fails on high or critical advisories in production dependencies, which are what the dashboard server and the bundled pages run. A second, non-blocking run covers build tools too |
| `cargo audit` on the app's `Cargo.lock` | Fails on known vulnerabilities. Warnings such as unmaintained crates are listed only. The binary is downloaded from the RustSec release and checked against a pinned SHA-256 |
| `gitleaks git` over the full history | The CLI from the gitleaks release, checked against a pinned SHA-256 and the release checksum file. `gitleaks-action` is not used because it needs a license for organizations. Reviewed false positives are allowed in `.github/gitleaks.toml` |
| CodeQL default setup | On in the repository settings. A CodeQL job in a workflow is refused while it is on |

The scans also run every Monday. To run them locally, use `npm audit`, `cargo audit --file app/Cargo.lock` and `gitleaks git --config .github/gitleaks.toml .`.

## Conventions

UI follows the Kumo design system with real `@cloudflare/kumo` components. Theme tokens live in `packages/ui/theme.css`. UI copy avoids dot separators, bullets and dashes as text separators. Never commit settings, credentials, `.data/` or tunnel configuration.
