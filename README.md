# recoding

**recoding is a Claude Code plugin that turns Claude's coding session into a screen recording of the work being done by hand in VS Code: mouse, keyboard, explorer, split editors, terminal and all.** It also works with Codex, Gemini CLI, GitHub Copilot and Cursor, and can make a lightweight web replay instead of a video.

![recoding demo: a new file is created from the explorer and typed out, a similar function is copied and edited, the tests fail, the bug is fixed, a variable is renamed with Find/Replace and a helper is cut and moved to the top](docs/demo.gif)

<sub>Rendered by recoding from a Claude Code session (highlights, sped up).</sub>

```
/plugin marketplace add main-7o/recoding
/plugin install recoding@recoding
```

Then `/recoding:start`, let Claude build something, and `/recoding:render`.

While Claude works, recoding quietly captures what it does. When you ask for the video, it starts VS Code **in the background**, replays the session at human speed with real mouse and keyboard input, and saves `recoding.mp4` next to your project. You can keep using your computer while it renders.

What you see in the video:

- **A real mouse pointer.** It moves along curved, Fitts-law-timed paths with small overshoots. It turns into an I-beam over code and a hand over links, and it hovers, clicks, double-clicks, drags, right-clicks and scrolls the wheel.
- **Files handled the way people do it.** Existing files are opened by clicking their tab, through Ctrl+P (typing the name), or by expanding folders in the explorer. New files are made by right-clicking a folder, choosing **New File...** and typing the name.
- **Reference code kept beside the editor.** A file Claude read before editing another one is opened to the side (Ctrl+P, Ctrl+Enter) and scrolled through while the other file is written. When it's no longer needed, its tab is closed.
- **Typing like a person:**
  - The speed varies, with fast bursts on familiar keywords and slower symbols.
  - Slips get noticed and fixed: a neighbouring key, swapped letters, a doubled letter, a missed letter caught a few characters later.
  - Long identifiers already in the file are finished with IntelliSense.
  - A line similar to one above is copied, pasted and edited instead of retyped. So is a whole function or test case that looks like one already in the file.
  - A long insertion has its first part typed and the rest pasted.
  - There are pauses before new functions, and sometimes the end of a line is deleted and rewritten.
  - The new file's last imports are sometimes added after the body.
- **Editing like a person:**
  - The caret gets where it needs to be by arrow keys, Home/End, Ctrl+G, or by scrolling there and clicking.
  - A word is replaced by double-clicking it and typing.
  - Lines are deleted with Ctrl+Shift+K or Shift+↓ selection, larger ranges by mouse drag or Shift+click, small bits by holding Backspace.
  - New lines are started from the end of the line above.
  - An identifier renamed all over a file goes through Find/Replace (Ctrl+H, replace all), and code moved elsewhere is cut and pasted.
  - The view scrolls down as typing reaches the bottom, peeks back up at earlier code, and the file is saved with Ctrl+S.
- **Reading like a person.** Files are scrolled with the mouse wheel at reading pace, sometimes going back a little or double-clicking an identifier to highlight where it's used.
- **Search and terminal.** Claude's searches are typed into the Search panel. Tests and commands are typed into the terminal and show their **real recorded output**: the failing run, the fix, then ↑ Enter to run it again.

## Requirements

| | |
|---|---|
| a coding agent | Claude Code with plugin support, or Codex, Gemini CLI, GitHub Copilot, Cursor (see below) |
| Node.js | 22 or newer |
| VS Code | 1.101 or newer, with the `code` command on PATH (VS Code: *Shell Command: Install 'code' command in PATH*) |
| ffmpeg | on PATH (`winget install ffmpeg` · `brew install ffmpeg` · `apt install ffmpeg`). VS Code and ffmpeg are not needed for `--html` |

Rendering is fully in the background on **Windows**, where the VS Code window is moved off-screen. On **Linux** it runs on a virtual display when `xvfb-run` is installed. On **macOS** the VS Code window stays visible, but it is captured directly, so other windows never appear in the video and you can keep working elsewhere.

