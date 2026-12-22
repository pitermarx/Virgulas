// Per-write merge coordination for persistent documents.
//
// Every tab keeps editing normally. A save takes a short Web Lock, reads the
// stored document, and if another tab wrote since this tab's base snapshot it
// runs a snapshot three-way merge before writing. A clean merge is written and
// applied to the live outline; a field changed differently on both sides opens
// the existing blocking conflict dialog and the save waits for the choice.
//
// The lock covers only the store read/merge/write. Network sync is scheduled
// separately (syncEngine), so a slow upload never blocks another tab's durable
// local save.

import outline from './outline.js'
import { jsonCodec } from './docCodec.js'
import { documentsEquivalent, mergeWithBase, type NodeConflict } from './merge.js'
import type { OutlineDoc } from './model.js'
import type { DocStore } from './storage.js'
import {
    pendingConflictResolutions,
    pendingConflicts,
    pendingMergedDoc,
    setWriteConflictResolver
} from './syncEngine.js'
import { withDocumentWriteLock } from './writeLock.js'

function cloneDocument(doc: OutlineDoc): OutlineDoc {
    return {
        ...doc,
        nodes: doc.nodes.map(node => ({
            ...node,
            children: node.children ? [...node.children] : undefined
        }))
    }
}

export interface WriteCoordinator {
    setBase(doc: OutlineDoc | null): void
    getBase(): OutlineDoc | null
    reset(): void
    /** Write the latest live document through the merge path. */
    write(store: DocStore): Promise<OutlineDoc>
    /** A DocStore view whose write() routes through the merge path. */
    wrap(store: DocStore): DocStore
}

type ExecuteResult =
    | { kind: 'written'; doc: OutlineDoc; local: OutlineDoc }
    | { kind: 'conflict'; conflicts: NodeConflict[]; partial: OutlineDoc; stored: OutlineDoc; local: OutlineDoc }

