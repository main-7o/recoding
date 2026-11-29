---
name: recoding
description: Use while recoding is recording the session (a .recoding/active file exists in the project) or when the user asks for a coding video or a "recoding". Explains how to code so the human-like VS Code replay video looks natural, and how to produce the video.
---

# Coding while recoding is on

recoding replays your session in VS Code at human speed, with a mouse pointer and real keystrokes:
- It opens files from tabs, Ctrl+P or the explorer, and creates new ones from the explorer's context menu.
- It keeps files you read open beside the file you edit next.
- It types every change, with typos, autocomplete and copy-paste of similar lines.
- It scrolls and clicks to get around.
- It shows your Grep searches in the Search panel and your shell commands with their real output in the terminal. Captured: Write, Edit, MultiEdit, Read, Grep, Bash and PowerShell. Read-only shell commands like `cat`, `grep` and `find` are left out.

To make the replay look like real work:

- **Build up gradually.** Write a small working version first, then extend it with Edit calls. Don't write a whole finished file in one go if you'd naturally write it in steps.
- **Read before you edit.** Read the related files first. They show up as the developer looking around, and a file read right before editing another one stays open beside it as a reference.
- **Run things for real.** Run the tests, build or app with Bash/PowerShell after a change. Show the failure, fix it, and run again. The real output is shown.
- **Prefer Edit over rewriting a whole file** when you change existing code, so the video shows a focused edit.
- Don't touch `.recoding/`. It holds the recording.
- **Create and change files with Write/Edit**, not shell heredocs or generators. Changes made by shell commands aren't typed out (those files simply exist from the start of the video), and multi-line shell commands aren't replayed.

When the work is done, tell the user they can run `/recoding:render` (or offer to run it). It needs Node.js 22+, `ffmpeg` and the VS Code `code` CLI on PATH. It renders in the background, so the user can keep working.
