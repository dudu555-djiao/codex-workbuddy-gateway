# Windows support

This fork adds Windows support to codex-workbuddy-gateway, which upstream
targets macOS. The port was developed and verified end-to-end on
Windows 11 with WorkBuddyCN 5.12.3 / 5.13.1 (2026-12-11): Codex dispatches
a task through the MCP gateway, the WorkBuddy desktop app claims and
executes it, and the result returns to Codex.

## What changed

- `src/config.ts` — platform-aware defaults: on Windows, auto-detect the
  newest WorkBuddyCN build under `D:\WorkBuddyCN\versions\<semver>\`,
  derive the CLI script path from it, and pick the config directory
  (`~/.workbuddy` vs `~/.workbuddy-ai`) that holds the newer
  `workbuddy.db`. All overridable via the existing `WORKBUDDY_*`
  environment variables.
- `src/native-desktop-trigger.ts` + `src/windows-process.ts` — launch
  WorkBuddy on the interactive desktop via Explorer with
  `--remote-debugging-port`, so the Electron app does not exit when
  started from a non-interactive session; Windows process/port helpers.
- `src/service-cli.ts` + `src/windows-service.ts` — persistent service
  via Task Scheduler (logon trigger, task name
  `CodexWorkBuddyService-<hash>`) instead of launchd; the CDP port is
  published through the `WORKBUDDY_REMOTE_DEBUGGING_PORT` user
  environment variable.
- `src/desktop-queue.ts`, `src/persistent-service.ts`, `src/server.ts`,
  `src/doctor.ts`, `src/platform/cli.ts` — Windows path/process
  adaptations.
- `bin/*.cmd` — Windows launchers mirroring the Unix `bin/` scripts.
- `watcher.mjs` — optional queue watcher: polls for queued tasks every
  10 seconds and wakes the bound WorkBuddy session with a fresh trigger.
  Configure via `WORKBUDDY_SESSION_ID` (or `data/persistent-service.json`),
  `WORKBUDDY_CONFIG_DIR`, `WORKBUDDY_CLI_ELECTRON`, and
  `WORKBUDDY_REMOTE_DEBUGGING_PORT`.

## Quick start (Windows)

```bat
bin\workbuddy-service.cmd install
bin\workbuddy-service.cmd status
codex mcp add workbuddy -- "<project-dir>\bin\workbuddy-gateway.cmd"
```

Requirements: Windows 10/11, Node.js 22.13+, WorkBuddyCN desktop app.
No enterprise account, client secret, or OpenAI API key is needed; the
gateway uses the models and tools already configured in WorkBuddy.
