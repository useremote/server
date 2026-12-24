# Agent instructions

Remote Server is the self-hosted half of Remote, a self-hosted remote desktop: a web dashboard, the `remote-server` command and a native Windows app that runs them. Read `README.md` first and `docs/` for detail.

## Layout

- `dashboard/` is the web dashboard: Preact UI in `src/`, Node server in `server/`. The page talks to the server through the `Backend` interface in `dashboard/src/lib/backend.ts`.
- `cli/` is the `remote-server` command. `app/` is the native app: Rust in `src/`, its window in `view/`, and the installer. Every action in the app runs the command.
- `packages/ui` holds the theme and list motion, `packages/shared` the release checks and wire formats, `packages/engine-client` the engine protocol helpers.
- `engine/` is a Git submodule of `useremote/engine`, pinned to one commit.
- The app on each PC is in [useremote/connect](https://github.com/useremote/connect).

## Rules

- `kumo/`, `crates/remote-ui`, `crates/update` and `protocol/` are byte for byte the same in useremote/connect. Change both repositories, see `protocol/README.md`.
- `protocol/` holds what the two apps must agree on. Change it together with the code that uses it.
- Don't edit files in `engine/`. See `docs/engine.md`.
- Installed copies update in place. Never change the app id, install folder, registry names, data files or the product id `remote-server`. They keep `apps/dashboard` and `apps/server/cli` as folder names (`staged` in `app/scripts/bundle.mjs`), because upgrades and sign-in entries name them.
- When a command in `cli/main.ts` changes, update `docs/commands.md`.
- The engine is GPL-3.0. Original Remote code is MIT, and third-party code keeps its own license.
- Engine pull requests are reviewed by a person and never merged automatically.
- Never commit settings, credentials, `.data/` or tunnel configuration.

## Commands

Run from the repository root after `git submodule update --init` and `npm ci`.

- `npm run check` type-checks the dashboard (page and server) and the command.
- `npm run build` builds the dashboard.
- `node --test dashboard/server/*.test.ts cli/*.test.ts app/scripts/*.test.mjs` runs the Node tests. Build first.
- `cargo test --locked` tests the app. Run it in `app/` and `app/view/`, and in `crates/*` too when they change.
- `npm run dashboard` starts the dashboard dev server.

Never run a built installer on a computer someone uses. CI runs it.

## Design

All UI follows the Kumo design system: real `@cloudflare/kumo` components in the dashboard, never look-alikes, and the Rust port in `kumo/` for the app. Theme tokens are in `packages/ui/theme.css`. Don't redesign when moving or refactoring code. Write UI copy without dot separators, bullets or em dashes as text separators.

## Documentation

- English, short and plain. No emojis, screenshots or community sections. Badges only in the README header.
- The README, `docs/`, `SECURITY.md`, `CONTRIBUTING.md` and this file have the same structure in useremote/connect, useremote/server and useremote/engine. Keep it.
- Each topic has one page in `docs/`. Link to it instead of repeating it, and list new pages in `docs/README.md`.
- A page starts with a title and one or two sentences on what it covers.
