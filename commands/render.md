---
description: Render the recorded session as a human-like VS Code coding video (recoding.mp4)
argument-hint: "[--speed N] [--out FILE] [--keep]"
---
1. Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/recoding.js" status` from the project root and tell the user the estimated video length.
2. Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/recoding.js" render $ARGUMENTS` from the project root. It renders in the background and takes about as long as the video, so run it as a background command when it may take more than 10 minutes. The user can keep using their computer meanwhile.
3. Report the output path and any lines from the player log. If it fails with "ffmpeg not found", "VS Code CLI not found" or "Node.js 22 or newer is required", tell the user how to install that. Do not try to work around it.
