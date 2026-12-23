# `lastSyncedAt` is stamped after the upload, hiding edits made during it

- **Severity:** Low
- **Confidence:** code-read
- **Spec impact:** none
- **Status:** fixed (2026-12-23). The normal upload path stamps `lastSyncedAt` only when the write epoch still matches, and the refold branch now leaves the baseline unchanged until the folded local edit's own triggered save uploads it. A remote edit arriving before that push now conflicts with the unsynced local edit instead of silently winning the node. Server-assigned ordering remains open in sync-04 / D1.

## Description

`lastSyncedAt` is the numeric merge baseline: a node changed after it is treated as unsynced local work. If the baseline advances before an edit reaches the server, a later remote edit looks newer and wins the same node.

The deferred-push path was removed earlier, and the normal push path only stamps the baseline when no local edit happened during the upload. The last hole was the refold branch: after uploading a merged document while a user edit arrived, it stamped `Date.now()` before the deserialize-triggered save pushed the folded local edit. The refold branch now keeps the pre-upload baseline; the follow-up save stamps only after its own successful push.

## Evidence

- [source/js/persistence.ts](../../source/js/persistence.ts) (the Remote save edge)
- [source/js/syncEngine.ts](../../source/js/syncEngine.ts) (`runSyncStep` refold branch)
- [tests/unit/suites/syncEngine.test.ts](../../tests/unit/suites/syncEngine.test.ts) (slow-upload regression)

## Suggested fix

Done for the current model: keep the pre-upload baseline in the refold branch and let the triggered save stamp `lastSyncedAt` after its own successful push. Server-managed `updated_at` and compare-and-swap belong to sync-04.

## Tests

Unit regression in `tests/unit/suites/syncEngine.test.ts`: an edit during a mocked slow upload is folded locally, the baseline stays old, and a later remote edit against the same node conflicts instead of silently overwriting it.

<!-- roadmap -->
## Roadmap position

- **Phase:** [3 — Stop data loss and fix sync on the current model](README.md#phase-3)
- **Size:** S
- **Do these first:** —
- **Unblocks:** —
- **Its decision changes how these are built:** —
- **Shaped by:** -
- **Related:** -
