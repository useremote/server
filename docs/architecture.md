# Architecture

## Components

| Component | Path | Runs on | Role |
| --- | --- | --- | --- |
| Dashboard page | `dashboard/src` | Browser | Preact app using `@cloudflare/kumo` through `preact/compat` |
| Dashboard server | `dashboard/server` | Server computer, Node | Serves the built page and the API on one origin, and relays streams |
| CLI | `cli` | Server computer, Node | `remote-server`: starts and stops the dashboard server, `server.json`, diagnostics, backups, logs. See [server.md](server.md) |
| Remote Server app | `app` | Server computer | Native window (`view/`) over the CLI: every action runs `remote-server ... --json` |
| Native window parts | `crates/remote-ui`, `kumo/` | App | Kumo components ported to Rust, drawn with winit, softbuffer and tiny-skia, and the pieces shared with Remote Connect's window |
| Updater | `crates/update` | App | Checks and downloads signed releases. The same code as Remote Connect's |
| Theme | `packages/ui` | Page | `theme.css` and `list-motion.ts`. `crates/remote-ui` applies the same theme to the native window |
| Shared logic | `packages/shared` | Server, page, build | `releases.ts` (version comparison and signed manifests), `terminal.ts`, `transfer.ts` and `wake.ts` (wire formats and limits) |
| Engine client | `packages/engine-client` | Server and page | Allowed input lines per access level, stream settings, bitrate estimates and encoder and decoder reports |
| Protocol | `protocol/` | Tests | What this server and Remote Connect must agree on. See its [README](../protocol/README.md) |

