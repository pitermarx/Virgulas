// Pure three-way merge over the outline model
// (docs/storage-interface.md §4.6, rollout PR 1).
//
// Extracted verbatim from sync.ts so the merge algorithm is a pure function
// over document values — no store I/O, no Supabase knowledge, no signals.
// sync.ts re-exports mergeDocuments for the e2e seam; the doc-level merge()
// is the contract the storage seam's orchestration consumes.
//
// Two clocks, deliberately (docs §8): the numeric baseline (epoch ms of the
// last successful sync, per-node lastModified comparison) is merge state
// owned by the orchestration; the opaque head() change token is a separate
// concern that never appears here.

import { log } from './utils.js'
import type { OutlineDoc, OutlineNode } from './model.js'

export interface NodeConflict {
    nodeId: string
    nodeText: string
    field: string
    localValue: any
    remoteValue: any
}

/**
 * The fields a both-sides change can conflict on. Shared with sync's conflict
 * application, so a field cannot be reported to the user and then silently
 * ignored when the resolution is applied (data-02).
 */
export const CONFLICT_FIELDS = ['text', 'description', 'children', 'done', 'parentId'] as const

export type ConflictField = typeof CONFLICT_FIELDS[number]

export type MergeResult =
    | { kind: 'merged'; doc: OutlineDoc }
    | { kind: 'conflict'; conflicts: NodeConflict[]; partial: OutlineDoc }

/**
 * Merges two node arrays (local + remote) using per-node lastModified timestamps.
 *
 * @param {object[]} localNodes  - nodes from outline.serialize()
 * @param {object[]} remoteNodes - nodes decrypted from remote
 * @param {number}   lastSyncedAt - epoch ms of last successful sync (0 = never)
 * @returns {{ merged: object[], conflicts: object[] }}
 */
export function mergeDocuments(localNodes: OutlineNode[], remoteNodes: OutlineNode[], lastSyncedAt: number): { merged: OutlineNode[]; conflicts: NodeConflict[] } {
    const localMap = new Map<string, OutlineNode>(localNodes.map(n => [n.id, n]))
    const remoteMap = new Map<string, OutlineNode>(remoteNodes.map(n => [n.id, n]))

    const merged: OutlineNode[] = []
    const conflicts: NodeConflict[] = []

    const allIds = new Set([...localMap.keys(), ...remoteMap.keys()])

    for (const id of allIds) {
        const local = localMap.get(id)
        const remote = remoteMap.get(id)

        const localMod = local?.lastModified || 0
        const remoteMod = remote?.lastModified || 0
        const localChanged = localMod > lastSyncedAt
        const remoteChanged = remoteMod > lastSyncedAt

        // Root node is never deleted regardless of timestamps
        if (id === 'root') {
            const rootNode = local || remote
            if (rootNode) merged.push(rootNode)
            continue
        }

        if (local && !remote) {
            // Only in local
            if (localChanged) merged.push(local)      // added locally → keep
            // else: deleted remotely → omit
            continue
        }

        if (!local && remote) {
            // Only in remote
            if (remoteChanged) merged.push(remote)    // added remotely → keep
            // else: deleted locally → omit
            continue
        }

        // Both exist
        if (!local || !remote) continue
        if (localChanged && !remoteChanged) {
            merged.push(local)
        } else if (!localChanged && remoteChanged) {
            merged.push(remote)
        } else if (!localChanged && !remoteChanged) {
            merged.push(local)
        } else {
            // Both modified → per-field comparison
            const mergedNode = { ...local }

            // open: last-writer-wins, never a conflict
            mergedNode.open = localMod >= remoteMod ? local.open : remote.open
            mergedNode.lastModified = Math.max(localMod, remoteMod)

            // text
            if ((local.text || '') !== (remote.text || '')) {
                conflicts.push({
                    nodeId: id,
                    nodeText: local.text || remote.text || '',
                    field: 'text',
                    localValue: local.text || '',
                    remoteValue: remote.text || ''
                })
            }

            // description
            if ((local.description || '') !== (remote.description || '')) {
                conflicts.push({
                    nodeId: id,
                    nodeText: local.text || remote.text || '',
                    field: 'description',
                    localValue: local.description || '',
                    remoteValue: remote.description || ''
                })
            }

            // done (task state): null and undefined both mean "not a task"
            const localDone = local.done ?? null
            const remoteDone = remote.done ?? null
            if (localDone !== remoteDone) {
                conflicts.push({
                    nodeId: id,
                    nodeText: local.text || remote.text || '',
                    field: 'done',
                    localValue: localDone,
                    remoteValue: remoteDone
                })
            }

            // parentId (a move): a different parent is a real conflict
            const localParentId = local.parentId ?? null
            const remoteParentId = remote.parentId ?? null
            if (localParentId !== remoteParentId) {
                conflicts.push({
                    nodeId: id,
                    nodeText: local.text || remote.text || '',
                    field: 'parentId',
                    localValue: localParentId,
                    remoteValue: remoteParentId
                })
            }

            // children (compare as JSON string)
            const localChildren = JSON.stringify(local.children || [])
            const remoteChildren = JSON.stringify(remote.children || [])
            if (localChildren !== remoteChildren) {
                conflicts.push({
                    nodeId: id,
                    nodeText: local.text || remote.text || '',
                    field: 'children',
                    localValue: local.children || [],
                    remoteValue: remote.children || []
                })
            }

            merged.push(mergedNode)
        }
    }

    // Validate tree integrity: drop nodes whose parent is not present
    const mergedIds = new Set(merged.map(n => n.id))
    const valid = merged.filter(n => {
        if (n.id === 'root') return true
        if (!mergedIds.has(n.parentId ?? '')) {
            log(`[Sync] Node ${n.id} has missing parent ${n.parentId}, dropping from merge`)
            return false
        }
        return true
    })

    return { merged: valid, conflicts }
}

