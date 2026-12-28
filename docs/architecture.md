# Architecture

How Remote Server works: its parts, what talks to what, and where to find each in the code.

## Components

| Component | Path | Runs on | Role |
| --- | --- | --- | --- |
| Dashboard page | `dashboard/src` | Browser | Preact app using `@cloudflare/kumo` through `preact/compat` |
| Dashboard server | `dashboard/server` | Server computer, Node | Serves the built page and the API on one origin, and relays streams |
| CLI | `cli` | Server computer, Node | `remote-server`: starts and stops the dashboard server, `server.json`, diagnostics, backups, logs. See [commands](commands.md) |
| Remote Server app | `app` | Server computer | Native window (`view/`) over the CLI: every action runs `remote-server ... --json` |
| Native window parts | `crates/remote-ui`, `kumo/` | App | Kumo components ported to Rust, drawn with winit, softbuffer and tiny-skia, and the pieces shared with Remote Connect's window |
| Updater | `crates/update` | App | Checks and downloads signed releases. The same code as Remote Connect's |
| Theme | `packages/ui` | Page | `theme.css` and `list-motion.ts`. `crates/remote-ui` applies the same theme to the native window |
| Shared logic | `packages/shared` | Server, page, build | `releases.ts` (version comparison and signed manifests), `terminal.ts`, `transfer.ts` and `wake.ts` (wire formats and limits) |
| Engine client | `packages/engine-client` | Server and page | Allowed input lines per access level, stream settings, bitrate estimates and encoder and decoder reports |
| Protocol | `protocol/` | Tests | What this server and Remote Connect must agree on. See its [README](../protocol/README.md) |

