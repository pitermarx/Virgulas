# Retry and polling hygiene

- **Severity:** Low
- **Confidence:** code-read
- **Spec impact:** updates SYNC BEHAVIOUR / MULTI-TAB EDITING poll eligibility and leader wording; retry classifier matches "3 retries with exponential back-off"
- **Status:** fixed (2026-12-25). `retryWithBackoff` retries only typed `network` and `unauthenticated` failures. The poll now runs only in a visible, online tab, stops and releases its Web Lock while hidden/offline, polls immediately when visible or online again, and elects one visible leader tab through the Web Locks API. Without Web Locks each eligible tab polls on its own.

## Description

- Retry classifier: RLS, size, auth-rejected and malformed-request failures fail on the first attempt; only retryable network/session failures back off.
- Poll hygiene: background tabs and offline tabs no longer make pointless requests; only one visible, online tab owns the interval and queued tabs take over automatically.

## Evidence

- [source/js/syncEngine.ts](../../source/js/syncEngine.ts) (`retryWithBackoff`)
- [source/js/polling.ts](../../source/js/polling.ts) (eligibility, leader lock, immediate catch-up)
- [source/js/writeLock.ts](../../source/js/writeLock.ts) (`holdExclusiveLock`)
- [source/js/sync.ts](../../source/js/sync.ts) (poll scheduler wiring)

## Suggested fix

Done: skip polls while hidden or offline, poll immediately on `visibilitychange`/`online`, and elect one leader through `holdExclusiveLock`. Server-stamped revisions remain sync-04/D1.

## Tests

Unit: `tests/unit/suites/polling.test.ts` (eligibility, hidden/offline gating, immediate resume, listener/timer cleanup, leader handoff, queued cancellation). Playwright: `tests/integration/sync-polling-merge.spec.ts` (hidden/offline with fake clock, two-tab single leader and takeover).

<!-- roadmap -->
## Roadmap position

- **Phase:** [3 — Stop data loss and fix sync on the current model](README.md#phase-3)
- **Size:** S
- **Do these first:** —
- **Unblocks:** [scale-02](scale-02-transfer-cost-model.md)
- **Its decision changes how these are built:** —
- **Shaped by:** —
- **Related:** [scale-02](scale-02-transfer-cost-model.md)
