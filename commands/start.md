---
description: Start recording this project's coding session for a human-like VS Code replay video
argument-hint: "[--fresh]"
---
Run this from the project root and show the user the output:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/recoding.js" start $ARGUMENTS
```

From now on, every file you write or edit, every file you read, every Grep and every shell command is captured in `.recoding/`. While recording is on, follow the `recoding` skill so the replay looks like natural human work. Tell the user to run `/recoding:render` when they want the video.