[Remote Connect](https://github.com/useremote/connect) runs on each computer people control. Its side of everything below is in [its own documentation](https://github.com/useremote/connect/blob/main/docs/architecture.md).

## Data flow

How browsers and hosts reach the dashboard server depends on Remote Server's mode ([configuration](configuration.md#who-can-reach-the-dashboard)): `local` serves 127.0.0.1 only, `lan` serves HTTPS itself on the chosen LAN address and loopback with a self-signed certificate that hosts pin when they pair, and `proxy` sits behind the user's proxy or tunnel as below.

```text
Browser (Preact) ---- HTTPS ----> Reverse proxy ---- HTTP ----> Dashboard server (Node)
                                                              /api/auth/*  sign-in and owner setup
                                                              /api/passkeys/*  passkey management
                                                              /api/update  GitHub release check, Owner and Admins
                                                              /api/devices, /api/invitations
                                                              /api/stream/:id  viewer WebSocket
                                                              /api/terminal/*  owner terminal WebSocket (step-up re-verification)
                                                              /api/history, /api/browsers, /api/settings
                                                              /           built page
                                                              state: auth.json in a per-user data folder, activity journal beside it

Remote Server app window ---- in process ----> Rust commands ---- runs ----> remote-server CLI (--json)
remote-server CLI ---- spawns, stops ----> Dashboard server (detached; pid from dashboard.lock)
                  ---- reads, writes ----> server.json, backups/*.rsbak, server.log, tls/, server-status.json

Remote Connect ---- WSS ----> Dashboard server  /api/enroll (pairing), /api/host (device credential)

Dashboard server, Remote Server app ---- HTTPS ----> GitHub (release check)
```

Remote Connect connects out to the dashboard over WebSocket: `/api/enroll` while pairing, then `/api/host` with its device credential. The dashboard relays frames from the host to the viewer's browser and checked input back. See [pairing](security.md#pairing-and-device-credentials). Each heartbeat carries a health report: whether capture is on, host uptime, engine and app uptime while they run, CPU and memory load, the monitors, and the OS name and Remote Connect version. The dashboard shows the fields a host reports and hides the rest.

## The app and the command

Every button in the app runs `remote-server` with `--json`. People, devices, invitations and sessions are managed in the dashboard. The app and the command manage only the server and the computer it runs on.

The window never passes a file path to the app. Opening the database, showing the data and backups folders, and exporting or restoring a file are fixed operations, whose paths come from the command or from a Windows file dialog. Commands that take a path (`backup export`, `diagnose export`, `backup restore <file>`, `--data-dir`) are refused from the window. A release build runs only the Node and command installed beside it, and says to reinstall when they are missing. Explorer, rundll32, where and PowerShell are always started by their full Windows paths.

One copy of the app runs per Windows user. Opening it again shows that copy's window, and a start at sign-in while it runs does nothing.

## Starting and stopping the server

The server runs apart from the app and the command, which find it through `dashboard.lock`.

- **One server for each data folder.** The server takes `dashboard.lock`, so two servers never use the same `auth.json`. The lock is created atomically and records the process id, the computer and a random value; the running server touches it every 10 seconds. A lock whose process has ended, or that hasn't been touched for 60 seconds (so a process id reused after a crash doesn't keep it), is taken over, by one starting server at a time (`dashboard.lock.takeover` serializes it), so two servers starting together can't both run. A lock written on another computer (a shared folder) is never taken over: the error names that computer, and once no dashboard runs there, delete `dashboard.lock` by hand. A `dashboard.lock.takeover` older than a minute was left by a server that stopped while taking over; delete it when no dashboard is starting. The reset command takes the same lock when no dashboard runs, and otherwise writes beside the running one through the per-write lock.
- **Stopping.** The command writes the lock's process id and nonce to `dashboard.stop`, and the server stops when both are its own. After 10 seconds the command ends the process, but only when its start time (within 5 seconds) and entry file match the lock. A process that got the same id after a crash is never ended.
- **Crashes.** The server stopped unexpectedly when it exited without being asked, whatever the exit code, or was ended from outside, which leaves `server-status.json` behind. A stop someone asked for never counts, and neither does anything from before the computer last started. `status` keeps the last crash as `lastCrash`.
- **Starting again.** The app starts the server after a crash when it saw it running or started it at sign-in. How often is in [troubleshooting](troubleshooting.md#the-server-stopped-by-itself).
- **Upgrades.** The installer stops the server with `stop --remember` and starts it with `resume`. If that fails, the app starts it when it next opens. An update from the app also backs up first, and starts the server again if the backup or the installer fails.

## http and https on one port

Browsers on the server's computer use `https://localhost:<port>`. Tunnels, proxies and computers paired on it use `http://localhost:<port>`. `one-port.ts` answers both: a TLS connection always starts with the byte 0x16, and an http request never does. Both end up in the same http server, so routes, WebSockets and counts are shared. Only loopback gets plain http, whatever address the server listens on: with `REMOTE_HOST` too, the network gets the `lan` certificate.

- **Certificates.** A connection that names `localhost` gets the [certificate for it](configuration.md#https-on-this-computer) (`localhost-certificate.ts`). Any other gets the `lan` certificate, which paired computers pin.
- **No redirect.** The server never redirects http, because a proxy that adds no headers looks like a browser on this computer. The page itself moves to https (`dashboard/src/lib/https-here.ts`), after a request there shows that the browser accepts the certificate.
- **Pairing.** Codes made at `localhost` carry the http address, because Remote Connect doesn't know the certificate.
- **Without a certificate.** If the one for `localhost` can't be made, the server says so in the log and serves http there, as before. It never listens beyond this computer without one.
- **Waiting connections.** A connection has 15 seconds for its first byte, and then 15 for its TLS handshake, however slowly it sends. At most 1,024 from this computer may wait at once, and 512 from the network, with 128 for each address (an IPv6 /64). Everyone behind a tunnel or proxy on this computer shares its address, so there is no limit per address there. Past a limit the oldest is dropped for the new one, so silent connections can't lock anyone out. After that the http server's own limits apply.
- **Usual ports.** Browsers leave out 80 for http and 443 for https. Changing the scheme keeps the number, so on port 80 the page moves to `https://localhost:80`.

## Finding and checking a domain

`links.ts` finds [links to the server](configuration.md#your-own-domain). Every `cloudflared` on the computer reports its hostnames on its local metrics address, also when the tunnel is managed on Cloudflare's site. For any other proxy, the name of a request it passed on is kept in `links-seen.json`. A name from a request can be made up, so there are at most five, apart from `links.json`, which remembers what a tunnel named or someone connected, and what was deleted.

`domain connect` asks for a one-time path under `/.well-known/remote-server/` through the domain. Only the server with this data folder can answer it. With a sign-in page in front, the check finishes when the person's own browser request arrives.

`domain check` only looks. It asks with a question of its own (`domain-probe.json`), and so do the diagnostics, so a look at one address never finishes a waiting switch to another. `domain-help.ts` has the steps for each problem, for the command and the app.

A tunnel keeps leading here after its address is no longer used. `unused-address.ts` answers those requests with a page that says so, and refuses connections from computers added there unless another domain is in use. Only the question of a check still gets its answer.

## Certificate in lan mode

The certificate is self-signed (ECDSA P-256). It names the computer's hostname, `hostname.local`, `localhost`, `127.0.0.1`, every LAN IPv4 address and the dashboard address's host, for two years. The server reissues it with the same key when it expires within 30 days or stops naming one of the computer's addresses, at start and every 10 minutes while running. Computers pin that key when they pair, so reissuing never breaks a pairing.

## Diagnostics

`diagnostics.ts` holds the [checks and fixes](troubleshooting.md#checks-and-fixes) for the command, the app and the dashboard. Each check is `{ id, area, title, status, detail, log?, fix? }`, with `pass`, `warn`, `fail` or `skip` as the status and `{ id, label, needsConfirmation, needsAdmin }` as the fix.

`log` is what the check did, for **View log**: one line for each step or command, then `Result:`. A line that starts with two spaces answers the one above it. `steps.ts` collects the lines while a check runs, so a new step calls `step` or `note` there. A command's output of up to 3 lines is shown, a longer one is only counted. Each finished line goes through `scrub.ts`, which also serves Copy report, and is cut only after that.

`GET /api/diagnostics` answers `{ generatedAt, checks }` to the Owner, and 403 to anyone else. `POST /api/diagnostics/fix` with `{ "id": "reissue-certificate" }` reissues the certificate. The request requires a recent identity confirmation (403 with `reverify: true` otherwise), records "Server repair" in the activity journal and answers `{ message, checks }`. Fixes that need administrator rights, a restart or a new address run only on the server's computer. Inside the server the `process` and `lock` checks are left out.

Exports, reports and logs of the tests have passwords, hashes, tokens, sessions, authenticator secrets, cookies, private keys, the setup code and long random strings removed. The certificate pin is public and stays.

## Shared sessions

One person controls a computer and any number of others watch the same stream (`sessions.ts`, `devices.ts`). The engine encodes once and the server copies the video to each viewer.

- **Joining.** A new viewer gets no video until a keyframe arrives, since it has nothing to decode against. The server asks the host with `{"op":"keyframe","id"}` until one comes. The host passes on at most one request a second, as the engine line `keyframe`.
- **Falling behind.** A watcher with more than 4 MB of unsent video skips ahead, and so does the person in control past about a quarter second of it: no video goes out until they have caught up and the next keyframe arrives. Nobody else is slowed down (`viewer-delivery.ts`).
- **Who is there.** The server sends the host `{"op":"participants","list"}` with each person's id, name, seat (`control` or `view`) and `access`, what they can do now (`view`, `control` or `administrative`). It sends the list again when that changes. The person at the computer can disconnect anyone with `participant-end`. Each browser gets the list too, with `ends` on the people its user may disconnect (`mayEnd` in `access.ts`), which the page does with `DELETE /api/sessions/:id`.
- **Changing seats.** When the controller leaves or is taken over, the stream restarts and the others are told to rejoin.

The server closes a WebSocket with one of these codes (`Close` in `host-state.ts`):

| Code | Sent to | Meaning |
| --- | --- | --- |
| 4000 | Host | Another connection from the same computer replaced this one |
| 4001 | Viewer | Ended: stopped, revoked, expired or idle |
| 4003 | Viewer, pairing | Refused, or approval denied. While pairing: a wrong, used, withdrawn or expired code |
| 4005 | Viewer | Their access fell below this session's mode: connect again with the lower one |
| 4009 | Viewer | Someone else is connected |
| 4012 | Viewer | The computer is offline |
| 4013 | Viewer | The tab stayed in the background. The session is held for them |
| 4014 | Viewer | The shared stream restarted: connect again |
| 4401 | Host | The computer was removed: forget the credential |
| 4426 | Pairing | Remote Connect or the dashboard needs an update |

## Windows' own screens and local prompts

Windows shows permission prompts, the lock screen and other security screens on a desktop that ordinary programs can't reach. The host reports one with `{"op":"secure-desktop","reason"}`, where the reason is `uac`, `locked` or `other`, and `null` when input goes on. The health report carries the same as `secureDesktop`. The server drops input meanwhile and tells viewers `{"secureDesktop": reason}`.

While the computer is locked, that message also has `lockNeeds`: what is missing before this session can use the lock screen (`helper`, `update`, `setting`, `access` or `control`), or `null`. The Administrative session in control gets `{"lockScreen": {"id", "version"}}` for each new picture, loads it from `GET /api/devices/:id/lock-screen/:lock`, and sends input as `uac <id> <line>`, like for a permission prompt. The picture is only in memory, for the session that had control when it was taken: it goes when that session ends, loses Administrative access or hands over control, and one that arrives later is dropped. The page drops input made for a prompt or lock screen that another one replaced. The server asks the host to keep the stream waiting with `waitLocked` in `start`, so the page counts as connected without a picture until the computer is unlocked.

The health report's `adminInput` says whether remote input reaches administrator windows. That needs a helper on the computer, which also answers permission prompts ([remote permission prompts](https://github.com/useremote/connect/blob/main/docs/uac.md)). The server talks to it through Remote Connect in sealed records (`uac.ts`, `uac-channel.ts`; format in [how it works](https://github.com/useremote/connect/blob/main/docs/uac-internals.md), test vectors in `protocol/uac-channel.json`). While the server can't reach the helper, `adminInput` is false and the server lowers Administrative sessions to Control.

## Checks before and during an action

The page asks the server before it opens the terminal or the file manager, starts a transfer, uses the clipboard, sends elevated keys or raises a stream's access: `GET /api/devices/:id/allowed?action=terminal|files|clipboard|elevated|input` answers `204` or `403` (without `action`, with the whole picture). That only lets the page say so early. The server checks again on every request, ticket and relay message, and every 250 ms and after successful changes it rechecks every open channel. When permissions change, the server closes affected channels, lowers available features or refuses the next action.

## Notifications

`notifications.ts` keeps a list for each member, in memory with a small copy on disk: at most 50 items each, for 30 days. The kinds are `assistance`, `approval`, `device`, `control`, `presence` and `security`. An item that asks for something starts pending and ends once, for everyone who got it. The page reads `GET /api/notifications`, marks items with `POST /api/notifications/read`, deletes one with `DELETE /api/notifications/:id` or all with `DELETE /api/notifications`, and follows changes over server-sent events at `GET /api/notifications/stream`. An approval that still waits stays until it is answered or ends.

`presence.ts` decides when a device's owner hears that it went offline. A drop shorter than two minutes says nothing. A longer one gives one item with the time the device really went, and the item for its return says how long it was away.

## Accounts API

| Request | Body |
| --- | --- |
| `PUT /api/account/username`, `PUT /api/users/:id/username` | `{ username }`. `:id` is the account id |
| `DELETE /api/account`, `DELETE /api/users/:id` | `{ confirm }`, the account's username, typed |
| `POST /api/owner/transfer` | `{ userId, confirm }`, `confirm` being the new Owner's username, typed |

The page invites people with `backend.inviteUser`, and `backend.saveUserPermissions(id, edit)` saves role, `access`, `permissions`, `devices` (a list) and `expiresInMinutes` (or `null`) in one call.

```ts
backend.inviteUser(req: InviteRequest): Promise<{ url?: string }>

interface InviteRequest {
  role?: "User" | "Admin";          // Only the Owner can invite an Admin. Default User
  deviceIds: string[];              // chosen devices, which may be none
  access: "user" | "view";          // Control or View only
  permissions?: { clipboard?: boolean; files?: boolean; elevated?: boolean; terminal?: boolean };
  hours?: number;                   // whole number, 1 to 8760, counted from approval
  delivery: "copy";
}
```

Setting definitions and validation are in `dashboard/src/lib/settings.ts` and `dashboard/server/settings.ts`.

## Modules

Dashboard server (`dashboard/server`), beyond sign-in, the device relay in `devices.ts` and the host connection in `host-link.ts`, which reads each host message once and gives every feature its part:

- `pairing.ts`, `pairing-code.ts`, `pairing-pin.ts`: Add device's one-time codes, the `/api/enroll` exchange, temporary devices and the policy on who may add devices. See [pairing](security.md#pairing-and-device-credentials).
- `permissions.ts`: access modes, per-device privacy policy, per-person permissions, roles and temporary overrides.
- `power.ts`: owner-only restart, sleep and shut down requests relayed to a host.
- `transfer.ts`: clipboard and file transfer relayed between viewer and host.
- `files.ts`: file browsing and transfers over the authenticated host link without a stream.
- `terminal.ts`: remote PowerShell terminal: single-use tickets, per-message session checks and limits, relayed bytes never stored. `reverify.ts` holds the step-up re-verification and sign-in failure limits that guard it.
- `wake.ts`: Wake-on-LAN requests, relay choice by network and the optional direct send.
- `invites.ts`, `pending.ts`: 10-minute invitations, registration with a passkey, security key or password, and approval of claimed accounts.
- `usernames.ts`, `accounts.ts`, `ownership.ts`: username rules and the one-time migrations (email to username, username to permanent account id), username changes with the 30 day reserve, account deletion, and the transfer of ownership. `scripts/rename-account.ts` renames an account from the command line.
- `update.ts`, `update-trust.ts`: the signed release check.
- `history.ts`: the Owner's removal of ended sessions and ordinary activity. `activity.ts` holds the journal and its retention.
- `browsers.ts`: a signed-in person's own browser sessions, which they can sign out.
- `one-port.ts`, `localhost-certificate.ts`: http and https on one port, and the certificate for `https://localhost`. See [above](#http-and-https-on-one-port).
- `server-config.ts`, `tls.ts`, `backup.ts`, `managed.ts`, `diagnostics.ts`, `diagnostics-routes.ts`, `steps.ts`, `scrub.ts`: Remote Server's `server.json`, the `lan` mode certificate, `.rsbak` backups, what a running server does for the CLI (log file, status file, stop request, scheduled backups), and the checks and repairs, with their log, shared with the CLI and the owner's `/api/diagnostics`.

Dashboard page (`dashboard/src`): `pages/` for devices, sessions, the connect and session pages, history, files, terminal, users, settings and account; `lib/stream.ts` and `lib/stream-adapt.ts` for the viewer and its adaptation; `lib/shortcuts.ts` (custom shortcuts), `lib/native-touch.ts`, `lib/preferences.ts` (viewer settings backup) and `lib/vt.ts` (the terminal's small VT emulator).

## Virtual display

A computer can have a screen that isn't a physical monitor, through a driver Remote Connect installs ([how](https://github.com/useremote/connect/blob/main/docs/virtual-display.md)). The health report has `virtualDisplay` only when that computer allows it.

- **From a session.** The device's owner can turn it on at a mode or off from the session's monitor menu. The request is the viewer line `virtual on WIDTHxHEIGHT@HZ` or `virtual off`. The dashboard passes it only from the owner, only when the stream may switch displays, only for a mode the host offers, and at most every two seconds. The host checks again.
- **The monitor menu.** The viewer's monitor button lists physical monitors and virtual displays as two groups. Click the trash icon on a virtual display's row twice to delete it.
- **Size and orientation.** A size the viewer names is the size of the stream, also when it is larger than the display. On a virtual display the owner's choice also remakes the display at that size, with any width and height from 480 to 4096 pixels, and can turn it (landscape or portrait). A physical monitor is never remade: its orientation is shown and the other choices say why they are off.

## Trust boundaries

1. Browser to dashboard server. Every `/api` route except the public sign-in routes requires a valid server-side session cookie. State-changing requests must come from the dashboard's own origin. See [security.md](security.md).
2. Dashboard server to disk. Account data lives in one file, `auth.json`, in a per-user data folder outside the checkout (see `REMOTE_AUTH_FILE`). `server.json`, the TLS key and backups sit beside it; the CLI and the Remote Server app act with the rights of the user who owns that folder.
3. Dashboard server to Remote Connect. Each computer signs in with its own credential and applies its own limits to every request, whatever the server asks. See [pairing](security.md#pairing-and-device-credentials) and [host controls](security.md#host-controls).
4. To GitHub. The dashboard and the app read public release metadata. The dashboard may send a token from the environment, see [configuration](configuration.md#environment-variables).
5. Terminal. Opening a terminal requires a recently verified session, a single-use ticket and host permission. Each host allows one terminal at a time.

## Where the engine attaches

Streams are carried by the dashboard. `dashboard/src/lib/remote-backend.ts` implements the `Backend` interface in `dashboard/src/lib/backend.ts` against the server API, and `connect` there starts a viewer stream with `connectStream` in `src/lib/stream.ts`. `src/lib/snapshot.ts` owns the page's account data from sign-in to sign-out: loading, polling, dropping late answers and clearing. The server relays frames and checked input between the viewer's WebSocket and Remote Connect (`devices.ts`).

The page loads real data from the server through `hydrate()` in `src/lib/store.ts`, which accepts any subset of state, and never guesses device status. The data shapes are in `src/lib/types.ts`.

`packages/engine-client` holds the code both the server and page use to talk to the engine's protocol: allowed input lines per access level (including native touch lines), stream settings, bitrate estimates and the encoder report from `remote-engine probe`. It imports the engine's own bitrate, resolution and preset modules from `engine/backend/headless`, so a checkout needs the submodule. Pinning is covered in [streaming engine](engine.md).