export function createWriteCoordinator(): WriteCoordinator {
    let base: OutlineDoc | null = null
    // Head token of the stored copy this tab last read or wrote. When it still
    // matches store.head() the stored document is known to equal `base`, so a
    // save can write directly without decrypting/parsing the whole store again.
    let observedHead: string | null | undefined = undefined
    let queue: Promise<unknown> = Promise.resolve()
    let resolving = false

    const getLive = (): OutlineDoc => outline.snapshot()
    const applyLive = (doc: OutlineDoc) => {
        outline.deserialize(jsonCodec.serialize(doc))
    }

    function clearConflict() {
        pendingConflicts.value = []
        pendingMergedDoc.value = null
        pendingConflictResolutions.value = new Map()
        setWriteConflictResolver(null)
    }

    function publishConflict(conflicts: NodeConflict[], partial: OutlineDoc) {
        pendingConflicts.value = conflicts
        pendingMergedDoc.value = partial
        pendingConflictResolutions.value = new Map()
    }

    async function executeWrite(
        store: DocStore,
        explicitLocal: OutlineDoc | undefined,
        baseOverride: OutlineDoc | undefined
    ): Promise<ExecuteResult> {
        return withDocumentWriteLock(async () => {
            const local = explicitLocal ?? getLive()
            const baseSnapshot = baseOverride !== undefined ? baseOverride : base
            let stored: OutlineDoc | null

            const canUseHead = observedHead !== undefined && baseSnapshot !== null && typeof store.head === 'function'
            let headMatchesBase = false
            if (canUseHead) {
                try {
                    headMatchesBase = (await store.head!()) === observedHead
                } catch {
                    headMatchesBase = false
                }
            }
            if (headMatchesBase) {
                stored = cloneDocument(baseSnapshot!)
            } else {
                observedHead = undefined
                stored = await store.read()
            }

            if (!stored) {
                const token = await store.write(local)
                observedHead = token ?? undefined
                return { kind: 'written', doc: local, local }
            }
            if (documentsEquivalent(stored, local)) {
                return { kind: 'written', doc: stored, local }
            }
            if (!baseSnapshot) {
                // No known base (first write after setup / after a base reset):
                // this tab's document is the writer.
                const token = await store.write(local)
                observedHead = token ?? undefined
                return { kind: 'written', doc: local, local }
            }
            if (documentsEquivalent(stored, baseSnapshot)) {
                const token = await store.write(local)
                observedHead = token ?? undefined
                return { kind: 'written', doc: local, local }
            }

            const merged = mergeWithBase(baseSnapshot, local, stored)
            if (merged.kind === 'conflict') {
                return { kind: 'conflict', conflicts: merged.conflicts, partial: merged.partial, stored, local }
            }
            if (documentsEquivalent(merged.doc, stored)) {
                return { kind: 'written', doc: stored, local }
            }
            const token = await store.write(merged.doc)
            observedHead = token ?? undefined
            return { kind: 'written', doc: merged.doc, local }
        })
    }

    function waitForConflictResolution(
        store: DocStore,
        initial: Extract<ExecuteResult, { kind: 'conflict' }>
    ): Promise<OutlineDoc> {
        return new Promise<OutlineDoc>((resolve, reject) => {
            let done = false
            let baseForResolve = initial.stored

            const finishWithError = (error: unknown) => {
                if (done) return
                done = true
                resolving = false
                clearConflict()
                reject(error)
            }

            const onResolved = async (mergedDoc: OutlineDoc) => {
                if (done || resolving) return
                resolving = true
                try {
                    const result = await executeWrite(store, mergedDoc, baseForResolve)
                    if (result.kind === 'conflict') {
                        baseForResolve = result.stored
                        setWriteConflictResolver(onResolved, result.partial)
                        publishConflict(result.conflicts, result.partial)
                        return
                    }
                    if (done) return
                    const finalDoc = result.doc
                    applyLive(finalDoc)
                    base = cloneDocument(finalDoc)
                    done = true
                    clearConflict()
                    resolve(finalDoc)
                } catch (error) {
                    finishWithError(error)
                } finally {
                    resolving = false
                }
            }

            setWriteConflictResolver(onResolved, initial.partial)
            publishConflict(initial.conflicts, initial.partial)
        })
    }

    async function finalizeWritten(store: DocStore, writtenDoc: OutlineDoc, localDoc: OutlineDoc): Promise<OutlineDoc> {
        const liveNow = getLive()
        if (documentsEquivalent(liveNow, localDoc)) {
            if (!documentsEquivalent(liveNow, writtenDoc)) applyLive(writtenDoc)
            base = cloneDocument(writtenDoc)
            return writtenDoc
        }

        // The user kept typing while the store write was in flight: fold the
        // new edits onto the written result instead of dropping either side.
        const followUp = mergeWithBase(localDoc, liveNow, writtenDoc)
        if (followUp.kind === 'conflict') {
            return waitForConflictResolution(store, {
                kind: 'conflict',
                conflicts: followUp.conflicts,
                partial: followUp.partial,
                stored: writtenDoc,
                local: liveNow
            })
        }
        if (!documentsEquivalent(liveNow, followUp.doc)) applyLive(followUp.doc)
        base = cloneDocument(writtenDoc)
        return followUp.doc
    }

    async function runWrite(store: DocStore, explicitLocal?: OutlineDoc): Promise<OutlineDoc> {
        const result = await executeWrite(store, explicitLocal, undefined)
        if (result.kind === 'conflict') {
            return waitForConflictResolution(store, result)
        }
        return finalizeWritten(store, result.doc, result.local)
    }

    function enqueue<T>(work: () => Promise<T>): Promise<T> {
        const run = queue.then(work, work)
        queue = run.catch(() => { })
        return run
    }

    return {
        setBase(doc) {
            base = doc ? cloneDocument(doc) : null
            observedHead = undefined
        },
        getBase() {
            return base ? cloneDocument(base) : null
        },
        reset() {
            base = null
            observedHead = undefined
            resolving = false
            clearConflict()
        },
        write(store) {
            return enqueue(() => runWrite(store))
        },
        wrap(store) {
            return {
                ...store,
                write() {
                    return enqueue(() => runWrite(store)).then(() => null)
                }
            }
        }
    }
}
