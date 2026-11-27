---
description: Set your OpenIndex profile picture
argument-hint: <https-image-url>
allowed-tools: Bash(npx @openindex/openindexcli:*)
---
Set my OpenIndex profile picture to the image at `$ARGUMENTS` (it must be an https URL).

Pass my username as the literal `"$OPENINDEX_USERNAME"`. Run:

```bash
npx @openindex/openindexcli set-avatar "$OPENINDEX_USERNAME" "$ARGUMENTS"
```

Confirm the update in one line.
