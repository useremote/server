# Agent instructions

Remote Server is the self-hosted half of Remote: a web dashboard, the `remote-server` CLI and a native Windows app that runs them. The app for the computers people control is [useremote/connect](https://github.com/useremote/connect). Read `README.md` for the layout and `docs/` for detail.

## Layout and boundaries

- `dashboard/` is the web dashboard: Preact UI in `src/`, Node server in `server/`.
- `cli/` is the `remote-server` command. `app/` is the native app: Rust in `src/`, its window in `view/`, and the installer. Every action in the app runs the CLI.
- `packages/ui` holds the theme and list motion, `packages/shared` the release checks and wire formats, `packages/engine-client` the engine protocol helpers.
- `kumo/`, `crates/remote-ui/`, `crates/update/` and `protocol/` are byte for byte the same in `useremote/connect`. Copy a change to both repositories. `.github/scripts/shared-folders.sh` compares them, and a release stops while they differ.
- When a message, limit or close code shared with Remote Connect changes, change `protocol/` first. See `protocol/README.md`.
- The installed copy keeps `apps/dashboard` and `apps/server/cli` as folder names (`staged` in `app/scripts/bundle.mjs`), because upgrades and sign-in entries name them.
- `engine/` is a Git submodule of `useremote/engine`, pinned to one commit. Do not edit files inside it. The engine is GPL-3.0. Original Remote code is MIT, and third-party code keeps its own license.
- The page talks to the server through the `Backend` interface in `dashboard/src/lib/backend.ts`.
- Never commit settings, credentials, `.data/` or tunnel configuration.

## Releases

The installer is `Remote-Server-Setup-x64.exe`, without a version in the name, and its signed record is in the release's notes. Publishing is done by a person. See `docs/releases.md`.

## Engine updates

Approved engine commits reach this repository through a pull request from `.github/workflows/update-engine.yml`. A person reviews it and it is never merged automatically. See `docs/engine.md`.

## Commands

Run from the repository root after `git submodule update --init` and `npm ci`.

- `npm run check` type-checks the dashboard (page and server) and the CLI.
- `npm run build` builds the dashboard.
- `node --test dashboard/server/*.test.ts cli/*.test.ts app/scripts/*.test.mjs` runs the Node tests. Build first.
- Run `cargo test --locked` in `app/` and `app/view/`.
- `npm run dashboard` starts the dashboard dev server.

## Design

All UI follows the Kumo design system (`@cloudflare/kumo`, real components, never look-alikes) as set out in the user's global instructions. Theme tokens live in `packages/ui/theme.css`. Do not redesign when moving or refactoring code. Write UI copy without dot separators, bullets or em dashes as text separators.

## Documentation

English, concise, no emojis, screenshots or community sections. Badges only in the README header. The README, `docs/`, `SECURITY.md`, `CONTRIBUTING.md` and this file have the same structure in `connect`, `server` and `engine`. Each topic has one home in `docs/`; link instead of repeating. Start a page with its title and a sentence on what it covers.

When a command in `cli/main.ts` changes, update `docs/commands.md`.
