# Changelog

## 0.3.189 — 2027-01-02

### Changed

- The npm launcher (`npx autodev-app`) downloads the desktop app from the same public location the app's update feeds use. `AUTODEV_APP_DOWNLOAD_BASE` still overrides it.
- `npm test` also runs the npm launcher's own tests.
- Internal operations notes were removed from the public docs, and the release distribute script reads its machine-specific directories and SSH port from the environment or the private credentials file and checks them before building.

Still bundles AutoDev CLI 1.10.33.

## 0.3.188 — 2027-01-01

### Changed

- Bundles AutoDev CLI 1.10.33: `autodev harness watch --task` prints a finished task's final state instead of exiting silently, and a reconnecting agent no longer rewrites or reloads skills the office sends again unchanged. The agent reports its skill version on connect, so an office that supports it answers with a short "unchanged" note instead of resending every skill.

## 0.3.187 — 2027-01-01

### Changed

- Bundles AutoDev CLI 1.10.32: the Claude model catalog lists the current family first (Fable 5.2, Opus 5.5, Sonnet 5.5 and Haiku 5.5, all with a 1M context window), and the default Claude model is Opus 5.5 (`claude-opus-5-5`).

- Classic skin, design pass:
  - Office → Team → Chat keeps the conversation readable on a small window: the Events rail narrows first, then the character list gets narrower, then it shows avatars only. Before, at the default window size the conversation was under 300px wide.
  - Event rows, character cards and the chat list say what a tool call did (the command, the file, the search) instead of a machine label such as `tool_start · Bash`.
  - A failed office request is a plain sentence that says what to do (try again, reconnect, ask the owner) instead of an internal error with the endpoint and the status code.
  - The Office stage says why it is empty: offices still loading, a list that could not be loaded (with **Try again** and **Reconnect**), or no offices yet (with **New office**).
  - The agent header keeps its actions on one line in a narrow pane: Open folder, Run remotely and Open in Pixel Office keep their icon and tooltip and drop their label.
  - The Start screen's switches are grey when off and light on the accent when on, like the Settings switches.

- Claude model pickers list the current family: Fable 5.2 (`claude-fable-5-2`), Opus 5.5 (`claude-opus-5-5`), Sonnet 5.5 (`claude-sonnet-5-5`) and Haiku 5.5 (`claude-haiku-5-5`), each with a 1M context window. Opus 5.5 is the default. Opus 5, Opus 4.8, Sonnet 5 and Haiku 4.5 (200K) stay on the list after them. A saved older Claude model id is still recognised and is not rewritten.

- Modern skin, design pass:
  - An office conversation (the Chat view, the feed under the cards and the table, and the Room) is laid out in the same 760px column as an agent's chat, with the same composer and round send button. It used to run the full width of the window with a monospace time gutter.
  - A character that waits on you says so everywhere. The sidebar row, its dot, the Needs you block and the chat header now give the same "Needs you" the cards and the table already showed; before, they said "Idle". The chat header's dot has the sidebar dot's shape and colour for every state, so an idle character is no longer shown with the green dot of a working one.
  - Empty panes say what to do next: "Pick an office"; "No offices yet" offers **New office** and **Make app**; an empty office offers **Add character**.
  - The sidebar list keeps the skin's thin scrollbar on Windows and Linux (no arrow buttons), and the corner where two scrollbars meet is no longer a white square on a dark page.

### Fixed

- Escape closes an agent's "More actions" menu.

## 0.3.186 — 2026-12-31

### Changed

- Bundles AutoDev CLI 1.10.31: two instant messages with the same text are both delivered, office workflows are documented for CLI agents, hook commands find Node.js in common install locations when it is not on `PATH`, and processes the CLI starts no longer inherit `ELECTRON_RUN_AS_NODE`.

### Fixed

- Startup hook repair no longer decides from the CLI's help text whether `autodev hooks doctor --fix` exists. It uses the CLI version (`autodev --version`, or the version staged beside the CLI at build time): 1.10.30 and newer repair, older ones only report and leave the files unchanged. `hooks doctor --fix` runs only for known workspaces that contain a bad AutoDev hook entry, and the CLI is not asked anything when no workspace has one. User hook entries are never edited.
- When no Node.js is installed, the app no longer waits two seconds and deletes the hook entries it guessed a CLI start had just written. It waits until the CLI has finished its own hook install (the install line, or the process exit) and then repairs with the doctor or reports.

## 0.3.185 — 2026-12-31

### Security

- The auto-updater's YAML parser, js-yaml, is now 4.3.3. It fixes GHSA-2xrw-5p2q-h55j, where a crafted update feed using alias fan-out inside sequence keys could use unbounded CPU and memory. electron-updater 6.8.12 still allowed older 4.x releases, so the app sets the floor itself.
- Build tooling: glob is now 15.0.20 (GHSA-ph72-6qx5-m2gq). It is not part of the installed app.

## 0.3.184 — 2026-12-30

### Changed

- Bundles AutoDev CLI 1.10.30: office-assigned skills load before the first turn, a provider outage behind a stalled turn waits instead of failing the task, grok session history is cleaned up, and `autodev hooks doctor` repairs hook commands that point at an app binary.

### Fixed

- Claude and Copilot hook commands now name a real Node.js binary. They no longer name the AutoDev executable (or another app binary such as VS Code's `code`). Office MCP server entries name that Node too when one exists. A command that named the app opened a window on every tool event and the hook never ran. If Node.js is not installed, those hooks are skipped and the app explains why.
- Shells the app starts for agents no longer inherit `ELECTRON_RUN_AS_NODE`, so a `code` or other Electron command in that shell still opens the program. The CLI process sets the variable itself only when it is running on the app's own Node, and it does not trust a value inherited from the parent.
- On startup, AutoDev runs `autodev hooks doctor --fix` for workspaces it already knows about when the bundled CLI advertises that command. Until the bundled CLI has it, the app reports hook commands that point at an app binary and leaves the files unchanged.
