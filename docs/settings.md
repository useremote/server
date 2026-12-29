# Using the dashboard

The settings in the dashboard, devices, streaming, people and invitations. How the server itself is reached and run is in [configuration](configuration.md).

## Dashboard settings

**Settings** has three tabs. Click **Save changes** to apply the changes on a tab. Leaving a page with unsaved changes asks first.

- **Preferences** holds the theme (System, Light or Dark) and your streaming defaults for every device. Times follow the browser's locale.
- **Account** holds your profile, sign-in methods, signed-in browsers and account deletion.
- **Server** is for the Owner and Admins: the installed version, **Check for updates** and, under **Advanced**, the idle timeout and stream limits. The Owner also sets **Admins can add devices**, runs diagnostics and transfers ownership.
- A device's **Settings** tab is for people who manage it: name and icon, automatic removal, session approval, muting, removal and, under **Advanced**, video, sound and privacy settings.
- What a computer allows is set in Remote Connect on that computer. See [its configuration page](https://github.com/useremote/connect/blob/main/docs/configuration.md).

Account preferences and server settings are stored in `auth.json`. Device settings are stored with their device record. Changes made from the stream toolbar are stored per device in the browser under `remote.sessionSettings.v2`.

## Devices

Install Remote Connect on the computer you want to reach, then choose **Add device** on **Devices**. For the computer you're on, choose **This computer** and **Pair this computer**. Otherwise choose **Another computer** and paste the pairing code under **Pair** in Remote Connect there. Both offer the Remote Connect download. Remote Connect asks you to confirm the dashboard address. Choose **Get a new code** if the code expires. The Owner can always add devices; Admins can while **Admins can add devices** is on.

New devices stay paired until removed. To set a time limit later, use **Remove automatically** in the device settings.

Whoever pairs a device owns it. A role alone never gives access: you reach a device because you paired it or someone who manages it shared it. A device is managed by its owner and by Admins who have access to it. The device page lists **People with access**, where they can be shared with, changed and removed. Only the owner can transfer a device, to the server Owner or an Admin. The server Owner also sees other people's devices and may remove them or end their sessions, but not connect.

The **Devices** list shows who is connected and offers **End** where you are allowed to. A device that is **Offline** shows when it was last seen, with **Wake** when waking can work.

## Notifications

The bell at the top lists requests that need an answer, devices that went offline or came back, and security messages. Each says when it happened. Remove one with its **x**, or all of them with **Clear all**. Someone waiting for your approval stays listed until the request is answered or ends.

A device's owner hears that it is offline after it has been away for two minutes, so a restart or a short network problem says nothing. **Online and offline alerts**, in the device's **Settings** under **General**, also shows a message on the page when it happens. Items are kept for 30 days, at most 50 for each person.

## Streaming

### Access modes

| Mode | Stored value | What it allows |
| --- | --- | --- |
| Administrative | `full` | Keyboard, mouse and elevated input, subject to host limits. Available to the Owner and Admins. |
| Control | `user` | Keyboard and mouse. |
| View only | `view` | Watch the stream. Display changes depend on host policy. |

**Connect** asks for Control when you have it, else View only. The menu beside it offers View only, and Administrative where the computer allows it. The server and host limit the mode to what the account and computer allow. See [roles and permissions](#roles) for separate account grants.

### Picture and connection

Streaming is automatic. **Optimize for**, in Settings or the stream toolbar, picks what Automatic protects when the connection or the browser can't keep up:

| Preset | Automatic resolution | When something has to give |
| --- | --- | --- |
| Performance | This screen, at most 1080 lines | Bitrate, then size. Frame rate never goes under 60 fps. Reacts after 100 ms of added delay. Automatic codec tries H.264 first. |
| Balanced (default) | This screen | Bitrate, then size, then frame rate, down to 720p and 30 fps. Reacts after 150 ms. |
| Quality | This screen | Bitrate, then frame rate, then size, never under 1080p. Reacts after 250 ms. |

Automatic bitrate follows the picture size: Performance streams a third less, Quality a third more. The server's stream limits cap every value.

- **Resolution**, **Frame rate**, **Bitrate** and **Latency** can each be set by hand. Each shows what the stream uses. One set by hand has a button that returns it to Automatic. **Reset to automatic** returns all four and keeps the preset. A manual bitrate is a ceiling that adaptation can still lower. **Latency: Lowest** reacts to 60 ms of added delay with any preset.
- Settings in the stream toolbar apply by themselves. **Watch only** switches the running session to View only and back.
- Adaptation lowers and raises bitrate, frame rate and size as conditions change. Recent Windows hosts tune the running stream, so steps come within seconds. Older hosts briefly reconnect for each step. A step back up waits for a quiet spell that grows after each failed attempt. The path's own round trip is the lowest of the last two minutes, so moving to a slower network stops reading as congestion.
- Codec, HDR, Full colour detail (4:4:4) and encoder settings are in the device's settings under **Advanced**.
- **Codec: Automatic** picks HEVC, AV1 or H.264 by what the host encodes and the browser decodes in hardware. A codec that fails to decode in a browser is skipped there for 30 days. A codec set by hand is always used, and a browser that can't decode it shows how to switch back to Automatic.
- **HDR** and **Full colour detail (4:4:4)** offer **Auto** and **Off**. Auto selects a supported format using the host, browser and display capabilities, and retries without it if the browser rejects the format. HDR requires an HDR display and compatible 10-bit encode and decode. 4:4:4 applies to SDR.
- The statistics panel shows bitrate, the round trip from browser to host, picture and frame rate. Turn on **Advanced** for the dashboard and host round trips, added delay, decode timing and what adaptation holds. Host engine measurements are available to the Owner with **Share system details** enabled on the host.
- The viewer retries eligible drops 8 times over about a minute. If those run out because the computer went offline, the stream starts again by itself when the computer is back. If the host stops sharing, start it again and choose **Reconnect** in the viewer.
- When an authorized Owner or Admin connects to a busy device, **End their session and connect?** names the person they would replace. If that session changes before confirmation, connect again to confirm the new session.
- While Windows shows a permission prompt or the lock screen, remote input pauses. The session says so and offers **Ask for help**, which notifies the other people who manage the device. With **Answer Windows permission prompts remotely** on in Remote Connect, the owner can approve or decline a prompt from their notifications, and an Administrative session can use it. With **Use the lock screen remotely** on there too, an Administrative session can also unlock the computer ([permission prompts and the lock screen](https://github.com/useremote/connect/blob/main/docs/uac.md)).
- On a phone or tablet, a keyboard button types into the computer (US layout). A tap clicks, holding right-clicks and two fingers scroll. View only offers none of these.

### Hidden tabs

A tab in the background drops to 5 fps, half size and a quarter of the bitrate after 15 seconds, pauses and holds the device for that viewer after 60 seconds, and releases it after 5 minutes. Returning resumes the stream while the hold remains. The Owner can take over any held session, and an Admin a User's. The release timer skips the Owner's hold.

### Settings on the computer

Two switches in Remote Connect apply to every stream to that computer. Both are on by default, and a change applies to running sessions. They can only turn a behavior off, never on when the server or the device has it off.

- **Disconnect inactive people**: when off, the idle timeout doesn't end sessions there, and hidden tabs are never paused or released. A session that is already paused keeps its hold.
- **Lower quality in hidden tabs**: when off, a hidden tab keeps full quality. It is still paused and released unless **Disconnect inactive people** is off too.

Access end times, approval time limits, and the idle limits of the terminal and the file manager always apply.

### Displays

Use the stream toolbar's monitor menu to switch displays. It groups physical monitors and virtual displays. The Owner can add a virtual display or click its trash icon twice to remove it when the Windows driver and host permissions allow.

A named stream resolution can exceed the physical display size. Virtual display width and height each accept 480 to 4096 pixels. Choose **Landscape** or **Portrait** for a virtual display. On Windows, remote relative mouse motion stays within the streamed display. Switching displays leaves the pointer in place. See [virtual display](https://github.com/useremote/connect/blob/main/docs/virtual-display.md).

## Accounts, roles and invitations

A username is 3 to 32 lowercase letters, digits, dots, hyphens or underscores. Each account has a permanent ID. Grants, sessions and history follow the ID through a rename.

### Usernames

- A person changes their own username on the Account page (Change username). The Owner changes anyone's, and an Admin a User's, from the more menu on Users. It needs a recent confirmation, like other changes to how people sign in. Everyone is signed in as before, and sign-in uses the new name from then on.
- The old username stays on the account in `oldUsernames` and is reserved for 30 days (`RESERVED_DAYS` in `server/accounts.ts`). In that time nobody else can take it, so nobody can pass as the person right after a rename. The account itself can take its own name back. Sign-in only ever matches current usernames. The name becomes available to others after 30 days. The account keeps its prior names until they are reused by that account or the account is deleted.
- History records "Username changed from X to Y", and "by Name" when someone else did it.
- The server's administrator can rename an account from the command line, with the dashboard stopped: `node scripts/rename-account.ts <current-username> <new-username>` from `dashboard` in a checkout (add `--dry-run` to check first, and set `REMOTE_AUTH_FILE` for a data file other than the default). It writes History too.

### Deleting an account

The Owner can delete any other account, an Admin can delete a User, and anyone can delete their own account, except the Owner, who has to transfer ownership first. Deleting needs the account's username typed, and the person deleting confirms again with the strongest method their own account has: a passkey or security key, else a password with an authenticator code, else a password. If their account has none of these, they can delete their own account with the typed username alone, and someone else's only within a recent sign-in. What the deleted account has set up never matters. It ends the account's sessions and streams at once, removes its grants, temporary permissions and sign-in methods, and records "Account deleted" in History.

### Roles

| Role | How many | What they can do |
| --- | --- | --- |
| Owner | Exactly one | Runs the server: promotes and demotes Admins, sees every device, removes devices, ends sessions and transfers ownership. Never has an end time. |
| Admin | Any number | Invites and approves Users and changes their accounts. Manages the devices they have access to. Cannot change the Owner or another Admin. |
| User | Any number | Uses the devices they paired or were given, with Control or View only and the extra permissions they were given. |

No role gives access to a device by itself. In **Users > Permissions**, pick each device, then **Control** or **View only**. **Remove access** keeps the account. A demoted account keeps the devices it owns. Deleting an account, or letting it expire, unpairs the devices it owns, and the delete dialog names them.

Clipboard, files, elevated keys and terminal are separate permissions. Files, elevated keys and the terminal need Control. The relay requires Administrative for elevated input.

On a device with **Approve each connection** on, a session waits until someone who manages it approves it. The host can restrict access further.

### Access that ends

Any account except the Owner can be given an end time, in the invitation (`hours`, counted from approval) or later in Permissions or on the device page (Access ends: no end, a preset, or Custom, which shows an amount and a unit to the right of the choice). On Users, temporary access shows a small pill beside the role with a live countdown (`8:03:01`, or `2:05:03:01` with days) and the exact end date and time on hover. The person sees a countdown in the header and on their Account page. When the time passes the server deletes the person's grants, ends their sessions and streams, removes the account and records "Access expired and was deleted".

### Ownership transfer

The Owner picks an approved account with a password, passkey or security key under **Settings > Server > Ownership > Transfer ownership**. Type the new Owner's username and confirm your identity if prompted. The new Owner and former Owner keep their sign-in methods. The former Owner becomes an Admin and keeps their own devices. The new Owner signs in again. An account with an end time cannot become Owner.

### Diagnostics

The Owner runs Remote Server's checks from **Settings > Server > Diagnostics > Run tests** (`/settings/diagnostics`, hidden from everyone else). The tests start when the page opens and are listed under **Needs attention**, **Passed** and **Not tested**. **Renew** makes a new HTTPS certificate, the one fix the dashboard may run, and asks the owner to confirm it's them when the last confirmation is old. Other problems say what to do, usually in the Remote Server app on the server computer. **View log** shows what each test did, with names, addresses and secrets replaced. **Copy report** copies the checks, server settings and recent problems as plain text, without names, addresses or secrets, to give to whoever is helping. The checks and fixes are listed in [troubleshooting](troubleshooting.md#checks-and-fixes).

### Sign-in

New people join only through an invitation: there is no "Create an account" button. The one exception is the first-run Owner, when no account exists. A person signs in with their username and one of three methods: a passkey, a security key (WebAuthn, cross-platform) or a password. Where the browser cannot use passkeys, such as an address that is only an IP number, the pages lead with the password. When an authenticator app is configured, enter its six-digit code after the first method. Passkeys and security keys are separate credentials and the sign-in page offers each by name.

### Invitations

The Owner and Admins invite people from **Users** with **Invite someone** (`/users`). Only the Owner can invite an Admin.

The dialog asks for the devices and the access, which starts at Control. Only devices you manage are offered, and choosing none makes an account with no access yet. **Advanced** holds the role (Owner only), what else to allow and when access ends, counted from the approval.

- Copy the invitation link and send it privately. It works once and expires after 10 minutes (`INVITE_MS` in `server/invites.ts`). Pairing codes for devices last 10 minutes.
- The link carries its token in the URL fragment. The recipient chooses a name and a username, then a way to sign in: passkey, security key or password. They enter the PIN when there is one. An existing account can sign in and take the invitation instead.
- Someone who has signed up but is not approved sees only a "Waiting for approval" screen with Sign out. The server refuses every call from them except session info and sign-out. An Admin or the Owner chooses **Approve** or **Decline** on Users or in notifications. After approval the person has the access and permissions the invitation chose.
- Only the Owner changes roles. The server never lets anyone change the Owner, raise their own role or change another Admin.
- Remote makes a six-character PIN for each invitation and refuses one sent by the dashboard. Permissions are off unless ticked. An Admin invitation sends no per-permission options.
