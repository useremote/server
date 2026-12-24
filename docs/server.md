# Remote Server

Remote Server is the computer that runs the dashboard. It is three pieces:

- The dashboard server (`dashboard/server`), the Node process people's browsers and every copy of Remote Connect use.
- The `remote-server` CLI (`cli/`), which starts, stops, configures, checks, repairs and backs up that process. It works whether or not the server is running.
- The Remote Server app (`app/`, window in `view/`), a native window over the CLI with a notification area icon. Every button runs a CLI command with `--json`. The window never passes a file path to the app: opening or showing the database, the data and backups folders, exporting and restoring from a file are fixed operations whose paths the app gets from the CLI or from a native file dialog, and the CLI commands that take a path (`backup export`, `diagnose export`, `backup restore <file>`, `--data-dir`) are refused from the window.

People, devices, invitations and sessions are managed in the dashboard. The app and CLI only manage the server and the computer it runs on.

## Install

Which computer: one that stays on while you want to connect, usually a desktop at home. It can also be one of the computers you control.

Download `Server-Setup-<version>-x64.exe` from the [releases](https://github.com/useremote/server/releases), run it and open Remote Server. Its first page asks nothing about addresses: the server runs at `http://localhost:<port>` on a free port, and starts with Windows unless switched off. It has four pages: Home, Backups, Settings and Diagnostics (every test with the failed ones first, Run tests, Fix issues, and Copy report, which shows a report with secrets, names and addresses replaced before copying it).

From a checkout (Node 26):

```sh
npm ci
npm run build                 # the dashboard page
npm run server -- setup       # asks how the dashboard is reached
npm run server -- start
```

`npm run server --` is `node cli/main.ts`. Link it as `remote-server` with `npm link -w cli` if you want the short name.

The app is a Rust program in `app/`:

```sh
cd app && cargo build --release   # target/release/remote-server-app.exe
```

A debug build from a checkout runs the CLI with Node from PATH, or with `REMOTE_SERVER_NODE` and `REMOTE_SERVER_CLI`. A release build runs only the Node and CLI bundled beside it and says to reinstall when they are missing; it ignores both variables. Explorer, rundll32, where and PowerShell are always started by their full Windows paths.

### Installer

The installer carries everything the server needs, so a fresh computer needs nothing else installed:

```sh
npm ci
npm run build
node app/scripts/bundle.mjs --installer   # app/target/release/bundle/nsis/Server-Setup-<version>-x64.exe
```

The version and channel come from `dist/build-info.json` (see [release channels](development.md#release-channels)). CI installs, starts, upgrades and uninstalls it silently (`.github/scripts/installer-test.mjs`).

`bundle.mjs` stages `app/bundle/` (never committed) and `--installer` then builds the app with cargo and runs Tauri's bundler (`tauri bundle`) with `tauri.installer.conf.json`, which adds the staged folders as resources. Without `--installer` it only stages.

- `node/`: `node.exe` and its license from a pinned Node 26 release (`NODE` in the script). The zip is downloaded from nodejs.org once into `bundle/cache`. A download must match both the SHA-256 pinned in the script and the release's `SHASUMS256.txt`, and a cached zip is checked against the pin on every run. To move to a newer Node 26, change the version and hash together from that release's `SHASUMS256.txt`.
- `server/`: the dashboard server and the CLI, every repository file they load by a relative path, `dashboard/dist`, and in `node_modules` only the packages the server code imports and their dependencies, copied from this checkout's `npm ci` install. Source files come only from what git tracks (their working copies), never tests, test helpers (`*-for-tests.ts`), end-to-end or demo scripts; a runtime import of an untracked or test file fails the build. Each package must match `package-lock.json` (path, version, not a development dependency), or the build fails and says to run `npm ci`. The workspace packages `@remote/shared` and `@remote/engine-client` are copied with their types stripped, since Node doesn't strip types inside `node_modules`, and the engine's JavaScript they import comes along with the engine's GPL notices. The dashboard is in `apps/dashboard` and the CLI in `apps/server/cli` there, the paths every installed copy has had, because upgrades, the uninstaller and sign-in entries name them.
- `remote-server.cmd`: runs the bundled CLI with the bundled Node, for the same commands from a console: `"%LOCALAPPDATA%\Remote Server\remote-server.cmd" status`.

Before building, the script runs the bundled CLI (`version`) and loads the server's modules with the bundled Node, so a missing file or package fails the build rather than the installed app. The app finds `node\node.exe` and `server\apps\server\cli\main.ts` beside itself; the CLI starts the server with the Node that runs it, so the bundled one throughout.

The app runs as one copy per Windows user. Opening it again shows the running copy's window; a launch at sign-in while it runs does nothing. If the running copy doesn't answer within 5 seconds, the new one says so and suggests ending it in Task Manager.

It installs to `%LOCALAPPDATA%\Remote Server`; data is in `%LOCALAPPDATA%\Remote\dashboard`. Upgrading and uninstalling stop the server first, and an upgrade starts it again; if that start or the upgrade fails, the app starts it when it next opens. Uninstalling removes Start with Windows and the firewall rule (one Windows prompt; a silent uninstall without administrator rights says it couldn't) and asks whether to keep accounts and backups. A silent uninstall keeps them.

### Updates

Settings > About > Check for updates looks for a newer release on the build's channel. Install update downloads it, checks it against its signed manifest (the same keys and checks as Remote Connect's, `crates/update`), stops the server, backs up, and runs the installer, which starts the server again. If the backup or the installer fails, the server starts again. A build not made by a release, or without release keys, doesn't update itself.

## Choosing how it is reached

The app starts in `local` mode. Under Settings > Address, **Let devices on my home network connect directly** switches to `lan`, and using a [link](#links-to-this-server) switches to `proxy`. `remote-server setup` offers `lan` and `local`, and `remote-server config set mode <mode>` changes them; restart the server afterwards.

| Mode | Choose it when | Address | Listens on |
| --- | --- | --- | --- |
| `local` | Only this computer opens the dashboard | `http://localhost:<port>` | `127.0.0.1` |
| `lan` | Computers on your home network connect | `https://<this computer's LAN address>:<port>` | that LAN address and `127.0.0.1`, HTTPS |
| `proxy` | You connected your own domain | your domain, and `http://localhost:<port>` on this computer | `127.0.0.1`, plain HTTP for the tunnel or proxy |

`lan` mode:

- It listens only on one LAN address and on `127.0.0.1`, never on every interface, so a VPN or a second network can't reach it. With `lanAddress` empty (automatic, the default) that is the computer's main private address. A public address is refused. If a saved address is no longer the computer's and it has another private one, the server uses that.
- Remote Server makes a self-signed certificate (ECDSA P-256) in `<data>/tls` the first time. It names the computer's hostname, `hostname.local`, `localhost`, every LAN IPv4 address and `127.0.0.1`, and the address's host (a DNS name if `REMOTE_ORIGIN` gives one), for two years. It is reissued with the same key when it expires within 30 days or stops naming one of the computer's addresses, at start and every 10 minutes while running. Hosts pin that key when they pair, so reissuing never breaks a paired computer. Deleting `tls/server.key` does: every computer then has to pair again.
- If the router gives the computer another address, the running app restarts the server on it and says so; devices that paired with the old address need pairing again. Reserve the address in your router to avoid this.
- Browsers show a certificate warning once per device. Passkeys need a trusted certificate, so in `lan` mode people sign in with a password and an authenticator app.
- On Windows the Windows Firewall check offers to allow the port for the server's own program only, on private networks, from the local subnet (one UAC prompt). It also flags an older rule that lets in any address. A network Windows treats as public stays blocked; set it to private in Windows settings.

### Links to this server

The server runs at `http://localhost:<port>`, and a Cloudflare Tunnel, Tailscale Serve or reverse proxy on the same computer puts your domain in front of it:

1. Point the tunnel or proxy for your domain at `http://localhost:<port>`. In a Cloudflare Tunnel that is the public hostname's service. Send every path there and pass WebSocket upgrades.
2. The link shows up in the app under Settings > Address. Choose **Use**, or run `remote-server domain connect remote.example.com`.

The app finds links by itself (`dashboard/server/links.ts`, or `remote-server domain find`):

- Cloudflare Tunnel: every `cloudflared` running on this computer reports its hostnames on its local metrics address, also when the tunnel is managed on Cloudflare's site.
- Tailscale: `tailscale serve status`.
- Any other proxy: a request it passes on leaves its name in `links-seen.json`, so open the domain once and it appears. Anyone who can send a request through a proxy can put any name in it, so the app says to use such a link only if it's yours.

A link that was found is never used without someone choosing it. The domain is saved only after a request through it has reached this server. The app asks for a one-time path under `/.well-known/remote-server/`, and only the server with this data folder can give the answer. Otherwise nothing changes, and the app says whether the name doesn't exist, nothing answers, another program answers or WebSockets are blocked. From `lan` mode the server restarts on the local address for the check, and goes back if it fails.

With a sign-in page in front, such as Cloudflare Access, the app asks you to open the domain in a browser and sign in, and finishes when that request arrives. Remote Connect on other computers can't sign in there, so let `/api/enroll` and `/api/host*` through without it. Both check the device's own code or credential.

`http://localhost:<port>` keeps working on this computer, so a broken tunnel locks nobody out. A passkey works only at the address it was made at: add a password or a second passkey before relying on the new address.

If your proxy answers only from outside your network, `domain connect <domain> --skip-check` saves it unchecked.

The server trusts the last `X-Forwarded-For` hop for client addresses; it refuses to start with `REMOTE_TRUST_PROXY` on and a listener other than loopback, since anyone reaching it directly could then fake their address.

## Creating the Owner: the setup code

Until the Owner account exists, whoever opens the dashboard first could create it. So the server makes a one-time setup code (160 random bits, shown in groups like `7K2M-QX4T-…`) in `<data>/setup-secret`, private to this account, and creating the Owner needs it. It is deleted once the Owner exists.

- The app shows the code on its first page while there is no Owner, and **Open dashboard** opens `https://<address>/#setup=<code>`. The code is in the URL fragment, which browsers never send to the server or put in its logs; the page reads it, keeps it for that tab only and removes it from the address bar. Nobody has to type it.
- `remote-server status` and `setup` show the code and that address too (`setupCode`, `setupUrl` with `--json`).
- Opened any other way, the dashboard's first page asks for the setup code.
- In `local` mode, the person at this computer doesn't need it: a request from loopback, to a loopback listener, with a `localhost` origin, no trusted proxy and no forwarding header (`X-Forwarded-For`, `Forwarded`, `CF-Connecting-IP` and similar) creates the Owner without it. A proxy or tunnel on the same computer also connects from loopback, which is why a trusted proxy, a public origin or any forwarding header turns this off.
- The server logs where the code is, never the code itself.

## Files

Everything is in the data folder, beside `auth.json` (see `REMOTE_AUTH_FILE` in [configuration](configuration.md#dashboard-server)):

| File | What |
| --- | --- |
| `server.json` | Mode, port, address, discovery, startup and backup schedule. See [configuration](configuration.md#serverjson) |
| `auth.json`, `auth.json.activity.sqlite` | Accounts, devices and sessions; the activity journal ("database") |
| `tls/server.key`, `tls/server.crt` | `lan` mode certificate, private to this account |
| `setup-secret` | The setup code while there is no Owner, private to this account |
| `backups/*.rsbak` | Backups |
| `server.log`, `server.log.1` to `.3` | The server's log, rotated at 5 MB |
| `server-start.log` | Errors from the last start, before logging began |
| `server-status.json` | Written by the running server every 5 seconds for `status` |
| `server-exit.json` | How the last server process ended: its exit code and whether it was asked to stop |
| `server-last-crash.json` | The last crash, kept by the start that answered it, for `status` (`lastCrash`) |
| `dashboard.lock` | Held by the running server, private to this account: its process id, when that process started, its entry file and a random nonce |
| `maintenance.lock` | Held by `backup restore` while it replaces files; nothing starts the server meanwhile |
| `maintenance.json` | When the database was last checked and compacted |
| `address.json` | The current and previous LAN address, for the address changed notice |
| `links-seen.json` | Up to five names that proxied requests came for in the last week |
| `resume.json` | Left by `stop --remember` until the server is ready again or a plain `stop` |

## CLI reference

Every command takes `--json` (one JSON object, `{ "ok": true, ... }` or `{ "ok": false, "error": "..." }`, exit code 1 on error) and `--data-dir <folder>` (instead of the default data folder).

| Command | Does |
| --- | --- |
| `start` | Starts the server in the background and waits until it serves. Refuses a bad `server.json`, a port in use (naming the program using it) or an unbuilt dashboard |
| `stop` | Asks the server to stop, then ends it by force after 10 seconds, but only if that process is still the server (see below) |
| `restart` | `stop`, then `start` |
| `status` | State, address, mode, uptime, connected computers, resources (the server's CPU and memory and the data drive's use, each a percentage of this computer), certificate pin, version, data folder, and the setup code while there is no Owner |
| `stop --remember`, `resume` | For the installer: stop for an upgrade, then start again only if it was running |
| `restart --firewall` | Restart and also allow the home network through Windows Firewall |
| `address seen` | Stop saying that the address changed |
| `setup [--mode local\|lan\|proxy] [--port n] [--public-url url] [--lan-address ip] [--start] [--firewall] [--at-sign-in on\|off]` | Writes `server.json` for a mode; asks when run in a terminal without `--mode`. `proxy` needs `--skip-check`; use `domain connect` instead. With `--start` and no `--port` it picks a free port |
| `domain find` | Lists the web addresses that lead to this server |
| `domain connect <domain> [--wait]` | Checks that the domain reaches this server, then saves it and restarts. `--wait` waits up to 5 minutes for someone to sign in to a page in front of it |
| `domain disconnect` | Back to this computer only |
| `diagnose [--fix] [--yes]` | Runs the checks below. `--fix` applies fixes that need no confirmation; with `--yes`, all of them |
| `diagnose export [file]` | Saves a JSON report with checks, settings, status and the last 300 log lines, secrets removed |
| `diagnose report` | Prints a short Markdown report to share, with secrets, names and addresses replaced |
| `fix <id> [--yes]` | Runs one fix |
| `logs [count] [--follow]` | The last lines of `server.log` (50 by default), or keeps printing new ones |
| `backup create` | A manual backup |
| `backup list` | Backups, newest first |
| `backup restore <id\|file> [--yes]` | Restores one; see below |
| `backup export <id> <file>` | Copies a backup out of the data folder |
| `db` | Database path, size and last check and compact |
| `db check` | Full SQLite integrity check |
| `db compact` | `VACUUM`. Works while the server runs |
| `db path` | Where the database is |
| `config get [key]` | `server.json`, the effective network settings and environment overrides |
| `config set <key> <value> [...]` | Changes settings; several pairs are checked together. Keys: `mode`, `port`, `publicUrl`, `lanAddress`, `trustProxy`, `discovery`, `startup.atSignIn`, `startup.minimized`, `startup.keepRunningWhenClosed`, `backups.daily`, `backups.hour`, `backups.keepDays` |
| `open data`, `open db` | Shows the data folder, or the database file in its folder |
| `version` | Versions and data folder |

Stopping: the CLI writes `{ pid, nonce }` to `dashboard.stop`, with the nonce from the lock, and the server stops when both are its own. A bare process id, an old file or a guess is ignored. If the server hasn't stopped after 10 seconds, the CLI ends it only after checking that the process with that id started when the lock says (within 5 seconds, from the system's process table) and runs the entry file the lock names. A process that has the id only because the server crashed and the system reused it is never ended: `stop` says so instead.

Changing `mode` resets `trustProxy`, `discovery` and `lanAddress` to that mode's defaults. `startup.atSignIn` writes `HKCU\...\Run\Remote Server` on Windows, `~/.config/autostart/remote-server.desktop` on Linux or `~/Library/LaunchAgents/dev.remote.server.plist` on macOS. It starts the Remote Server app (which starts the server) when the app made the change, otherwise `remote-server start`, which on Windows shows a console briefly.

## Diagnostics and repairs

Each check is `{ id, area, title, status: pass|warn|fail|skip, detail, fix?: { id, label, needsConfirmation, needsAdmin } }`, from `dashboard/server/diagnostics.ts`.

| Check | Fix |
| --- | --- |
| `settings`: `server.json` is valid | `reset-settings`: moves the bad file aside as `server.json.bad-<time>` and writes the defaults (confirm) |
| `process`: the server runs. Failed only after it stopped unexpectedly | `start-server` |
| `lock`: no lock left by a server that stopped while starting | `clear-stale-lock` (confirm) |
| `disk`: free space (warn under 1 GB, fail under 200 MB) | |
| `port`: free, in use and by which program, or answering | `restart-server` when the server runs but doesn't answer (confirm) |
| `origin`: the address matches the mode and this computer's addresses; the running server uses the current settings | `use-current-address` (confirm), `restart-server` |
| `firewall`: Windows Firewall allows the port in `lan` mode from the local subnet only, and the network isn't public | `allow-firewall`: inbound rules "Remote Server" (TCP port), private profile and `RemoteAddress LocalSubnet` only, and removes the old "Remote Server discovery" rule (confirm, administrator) |
| `public-url`: a connected domain reaches this server | |
| `certificate`: present, not expiring, names every current address | `reissue-certificate`: same key, served without a restart |
| `data-folder`: writable | |
| `auth-file`: readable, schema this version reads | |
| `database`: SQLite quick check | |
| `backups`: a recent backup | `create-backup` |
| `owner`: the owner account exists | |

The dashboard runs the same checks for the owner: `GET /api/diagnostics` answers `{ generatedAt, checks }` to the owner's session (Admins and Users get 403). `POST /api/diagnostics/fix` with `{ "id": "<fix>" }` runs only `reissue-certificate` and `create-backup`, needs a recent identity confirmation (403 with `reverify: true` otherwise, as other sensitive actions), records "Server repair" in the activity journal and answers `{ message, checks }`. Fixes that need administrator rights, a restart or a new address run only on the server computer. Inside the server the `process` and `lock` checks are left out.

Diagnostics exports remove passwords, password hashes, tokens, sessions, authenticator secrets, cookies, private keys, the setup code and long random strings. The certificate pin is public and stays.

## Backups

A backup is one `.rsbak` file in `<data>/backups`: a gzip stream of `RSBAK\n`, a 4-byte big-endian header length, a JSON header (`format`, `createdAt`, `kind`, `version`, and each file's `name`, `size` and `sha256`), then the files. It holds `auth.json`, a consistent copy of the activity database (`VACUUM INTO`, safe while the server writes), `server.json` and the TLS key and certificate.

Backups hold every secret the server has: password hashes, authenticator secrets, session and device credential hashes, and the TLS private key. They, the `backups` and `tls` folders, the key, the setup code, the lock and exported copies are private to this account: mode 0600 (0700 for folders), or on Windows an ACL without inherited entries that grants only this account and SYSTEM (`icacls`), set before anything is written. A symbolic link or junction where one of them should be is refused. Files are written to a new, randomly named file beside the target and renamed into place. Keep exported copies private too.

Sizes are capped so a damaged or crafted file can't exhaust memory: at most 448 MB for the database, 32 MB for `auth.json`, 1 MB for `server.json` and 64 KB for each TLS file, about 512 MB unpacked in all. A larger file is refused before it is read, and unpacking stops at the cap. A database too large to back up says to run `remote-server db compact` first.

- Daily: while the server runs it makes an `automatic` backup once a day after `backups.hour` (3:00 by default) and deletes automatic backups older than `backups.keepDays` (14). Manual and before-restore backups stay until you delete them.
- Restore: the CLI takes `maintenance.lock` first, so neither `start`, the app nor the server itself can start the server until the files are in place. It checks the whole file (magic, format, sizes, checksums, only the five known names, a data schema this version reads), stops the server if it runs (asking first, or `--yes`) and saves the current data as a `before-restore` backup. It writes every file to a temporary file beside its target and checks the database there; only then does it move each current file (and the journal's `-wal`, `-shm` and `-journal` files) aside and the new one into place. If any step fails, everything moved is put back and the error says nothing changed; the old sidecars are deleted only once every file is in place. A server that was running starts again, on the restored data, or on the old data after a failed restore; if it doesn't start, the error says so and names the `before-restore` backup. `server.json` and the TLS files are replaced only when the backup has them. Restoring brings back anything revoked since the backup was made: remove devices and sign out sessions again if that matters.

The dashboard's own `auth.json.backup-*` copies, made before a data migration, are separate (see [development](development.md#data-versions-and-rollback)).

## Recovery

- The server crashed: `remote-server status` and `diagnose` say it stopped unexpectedly when it exited without being asked, whatever the exit code, or was ended from outside, which leaves `server-status.json` behind. A stop someone asked for is never a crash, even while the CLI is still ending the server by force, and nothing from before the computer last started counts, so a restart or sign-out isn't one. While the app runs, it starts the server again when it saw it running or started it at sign-in, at most three crashes in ten minutes. A start that fails is retried after 5, 15, 45 and 120 seconds, then shown in a Windows notification and on Home with Try again. Without the app, run `remote-server start`; `remote-server logs` shows why it stopped, and `status` keeps the last crash as `lastCrash`.
- The server won't start: `remote-server start` prints why. `remote-server diagnose` names port conflicts, a bad `server.json` and stale locks, and `remote-server diagnose --fix --yes` repairs what it can. `server-start.log` has errors from before logging began.
- It won't stop: `stop` ends it by force after 10 seconds. A server ended by force leaves its lock; the next start takes it over once the process is gone. If `stop` says it can't confirm the process is still Remote Server, check Task Manager; the lock is released a minute after it was last active.
- The setup code is lost or the page says it isn't right: open the dashboard from the app, or run `remote-server status` for the current code. Deleting `setup-secret` while there is no Owner makes a new one.
- Forgotten password: see [account recovery](security.md#account-recovery).
- Broken or lost data: `remote-server backup list`, then `remote-server backup restore <id>`.
- Moving to another computer: `remote-server backup export <id> <file>` on the old one, then `setup` and `backup restore <file>` on the new one. In `lan` mode the address changes, so computers need pairing again unless you give the new computer the old address.
