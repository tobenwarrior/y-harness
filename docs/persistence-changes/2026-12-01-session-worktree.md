---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-01-session-worktree

## Summary

Adds the ignorable session/worktree event that persists validated isolated-checkout facts for cold Session summaries without changing the Session format version.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-01-session-worktree
baseline: false
changes:
  - root: "event:session/worktree"
    previous: null
    after: "022a2b0d637cd00c6bf19b2bfea6a1c02fd26bec00faa79b2e0045c8831277c8"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Existing Session logs remain valid because they contain no session/worktree events. The event is appended with ignorable true, so readers that do not project worktree facts can skip it while preserving the existing Session header, envelope, and replayed conversation. New readers can restore the isolated checkout branch and path for Session metadata; no existing event payload or version is changed.

<a id="verification"></a>
## Verification

The integrated focused suite passed 1,589 tests. The generated persistence inventory and compatibility history pass the repository persistence checks.

<a id="dev-note"></a>
## Dev Note

None.
