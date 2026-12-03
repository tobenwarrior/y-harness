---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-03-native-mac-folder-action

English | [中文](2026-12-03-native-mac-folder-action.zh.md)

## Summary

Records calls and results for the native Codex Mac folder tool in its owning chat.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-03-native-mac-folder-action
baseline: false
changes:
  - root: "event:mac-files/native-tool"
    previous: null
    after: "9262a24c168f82b2b7ac2a0a898829c79057bc8ed68e43657d09e694b91c5ee0"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Older readers can skip this ignorable event. The saved result can be replayed in the same chat without contacting the Mac or restoring the folder grant.

<a id="verification"></a>
## Verification

The native Mac folder tests cover logging, same-chat replay, and the existing scoped tool dispatch.

<a id="dev-note"></a>
## Dev Note

None.