/**
 * Document-level three-way merge. Same-node different-field edits auto-merge
 * (kind 'merged'); same-field edits produce the blocking conflict set plus the
 * auto-merged partial document the conflict modal operates on (kind
 * 'conflict'). Document-level metadata (modelVersion, dataVersion, …) is
 * carried over from the local document, exactly as the sync flow did before
 * the extraction.
 *
 * @param local   the local document (from outline.serialize())
 * @param remote  the remote document (decrypted from the backend)
 * @param baseline epoch ms of the last successful sync (0 = never)
 */
export function merge(local: OutlineDoc, remote: OutlineDoc, baseline: number): MergeResult {
    const { merged, conflicts } = mergeDocuments(local.nodes, remote.nodes, baseline)
    if (conflicts.length > 0) {
        return { kind: 'conflict', conflicts, partial: { ...local, nodes: merged } }
    }
    return { kind: 'merged', doc: { ...local, nodes: merged } }
}

// ── Snapshot three-way merge (multi-tab writes) ──────────────────────────────
//
// Timestamp baselines break when two tabs edit at the same time in one browser:
// a tab's baseline can be newer than an edit that happened locally in another
// tab just before that tab saved. This merge uses the document snapshot a tab's
// copy was derived from instead: a field changed only locally keeps the local
// value, a field changed only in the stored copy takes the stored value, and a
// field changed differently on both sides is a conflict. Tabs that changed
// different fields of the same node therefore merge cleanly.

const FIELD_DEFAULTS = {
    text: '',
    description: '',
    children: [] as string[],
    done: null as boolean | null,
    parentId: null as string | null
} as const

function fieldValue(node: OutlineNode | undefined | null, field: ConflictField): any {
    if (!node) return FIELD_DEFAULTS[field]
    switch (field) {
        case 'text': return node.text ?? ''
        case 'description': return node.description ?? ''
        case 'children': return node.children ?? []
        case 'done': return node.done ?? null
        case 'parentId': return node.parentId ?? null
    }
}

function cloneFieldValue(value: any): any {
    return Array.isArray(value) ? [...value] : value
}

function valuesEqual(left: any, right: any): boolean {
    if (Array.isArray(left) && Array.isArray(right)) {
        return left.length === right.length && left.every((entry, index) => entry === right[index])
    }
    return left === right
}

function setField(node: OutlineNode, field: ConflictField, value: any) {
    switch (field) {
        case 'text':
        case 'description':
            ;(node as any)[field] = value
            break
        case 'children':
            node.children = [...value]
            break
        case 'done':
            node.done = value
            break
        case 'parentId':
            node.parentId = value
            break
    }
}

function nodeContentEqual(left: OutlineNode | undefined | null, right: OutlineNode | undefined | null): boolean {
    if (!left || !right) return left === right
    return JSON.stringify(canonicalNode(left)) === JSON.stringify(canonicalNode(right))
}

function openValue(node: OutlineNode): boolean {
    return node.open === undefined ? true : !!node.open
}

