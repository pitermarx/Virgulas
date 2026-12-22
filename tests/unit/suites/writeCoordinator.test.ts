import { afterEach, beforeEach, describe, it } from 'bun:test'
// Per-write merge coordinator: saves serialize, merge against the stored
// document using the tab's base snapshot, apply a merged result to the live
// outline, and hand same-field conflicts through the shared conflict dialog.
import outline from '../../../source/js/outline.js'
import { jsonCodec } from '../../../source/js/docCodec.js'
import { createWriteCoordinator } from '../../../source/js/writeCoordinator.js'
import {
    pendingConflicts,
    pendingMergedDoc,
    resolveConflicts
} from '../../../source/js/syncEngine.js'
import { setWriteConflictResolver } from '../../../source/js/syncEngine.js'
import type { OutlineDoc, OutlineNode } from '../../../source/js/model.js'
import type { DocStore, StoreCapabilities } from '../../../source/js/storage.js'
import { assert, assertEqual } from '../testing.js'

const CAPABILITIES: StoreCapabilities = {
    durable: 'always',
    encrypted: false,
    authenticated: false,
    changeDetection: true,
    available: true
}

function node(overrides: Partial<OutlineNode> & { id: string }): OutlineNode {
    return { parentId: 'root', text: '', description: '', children: [], open: true, lastModified: 0, ...overrides }
}

function doc(...texts: [string, string]): OutlineDoc {
    return {
        modelVersion: 'v1',
        dataVersion: 0,
        nodes: [
            node({ id: 'root', parentId: null, children: ['a', 'b'] }),
            node({ id: 'a', text: texts[0] }),
            node({ id: 'b', text: texts[1] })
        ]
    }
}

function clone(value: OutlineDoc): OutlineDoc {
    return JSON.parse(JSON.stringify(value))
}

function memoryStore(initial: OutlineDoc | null): { store: DocStore; writes: OutlineDoc[]; set(next: OutlineDoc | null): void } {
    let stored = initial ? clone(initial) : null
    const writes: OutlineDoc[] = []
    return {
        writes,
        set(next) { stored = next ? clone(next) : null },
        store: {
            async read() { return stored ? clone(stored) : null },
            async write(next) { writes.push(clone(next)); stored = clone(next); return `token-${writes.length}` },
            async clear() { stored = null },
            async exists() { return stored !== null },
            async head() { return stored ? `token-${writes.length}` : null },
            capabilities: CAPABILITIES
        }
    }
}

function load(doc: OutlineDoc) {
    outline.deserialize(jsonCodec.serialize(doc))
}

function edit(id: string, text: string) {
    outline.updateNode(id, { text })
}

function live(id: string): string | undefined {
    return outline.get(id)?.text.peek()
}

let coordinator: ReturnType<typeof createWriteCoordinator>

beforeEach(() => {
    coordinator = createWriteCoordinator()
    outline.reset()
    setWriteConflictResolver(null)
    pendingConflicts.value = []
    pendingMergedDoc.value = null
})

afterEach(() => {
    coordinator.reset()
    setWriteConflictResolver(null)
    pendingConflicts.value = []
    pendingMergedDoc.value = null
})

describe('write coordinator - clean per-write merge', () => {

    it('writes directly when the stored document still matches the base', async () => {
        const initial = doc('Alpha', 'Beta')
        load(initial)
        coordinator.setBase(initial)
        const memory = memoryStore(initial)

        edit('a', 'Alpha edit')
        const result = await coordinator.write(memory.store)

        assertEqual(memory.writes.length, 1, 'one write')
        assertEqual(live('a'), 'Alpha edit', 'live document keeps the edit')
        assertEqual(result.nodes.find(n => n.id === 'a')?.text, 'Alpha edit', 'stored result')
    })

    it('merges another tab write before writing and applies the merge locally', async () => {
        const initial = doc('Alpha', 'Beta')
        load(initial)
        coordinator.setBase(initial)
        const memory = memoryStore(initial)

        edit('a', 'Alpha local')
        // Another tab stored its own edit first.
        memory.set(doc('Alpha', 'Beta remote'))

        const result = await coordinator.write(memory.store)

        assertEqual(memory.writes.length, 1, 'writes the merged result')
        assertEqual(result.nodes.find(n => n.id === 'a')?.text, 'Alpha local', 'local edit kept')
        assertEqual(result.nodes.find(n => n.id === 'b')?.text, 'Beta remote', 'other tab edit kept')
        assertEqual(live('a'), 'Alpha local', 'live local edit')
        assertEqual(live('b'), 'Beta remote', 'live other edit applied')
    })

    it('saves with no base after setup as a fresh document', async () => {
        const initial = doc('Alpha', 'Beta')
        load(initial)
        const memory = memoryStore(null)

        edit('a', 'First save')
        const result = await coordinator.write(memory.store)

        assertEqual(memory.writes.length, 1, 'writes')
        assertEqual(result.nodes.find(n => n.id === 'a')?.text, 'First save', 'content saved')
    })
})

describe('write coordinator - conflicts', () => {

    it('waits for a conflict choice, then writes and applies the resolved document', async () => {
        const initial = doc('Alpha', 'Beta')
        load(initial)
        coordinator.setBase(initial)
        const memory = memoryStore(initial)

        edit('a', 'Local text')
        memory.set(doc('Remote text', 'Beta'))

        const savePromise = coordinator.write(memory.store)
        // Let the queued operation reach the conflict dialog.
        await new Promise(resolve => setTimeout(resolve, 10))

        assertEqual(pendingConflicts.peek().length, 1, 'conflict published')
        assertEqual(pendingConflicts.peek()[0].field, 'text', 'text field')
        assertEqual(memory.writes.length, 0, 'nothing written before the choice')

        await resolveConflicts([{ nodeId: 'a', field: 'text', chosenSide: 'local' }])
        const result = await savePromise

        assertEqual(memory.writes.length, 1, 'resolved document written')
        assertEqual(result.nodes.find(n => n.id === 'a')?.text, 'Local text', 'local choice applied')
        assertEqual(live('a'), 'Local text', 'live outline resolved')
        assertEqual(pendingConflicts.peek().length, 0, 'conflict dialog closed')
        assertEqual(pendingMergedDoc.peek(), null, 'partial cleared')
    })

    it('re-reads and merges if the stored document moved while the dialog was open', async () => {
        const initial = doc('Alpha', 'Beta')
        load(initial)
        coordinator.setBase(initial)
        const memory = memoryStore(initial)

        edit('a', 'Local text')
        memory.set(doc('Remote text', 'Beta'))
        const savePromise = coordinator.write(memory.store)
        await new Promise(resolve => setTimeout(resolve, 10))
        assert(pendingConflicts.peek().length > 0, 'conflict open')

        // Another tab changes a different node while the modal waits.
        memory.set(doc('Remote text', 'Beta moved'))
        await resolveConflicts([{ nodeId: 'a', field: 'text', chosenSide: 'local' }])
        const result = await savePromise

        assertEqual(result.nodes.find(n => n.id === 'a')?.text, 'Local text', 'choice')
        assertEqual(result.nodes.find(n => n.id === 'b')?.text, 'Beta moved', 'later other-tab edit preserved')
    })
})