[Remote Connect](https://github.com/useremote/connect) runs on each computer people control. Its side of everything below is in [its own documentation](https://github.com/useremote/connect/blob/main/docs/architecture.md).

## Data flow

How browsers and hosts reach the dashboard server depends on Remote Server's mode ([server.md](server.md#choosing-how-it-is-reached)): `local` serves http on 127.0.0.1, `lan` serves HTTPS itself on the chosen LAN address and loopback with a self-signed certificate that hosts pin when they pair, and `proxy` sits behind the user's proxy or tunnel as below.

```text
Browser (Preact) ---- HTTPS ----> Reverse proxy ---- HTTP ----> Dashboard server (Node)
                                                              /api/auth/*  sign-in and owner setup
                                                              /api/passkeys/*  passkey management
                                                              /api/update  GitHub release check, owner only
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

## Shared sessions

One person controls a computer and any number of others watch the same stream (`sessions.ts`, `devices.ts`). The engine encodes once and the server copies the video to each viewer.

- **Joining.** A new viewer gets no video until a keyframe arrives, since it has nothing to decode against. The server asks the host with `{"op":"keyframe","id"}` until one comes. The host passes on at most one request a second, as the engine line `keyframe`.
- **Falling behind.** A watcher with more than 4 MB of unsent video skips ahead, and so does the person in control past about a quarter second of it: no video goes out until they have caught up and the next keyframe arrives. Nobody else is slowed down (`viewer-delivery.ts`).
- **Who is there.** The server sends the host `{"op":"participants","list"}` with each person's id, name, seat (`control` or `view`) and `access`, what they can do now (`view`, `control` or `administrative`). It sends the list again when that changes. The person at the computer can disconnect anyone with `participant-end`.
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

The health report's `adminInput` says whether remote input reaches administrator windows. That needs a helper on the computer, which also answers permission prompts ([remote permission prompts](https://github.com/useremote/connect/blob/main/docs/uac.md)). The server talks to it through Remote Connect in sealed records (`uac.ts`, `uac-channel.ts`; format in [how it works](https://github.com/useremote/connect/blob/main/docs/uac-internals.md), test vectors in `protocol/uac-channel.json`). While the server can't reach the helper, `adminInput` is false and the server lowers Administrative sessions to Control.

## Notifications

`notifications.ts` keeps a list for each member, in memory with a small copy on disk: at most 50 items each, for 30 days. The kinds are `assistance`, `approval`, `device`, `control`, `presence` and `security`. An item that asks for something starts pending and ends once, for everyone who got it. The page reads `GET /api/notifications`, marks items with `POST /api/notifications/read` and follows changes over server-sent events at `GET /api/notifications/stream`.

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
- `server-config.ts`, `tls.ts`, `backup.ts`, `managed.ts`, `diagnostics.ts`, `diagnostics-routes.ts`: Remote Server's `server.json`, the `lan` mode certificate, `.rsbak` backups, what a running server does for the CLI (log file, status file, stop request, daily backup), and the checks and repairs shared with the CLI and the owner's `/api/diagnostics`.

Dashboard page (`dashboard/src`): `pages/` for devices, sessions, the connect and session pages, history, files, terminal, users, settings and account; `lib/stream.ts` and `lib/stream-adapt.ts` for the viewer and its adaptation; `lib/shortcuts.ts` (custom shortcuts), `lib/native-touch.ts`, `lib/preferences.ts` (viewer settings backup) and `lib/vt.ts` (the terminal's small VT emulator).

## Virtual display

A computer can have a screen that isn't a physical monitor, through a driver Remote Connect installs ([how](https://github.com/useremote/connect/blob/main/docs/architecture.md)). The health report has `virtualDisplay` only when that computer allows it.

- **From a session.** The device's owner can turn it on at a mode or off from the session's monitor menu. The request is the viewer line `virtual on WIDTHxHEIGHT@HZ` or `virtual off`. The dashboard passes it only from the owner, only when the stream may switch displays, only for a mode the host offers, and at most every two seconds. The host checks again.
- **The monitor menu.** The viewer's monitor button lists physical monitors and virtual displays as two groups. Click the trash icon on a virtual display's row twice to delete it.
- **Size and orientation.** A size the viewer names is the size of the stream, also when it is larger than the display. On a virtual display the owner's choice also remakes the display at that size, with any width and height from 480 to 4096 pixels, and can turn it (landscape or portrait). A physical monitor is never remade: its orientation is shown and the other choices say why they are off.

## Trust boundaries

1. Browser to dashboard server. Every `/api` route except the public sign-in routes requires a valid server-side session cookie. State-changing requests must come from the dashboard's own origin. See [security.md](security.md).
2. Dashboard server to disk. Account data lives in one file, `auth.json`, in a per-user data folder outside the checkout (see `REMOTE_AUTH_FILE`). `server.json`, the TLS key and backups sit beside it; the CLI and the Remote Server app act with the rights of the user who owns that folder.
3. Dashboard server to Remote Connect. Each computer signs in with its own credential and applies its own limits to every request, whatever the server asks. See [pairing](security.md#pairing-and-device-credentials) and [host controls](security.md#host-controls).
4. To GitHub. The dashboard and the app read public release metadata. The dashboard may send a token from the environment, see [configuration.md](configuration.md).
5. Terminal. Opening a terminal requires a recently verified session, a single-use ticket and host permission. Each host allows one terminal at a time.

## Where the engine attaches

Streams are carried by the dashboard. `dashboard/src/lib/remote-backend.ts` implements the `Backend` interface in `dashboard/src/lib/backend.ts` against the server API, and `connect` there starts a viewer stream with `connectStream` in `src/lib/stream.ts`. `src/lib/snapshot.ts` owns the page's account data from sign-in to sign-out: loading, polling, dropping late answers and clearing. The server relays frames and checked input between the viewer's WebSocket and Remote Connect (`devices.ts`).

The page loads real data from the server through `hydrate()` in `src/lib/store.ts`, which accepts any subset of state, and never guesses device status. The data shapes are in `src/lib/types.ts`.

`packages/engine-client` holds the code both the server and page use to talk to the engine's protocol: allowed input lines per access level (including native touch lines), stream settings, bitrate estimates and the encoder report from `remote-engine probe`. It imports the engine's own bitrate, resolution and preset modules from `engine/backend/headless`, so a checkout needs the submodule. Pinning is covered in [engine.md](engine.md).
