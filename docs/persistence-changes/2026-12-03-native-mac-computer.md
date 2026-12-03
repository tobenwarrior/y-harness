---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-03-native-mac-computer

## Summary

Records native Mac Computer actions in the chat that issued them. Screen captures use durable image attachment references.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-03-native-mac-computer
baseline: false
changes:
  - root: "event:mac-computer/native-tool"
    previous: null
    after: "53facaf1bd9a500dc419f5bc7d7931189009f81968f572311adf3987a091b1e5"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Older readers can skip this ignorable event. The history records the outcome without reissuing Mac actions or restoring sharing.

<a id="verification"></a>
## Verification

The native Mac Computer test covers image attachment output, durable recording, and chat ownership. The relay and tool tests cover dispatch and access checks.

<a id="dev-note"></a>
## Dev Note

None.
