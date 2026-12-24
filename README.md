<p align="center"><img src="docs/assets/useremote-wordmark.svg" alt="useremote" width="320"></p>

<p align="center">
  <a href="https://github.com/useremote/server/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/useremote/server?label=release&style=flat-square"></a>
  <a href="https://github.com/useremote/server/actions/workflows/ci.yml"><img alt="CI workflow" src="https://img.shields.io/github/actions/workflow/status/useremote/server/ci.yml?branch=main&label=build&style=flat-square"></a>
  <a href="https://github.com/useremote/server/actions/workflows/security.yml"><img alt="Security workflow" src="https://img.shields.io/github/actions/workflow/status/useremote/server/security.yml?branch=main&label=security%20scans&style=flat-square"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-97CA00?style=flat-square"></a>
  <a href="https://github.com/useremote/server/commits/main"><img alt="Last commit" src="https://img.shields.io/github/last-commit/useremote/server/main?style=flat-square"></a>
  <img alt="Languages: TypeScript and Rust" src="https://img.shields.io/badge/language-TypeScript%20%2B%20Rust-3178C6?style=flat-square">
  <img alt="Platform: Windows" src="https://img.shields.io/badge/platform-Windows-0078D4?style=flat-square">
</p>

<p align="center">
  <em><b>Remote Server</b> runs your own <b>remote desktop dashboard</b>: control your Windows PCs from any browser, through a server you run yourself.</em>
</p>

<p align="center">
  <a href="https://github.com/useremote/server/releases/download/v1.0.0/Server-Setup-1.0.0-x64.exe"><img alt="Download Remote Server, for one computer that stays on" src="https://img.shields.io/badge/Download-Remote%20Server-6E40C9?style=for-the-badge"></a>
</p>

<p align="center">
  Install it on one computer that stays on. Each PC you want to control runs <a href="https://github.com/useremote/connect">Remote Connect</a>.
</p>

---

## What it is

- **Dashboard.** A web app and Node server. It lists your computers, decides who may connect and how, and relays the stream to a browser.
- **Remote Server app.** A native Windows window that installs, starts, updates and backs up the dashboard.
- **`remote-server` CLI.** The same controls from a console. The app runs it for every action.

Remote Connect connects **out** to the dashboard over an authenticated WebSocket, so the computers need no inbound ports.

## Install

1. On a computer that stays on, usually at home, install [**Remote Server**](https://github.com/useremote/server/releases/download/v1.0.0/Server-Setup-1.0.0-x64.exe), open it, choose **Start Remote Server**, then **Done**. To use it from other computers at home, open Settings, turn on **Let devices on my home network connect directly** and choose **Save changes**. For access from anywhere, connect [your own domain](docs/server.md#links-to-this-server).
2. Choose **Open dashboard** and create the owner account. At home the browser warns once about the server's own certificate.
3. In the dashboard choose **Add device** and follow the steps for each computer you want to control. It offers the Remote Connect download and a pairing code.

The app checks for signed updates. Details are in [docs/server.md](docs/server.md).

## Features

- Sign in with a username and password, passkey or security key, with an optional authenticator code.
- Invite users, approve them and choose which devices they may use. See [accounts and invitations](docs/settings.md#accounts-roles-and-invitations).
- Connect to control or only view, switch displays and adjust stream quality. See [streaming settings](docs/settings.md#streaming).
- Browse, upload and download files, and open a PowerShell terminal when permitted. See [host controls](docs/security.md#host-controls).
- Restart, sleep, shut down or wake a device when its settings allow it.
- See who is connected, end connections and review history.

## Layout

```text
Browser (Preact + Kumo)  --HTTPS-->  Reverse proxy  --HTTP-->  Dashboard server (Node)
                                                                   ^
                                                                   | WSS /api/enroll, /api/host
                                                                   |
                                                              Remote Connect
```

| Path | What |
| --- | --- |
| `dashboard/src` | The page: a Preact app using `@cloudflare/kumo` |
| `dashboard/server` | Sign-in, devices, permissions, invitations, relay, history and update API on one origin |
| `cli/` | The `remote-server` command |
| `app/` | The Remote Server app: commands in `src/`, the native window in `view/`, the installer |
| `packages/` | `ui` (theme and list motion), `shared` (release and wire-format logic), `engine-client` (engine protocol helpers) |
| `crates/`, `kumo/` | The native window's components and the verified updater. The same in both repositories |
| `protocol/` | What this server and Remote Connect must agree on. The same in both repositories |
| `engine/` | Git submodule of [useremote/engine](https://github.com/useremote/engine) |

More in [docs/architecture.md](docs/architecture.md).

## Build from source

With **Node 26**:

```sh
git clone --recurse-submodules https://github.com/useremote/server.git
cd server
npm ci
npm run build
npm run server -- setup
npm run server -- start
```

The installer needs Windows with Visual Studio Build Tools (C++ workload) and rustup:

```sh
node app/scripts/bundle.mjs --installer
```

Commands, tests and CI are in [docs/development.md](docs/development.md).

## Configuration

Remote Server keeps its settings in `server.json` in the data folder (written by `remote-server setup` and `config set`); environment variables such as `REMOTE_ORIGIN`, `REMOTE_TRUST_PROXY` and `REMOTE_RELEASE_PUBLIC_KEY` still win over it. Every variable is in [docs/configuration.md](docs/configuration.md). Stream settings and invitations are in [docs/settings.md](docs/settings.md).

## Security

The dashboard binds to loopback by default (and your LAN address, over HTTPS, only in `lan` mode), requires a server-side session on every API route outside sign-in, enforces same-origin requests and sets a strict content security policy. Remote Connect applies its own limits to every request. Details, trust boundaries and known limitations are in [docs/security.md](docs/security.md). It describes what the code does today and is not an audit.

## Documentation

- [Architecture](docs/architecture.md)
- [Development](docs/development.md)
- [Remote Server](docs/server.md)
- [Configuration](docs/configuration.md)
- [Settings and invitations](docs/settings.md)
- [Security](docs/security.md)
- [Streaming engine](docs/engine.md)
- [Post-quantum migration](docs/post-quantum.md)
- [Dashboard code](dashboard/README.md)

## Streaming engine

Streams come from `remote-engine.exe`, which Remote Connect runs. It is a fork of **[Moonlight Web](https://github.com/linckosz/moonlight-web)** by **Bruno Martin**. The dashboard uses the fork's JavaScript helpers from the `engine/` submodule, and the installer includes them with their notices. See [docs/engine.md](docs/engine.md).

## License

Original Remote code is **MIT** licensed, see [LICENSE](LICENSE). Moonlight Web and the engine are **GPL-3.0** and stay under their own license, and `engine/COPYRIGHT` asks forks and redistributions to keep the notice and credit the author.
