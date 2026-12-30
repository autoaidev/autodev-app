# Changelog

## 0.3.184 — 2026-12-30

### Changed

- Bundles AutoDev CLI 1.10.30: office-assigned skills load before the first turn, a provider outage behind a stalled turn waits instead of failing the task, grok session history is cleaned up, and `autodev hooks doctor` repairs hook commands that point at an app binary.

### Fixed

- Claude and Copilot hook commands now name a real Node.js binary. They no longer name the AutoDev executable (or another app binary such as VS Code's `code`). Office MCP server entries name that Node too when one exists. A command that named the app opened a window on every tool event and the hook never ran. If Node.js is not installed, those hooks are skipped and the app explains why.
- Shells the app starts for agents no longer inherit `ELECTRON_RUN_AS_NODE`, so a `code` or other Electron command in that shell still opens the program. The CLI process sets the variable itself only when it is running on the app's own Node, and it does not trust a value inherited from the parent.
- On startup, AutoDev runs `autodev hooks doctor --fix` for workspaces it already knows about when the bundled CLI advertises that command. Until the bundled CLI has it, the app reports hook commands that point at an app binary and leaves the files unchanged.
