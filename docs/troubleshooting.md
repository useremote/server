# Troubleshooting

What to do when Remote Server doesn't start, can't be reached or locks you out.

## Run the tests first

Open **Diagnostics** in the Remote Server app. It tests the server, network and data, with problems first. **Fix issues** repairs what it can. **View log** shows what each test did, with the real commands. **Copy report** gives you a report to share, with secrets, names and addresses replaced.

In a terminal:

```sh
remote-server diagnose
remote-server diagnose --fix --yes
```

The owner can also run the tests in the dashboard, under **Settings > Server > Diagnostics**.

## The server won't start

`remote-server start` says why. The usual reasons:

| Reason | What to do |
| --- | --- |
| Another program uses the port | Close that program, or choose another port in Settings |
| `server.json` has a mistake | Fix it, or run `remote-server fix reset-settings` to go back to the defaults |
| A server stopped while it was starting | Run `remote-server fix clear-stale-lock` |
| The data is from a newer version | Install the newer version again, or [roll back](releases.md#data-versions-and-rollback) |

`server-start.log` in the [data folder](configuration.md#data-folder) has the errors from before logging began.

## The server stopped by itself

`remote-server logs` shows what happened. `remote-server status` says "stopped unexpectedly".

While the app runs, it starts the server again by itself, at most three times in ten minutes. A start that fails is tried again after 5, 15, 45 and 120 seconds. Then Windows shows a notification, and Home in the app offers **Try again**. Without the app, run `remote-server start`.

## The server won't stop

`remote-server stop` ends the server by force after 10 seconds. If it says it can't confirm that the process is still Remote Server, look for it in Task Manager. The data folder is free again a minute after the server was last active.

## The app doesn't open

Only one copy of the app runs for each Windows user, and opening it again shows that one. If it doesn't answer within 5 seconds, the new copy says so. End the old one in Task Manager.

## Other devices at home can't connect

1. Turn on **Let devices on my home network connect directly** under **Address**, and choose **Restart** if the app asks.
2. Run the tests. If Windows Firewall is the problem, choose **Allow**, then **Yes** when Windows asks.
3. If Windows treats your network as public, set it to private in Windows network settings.
4. If the server's computer got another address from the router, pair the other computers again. Reserve the address in your router so that it doesn't happen again.
5. If the computer that stays offline is the server's own, and it was paired by version 1.0.0 while there was no network, pair it again. It was given `https://localhost`, which has a certificate of its own now.

## Your domain doesn't work

- The app says what is wrong under **Address**, and **How to fix** has the steps. **Check again** looks once more and changes nothing.
- Your tunnel or proxy has to serve https, with a certificate that browsers accept.
- "This address isn't in use" means the tunnel works, but Remote Server doesn't use the address. Choose it under **Address**.
- The tunnel or proxy has to send every path to `http://localhost:<port>` and pass WebSocket upgrades.
- A computer stays offline behind a sign-in page such as Cloudflare Access, because Remote Connect can't sign in there.
- `https://localhost:<port>` on the server's computer works even when the tunnel is down.

See [your own domain](configuration.md#your-own-domain).

## The setup code is wrong or lost

Open the dashboard from the app, or run `remote-server status` for the current code.

## You can't sign in

- **A passkey doesn't work:** it only works at the address it was made at. Open the old address, add a password, then sign in at the new one.
- **Someone else forgot their password:** delete their account under Users and invite them again.
- **You are the owner and have no way in:** see [account recovery](security.md#account-recovery). It removes all accounts and pairings.

## Data is damaged or lost

[Restore a backup](backups.md#restore-a-backup).

## Checks and fixes

These are the checks behind Diagnostics and `remote-server diagnose`. Run one fix with `remote-server fix <id>`.

| Check | What it looks at | Fix |
| --- | --- | --- |
| `settings` | `server.json` is valid | `reset-settings` moves the bad file aside as `server.json.bad-<time>` and writes the defaults |
| `process` | The server runs. Fails only after it stopped unexpectedly | `start-server` |
| `lock` | No lock left by a server that stopped while starting | `clear-stale-lock` |
| `disk` | Free space. Warns under 1 GB and fails under 200 MB | |
| `port` | The port is free, or which program uses it, or that the server answers | `restart-server` when the server runs but doesn't answer |
| `origin` | The address fits the mode and this computer, and the running server uses the current settings | `use-current-address`, `restart-server` |
| `firewall` | In `lan` mode, Windows Firewall lets in the local network and nothing more, and the network isn't public | `allow-firewall` |
| `public-url` | A connected domain reaches this server | |
| `certificate` | In `lan` mode, the certificate exists, isn't expiring and names every current address | `reissue-certificate` keeps the key, so paired computers keep working |
| `data-folder` | The folder can be written to | |
| `auth-file` | The account data can be read by this version | |
| `database` | SQLite's quick check of the activity database | |
| `backups` | The last backup date, or whether the backup folder can be read | |
| `owner` | The owner account exists | |

Every fix asks first except `start-server` and `reissue-certificate`. `allow-firewall` also needs an administrator. It adds the inbound rule "Remote Server" for the server's own program and port, on private networks and from the local subnet only, and removes older rules.
