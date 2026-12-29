<p align="center"><img src="docs/assets/useremote-wordmark.svg" alt="useremote" width="320"></p>

<p align="center">
  <a href="https://github.com/useremote/server/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/useremote/server?label=release&style=flat-square"></a>
  <a href="https://github.com/useremote/server/actions/workflows/ci.yml"><img alt="Build" src="https://img.shields.io/github/actions/workflow/status/useremote/server/ci.yml?branch=main&label=build&style=flat-square"></a>
  <a href="https://github.com/useremote/server/actions/workflows/security.yml"><img alt="Security" src="https://img.shields.io/github/actions/workflow/status/useremote/server/security.yml?branch=main&label=security&style=flat-square"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-97CA00?style=flat-square"></a>
</p>

<p align="center"><b>Remote Server</b> runs your own dashboard, where you control your Windows PCs from any browser.</p>

<p align="center">
  <a href="https://github.com/useremote/server/releases/latest/download/Remote-Server-Setup-x64.exe"><img alt="Download Remote Server" src="https://img.shields.io/badge/Download-Remote%20Server-6E40C9?style=for-the-badge"></a>
  &nbsp;
  <a href="https://discord.gg/sgU958CkMJ"><img alt="Join the Discord server" src="https://img.shields.io/badge/Join-Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white"></a>
</p>

---

## What it does

- Shows all your PCs in one dashboard, and connects you to them from a browser.
- Signs you in with a passkey, a security key or a password, with an optional authenticator code.
- Lets you invite people and choose which PCs they may use, and how.
- Transfers files, opens a terminal, and restarts or wakes PCs that allow it.
- Shows who is connected, and keeps a history.
- Backs itself up on a schedule you can change.

## Get started

1. [Download Remote Server](https://github.com/useremote/server/releases/latest/download/Remote-Server-Setup-x64.exe) on a Windows computer that stays on, and install it. Windows may warn you, because the installer isn't code-signed yet.
2. Open it and choose **Start Remote Server**, then **Open dashboard**, and create your account.
3. To open the dashboard from other devices, follow [this page](docs/getting-started.md#open-it-from-other-devices).
4. In the dashboard, choose **Add device** and copy the pairing code.
5. Install [Remote Connect](https://github.com/useremote/connect) on the PC you want to control, and paste the code there.

## Commands

```sh
remote-server status           # is the server running, and where
remote-server start            # start the server
remote-server stop             # stop the server
remote-server diagnose --fix   # find problems and fix what it can
remote-server backup create    # make a backup now
```

All commands are in [docs/commands.md](docs/commands.md).

## The three parts

| Part | What it does |
| --- | --- |
| [Remote Connect](https://github.com/useremote/connect) | Goes on each Windows PC you want to control |
| [Remote Server](https://github.com/useremote/server) | Runs your dashboard on one computer that stays on |
| [Remote Engine](https://github.com/useremote/engine) | Captures and streams the screen, included in Remote Connect |

## Documentation

- [Getting started](docs/getting-started.md): install, create your account and add a PC
- [Commands](docs/commands.md): control it from a terminal
- [Configuration](docs/configuration.md): settings and files
- [Troubleshooting](docs/troubleshooting.md): fix common problems
- [Architecture](docs/architecture.md): how it works
- [Security](docs/security.md): what it protects and what it doesn't
- [Development](docs/development.md): build, test and release

## Credits

Remote's interface follows [Kumo](https://kumo-ui.com), the open source design system by [Cloudflare](https://www.cloudflare.com). The dashboard uses its components, and the Windows app uses our Rust version of them, in `kumo/`. Cloudflare's own dashboard also shaped how Remote is laid out and how it behaves. Thank you to everyone who works on it.

Cloudflare doesn't make or endorse Remote.

## License

Remote Server is [MIT](LICENSE) licensed. It includes parts of Remote Engine, a fork of [Moonlight Web](https://github.com/linckosz/moonlight-web) by Bruno Martin, under GPL-3.0. See [licensing](docs/engine.md#licensing).