## Install

```
/plugin marketplace add main-7o/recoding
/plugin install recoding@recoding
```

Or, from a local clone: `/plugin marketplace add ./recoding`.

## Usage

```
/recoding:start            # start capturing in this project (--fresh wipes an old timeline)
... ask Claude to build something ...
/recoding:render           # make the video -> ./recoding.mp4
/recoding:stop             # stop capturing (the timeline is kept)
```

The same commands work without Claude, from the project directory:

```
node <plugin>/scripts/recoding.js status
node <plugin>/scripts/recoding.js render --dry-run     # estimated length only
node <plugin>/scripts/recoding.js render --speed 2 --out videos/demo.mp4
node <plugin>/scripts/recoding.js render --target 3m     # pick the speed (and paste more) to land near 3 minutes
node <plugin>/scripts/recoding.js render --html          # web replay instead of a video -> ./recoding.html
```

Rendering happens in real time up to 2x, and faster videos are sped up afterwards. A 5-minute video at `--speed 4` takes roughly 10 to 12 minutes to render. If anything goes wrong mid-way, the part recorded so far is still saved.

## Web replay

`render --html` writes a single HTML file (usually tens of KB) that replays the session in a browser with the Monaco editor: the same planned typing, selections, copy-paste and terminal output, with play/pause, seeking, speed and a clickable timeline of steps. It needs no VS Code or ffmpeg to make, and opens anywhere or can be hosted as a static page (GitHub Pages, any web server). The editor is loaded from cdn.jsdelivr.net, so viewing needs an internet connection.

GitHub READMEs can't run scripts, so link to the hosted page from an image (for example a GIF made from the video).

## Other coding agents

recoding records through each agent's own hooks. From your project directory, using a clone of this repository:

```
node path/to/recoding/scripts/recoding.js init --agent codex      # or gemini, copilot, cursor
node path/to/recoding/scripts/recoding.js start
... let the agent work ...
node path/to/recoding/scripts/recoding.js stop
node path/to/recoding/scripts/recoding.js render
```

`init` copies the hook into `.recoding/bin` and adds it to the agent's project config, keeping whatever is there. `uninstall --agent <name>` takes it out again.

| agent | config written | notes |
|---|---|---|
| Codex | `.codex/hooks.json` | trust the hook once with `/hooks` in Codex. Edits come from `apply_patch` |
| Gemini CLI | `.gemini/settings.json` | asks once before running a new project hook |
| GitHub Copilot | `.github/hooks/recoding.json` | Copilot CLI, cloud agent and VS Code agent, in trusted workspaces |
| Cursor | `.cursor/hooks.json` | follows Cursor's hook format, not yet tried in Cursor itself |

For anything else, including your own typing, `recoding.js watch` records file edits as they happen while recording is on (no reads or commands).

## Configuration

Optional `.recoding/config.json` in your project:

```json
{
  "speed": 1.5,
  "output": "recoding.mp4",
  "width": 1920,
  "height": 1080,
  "fps": 30,
  "background": true,
  "reads": true,
  "searches": true,
  "commands": true,
  "targetMinutes": null,
  "planner": { "cpm": 420, "typoRate": 0.03, "thinkRate": 0.05, "reviseRate": 0.025, "peekRate": 0.012, "completeRate": 0.5, "copyRate": 0.6, "blockRate": 0.8, "importsLater": 0.6, "pasteChars": 6000 },
  "vscodeSettings": { "workbench.colorTheme": "Default Light Modern", "editor.fontSize": 16 },
  "prompts": { "bash": "$ " },
  "codePath": "code",
  "codeExe": null,
  "ffmpegPath": "ffmpeg"
}
```

