# Changelog

## 1.1.0

### New
- **Other coding agents.** `recoding init --agent codex|gemini|copilot|cursor` adds recoding's hook to that agent's project config (merged with what is there); `uninstall --agent` removes it. Cursor support follows its hook format but hasn't been tried in Cursor yet.
- **`recoding watch`** records file edits from anything (agents without hooks, your own typing) while recording is on.
- **Web replay.** `render --html` writes a single HTML page that replays the session in the Monaco editor, with seeking, speed control and a timeline of steps. No VS Code or ffmpeg needed.
- **Target length.** `render --target 5m` (or `targetMinutes` in config) picks the speed, and pastes more of the long insertions, to land near that length.
- **Refactors done like a person.** An identifier renamed all over a file goes through Find/Replace (replace all); moved code is cut and pasted; a new function or test that looks like an existing one is copied, pasted and edited.
- `status` shows when the last event was recorded. Starting a Claude Code session in a project that is still recording now reminds Claude that recoding is on.
- npm package metadata (`bin: recoding`), so it can be published for `npx recoding ...`.

### Fixed
- **Fast videos no longer stutter.** Above 2x the replay runs at <=2x and the video is sped up afterwards by a whole factor, and the pacing clock no longer drifts behind on slow input.
- **A long render is never lost.** A fixed timeout used to kill renders with no video at all; now the renderer follows a heartbeat from VS Code and always saves what was recorded so far. The temporary copy is always removed, also on Ctrl+C.
- **Secrets stay out of the video.** `.env` files, keys and credential files are never recorded, and tokens in files and command output are replaced with `[REDACTED]` at capture and at render.
- Typing at the bottom of the editor no longer over-scrolls; scrolling uses the real number of visible lines.
- Clicking the first line of a file scrolled to the top used to miss (the caret then jumped there); it is clicked like any other line now.
- Long insertions no longer jump from "typed for 25 minutes" to "pasted at once" at 12,000 characters: the first part is typed and the rest pasted.
- The length estimate now includes the time the caret spends travelling (it was about 40% low on edit-heavy sessions).
- Code Mode commands (`cd 'dir' && cmd`) are shown as `cmd` and filtered like any other command.
- Progress bars that redraw with `\r` show only their final state in the terminal.
- Videos rendered earlier under other names no longer show up in the replayed explorer.
- If the output video is open in a player, the new one is saved next to it under a timestamped name.
- The VS Code extension install step gets the same clean environment as VS Code itself (rendering from VS Code's own terminal could reach your real VS Code).
- The macOS VS Code app path is computed correctly.
- The encoder can't make memory grow without bound if it falls behind.
- `plugin.json` declares its only network use (DevTools on 127.0.0.1).

### Tests and CI
- Tests for redaction, other agents' payloads, `init`/`uninstall`/`watch`, block copy, large refactors (2,000-line files) and the web player.
- `test/e2e/scenario.js` builds a recorded session full of edge cases to render.
- GitHub Actions runs the tests and a dry run on Windows, macOS and Linux; a manual job renders the scenario on Linux under Xvfb.

## 1.0.0
- First release.
