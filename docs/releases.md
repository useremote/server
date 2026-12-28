# Releases

The release channels, how a release is made and signed, and what happens to data between versions.

## Channels

| Channel | Branch | Releases | Takes |
| --- | --- | --- | --- |
| Stable | `main` | `vX.Y.Z` | stable |
| Dev | `dev` | `vX.Y.Z-dev.N`, a GitHub pre-release | dev and stable |

Stable builds are called **Remote Server** in the window, shortcuts and Windows Settings, and Dev builds **Remote Server (Dev)**. Installing one replaces the other and keeps accounts, pairings, settings and history.

The app follows its build's channel and installs verified updates. It looks at start and about once a day while **Automatically check for updates** is on. The dashboard has its own check, which only tells about updates. Its channel is in **Settings > Server**, under **Advanced**, for the owner and Admins. It is saved in `auth.json`, and `REMOTE_UPDATE_CHANNEL` presets it. Beta and Experimental, saved by older versions, count as Dev.

Switching to a more stable channel never downgrades. The current build stays until that channel has a newer version.

## Versions

Versions are `X.Y.Z` with an optional `-dev.N`, with no leading zeros, and both the app and the dashboard refuse any other form. They compare as semantic versions: the numbers first, then a pre-release sorts before the release with the same numbers, and `N` compares as a number (`dev.10` is newer than `dev.9`). Keep `dev` one version ahead of `main`: raise `X.Y.Z` there right after each release, so Dev builds sort above it. Each check reads at most the five newest releases of the followed channels.

The version is in `app/tauri.conf.json`, `app/Cargo.toml`, `cli/package.json` and `dashboard/package.json`. They must agree.

Each build is stamped with what it was made as. `release.yml` takes the channel from the branch, and Dev builds get the run number as `N`. A local build on `dev` is a Dev build numbered by its commits (`packages/shared/local-stamp.mjs`). A build from a checkout of a release tag is that release. Any other build is a development build, which is never offered updates, so whoever runs one doesn't hear of security releases. To stamp a build yourself:

```sh
npm run build -w dashboard -- --channel-stamp stable
REMOTE_CHANNEL_STAMP=dev REMOTE_PRERELEASE=1 npm run build -w dashboard
```

The app takes its stamp from the dashboard build.

## Make a release

1. Raise the version, merge to `main` for Stable or `dev` for Dev, and wait for CI.
2. Run the **Release build** workflow (`.github/workflows/release.yml`) on that branch.
3. Approve the signing job. It runs in a protected environment.
4. Read the draft release, edit its notes if needed, and publish it. Publishing creates the tag. The workflow never publishes anything itself.

| Job | What it does |
| --- | --- |
| `build` | Checks the shared folders and the engine pin, builds the installer on Windows Server 2022, writes the unsigned manifest and attests both. It never sees a private key |
| `sign` | Verifies the attestations against the workflow, branch and commit, rebuilds the manifest, compares it byte for byte and signs it. Skipped without public keys for the channel |
| `draft` | Creates the draft release with the installer and puts the signed record at the end of its notes |

Attestations need a public repository. A run from any other branch builds an unsigned installer and drafts nothing.

A release has one file, `Remote-Server-Setup-x64.exe`. The name never changes, so this link always gets the newest stable version:

```text
https://github.com/useremote/server/releases/latest/download/Remote-Server-Setup-x64.exe
```

## The signed record

The manifest names the product, version, channel, commits, the installer's size and SHA-256, and the protocol (`BRIDGE_PROTOCOL` in `packages/shared/releases.ts`), which decides which versions of Remote Connect and Remote Server work together. The release job signs the manifest's exact bytes after the prefix `remote-release-manifest-v1\n`.

The record holds the manifest's text and two base64 signatures: `ed25519`, and `mldsa65` (pure ML-DSA-65 with an empty context). It is the last line of the release's notes, in an HTML comment that GitHub doesn't show:

```html
<!-- remote-release-record:<base64 of record.json> -->
```

The notes must contain exactly one record, alone on its line and at most 64 KB. Otherwise the release is refused, and the reason is shown. You can edit the rest of the notes after publishing. Don't change that line, and don't write `remote-release-record` anywhere else in them. The format and its test cases are in [protocol/](../protocol/README.md).

The app and the dashboard read it from the release itself, and leave it out of the notes they show. They take a release only when all of this holds:

- It is published under a tag that is exactly its version, and its notes hold one record.
- The signatures verify with the keys of its channel. With both public keys, both signatures are required.
- The product is Remote Server, and the version, the channel and GitHub's pre-release mark agree. A signed Dev release can't pass as Stable.
- GitHub lists the same installer, with the same size and hash.

The app checks the downloaded installer against the signed hash again before it runs it. Nothing unsigned decides the version. Without an Ed25519 public key there are no updates.

