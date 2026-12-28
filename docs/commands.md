# Commands

Every command of `remote-server`, which runs and looks after the server from a terminal. It works whether or not the server is running.

## Before you start

The installer adds the command to your PATH. Open a new terminal after installing, so it finds it.

```sh
remote-server <command> [options]
```

From a checkout, use `npm run server -- <command>` instead.

## Commands

| Command | What it does |
| --- | --- |
| [`status`](#status) | Shows the state, address, uptime, connected computers and load |
| [`start`, `stop`, `restart`](#start-stop-and-restart) | Runs or stops the server in the background |
| [`setup`](#setup) | Chooses who can reach the dashboard |
| [`config get`, `config set`](#config) | Shows or changes settings |
| [`domain`](#domain) | Finds, connects or disconnects your own domain |
| [`address seen`](#address-seen) | Clears the notice that the address changed |
| [`diagnose`](#diagnose) | Checks the server, network and data, and repairs what it can |
| [`fix`](#fix) | Runs one repair |
| [`logs`](#logs) | Shows recent log lines |
| [`backup`](#backup) | Makes, lists, restores or copies backups |
| [`db`](#db) | Checks or compacts the activity database |
| [`open`](#open) | Shows the data folder or the database file |
| [`version`, `help`](#version-and-help) | Shows versions, or all commands |

## Options for every command

| Option | What it does |
| --- | --- |
| `--json` | Prints one JSON object: `{ "ok": true, ... }` or `{ "ok": false, "error": "..." }` |
| `--data-dir <folder>` | Uses another data folder |
| `--yes` or `-y` | Goes ahead without asking, for commands that ask first |

A command prints a short answer and exits with code `0`, or prints the problem and exits with code `1`. With `--json`, or outside a terminal, a command that would ask fails and says to add `--yes`.

## status

```sh
remote-server status
```

Shows the name, state, uptime, dashboard address, mode, connected computers, CPU, memory and disk use, certificate pin, version and data folder. Use `--no-resources` to skip collecting CPU, memory and disk use. While there is no owner account, it also shows the setup code and the address to open.

## start, stop and restart

```sh
remote-server start
remote-server stop
remote-server restart
```

`start` waits until the server is ready. It says why when it can't start, for example which program uses the port. `stop` asks the server to stop and ends it by force after 10 seconds.

| Option | What it does |
| --- | --- |
| `restart --firewall` | Also lets your home network through Windows Firewall. Windows asks once |
| `stop --remember` | For the installer: remembers that the server was running |

`remote-server resume` is for the installer too. It starts the server again after `stop --remember`, and does nothing otherwise.

## setup

```sh
remote-server setup
remote-server setup --mode lan --start --firewall
```

Without `--mode` it asks who should reach the server. It keeps your backup and startup settings.

| Option | What it does |
| --- | --- |
| `--mode local\|lan\|proxy` | [Who can reach the dashboard](configuration.md#who-can-reach-the-dashboard). `proxy` needs `--public-url` and `--skip-check`. Use [`domain connect`](#domain) instead, which checks the address |
| `--port <number>` | The port. Without it, a stopped server moves to the next free port when its own is taken |
| `--lan-address <ip>` | This computer's address in `lan` mode. Without it, the address is picked at each start |
| `--public-url <url>` | The address people open in `proxy` mode |
| `--skip-check` | Saves a `proxy` address without checking it |
| `--start` | Starts the server afterwards |
| `--firewall` | Lets your home network through Windows Firewall. Windows asks once |
| `--at-sign-in on\|off` | Starts Remote Server when you sign in to Windows, or stops doing so |

## config

```sh
remote-server config get
remote-server config get port
remote-server config set backups.hour 4 backups.keepDays 30
```

`config get` shows every setting, or one. `config set` takes one or more pairs of a name and a value, and checks them together. It says when the server has to restart. The names are in [server.json](configuration.md#serverjson).

It doesn't save a new domain without checking it: use `domain connect`, or add `--skip-check`.

## domain

```sh
remote-server domain find
remote-server domain check remote.example.com
remote-server domain connect remote.example.com
remote-server domain disconnect
remote-server domain forget remote.example.com
```

| Command | What it does |
| --- | --- |
| `domain find` | Lists the web addresses that lead to this server, or did before, with what is wrong where that is known. Without any, it says how to get one |
| `domain find --refresh` | The same, and brings back deleted addresses that still lead here |
| `domain check <address>` | Looks whether an address reaches the running server, and says what to do if not. It changes nothing |
| `domain connect <address>` | Checks that the address reaches this server, then uses it instead of the one in use and restarts the server. If anything fails, the one in use stays |
| `domain disconnect` | Goes back to this computer only |
| `domain forget <address>` | Deletes an address from the list. One that is in use is stopped first, which it asks about unless you add `--yes` |
| `domain cancel` | Stops a `domain connect --wait` that is still waiting |

| Option for `connect` | What it does |
| --- | --- |
| `--wait` | Waits up to 5 minutes while you sign in to a page in front of the server, such as Cloudflare Access |
| `--skip-check` | Saves the domain unchecked, for a proxy that answers only from outside your network |

See [your own domain](configuration.md#your-own-domain) for the tunnel or proxy itself.

## certificate

```sh
remote-server certificate trust
remote-server certificate untrust
```

`certificate trust` asks Windows to trust the certificate for `https://localhost`, so browsers on this computer open it without a warning. `certificate untrust` takes that back and deletes the certificate's key. Windows asks you to confirm each one. With `--quiet`, `untrust` only deletes the key, which leaves a certificate nobody can use. See [HTTPS on this computer](configuration.md#https-on-this-computer).

## address seen

```sh
remote-server address seen
```

Clears the notice that this computer got another address in `lan` mode.

## diagnose

```sh
remote-server diagnose
remote-server diagnose --fix
remote-server diagnose report
remote-server diagnose export report.json
```

| Command | What it does |
| --- | --- |
| `diagnose` | Runs every check. Each line starts with PASS, WARN, FAIL or SKIP and names its fix |
| `diagnose --fix` | Also runs the fixes that need no confirmation. With `--yes`, all of them |
| `diagnose report` | Prints a short report to share, with secrets, names and addresses replaced |
| `diagnose export [file]` | Saves a JSON report with the checks, settings, status and the last 300 log lines, with secrets removed. Names and addresses stay in it, except in the log of each check |

The checks are listed in [troubleshooting](troubleshooting.md#checks-and-fixes). With `--json` each one also has `log`, which says step by step what it did, without names and addresses.

## fix

```sh
remote-server fix reissue-certificate
```

Runs one fix that `diagnose` named. It asks first when the fix needs confirmation.

## logs

```sh
remote-server logs
remote-server logs 200 --follow
```

Shows the last 50 lines, or as many as you say, up to 5,000. `--follow` or `-f` keeps showing new ones until you press Ctrl+C.

## backup

```sh
remote-server backup create
remote-server backup list
remote-server backup restore <id>
remote-server backup export <id> D:\remote.rsbak
remote-server backup delete <id>
```

| Command | What it does |
| --- | --- |
| `backup create` | Makes a backup now |
| `backup list` | Lists backups, newest first. The first column is the id |
| `backup restore <id\|file>` | Restores a backup, after backing up the current data |
| `backup export <id> <file>` | Copies a backup to a file |
| `backup delete <id>` | Permanently deletes a listed backup after confirmation. Use `--yes` to confirm in a script |

See [backups](backups.md).

## db

```sh
remote-server db
remote-server db check
remote-server db compact
remote-server db path
```

| Command | What it does |
| --- | --- |
| `db` | Shows where the activity database is and its size |
| `db check` | Checks the whole database for damage |
| `db compact` | Makes the file smaller. Works while the server runs |
| `db path` | Shows where the database is |

## open

```sh
remote-server open data
remote-server open db
```

Shows the data folder, or the database file in its folder.

## version and help

```sh
remote-server version
remote-server help
```

`version` shows the versions of Remote Server and Node, and the data folder. `help` lists the commands. `--version` and `--help` do the same.