| key | meaning |
|---|---|
| `speed` | divides every delay. 2 makes the video about half as long |
| `targetMinutes` | aim for this video length instead of a fixed speed (same as `--target`) |
| `width` / `height` | video size; VS Code is laid out at exactly this size whatever your screen is |
| `background` | keep the VS Code window off-screen while rendering |
| `planner.cpm` | typing speed in characters per minute |
| `planner.typoRate` / `thinkRate` / `reviseRate` / `peekRate` | how often slips, thinking pauses, retyped line endings and glances up the file happen |
| `planner.completeRate` / `copyRate` / `blockRate` | how often long identifiers are finished with IntelliSense, similar lines are copy-pasted and edited, and similar blocks (functions, tests) are |
| `planner.pasteChars` | an insertion longer than this has its first part typed and the rest pasted. Lockfiles, `.min.js`, `.svg` and `.csv` files are always pasted |
| `reads` / `searches` / `commands` | turn replay of Read, Grep and shell commands on or off |
| `vscodeSettings` | any VS Code settings for the recording window (theme, font, zoom, ...) |
| `prompts` | the terminal prompt per shell |
| `codeExe` | path to the VS Code app if it isn't found next to the `code` CLI |

## How it works

```
Claude Code ──hooks──▶ .recoding/timeline.jsonl + base/      capture: scripts/hook.js
                               │
/recoding:render ──────────────┘
   1. copy the project to a temp folder and rewind touched files to their original content
   2. pack player/ into a .vsix and install it into an isolated VS Code profile
   3. start VS Code with a DevTools port, lay it out at 1920×1080 and move it off-screen
   4. the player extension replays every event with real mouse/keyboard input events
      (player/planner.js decides what a person would do, player/human.js how the hand moves)
   5. the page itself is screencast through DevTools into ffmpeg -> recoding.mp4
```

- Capture is opt-in per project. Nothing is recorded until `.recoding/active` exists, and the hook never blocks or fails a tool call.
- `.recoding/` ignores itself through its own `.gitignore`, so your repository's `.gitignore` isn't touched.
- Rendering never touches your project. The replay runs on a temporary copy, in a separate VS Code profile with its own settings and no extensions of yours, and your clipboard is never used.
- Only the VS Code window is recorded, never your desktop, notifications or other windows.
- Secrets are kept out: `.env` files, keys and credential files are never recorded or shown, and tokens (API keys, GitHub/AWS/Slack tokens, private keys, `PASSWORD=...`) in files and command output are replaced with `[REDACTED]`, both when capturing and when rendering. Check the result before you share it all the same.
- Real paths and your user name in recorded command output are replaced with `C:\Users\dev\projects\<name>` (or `/home/dev/projects/<name>`), and the terminal prompt is generic.
- Every edit is checked against the recorded file. If a keystroke ever lands differently, the text is corrected and the rest of the replay continues from the right state.

## Limitations

- Only changes made through the agent's file tools (Write, Edit, MultiEdit, or the other agents' equivalents) are typed out. Files created or changed by shell commands (generators, formatters, `npm install`) are simply there from the start, and multi-line shell scripts aren't replayed.
- `node_modules`, `.git`, `dist`, `build` and similar folders, and files over 50 MB, aren't copied into the replay workspace.
- Terminal output is the recorded output, shown as the command's result. Commands aren't re-run.
- Only VS Code is supported (not Visual Studio or JetBrains IDEs). It has been tested on Windows; macOS and Linux follow the same code path, but haven't been verified end to end. CI runs the tests and a dry run on all three.

## Responsible use

recoding is made for demos, tutorials, devlogs and content about AI-assisted development. Don't use it to pass off AI-written code as your own work where human authorship is required, such as coursework, exams, hiring tests or contracts.

## Development

```
npm test                              # planner, hooks, agents, redaction, web player (node:test, no dependencies)
node test/e2e/scenario.js <empty-dir>   # a recorded session full of edge cases, ready to render
```

`test/planner.test.js` checks, over many random edits, that replaying the planned keystrokes reproduces the target file exactly.

## License

MIT
