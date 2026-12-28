# Destructive actions have no safety net

- **Severity:** Low
- **Confidence:** code-read
- **Spec impact:** SPEC says import "replaces the document"; confirmation and paste insertion are additions, not contradictions
- **Status:** fixed (2026-12-28). User decision: confirm and inform instead of offering a backup flow. Import now validates the VMD before touching the document, shows current/imported node counts (and the Remote sync warning), and requires confirmation; invalid or cancelled imports leave the document unchanged. Mode-switch and reset prompts explicitly say the loss cannot be undone. Pasting a VMD tree inserts it before the focused node and moves that node (with children) down intact; plain text keeps native paste. Automatic snapshots remain `dur-03`; general undo remains `ux-02`.

## Description

- **Import .vmd** replaces the whole document without confirmation or backup. In Remote mode the replacement is synced to every device; invalid VMD previously reset the document before rejecting.
- **Switching mode** from Local with data asks for confirmation but does not make clear it is permanent.
- **Pasting a multi-line VMD tree** into an existing node replaced that node's children and overwrote its content.
- **Delete local data** and reset actions are single confirms; the prompts now state that the loss cannot be undone.

## Evidence

- [source/js/options.ts](../../source/js/options.ts) (`importDoc`, `handlePurge`)
- [source/js/persistence.ts](../../source/js/persistence.ts) (`importVmd` validation)
- [source/js/lockScreen.ts](../../source/js/lockScreen.ts) (`requestChangeMode`, reset prompts)
- [source/js/vmdEditor.ts](../../source/js/vmdEditor.ts) (`insertVMD`)
- [source/components/outline.ts](../../source/components/outline.ts) (tree paste detection)

## Suggested fix

Done for the Phase 3 informed-consent scope: validate before import, confirm with node counts and the Remote sync warning, and keep the existing target node intact by inserting pasted trees before it. No automatic backup flow was added (the user chose consent-only); versioned snapshots wait for `dur-03`, and general undo for `ux-02`.

## Tests

Unit (`outline.test.ts`): tree insertion order, existing node/subtree preservation, descriptions, nested structure, checkboxes/collapse, invalid VMD no-op. Playwright: import cancel/invalid/confirm flows (`admin.spec.ts`), tree paste moves existing node down, plain multi-line text paste stays native (`keyboard.spec.ts`).

<!-- roadmap -->
## Roadmap position

- **Phase:** [3 — Stop data loss and fix sync on the current model](README.md#phase-3)
- **Size:** S
- **Do these first:** —
- **Unblocks:** —
- **Its decision changes how these are built:** —
- **Shaped by:** [dur-03](dur-03-no-versioned-backups.md)
- **Related:** —
