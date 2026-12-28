# Getting started

How to install Remote Server, create your account and add the first computer.

## What you need

- Pick a Windows computer that stays on while you want to connect, usually a desktop at home. It can also be one of the computers you control.
- Nothing else has to be installed first. The installer brings everything the server needs.

## Install

1. Download [Remote-Server-Setup-x64.exe](https://github.com/useremote/server/releases/latest/download/Remote-Server-Setup-x64.exe) and open it. Windows may warn you, because the installer isn't code-signed yet: choose **More info**, then **Run anyway**.
2. Open Remote Server and choose **Start Remote Server**. It runs at `https://localhost:<port>` on a free port, and starts with Windows unless you turn that off.
3. Choose **Open dashboard**, then **Trust and open**, and **Yes** when Windows asks. Create the owner account.
4. Back in Remote Server, choose **Done**.

The dashboard may ask for a setup code, so that nobody else can create the owner account first. **Open dashboard** fills it in for you. The app also shows it, and so does `remote-server status`.

## Open it from other devices

At first only this computer can open the dashboard. In the app, look under **Address**:

- **At home:** turn on **Let devices on my home network connect directly**, then choose **Apply now**. Browsers warn once about the server's own certificate.
- **From anywhere:** point a Cloudflare Tunnel, Tailscale or your own proxy at `http://localhost:<port>`, as the app shows there. The link shows up in the list. Choose **Use**.

More about both is in [configuration](configuration.md#who-can-reach-the-dashboard).

## Add a computer

1. In the dashboard choose **Add device**. It offers the Remote Connect download and a pairing code.
2. For the computer you're on, choose **This computer**, then **Pair on this device**.
3. For another one, choose **Another computer** and copy the code. Install [Remote Connect](https://github.com/useremote/connect) there and paste the code under **Pair**.

A code works once, for 10 minutes. **Get a new code** makes another.

## Invite someone

In **Users** choose **Invite someone**, pick the devices they may use and send them the link. See [invitations](settings.md#invitations).

## Update

In the app, open **Settings** and choose **Check for updates** under **Updates**, then **Install update**. The app also looks when it starts and about once a day, unless you switch off **Automatically check for updates**, and shows a new version on Home. Nothing is installed until you choose it. Your data is backed up first, and the server stops for about a minute. Running a newer installer yourself works too.

## Uninstall

Uninstall Remote Server in Windows Settings, under **Apps**. It asks whether to keep your accounts and backups. It also removes Start with Windows, the `remote-server` command and the firewall rule, for which Windows asks once.

A silent uninstall keeps accounts and backups. Without administrator rights it can't remove the firewall rule, and says so.
