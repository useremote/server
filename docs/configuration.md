# Configuration

Who can reach the dashboard, every setting of Remote Server, the files it keeps and the environment variables it reads. Remote Connect has [its own page](https://github.com/useremote/connect/blob/main/docs/configuration.md).

Most people only need the app's **Settings** page. What you set in the dashboard itself is in [using the dashboard](settings.md).

## Who can reach the dashboard

| Mode | Who | Address | How to choose it |
| --- | --- | --- | --- |
| `local` | Only this computer | `https://localhost:<port>` | The default |
| `lan` | Devices on your home network | `https://<this computer's address>:<port>` | **Let devices on my home network connect directly**, under **Address** |
| `proxy` | Anyone who can open your domain | Your domain | **Use**, under **Address** |

In a terminal, use `remote-server setup --mode local`, `remote-server setup --mode lan` or `remote-server domain connect <domain>`.

`https://localhost:<port>` works on the server's computer in every mode.

## HTTPS on this computer

The server makes a certificate for `https://localhost`. Browsers warn about it until Windows trusts it, so the app asks before it opens the dashboard there for the first time:

- **Trust and open** asks Windows to trust the certificate for your account. Windows shows its own question: choose **Yes**. You can also choose **Trust** under **Address**, or run `remote-server certificate trust`.
- **Open without HTTPS** opens `http://localhost:<port>`, which never leaves this computer.

The certificate is valid for `localhost` only and can't vouch for any other site. Its key stays on this computer and is in no backup. A certificate in that file that says anything else is replaced, not used. After about two years the server makes a new one, and the app offers to trust it again. The uninstaller removes it.

The same port also takes plain http from this computer, for tunnels, proxies and Remote Connect. A page you open at `http://localhost:<port>` moves to https by itself once your browser accepts the certificate.

## Home network

- **Certificate warning.** The server makes its own certificate, so each browser warns once. Passkeys need a trusted certificate, so people sign in with a password here, and an authenticator code if they set one up.
- **Firewall.** The app offers to let the server through Windows Firewall. Windows asks once. Only devices on your own network get through, and only while Windows treats the network as private.
- **Address.** Reserve this computer's address in your router. If it changes, the app restarts the server on the new one and says so, and the other computers have to be paired again.
- **Which network.** The server listens on one private address and on this computer itself, so a VPN or a second network can't reach it. It never uses a public address. To choose the address yourself, set `lanAddress`.

The certificate is valid for two years and renews itself with the same key, so paired computers keep working. Don't delete `tls/server.key`: every computer would have to be paired again.

## Your own domain

Proxies reach the server at `http://localhost:<port>`. A Cloudflare Tunnel or another reverse proxy on the same computer puts your domain in front of it.

1. Point the tunnel or proxy at `http://localhost:<port>`. In a Cloudflare Tunnel that is the service of the public hostname. `https://localhost:<port>` works too if the proxy doesn't check the certificate. Send every path there and pass WebSocket upgrades.
2. The address shows up in the app under **On your other devices**. Choose **Use**, or run `remote-server domain connect remote.example.com`.

With neither yet, **Show me how** under **Address** has the steps for a Cloudflare Tunnel.

One address at a time is for your other devices, so a new one replaces the one in use. The app says what changes before it switches. The domain is saved only after a request through it reached this server. Otherwise nothing changes, the address in use stays, and the app says why.

**Check again** only looks whether an address works and never changes anything. **How to fix** has the steps for what it found. The app looks at the address in use and the ones a tunnel names by itself while Home shows.

**It has to open over https,** with a certificate that browsers accept.

**Before you rely on it,** add a password or a second passkey. A passkey works only at the address it was made at. `https://localhost:<port>` keeps working on this computer, so a broken tunnel locks nobody out.

**If the address doesn't show up,** open your domain once in a browser. The app finds a Cloudflare Tunnel by itself, and any other proxy when a request comes through it. Anyone who can send a request through a proxy can put a name in it, so the app checks such an address only when you choose **Check**. Use it only if it's yours.

**The list remembers.** An address that was found or used before stays in it. The refresh button looks again at once. **Stop using** goes back to this computer only and keeps the address in the list. The tunnel or proxy still leads here, so the server turns away whoever opens the address and says that it isn't in use. It recognizes those visits by the public name or the forwarding headers that the tunnel or proxy sends, as Cloudflare Tunnel does. A proxy that sends neither has to be turned off itself. Deleting it takes it off the list. It comes back when you refresh, if a tunnel or proxy still leads here.

**With a sign-in page in front,** such as Cloudflare Access, your browser opens when you choose the address. Sign in there and the app finishes. Until someone did, the app can't tell whether the address works, and offers **Sign in**. Remote Connect can't sign in to such a page, so pair and connect computers at an address without one, such as your home network's.

**If your proxy answers only from outside your network,** `remote-server domain connect <domain> --skip-check` saves the domain unchecked.

If the proxy adds its own content security policy, it must still allow `script-src 'self'`, `style-src 'self'` and `connect-src 'self'`. The server trusts only the last address in `X-Forwarded-For`.

### A proxy on another computer

A proxy on the server's computer, as above, is simpler and needs no certificate. For one on another computer or in a container, set `REMOTE_HOST` to the address it reaches the server at, and `REMOTE_TRUST_PROXY` to `0`.

The proxy has to use `https://<address>:<port>`. The server refuses plain http from anywhere but its own computer, because passwords and streams would cross the network in the open. It serves the certificate in `tls/server.crt`, which names the computer and its addresses. Copy that file to the proxy and have it check the server against it, or turn the check off for this one target.

## server.json

The app, `remote-server setup` and `remote-server config set` write this file in the [data folder](#data-folder). Restart the server after changing how it is reached.

| Key | Default | What it does |
| --- | --- | --- |
| `schema` | `1` | File format |
| `mode` | `local` | [Who can reach the dashboard](#who-can-reach-the-dashboard). Changing it resets `lanAddress`, `trustProxy` and `discovery` |
| `port` | `5173` | Port to listen on. The first setup moves to the next free one when it is taken |
| `publicUrl` | empty | `proxy` mode, required: the https address people open, with no path |
| `lanAddress` | empty | `lan` mode: this computer's IPv4 address. Empty follows its main address on the network. If a saved address is gone and there is another private one, the server uses that |
| `trustProxy` | `true` in `proxy` mode | Takes client addresses from `X-Forwarded-For`. Refused in other modes |
| `discovery` | `true` in `lan` mode | No longer used. Kept so that older files load |
| `startup.atSignIn` | `false` | Starts Remote Server when you sign in. The app's first setup turns it on unless you switch it off |
| `startup.minimized` | `true` | At sign-in, starts the app in the notification area |
| `startup.keepRunningWhenClosed` | `true` | Closing the window keeps the app in the notification area |
| `backups.daily` | `true` | Enables automatic backups for the chosen schedule |
| `backups.every` | `1` | The interval, a whole number from 1 to 365 |
| `backups.unit` | `days` | The interval unit, `hours`, `days` or `weeks` |
| `backups.hour` | `3` | Local hour from 0 to 23 for day or week schedules |
| `backups.minute` | `0` | Local minute from 0 to 59 for day or week schedules |
| `backups.keepDays` | `14`, or `30` for a new setup | Removes older automatic backups after 1 to 365 days and keeps the latest one |

Older releases accept the default daily interval with a whole-hour time. A schedule with a different interval or a custom minute uses keys older releases do not read.

An unknown key or a wrong value stops the server with a message that names it. `remote-server fix reset-settings` goes back to the defaults.

`startup.atSignIn` writes `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, value `Remote Server`. From a checkout on Linux it writes `~/.config/autostart/remote-server.desktop`, and on macOS `~/Library/LaunchAgents/dev.remote.server.plist`. It starts the app when the app made the change, and otherwise `remote-server start`, which shows a console briefly on Windows.

## Data folder

Accounts, settings and backups are in `%LOCALAPPDATA%\Remote\dashboard`, outside the install folder. `remote-server open data` shows it. From a checkout on macOS it is `~/Library/Application Support/Remote/dashboard`, and on Linux `$XDG_DATA_HOME/remote/dashboard`.

| File | Contents |
| --- | --- |
| `auth.json` | Accounts, devices, sign-in methods, sessions and the dashboard's own settings |
| `auth.json.activity.sqlite` | The activity database: session history and events |
| `auth.json.invite-key` | The key that seals open invitations |
| `auth.json.backup-*` | Copies made before a [data migration](releases.md#data-versions-and-rollback) |
| `server.json` | The settings above |
| `backups/*.rsbak` | [Backups](backups.md) |
| `tls/server.key`, `tls/server.crt` | The certificate for `lan` mode |
| `tls/localhost.pem` | The certificate for `https://localhost`, with its key |
| `tls/localhost-trust.json` | The certificates Windows was asked to trust, for removing them again |
| `setup-secret` | The setup code while there is no owner |
| `server.log`, `server.log.1` to `.3` | The log, with a new file every 5 MB |
| `server-start.log` | Errors from the last start, before logging began |
| `server-status.json` | Written by the running server every 5 seconds for `status` |
| `server-exit.json`, `server-last-crash.json` | How the server last ended, and the last crash |
| `dashboard.lock`, `maintenance.lock` | Held by the running server, and by a restore |
| `maintenance.json` | When the database was last checked and compacted |
| `address.json` | The current and previous address in `lan` mode |
| `links-seen.json` | Up to five names that proxied requests came for in the last 90 days |
| `domain-probe.json` | The question for the last look at an address, valid for 5 minutes |
| `links.json` | Up to 20 addresses that were found or connected before, and up to 50 deleted ones |
| `resume.json` | Left by an upgrade until the server runs again |

Installed copies are in `%LOCALAPPDATA%\Remote Server`. Its `bin` folder, on your PATH, holds the `remote-server` command.

### Activity database

Run one dashboard for each account file. The dashboard shows the newest 500 streams and 500 events, plus 100 refused sign-ins listed apart, so that these can't push out other events. What is kept, and for how long, is in [the activity log](security.md#sign-in-and-the-activity-log). An interrupted stream with no recorded end gets the restart time as an estimate.

## Environment variables

An environment variable wins over its part of `server.json`. Installed copies need none of these.

| Variable | Default | What it does |
| --- | --- | --- |
| `REMOTE_ORIGIN` | from `server.json` | Address people open. Must be https except for `localhost`, where `http://localhost:<port>` keeps browsers on this computer on http. Passkeys are bound to its name, so set it before making one |
| `REMOTE_PORT` | `PORT`, then `server.json`, then the port in `REMOTE_ORIGIN`, then `5173` | Port to listen on |
| `REMOTE_HOST` | from the mode | Address to listen on. Replaces both of `lan` mode's. Anywhere but on this computer itself the server answers https only: see [a proxy on another computer](#a-proxy-on-another-computer) |
| `REMOTE_TRUST_PROXY` | on in `proxy` mode | `1` takes the client address from the last `X-Forwarded-For` entry, `0` doesn't. The server refuses to start with it unless it listens on this computer only |
| `REMOTE_AUTH_FILE` | `auth.json` in the [data folder](#data-folder) | The account file. Its folder becomes the data folder |
| `REMOTE_SESSION_HOURS` | `24` | How long a sign-in lasts |
| `REMOTE_ENROLL_SHARE` | `50` | The percentage, 1 to 100, of the 500 waiting pairings that networks' second and later ones may hold together. Each network's first always fits. See [pairing limits](security.md#pairing-and-device-credentials) |
| `REMOTE_WAKE_DIRECT` | off | `1` lets the server send Wake-on-LAN packets itself, to the computer's broadcast address on UDP ports 9 and 7, when no other computer there can. Only for a server on the same network. See [host controls](security.md#host-controls) |
| `REMOTE_UPDATE_REPO` | `useremote/server` | GitHub repository to look for updates in |
| `REMOTE_UPDATE_TOKEN` | `GITHUB_TOKEN`, then none | Token to read that repository's releases with. A private repository needs one |
| `REMOTE_RELEASE_PUBLIC_KEY`, `REMOTE_RELEASE_MLDSA65_PUBLIC_KEY` | built in | Public keys for Stable releases, in base64: 32 bytes of Ed25519 and 1,952 of ML-DSA-65. With both, both signatures are required |
| `REMOTE_PRERELEASE_PUBLIC_KEY`, `REMOTE_PRERELEASE_MLDSA65_PUBLIC_KEY` | built in | The same for Dev releases |
| `REMOTE_LOG_FILE` | none | The log file. `remote-server start` sets it |
| `REMOTE_SERVER_MAIN` | `dashboard/server/main.ts` | For the command: the server program to start |
| `REMOTE_SERVER_NODE`, `REMOTE_SERVER_CLI` | Node from PATH, `cli/main.ts` | For the app: the Node and command it runs. Development builds only |

The app reads the release public keys when it is built, not when it runs. Never put a private key in these. See [signing keys](releases.md#signing-keys).

## Update checks

The app and the dashboard each look for updates. The app looks at start and about once a day, unless **Automatically check for updates** is off in its Settings. It keeps that choice and its appearance in `%APPDATA%\dev.remote.server\window.json`, not in `server.json`. The rest of this section is about the dashboard.

The dashboard tells the owner and Admins about new versions, and the app installs them. The dashboard asks GitHub at most every 30 minutes, or 5 minutes after a failed check. Which versions it offers is in [releases](releases.md#channels).