function mergeExistingNode(
    baseNode: OutlineNode | undefined,
    localNode: OutlineNode,
    storedNode: OutlineNode,
    conflicts: NodeConflict[]
): OutlineNode {
    const merged: OutlineNode = {
        ...localNode,
        children: localNode.children ? [...localNode.children] : undefined
    }

    for (const field of CONFLICT_FIELDS) {
        const baseValue = fieldValue(baseNode, field)
        const localValue = fieldValue(localNode, field)
        const storedValue = fieldValue(storedNode, field)
        const localChanged = !valuesEqual(localValue, baseValue)
        const storedChanged = !valuesEqual(storedValue, baseValue)

        if (!localChanged && storedChanged) {
            setField(merged, field, cloneFieldValue(storedValue))
        } else if (localChanged && storedChanged && !valuesEqual(localValue, storedValue)) {
            conflicts.push({
                nodeId: localNode.id,
                nodeText: localNode.text || storedNode.text || baseNode?.text || '',
                field,
                localValue: cloneFieldValue(localValue),
                remoteValue: cloneFieldValue(storedValue)
            })
        }
    }

    // open (collapse) is never a conflict: last-writer-wins by node timestamp.
    const baseOpen = baseNode ? openValue(baseNode) : true
    const localOpen = openValue(localNode)
    const storedOpen = openValue(storedNode)
    const localOpenChanged = localOpen !== baseOpen
    const storedOpenChanged = storedOpen !== baseOpen
    if (storedOpenChanged && (!localOpenChanged || (localNode.lastModified || 0) < (storedNode.lastModified || 0))) {
        merged.open = storedNode.open
    }

    merged.lastModified = Math.max(
        localNode.lastModified || 0,
        storedNode.lastModified || 0,
        baseNode?.lastModified || 0
    )
    return merged
}

/**
 * Three-way merge using document snapshots as the base (no numeric baseline).
 *
 * `base` is the shared document this tab's copy was last derived from; `local`
 * is this tab's document; `stored` is what is in the shared store now. Presence
 * follows the sync merge rules: additions survive; a deletion wins over an
 * unchanged remaining copy; a modified remaining copy survives the other side's
 * deletion. Fields only one side changed auto-merge; both sides changing the
 * same field differently is a conflict.
 */
export function mergeWithBase(base: OutlineDoc, local: OutlineDoc, stored: OutlineDoc): MergeResult {
    const baseMap = new Map(base.nodes.map(node => [node.id, node]))
    const localMap = new Map(local.nodes.map(node => [node.id, node]))
    const storedMap = new Map(stored.nodes.map(node => [node.id, node]))
    const conflicts: NodeConflict[] = []
    const merged: OutlineNode[] = []

    const seen = new Set<string>()
    const ids = [...local.nodes.map(node => node.id), ...stored.nodes.map(node => node.id)]
    for (const id of ids) {
        if (seen.has(id)) continue
        seen.add(id)

        const baseNode = baseMap.get(id)
        const localNode = localMap.get(id)
        const storedNode = storedMap.get(id)

        if (localNode && storedNode) {
            merged.push(mergeExistingNode(baseNode, localNode, storedNode, conflicts))
            continue
        }

        if (id === 'root') {
            const root = localNode || storedNode
            if (root) merged.push({ ...root })
            continue
        }

        if (localNode && !storedNode) {
            if (!baseNode || !nodeContentEqual(baseNode, localNode)) {
                merged.push({ ...localNode })
            }
            continue
        }

        if (!localNode && storedNode) {
            if (!baseNode || !nodeContentEqual(baseNode, storedNode)) {
                merged.push({ ...storedNode })
            }
        }
    }

    // Reattach children whose parent array was taken from the other side (a
    // modification winning over a deletion), then drop nodes whose parent is
    // gone so the merged tree stays loadable.
    const attached = attachMissingChildren(merged)
    const mergedIds = new Set(attached.map(node => node.id))
    const nodes = attached.filter(node => node.id === 'root' || mergedIds.has(node.parentId ?? ''))

    if (conflicts.length > 0) {
        return { kind: 'conflict', conflicts, partial: { ...local, nodes } }
    }
    return { kind: 'merged', doc: { ...local, nodes } }
}

/** A user's answer for one reported conflict. */
export interface ConflictResolutionChoice {
    nodeId: string
    field: string
    chosenSide: 'local' | 'remote'
}

/**
 * Apply the user's chosen values to the conflict partial and repair the tree.
 * Shared by Remote sync resolution and the per-write merge path so every field
 * the modal can report is applied the same way.
 */
