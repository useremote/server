# Configuration

## Dashboard server

Read by `dashboard/server/config.ts` from `server.json` in the data folder, then from the environment. An environment variable wins over its part of `server.json`. Without `server.json` the server behaves as with the defaults below. Remote Server's CLI and app write `server.json`; see [Remote Server](server.md).

| Variable | Default | Effect |
| --- | --- | --- |
| `REMOTE_ORIGIN` | from `server.json`: `http://localhost:<port>`, `https://<lanAddress>:<port>` or `publicUrl` | Address people open in the browser. Passkeys are bound to its hostname, so set it before creating one. Must be https except for `localhost` |
| `REMOTE_PORT` | `PORT`, then `server.json`'s `port`, then the origin's port, then `5173` | Port to listen on |
| `REMOTE_HOST` | `127.0.0.1`, or in `lan` mode the chosen LAN address plus `127.0.0.1` | Interface to listen on. Setting it replaces both `lan` mode listeners with this one |
| `REMOTE_AUTH_FILE` | `%LOCALAPPDATA%\Remote\dashboard\auth.json` (Windows), `~/Library/Application Support/Remote/dashboard/auth.json` (macOS), `$XDG_DATA_HOME/remote/dashboard/auth.json` (Linux) | Stores the account, sign-in methods and sessions. The default is outside the checkout, so deleting the dashboard keeps it; delete that folder to remove the data. See [file permissions](security.md#dashboard-server) |
| `REMOTE_SESSION_HOURS` | `24` | Lifetime of a sign-in |
| `REMOTE_TRUST_PROXY` | on in `proxy` mode, off otherwise | `1` takes the client address from the last `X-Forwarded-For` entry, for pairing limits, the activity log and session details. Set it only behind a proxy that sets that header. Refused (the server doesn't start) unless the server listens on loopback only. `0` turns it off |
| `REMOTE_UPDATE_REPO` | `useremote/server` | GitHub repository whose releases the update check reads |
| `REMOTE_UPDATE_TOKEN` | `GITHUB_TOKEN`, then none | Token that can read that repository's releases |
| `REMOTE_UPDATE_CHANNEL` | the build's channel, or `stable` | `stable` or `dev`: the release channel to follow until the Owner or an Admin picks one in Settings > Server > Updates. The saved choice is kept in `auth.json` and wins |
| `REMOTE_RELEASE_PUBLIC_KEY` | built in | Read at run time. Base64 of the raw 32-byte Ed25519 public key that signs release manifests. Required for Stable releases |
| `REMOTE_RELEASE_MLDSA65_PUBLIC_KEY` | built in | Base64 of the raw 1,952-byte ML-DSA-65 public key. When set, both signatures are required. Ed25519 alone provides no post-quantum protection |
| `REMOTE_PRERELEASE_PUBLIC_KEY` | built in | Separate 32-byte Ed25519 public key in base64 for Dev |
| `REMOTE_PRERELEASE_MLDSA65_PUBLIC_KEY` | built in | Separate 1,952-byte ML-DSA-65 public key in base64 for Dev. When set, both signatures are required |
| `REMOTE_ENROLL_SHARE` | `50` | The percentage (1–100) of the 500 waiting pairings that networks' second and later ones may hold together. Each network's first always fits. See [pairing limits](security.md#pairing-and-device-credentials) |
| `REMOTE_WAKE_DIRECT` | off | `1` lets the dashboard server send Wake-on-LAN packets itself, to the computer's subnet broadcast address on UDP ports 9 and 7, when no relay computer is on that network. Set it only when the dashboard runs on the same network as the computers: routers don't forward broadcasts. See [host controls](security.md#host-controls) |
| `REMOTE_LOG_FILE` | none | Set by `remote-server start`: the server writes its output to this file with a time and level, rotated at 5 MB |
| `REMOTE_SERVER_MAIN` | `dashboard/server/main.ts` | For the CLI: the dashboard server entry point, for packaged builds |
| `REMOTE_SERVER_NODE`, `REMOTE_SERVER_CLI` | Node from PATH, `cli/main.ts` | For the Remote Server app: the Node and CLI it runs |

### server.json

Beside `auth.json`. Validated strictly: an unknown key or a wrong value stops the server with a message naming it, and `remote-server diagnose` offers to reset the file. Missing keys take their defaults.

| Key | Default | Effect |
| --- | --- | --- |
| `schema` | `1` | File format |
| `mode` | `local` | `local` (this computer, http on 127.0.0.1), `lan` (built-in HTTPS on the LAN address and 127.0.0.1 with a self-signed certificate), `proxy` (behind your proxy or tunnel on 127.0.0.1). See [Remote Server](server.md#choosing-how-it-is-reached) |
| `port` | `5173` | Port to listen on |
| `publicUrl` | empty | `proxy` mode, required: the https address people open, with no path. Set it with `domain connect`, which checks that the address reaches this server first. `http://localhost:<port>` keeps working on this computer |
| `lanAddress` | empty | `lan` mode: the IPv4 address in the dashboard address and the one the server listens on (with 127.0.0.1). Empty (automatic) follows this computer's main LAN address. A public address is refused, and the firewall rule covers only the server's own program |
| `trustProxy` | `true` in `proxy` mode | Client addresses from `X-Forwarded-For`. Refused outside `proxy` mode |
| `discovery` | `true` in `lan` mode | No longer used: pairing codes carry the address. Kept so older files still load |
| `startup.atSignIn` | `false` | Start Remote Server when the user signs in. The app's first setup turns it on unless switched off |
| `startup.minimized` | `true` | At sign-in, start the app in the notification area |
| `startup.keepRunningWhenClosed` | `true` | Closing the app's window keeps it in the notification area |
| `backups.daily` | `true` | One automatic backup a day while the server runs |
| `backups.hour` | `3` | Hour (0 to 23, local time) after which the day's backup runs |
| `backups.keepDays` | `14`, `30` for a new setup | Automatic backups older than this are deleted (1 to 365) |

The dashboard server caches successful checks for 30 minutes and failed checks for 5 minutes. The next request after the cache expires checks GitHub again. It compares the dashboard's version (from `dist/build-info.json`, see [release channels](development.md#release-channels)) with published releases of the configured channels. A development build, one not made from a release tag or stamped with `--channel-stamp`, is never offered updates. For a private repository, the check needs a token with read access. Without one, the dashboard displays an update warning. Set `REMOTE_UPDATE_REPO` to check another repository. There is no install route. Only the Owner and Admins can see update status, check for updates and change the server's update channel. See [update checks](security.md#update-checks).

Serve a built dashboard behind a reverse proxy with `proxy` mode in `server.json`, or `REMOTE_ORIGIN` set to the public address. The proxy must keep `/api` on the same origin as the pages. If it adds its own content security policy, that policy must still allow `script-src 'self'`, `style-src 'self'` and `connect-src 'self'`.

## Activity journal

Session history and activity use a SQLite file beside the configured account file with the suffix `.activity.sqlite`. Keep the directory private and back up both files. Run a single dashboard process per account file. The dashboard shows the latest 500 completed streams and the latest 500 events, plus 100 refused sign-ins listed with them, so refused sign-ins cannot push other events out of the list. Refused sign-ins are deleted after 30 days, and at most 5,000 are kept (see [the activity log](security.md#sign-in-and-the-activity-log)). Session history and other events are never deleted automatically. An interrupted stream with no recorded end is marked with the restart time as an estimate.

## Remote Server app

The app's own update check always reads `useremote/server`. It reads the release public keys above when it is built, not at run time. Without them it offers no updates. The release workflow signs with both Ed25519 and ML-DSA-65, so set both public variables for a build. Keep private keys exclusively in the signing environment. See [release signing](security.md#release-signing).

Remote Connect's settings are in [its own configuration page](https://github.com/useremote/connect/blob/main/docs/configuration.md).
