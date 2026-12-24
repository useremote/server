# Streaming engine

Which parts of Remote Engine this repository uses, how the pinned version is updated, and the license. Streams come from `remote-engine.exe`, which Remote Connect starts for each stream. Remote Server never runs it. How it is built, started and kept current with upstream is in [Remote Connect's engine page](https://github.com/useremote/connect/blob/main/docs/engine.md).

[Remote Engine](https://github.com/useremote/engine) is a public fork of [Moonlight Web](https://github.com/linckosz/moonlight-web) by Bruno Martin (linckosz), a GPL-3.0 streaming server.

## What this repository uses

The submodule `engine/` is pinned to a single commit. `packages/engine-client` imports the engine's bitrate, resolution and preset modules from `engine/backend/headless`, so the server and page speak the protocol the engine defines. `npm run check`, `npm run build` and the installer need the submodule checked out. Nothing here compiles the engine, so its nested submodules aren't needed:

```sh
git submodule update --init
```

Do not edit files inside `engine/` from this repository. Engine changes go to `useremote/engine` first and arrive here as a new pin.

## Updating the engine

`update-engine.yml` runs daily. It compares the pinned commit with `main` of `useremote/engine` and opens or updates a pull request from `automation/engine-update` into `main`. It reuses the pending commit while the base and proposed pin stay the same, and merges nothing. Wait for CI, including the pin check, and merge it.

It uses a GitHub App so that its pull request can run CI without separate approval ([why](https://docs.github.com/en/actions/concepts/security/github_token#when-github_token-triggers-workflow-runs)). The job is skipped until the App is set up in `useremote/server`:

| App installed on | App permissions | Variable | Secret |
| --- | --- | --- | --- |
| `useremote/server` | Contents, Pull requests: read and write | `REPO_APP_ID` | `REPO_APP_KEY` |

By hand:

```sh
git -C engine fetch
git -C engine checkout <sha>
git add engine && git commit -m "chore: update engine"
```

`dev` may pin commits from the engine's `dev`. `main` pins only commits that the engine's `main` contains. The pin check (`.github/scripts/engine-pin.sh`) judges a pull request by the branch it merges into and a push by the branch pushed.

Remote Connect pins the engine on its own. The two pins may differ: what a computer's engine can do reaches the server in its health report.

## Licensing

Original Remote code is MIT licensed. The engine is GPL-3.0. See [LICENSE](../LICENSE). The engine's `COPYRIGHT` file asks anyone who forks or redistributes it to keep the notice and credit the original author.

Open question, not yet settled by legal review: having the dashboard include the engine's JavaScript modules might create a combined work under the GPL. Separate repositories and submodules do not decide this. This document makes no conclusion.

Third-party packages keep their own licenses. The dashboard build copies the Inter font's license file into its assets as `inter-license.txt`. `@cloudflare/kumo` is MIT and Inter (`@fontsource-variable/inter`) is OFL-1.1 licensed.
