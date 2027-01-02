# AutoDev App

A cross-platform **desktop app** (Electron + React + TypeScript) for running
autonomous AI coding agents from a GUI instead of a terminal.

AutoDev agents appear as characters in a live **office**
([Pixel Office](https://app.pixeloffice.org), the product hub). This app is
one of the ways to drive them: it bundles the [`autodev`
CLI](https://www.npmjs.com/package/autodev-cli) (the single source of truth for all
loop/provider logic — nothing is reimplemented here), spawns one agent loop per
workspace, and surfaces each agent's live state, sessions, and terminal in a window.

## Download & live

- **Desktop AppImage:** <https://autoaidev.com/releases/AutoAIDev-desktop-latest.AppImage>
- **npm launcher:** <https://www.npmjs.com/package/autodev-app> — `npx autodev-app`
- **Siblings:** [VS Code extension](https://marketplace.visualstudio.com/items?itemName=AutoAIDev.autoaidev) · [autodev-cli](https://www.npmjs.com/package/autodev-cli) · [Pixel Office](https://app.pixeloffice.org)
- **Product sites:** [autoaidev.com](https://autoaidev.com) · [pixeloffice.org](https://pixeloffice.org)
- **Source:** [autodev-app on GitHub](https://github.com/autoaidev/autodev-app) — see [Related projects](#where-this-sits-in-autodev) for the sibling repos.

> **This repo contains two packages.**
>
> | Path | npm name | What it is |
> |------|----------|------------|
> | **repo root** | `autodev-app` *(private, `"private": true`)* | Builds the **Electron desktop app**. Not published — it has no `out/` on install and lists `electron` only as a devDependency, so shipping it would install-and-do-nothing. |
> | **[`npm/`](npm/)** | **`autodev-app`** *(published)* | The **launcher**. `npx autodev-app` downloads the sha256-pinned release artifact and runs it. See [`npm/README.md`](npm/README.md). |
>
> They deliberately share the name `autodev-app`: what npm serves is the launcher;
> what the launcher fetches is the build produced from this repo root.

---

## Install (end users)

The fastest path — no account, no sudo, no `.deb`:

```bash
npx autodev-app
```

First run downloads the app (~126 MB) into `~/.cache/autodev-app/<version>/` and
unpacks it (no libfuse2 required); later runs start instantly. To keep it on PATH:

```bash
npm install -g autodev-app
autodev-app
```

Prefer a real system install (desktop menu entry, icon, and a properly `setuid`
Chromium sandbox that an unpacked AppImage can't provide):

```bash
wget https://autoaidev.com/releases/AutoAIDev-desktop-latest.deb
sudo apt install ./AutoAIDev-desktop-latest.deb
```

Currently built for **Linux x64** only. See [`npm/README.md`](npm/README.md) for the
full launcher story (integrity checks, self-hosting, why it's a launcher).

---

## What the app does

The window has four top-nav surfaces: **Agents** (🖥, default), **Spawn agents**
(🐣), **Pixel Office** (☁), and **Sessions** (🗂).

- **Multi-agent dashboard** — sidebar of agent workspaces **grouped by folder** with
  live status, select-all + bulk actions (start / stop / connect / remove), a detail
  panel, and per-agent start/stop; one `autodev start` child process per running agent.
- **Agent detail tabs** — **Overview**, **Chat** (the agent's live office conversation —
  read and message/steer it), **Output** (streams the loop's stdout + hooks-events
  activity), **Resume** (past provider sessions for this workspace), **Todo**, and
  **Config**.
- **Sessions browser** — discover and reopen existing sessions across every provider:
  `claude`, `opencode`, `grok`, and `copilot`.
- **Terminal** — an embedded `xterm` + `node-pty` shell scoped to an agent's folder.
- **Office integration** — log in to a [Pixel Office](https://app.pixeloffice.org),
  list your agents/offices, connect an agent to a character (bind its workspace), and
  operate/steer it.
- **Spawn agents** — the describe-→-team funnel: create an office, generate a team from
  a prompt, optionally into a shared `.mcp.json` folder, then **Spawn & Run**.
- **Model picker** — Claude lists the current family: Fable 5.2, Opus 5.5 (the
  default), Sonnet 5.5 and Haiku 5.5, each with a 1M context window, then the models
  still served: Opus 5, Opus 4.8 and Sonnet 5 (1M) and Haiku 4.5 (200K). A model already
  saved on an agent stays selected when it is an older id. Other providers take
  their lists from the bundled CLI.
- **Per-agent MCP config** — read/write the agent's MCP file from the Config tab.
- **MCP setup check** — runs the bundled CLI's `autodev mcp doctor` for a folder (see
  *Good to know*) and shows what would stop its MCP servers from starting, with a
  one-click **Repair**.
- **Create / add / export / import** agents (portable backup ZIPs), **open folder**,
  **Export trace (TraceX)**, and a banner when the bundled CLI can't be found.

Everything that mutates agent state shells out to the `autodev` CLI
(`init` / `config` / `status` / `sessions` / `connect` / `export` / `import` …).

---

## Architecture

Standard Electron three-layer split (electron-vite + React). Why live terminals stay mounted, and where the layout notes live, is in [docs/DESIGN.md](docs/DESIGN.md).

- **[`src/main`](src/main)** — the privileged process.
  - [`agentManager.ts`](src/main/agentManager.ts): persisted registry of agent
    workspaces; spawns/tracks loops; reads each agent's `.autodev/*` state; file-watches
    for live updates; passes CLI commands through.
  - [`cli.ts`](src/main/cli.ts): locates `bin/autodev.js` and chooses the Node to run it
    with (see below).
  - [`pixelOffice.ts`](src/main/pixelOffice.ts) / [`cookieJar.ts`](src/main/cookieJar.ts):
    office login + session and the office API bridge.
  - [`sessionManager.ts`](src/main/sessionManager.ts), [`ptyManager.ts`](src/main/ptyManager.ts):
    session discovery and the embedded terminal.
- **[`src/preload`](src/preload)** — a typed `window.api` exposed via `contextBridge`.
- **[`src/renderer`](src/renderer)** — the React dashboard (`App.tsx`, plus the
  Sessions / PixelOffice / MakeApp views).

### CLI resolution & the Node it runs on

[`resolveCliJs()`](src/main/cli.ts) looks for `bin/autodev.js` in order:

1. `AUTODEV_CLI_JS` env override
2. the bundled copy at `<resourcesPath>/autodev-cli` (shipped via electron-builder
   `extraResources`)
3. a sibling `autodev-cli` repo (dev / monorepo layout), searching a few parents up

The CLI is run with a **system Node ≥ 22.12** when one is found, else with Electron's own
Node (24, which also has the `node:sqlite` that opencode/grok session features need).
Node 22.0–22.11 is not enough: the CLI `require()`s an ESM-only dependency and crashes
with `ERR_REQUIRE_ESM` on anything older than 22.12. If the only system Node is older
and the app's own Node runtime is not on disk, the app says so instead of starting the CLI.
Override the Node binary with `AUTODEV_NODE` (it still has to be 22.12 or newer).

Hook commands that Claude and Copilot run name a real Node.js binary: one the app ships,
when it ships one, otherwise Node resolved on `PATH`. They never name this app's
executable. A hook pointed at the app would open a window on every tool event. Office MCP
entries name the same Node when there is one; otherwise they run the app binary with
`ELECTRON_RUN_AS_NODE=1` in the entry's own `env`, which the MCP client sets on that
process only. When no Node.js is installed, AutoDev skips those hooks and says so. Shells
opened for agents do not inherit `ELECTRON_RUN_AS_NODE`, so `code` and other Electron
commands in that shell still open normally. On startup the app runs
`autodev hooks doctor --fix` for workspaces it knows about that already contain a bad
AutoDev hook entry, when the bundled CLI is new enough (`autodev --version`, or the
version staged at build time) or when `autodev hooks doctor --json` says `--fix` is
available. An older CLI is reported and the files are left unchanged. User hook
entries are never edited. A CLI that still writes hooks when no Node.js is installed
is checked only after that install step finishes, not on a timer.

---

## Configuration (env vars)

| Variable | Used by | Effect |
|----------|---------|--------|
| `AUTODEV_CLI_JS` | app | Absolute path to `autodev-cli/bin/autodev.js`; overrides all other resolution (handy in dev when the CLI isn't a sibling). |
| `AUTODEV_NODE` | app | Path to the Node ≥ 22.12 binary used to run the CLI. |
| `AUTODEV_APP_DOWNLOAD_BASE` | launcher (`npm/`) | Base URL to fetch the release artifact from (self-hosted office). The pinned sha256 still applies. |
| `AUTODEV_DOWNLOAD_DIR` | `publish.mjs` | Where `publish:app` stages artifacts (defaults to `../pixel-office/public/download`). |

---

## Development

```bash
npm install
npm run dev          # electron-vite dev, HMR
```

If the CLI isn't a sibling folder, point the app at it:
`export AUTODEV_CLI_JS=…/autodev-cli/bin/autodev.js`.

### Type-check & test

```bash
npm run typecheck    # tsc strict, both tsconfigs (node + web)
npm run test         # app unit tests, then the npm launcher suite
```

Tests live in [`test/`](test) (cookie jar, fetch-error humanizing, office
sanitization, session confinement, URL extraction). `npm test` also runs the
launcher suite in [`npm/test`](npm/test) via `npm run test:launcher`. That suite
stays offline: it talks only to a local server and the files in this repo, and
it does not install a published package. `cd npm && npm test` still runs it alone.

---

## Build & package

```bash
npm run build        # compile main/preload/renderer → out/
npm run pack         # bundle:cli + build + electron-builder --dir  (unpacked, no installer)
npm run dist         # bundle:cli + build + electron-builder → dist/ (AppImage + deb)
```

`bundle:cli` ([`scripts/bundle-cli.mjs`](scripts/bundle-cli.mjs)) stages a
self-contained `autodev-cli` into `vendor/autodev-cli` so the build can bundle a
runnable CLI. The version is **resolved from the registry** against the range in
`devDependencies` (never caret-stripped), and must be ≥ `autodevCliMinVersion`
(`1.4.31`, mirroring the office's `services.autodev.cli_min_version`).

### Windows installer

`electron-builder.yml` targets `win: nsis`. On native Windows/CI just `npm run dist`.
To cross-build from Linux/macOS:

```bash
npm run dist:win     # → "dist/AutoDev Setup <version>.exe"
```

This runs [`scripts/build-win.sh`](scripts/build-win.sh), which packages inside the
official `electronuserland/builder:wine` Docker image (the host can't run the 32-bit
`rcedit` step without `wine32`). **Requires Docker.**

### macOS

Linux and Windows are what `npm run dist` / `npm run dist:win` produce. A Mac build
needs macOS (disk images use `hdiutil`). [`.github/workflows/macos-release.yml`](.github/workflows/macos-release.yml)
is the release workflow: tag push `v*` or **Run workflow**, on `macos-latest`. It
runs `npm ci`, `npm run bundle:cli` (the pinned `autodev-cli` from
`devDependencies`, same step as the Linux/Windows release), `npm run build`, then
[`scripts/build-mac.sh`](scripts/build-mac.sh) — `electron-builder --mac dmg zip
--x64 --arm64`. Artifacts are the arm64 and x64 `.dmg` and `.zip`, their zip
blockmaps, and `latest-mac.yml`. They are uploaded as workflow artifacts and, on a
`v*` tag, attached to that GitHub release.

`macos-13` was the last Intel-hosted runner image and has been removed, so both
architectures are packaged on the Apple Silicon runner. Local `npm run dist:mac`
builds the same two zips. CI also builds the disk images. The committed
electron-builder config stays zip-only so a Linux cross-build does not call
`hdiutil`.

Code signing and notarization use repository secrets. All of them are optional:

| Secret | Role |
|--------|------|
| `CSC_LINK` | Developer ID `.p12`, base64 or a URL electron-builder accepts |
| `CSC_KEY_PASSWORD` | Password for that certificate |
| `APPLE_ID` | Apple ID for notarization |
| `APPLE_APP_SPECIFIC_PASSWORD` | App-specific password |
| `APPLE_TEAM_ID` | Apple Team ID |

When `CSC_LINK` and `CSC_KEY_PASSWORD` are absent, the build is **unsigned** and
sets `CSC_IDENTITY_AUTO_DISCOVERY=false`. The job summary says so. Do not set that
variable when the certificate is present: electron-builder then ignores `CSC_LINK`
and the app is unsigned anyway.

**macOS auto-update (Squirrel.Mac, via electron-updater) only works for a signed
app.** An unsigned `.dmg` or `.zip` must be installed by hand: open the disk image
and drag AutoDev to Applications, or unzip and move `AutoDev.app`. Gatekeeper
quarantines an unsigned download — right-click the app, choose Open, or run
`xattr -dr com.apple.quarantine` on it. The app owner needs an **Apple Developer
ID Application** certificate (and the notarization secrets above) before installed
copies can update themselves. A signed but not notarized build can still be blocked
by Gatekeeper.

The in-app updater reads `latest-mac.yml` from the generic download feed, not from
the GitHub release. After CI finishes, download the mac artifacts and
stage them:

```bash
node scripts/publish.mjs --mac-artifacts ./macos-artifacts   # or dist/ when no dir is given
```

That copies the dmg, the zips, and `latest-mac.yml` into the download directory. It
does not rebuild Linux or Windows and does not re-pin the AppImage checksum.
It also points `AutoAIDev-desktop-latest.dmg` (Apple Silicon) and
`AutoAIDev-desktop-latest-x64.dmg` at the newest disk images. Older mac files are
pruned; only the newest mac version is kept.

A copy that is not signed with a Developer ID does not try to install updates. When
a newer version is out, it says so once and **Download** opens the new disk image.

### Publishing

```bash
npm run publish:app  # node scripts/publish.mjs
```

[`scripts/publish.mjs`](scripts/publish.mjs) builds, stages the artifacts under the
office's `/download`, **re-pins the launcher's sha256**, and writes `SHA256SUMS` — so
the launcher's pinned checksum and download URLs can never drift from the artifact. It
does **not** git-commit or `npm publish`; it prints the exact next commands so a human
stays in the loop for the irreversible steps. (`--skip-build` reuses the existing
`dist/`.)

---

## Good to know

- **Closing the window doesn't stop your agents.** It hides the app to the system
  tray and keeps running loops alive; the app only truly quits when no agents are
  running or you choose Quit from the tray/in-app. You'll get OS notifications when an
  agent needs auth, crashes, stalls, is rate-limited, or finishes.
- **No system Node needed.** Without a Node ≥ 22.12 on PATH (or `AUTODEV_NODE`) the CLI
  runs on Electron's own Node 24. An older system Node is skipped so the CLI never
  crashes with `ERR_REQUIRE_ESM`. See *CLI resolution* above.
- **The MCP setup check.** Office connections in your own folders run
  `npx -y autodev-cli@latest mcp-operate <folder> --no-worker`. If npx's own copy of
  autodev-cli is a partial install (an interrupted first start), npx silently runs
  whichever `autodev` is on PATH instead — an old global install then fails with
  `unknown option '--no-worker'`. The app asks the bundled CLI (`autodev mcp doctor
  --json`) in a child process when you pick a folder for a character, in the
  character's folder settings, and next to its own session. That check only reads
  files (`--no-version-probe`: the npx cache, PATH, Claude Code's logs) and starts
  nothing from the folder. A problem shows there with the reason and, when the fix is
  deleting that broken npx copy, a **Repair** button (`--repair`, which touches nothing
  else and leaves a copy npx may still be writing alone). Character settings → MCP
  servers → **Check MCP setup** runs the full check, which also runs AutoDev's own CLI
  with `--version`; third-party MCP servers are never started. The answer is kept until
  the app rewrites the folder's office entries or you check again — nothing polls. The
  app owns the timeout and kills the CLI's whole process tree (its probes too) on
  timeout and on quit. Claude Code gives MCP servers 30 s to start; on a busy machine
  raise it once in `~/.claude/settings.json` with `"env": {"MCP_TIMEOUT": "120000"}`
  (Claude Code ignores it in a project's `.claude/settings*.json`). It needs a bundled
  CLI that has `mcp doctor` (newer than 1.10.20); with an older one the check stays
  silent.
- **A fresh clone can't package yet.** `vendor/` and `out/` are gitignored, so run
  `npm run bundle:cli && npm run build` (or just `npm run pack` / `npm run dist`, which
  do both) before packaging.

## Where this sits in AutoDev

This app is one repo in the AutoDev / Pixel Office family. Related projects:

- **This app** — [autodev-app](https://github.com/autoaidev/autodev-app) (repo). Download
  it from [autoaidev.com](https://autoaidev.com) or [pixeloffice.org](https://pixeloffice.org).
- **Pixel Office** — [pixel-office](https://github.com/autoaidev/pixel-office) (repo) — the
  product hub: office UI, WebSocket presence, and MCP endpoints. Agents run *here* as
  characters. Live: [app.pixeloffice.org](https://app.pixeloffice.org) · landing:
  [pixeloffice.org](https://pixeloffice.org).
- **autodev-cli** — [autodev-cli](https://github.com/autoaidev/autodev-cli) (repo,
  [npm](https://www.npmjs.com/package/autodev-cli)) — the agent loop + `autodev` CLI this
  app bundles and drives.
- **agent-vm-deployer** — [agent-vm-deployer](https://github.com/autoaidev/agent-vm-deployer)
  (repo) — spawns agents on SSH / Docker / K8s with managed auth. Live:
  [deployer.pixeloffice.org](https://deployer.pixeloffice.org).

## Author / Maintainer

**Peter Ivanov** <peter@microweber.com>

## License

MIT