## Signing keys

1. On a trusted offline machine with Node 26, run `node .github/release-manifest.mjs --generate-keys`. It prints both raw public keys in base64 and both private keys in PKCS #8 PEM. Keep the output out of logs, shell transcripts and Git. Store encrypted offline backups. For an existing deployment, retain the trusted Ed25519 key and use only the new ML-DSA pair from the output.
2. Run `node .github/release-manifest.mjs --generate-keys prerelease` for independent Dev keys (the output names the `REMOTE_PRERELEASE_*` variables). Never reuse either Stable key for pre-releases.
3. Protect two GitHub environments with required reviewers. Restrict `release` to `main` and `release-prerelease` to `dev`. Enforce these rules in GitHub because each branch can change its workflow. If the environments cannot be protected, keep the keys offline.
4. Configure the public keys as repository variables and the private keys as secrets scoped to the matching environment. Use the full PKCS #8 PEM for each secret. Remove any repository-level copies of private keys.

   | Environment | Public variable | Raw bytes | Environment secret |
   | --- | --- | ---: | --- |
   | `release` | `REMOTE_RELEASE_PUBLIC_KEY` | 32 | `REMOTE_RELEASE_SIGNING_KEY` |
   | `release` | `REMOTE_RELEASE_MLDSA65_PUBLIC_KEY` | 1,952 | `REMOTE_RELEASE_MLDSA65_SIGNING_KEY` |
   | `release-prerelease` | `REMOTE_PRERELEASE_PUBLIC_KEY` | 32 | `REMOTE_RELEASE_SIGNING_KEY` |
   | `release-prerelease` | `REMOTE_PRERELEASE_MLDSA65_PUBLIC_KEY` | 1,952 | `REMOTE_RELEASE_MLDSA65_SIGNING_KEY` |

5. Put the same public keys in `packages/shared/releases.ts`, which the dashboard trusts by default. Its environment can name others. The app embeds the pins at build time. Verify them independently before distributing the first dual-key build.

The build receives only public keys, and only the signing step receives private ones.

### Rotation and recovery

For planned rotation, generate replacements offline. Distribute a transition build containing the next pins, authenticated with the current signing keys, before switching signers. The normal workflow uses the same pins for building and signing, so this requires a separately reviewed transition procedure or independently authenticated redistribution. Update the dashboard pins in coordination with the switch. Keep the transition release available to clients that still use the old pins.

If a key is lost, restore it from a trusted backup and check its public key. If recovery fails or compromise is suspected, suspend publishing, revoke access, audit the runner and releases, and replace affected keys. A compromised signing step could expose both keys. Distribute a clean build and new pins through an independently authenticated channel. Never disable one verification check to recover.

## Data versions and rollback

The dashboard records `schema` in `auth.json` (`dashboard/server/data-dir.ts`). At startup, a build that finds newer data refuses to start and says why, so an older build never rewrites data it doesn't understand. A build that finds older data copies `auth.json` to `auth.json.backup-<schema>-<time>` before migrating it, and keeps the newest five. The backups are owner-only on POSIX systems and are deleted after 30 days (see [security](security.md#dashboard-server)). The activity journal (`auth.json.activity.sqlite`) records its schema in SQLite's `user_version`; a build older than the journal refuses to start in the same way. The reset command (`npm run reset-passkeys`) also refuses newer data.

To roll back, install the previous version. If it refuses to start because the data is newer, either install the newer version again, or stop the server and copy the backup made before the upgrade over `auth.json`, then start the older version. Changes made since that backup are lost.

### Data schema 4

The first start after the update backs up the older `auth.json` and migrates it to schema 4. Every account gets a permanent random id (the Owner's is `owner.userId`; the server's own `owner.id` stays as the key of the activity journal). Grants, sessions and temporary permissions that named a username now name the id, someone who held a grant without an account gets one, and sessions of people who no longer exist are dropped. The activity journal follows: `streams.userId` and the new `activity.userId` column carry the id, so History keeps pointing at the right person after a rename. Test a migration on a copy of the data folder, never on the live one.

### Migration from email accounts

Older data files identified people by email address. The dashboard runs the username migration before the account ID migration when upgrading from email-based data:

- Each account gets a unique username from the part of the email before the `@`, or from the display name when that is empty or taken, with a number added to avoid clashes. Email addresses are then removed everywhere.
- The old Owner stays the only Owner. Accounts with expiring access keep their end times. Existing Users keep clipboard unless it was off, and former temporaries keep files off. File transfers stay as they were.
- Invitations that nobody had claimed are removed, because they were tied to an address. Invite again.
- An account that could only sign in with an emailed code has no password or passkey now. It cannot sign in. The Owner deletes it and invites the person again.
- History written under the old Owner stays with the Owner's account id, even after ownership transfers.
