# Whole-document transfer on every sync, and a double download at startup

- **Severity:** Medium
- **Confidence:** code-read
- **Spec impact:** none for the startup fix; a delta protocol is a larger design change
- **Status:** partly fixed (2026-12-23). Remote boot now uses an existence probe instead of downloading the full row: Supabase selects only `updated_at`; TrailBase's list probe caches its same-session record for the unlock read, so startup downloads the row once. `outlines.data` uses `STORAGE EXTERNAL` (schema + migration) to skip futile TOAST compression. Remaining: whole-document transfer on every sync, which belongs to the D2 protocol decision/scale-02 rather than this Phase 3 quick fix.

## Description

- Every save uploads the entire base64 ciphertext (about 33% larger than the gzip+AES bytes). Every pull downloads all of it.
- `getAuthBootstrap` calls `remoteSync.read()` only to compute `hasRemoteData`, then `unlockRemote` reads the same row again.
- The `data` column is `text`; ciphertext does not compress, so Postgres TOAST compression is wasted effort.

## Evidence

- [source/js/persistence.ts](../../source/js/persistence.ts) (`getAuthBootstrap` existence probe)
- [source/js/sync.ts](../../source/js/sync.ts) (`remoteSync.rowExists`)
- [source/js/trailbaseBackend.ts](../../source/js/trailbaseBackend.ts) (session-bound boot-probe cache)
- [supabase/schemas/outlines.sql](../../supabase/schemas/outlines.sql) (`data` storage mode)
- [supabase/migrations/20261223100921_outlines-data-storage-external.sql](../../supabase/migrations/20261223100921_outlines-data-storage-external.sql)

## Suggested fix

1. Quick: use a `select('updated_at')` (or a head request) for `hasRemoteData`, and cache the first full read for `unlockRemote`. Done (2026-12-23).
2. Schema: `alter column data set storage external` to skip TOAST compression. Done (2026-12-23).
3. Larger: store the blob in Supabase Storage for big documents, or split into per-subtree encrypted chunks so only changed chunks upload.

## Tests

Playwright with a request counter: startup in Remote mode performs one full read (`tests/integration/auth.spec.ts`); TrailBase adapter unit tests cover the one-shot probe cache and session-change invalidation.

<!-- roadmap -->
## Roadmap position

- **Phase:** [3 — Stop data loss and fix sync on the current model](README.md#phase-3) (startup and TOAST half fixed; remaining transfer protocol is Phase 5, D2)
- **Size:** S
- **Do these first:** —
- **Unblocks:** —
- **Its decision changes how these are built:** [roadmap-01](roadmap-01-queued-background-sync.md), [roadmap-05](roadmap-05-multi-document-workspaces.md), [scale-02](scale-02-transfer-cost-model.md)
- **Shaped by:** —
- **Related:** —