export function applyConflictResolutions(
    doc: OutlineDoc,
    conflicts: NodeConflict[],
    resolutions: ConflictResolutionChoice[]
): OutlineDoc {
    const choiceMap = new Map<string, 'local' | 'remote'>()
    for (const resolution of resolutions) {
        choiceMap.set(`${resolution.nodeId}::${resolution.field}`, resolution.chosenSide)
    }

    const conflictValues = new Map<string, { local: any; remote: any }>()
    for (const conflict of conflicts) {
        conflictValues.set(`${conflict.nodeId}::${conflict.field}`, {
            local: conflict.localValue,
            remote: conflict.remoteValue
        })
    }

    const updatedNodes = doc.nodes.map(node => ({ ...node, children: [...(node.children ?? [])] }))
    for (const node of updatedNodes) {
        for (const field of CONFLICT_FIELDS) {
            const key = `${node.id}::${field}`
            const side = choiceMap.get(key)
            if (!side) continue
            const values = conflictValues.get(key)
            if (!values) continue
            if (field === 'parentId') {
                reparent(updatedNodes, node, values[side] ?? null)
            } else {
                (node as Record<string, unknown>)[field] = values[side]
            }
        }
    }

    return { ...doc, nodes: attachMissingChildren(updatedNodes) }
}

function reparent(nodes: OutlineNode[], node: OutlineNode, nextParentId: string | null) {
    const previousParentId = node.parentId ?? null
    if (previousParentId === nextParentId) return
    const previousParent = nodes.find(candidate => candidate.id === previousParentId)
    if (previousParent) {
        previousParent.children = (previousParent.children ?? []).filter(id => id !== node.id)
    }
    const nextParent = nodes.find(candidate => candidate.id === nextParentId)
    if (nextParent && !(nextParent.children ?? []).includes(node.id)) {
        nextParent.children = [...(nextParent.children ?? []), node.id]
    }
    node.parentId = nextParentId
}

/**
 * Whether two documents have the same user-visible content.
 *
 * Used after a pull to decide if the merged result needs a write-back. Node
 * order, the local `dataVersion` counter and per-node `lastModified` stamps
 * are bookkeeping, not content: a pull that only changed those must not create
 * a new remote revision (which would make every other client pull again).
 * Unknown fields are still compared, so future document data cannot be
 * silently skipped.
 */
/**
 * Re-attaches nodes a `children` conflict resolution left unreachable (data-04).
 *
 * A `children` conflict is resolved by taking one side's whole array, so a node
 * that only the losing side listed keeps its `parentId` but is absent from the
 * parent's `children`: invisible in the outline, never reachable, still
 * serialized and uploaded. Append every such node to its parent's array (in
 * document order). Nodes whose parent is missing are left alone — inventing a
 * parent would hide a real document problem instead of repairing this one.
 */
export function attachMissingChildren(nodes: OutlineNode[]): OutlineNode[] {
    const byId = new Map(nodes.map(node => [node.id, node]))
    const additions = new Map<string, string[]>()
    for (const node of nodes) {
        const parentId = node.parentId ?? null
        if (parentId === null || parentId === node.id) continue
        const parent = byId.get(parentId)
        if (!parent) continue
        if ((parent.children ?? []).includes(node.id)) continue
        const extra = additions.get(parentId) ?? []
        extra.push(node.id)
        additions.set(parentId, extra)
    }
    if (additions.size === 0) return nodes
    return nodes.map(node => {
        const extra = additions.get(node.id)
        if (!extra) return node
        return { ...node, children: [...(node.children ?? []), ...extra] }
    })
}

export function documentsEquivalent(a: OutlineDoc, b: OutlineDoc): boolean {
    return canonicalDocument(a) === canonicalDocument(b)
}

function canonicalDocument(doc: OutlineDoc): string {
    const canonical: Record<string, unknown> = {}
    for (const key of Object.keys(doc).sort()) {
        if (key === 'nodes' || key === 'dataVersion') continue
        const value = doc[key]
        if (value === undefined) continue
        canonical[key] = canonicalValue(value)
    }
    canonical.nodes = [...doc.nodes]
        .sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
        .map(canonicalNode)
    return JSON.stringify(canonical)
}

function canonicalNode(node: OutlineNode): unknown {
    const rest: Record<string, unknown> = { ...node }
    delete rest.lastModified
    return canonicalValue({
        ...rest,
        parentId: node.parentId ?? null,
        text: node.text ?? '',
        description: node.description ?? '',
        children: node.children ?? [],
        open: node.open === undefined ? true : !!node.open,
        done: node.done ?? null
    })
}

function canonicalValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonicalValue)
    if (value && typeof value === 'object') {
        const canonical: Record<string, unknown> = {}
        for (const key of Object.keys(value as Record<string, unknown>).sort()) {
            const entry = (value as Record<string, unknown>)[key]
            if (entry === undefined) continue
            canonical[key] = canonicalValue(entry)
        }
        return canonical
    }
    return value
}
