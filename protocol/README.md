# Protocol

What Remote Connect and Remote Server must agree on. This folder is byte for byte the same in [useremote/connect](https://github.com/useremote/connect) and [useremote/server](https://github.com/useremote/server), and each app's tests check its own source against it. Neither app reads it at run time.

| File | Contents |
| --- | --- |
| `protocol.json` | Protocol numbers, message names, close codes, limits, pairing code vectors and release naming |
| `release-notes.json` | Release notes with the signed record they hold, or the reason they are refused |
| `uac-channel.json` | Test vectors for the sealed records between the permission prompt helper and the server |
| `certificates/` | Self-signed test certificates for pinned pairing |

In `protocol.json`, `bridge.toHost` and `bridge.fromHost` are the `op` names on `/api/host`. `toHostElsewhere` and `fromHostElsewhere` are the ones on the short connections for pairing and the emergency lock. `fromHostText` are messages sent as plain text. Sizes are in bytes and times in milliseconds.

A release's signed record is one line in its notes: `releases.recordPrefix`, the record in standard base64, `releases.recordSuffix`. It is an HTML comment, so GitHub doesn't show it. `releases.recordMark` may appear in the notes only once, in that line, in any case. `releases.recordMaxBytes` limits the decoded record.

## Changing it

1. Change this folder and the app's code in one repository.
2. Copy the folder to the other repository and change its code to match.
3. Raise `bridge.protocol` when an older app could no longer talk to a newer one. The number is in every signed release manifest, so Remote Connect only offers releases its server can work with.

`kumo/`, `crates/remote-ui/` and `crates/update/` are kept the same too. `.github/scripts/shared-folders.sh` compares all four with the other repository. A difference is a warning in CI and stops a release.
