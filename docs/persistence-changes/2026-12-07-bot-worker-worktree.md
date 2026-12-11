---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-07-bot-worker-worktree

## Summary

Records the owning Bot and user-supplied worker label on worker checkout events.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-07-bot-worker-worktree
baseline: false
changes:
  - root: "event:session/worktree"
    previous: "2026-12-01-session-worktree"
    after: "7110e3ad4d159a178a378cb185abd9982d58aa6dd3350f839fb17666992fe596"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Both fields are optional. Existing checkout events still restore their branch and directory. Readers that support the new fields also restore the worker under its Bot after a reload. Session headers and ordinary Session ancestry keep their existing format.

<a id="verification"></a>
## Verification

The focused tests cover new worker metadata, older checkout metadata, and rejection of mismatched Bot ownership.

<a id="dev-note"></a>
## Dev Note

None.
