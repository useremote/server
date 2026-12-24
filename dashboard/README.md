# Dashboard

The code of the web dashboard: the page and its server. The page in `src/` is a Preact app that runs `@cloudflare/kumo` through `preact/compat`. The server in `server/` is a same-origin Node server that serves the built page, the sign-in, device, invitation, history and update API, and the WebSockets that pair hosts, relay streams and carry file and terminal sessions. Design follows the Kumo system, with Inter as the typeface.

See [development](../docs/development.md) for commands, [configuration](../docs/configuration.md#environment-variables) for environment variables and [security](../docs/security.md) for the sign-in model.

## Structure

```text
build.mjs         esbuild and Tailwind v4 build, --serve for development
server/           main, app, http, config, store, auth, password, totp, reverify, browsers, invites, pending, accounts, ownership,
                  devices, permissions, power, wake, terminal, files, transfer, history, activity, settings, update, update-trust, reset
                  (each with a *.test.ts beside it where tested)
src/lib/          backend (interface), remote-backend, store, router, types, settings, access, stream, stream-adapt,
                  stream-telemetry, shortcuts, native-touch, preferences, transfer, vt
src/pages/        sign-in, invitation, devices, device, sessions, session, connect, files, terminal, history, users, settings, account
src/components/   shell, dialogs, command palette, connect button, access and device policy, power, wake, transfer,
                  stream panels, shortcut reference, browser sessions, open terminals, update
tests/            Playwright and benchmark scripts that drive a real dashboard (access, connect, history, power, terminal, transfer, viewer)
```

The build bundles each page into its own chunk, drops unused Phosphor icon weights, and lets Tailwind scan only the Kumo files that end up in the bundle. There is no router or state library: `src/lib/router.tsx` is a small History API router and `src/lib/store.ts` a single external store. Theme and list motion come from [`packages/ui`](../packages/ui), release logic from [`packages/shared`](../packages/shared). Any element with `data-motion-list` animates rows as they are added or removed. `Card` and every `Table.Body` have it.

## Sign-in and first run

While no account exists, `/sign-in` offers Set up Remote with a username and a passkey or a password, and the creator becomes the Owner. It asks for the [setup code](../docs/security.md#dashboard-server), unless the page was opened from the app or on the server's own computer in `local` mode. Nobody else can create an account there: new people open an invitation link (`/invitation`), choose a username and set up a passkey, a security key or a password. Sign-in asks for the username, then one of those methods, then the authenticator app code when it is set up. Methods are managed under Account. Use Edit profile for your display name and Change username for your sign-in name. See [settings](../docs/settings.md#accounts-roles-and-invitations) for roles and invitations. Locked out: see [account recovery](../docs/security.md#account-recovery).

## Data and backend

The page holds no data of its own, and every screen shows an empty state until the server has answered.

1. `Backend` in `src/lib/backend.ts` is the interface the page calls. `src/lib/remote-backend.ts` implements it against the server API: sign-in and account, devices and pairing, invitations and users, permissions and overrides, power, Wake-on-LAN, transfer, file sessions, terminal tickets, history, browser sessions, update checks and the viewer WebSocket (`src/lib/stream.ts`). `connectBackend()` in `src/main.tsx` connects it.
2. `hydrate()` in `src/lib/store.ts` takes any subset of state, such as `me`, `devices`, `sessions`, `users`, `events`, `history`, `releases`, `hostInfo` and `server`. Device status always comes from the server, never from a guess.
3. Stream statistics go into `streamStats[deviceId]`, and only while the owner's statistics overlay is open.

Data shapes are in `src/lib/types.ts`. Pins and per-device viewer settings (`remote.sessionSettings.v2`) are stored in the browser's localStorage. See [architecture](../docs/architecture.md#where-the-engine-attaches) for the engine seam.
