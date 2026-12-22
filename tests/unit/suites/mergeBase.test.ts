import { describe, it } from 'bun:test'
// Snapshot three-way merge (multi-tab per-write locking): unlike the timestamp
// baseline merge used by sync, the base document tells which fields each side
// changed. Different fields on the same node merge cleanly; same-field edits
// conflict; additions survive; deletion loses to a modified copy.
import { mergeWithBase } from '../../../source/js/merge.js'
import type { OutlineDoc, OutlineNode } from '../../../source/js/model.js'
import { assert, assertEqual } from '../testing.js'

function node(overrides: Partial<OutlineNode> & { id: string }): OutlineNode {
    return {
        parentId: 'root',
        text: '',
        description: '',
        children: [],
        open: true,
        lastModified: 0,
        ...overrides
    }
}

function doc(nodes: OutlineNode[]): OutlineDoc {
    return { modelVersion: 'v1', dataVersion: 1, nodes }
}

function base(): OutlineDoc {
    return doc([
        node({ id: 'root', parentId: null, children: ['a', 'b'] }),
        node({ id: 'a', text: 'Alpha' }),
        node({ id: 'b', text: 'Beta' })
    ])
}

function withNodes(baseDoc: OutlineDoc, ...updates: OutlineNode[]): OutlineDoc {
    const byId = new Map(baseDoc.nodes.map(entry => [entry.id, { ...entry }]))
    for (const update of updates) byId.set(update.id, update)
    return { ...baseDoc, nodes: [...byId.values()] }
}

describe('mergeWithBase - clean merges', () => {

    it('keeps edits to different nodes on each side', () => {
        const original = base()
        const local = withNodes(original, node({ id: 'a', text: 'Alpha local' }))
        const stored = withNodes(original, node({ id: 'b', text: 'Beta stored' }))

        const result = mergeWithBase(original, local, stored)

        assertEqual(result.kind, 'merged', 'no conflict')
        if (result.kind !== 'merged') return
        assertEqual(result.doc.nodes.find(n => n.id === 'a')?.text, 'Alpha local', 'local node edit kept')
        assertEqual(result.doc.nodes.find(n => n.id === 'b')?.text, 'Beta stored', 'stored node edit kept')
    })

    it('auto-merges different fields changed on the same node', () => {
        const original = base()
        const local = withNodes(original, node({ id: 'a', text: 'Alpha', description: 'Local description' }))
        const stored = withNodes(original, node({ id: 'a', text: 'Alpha', done: false }))

        const result = mergeWithBase(original, local, stored)

        assertEqual(result.kind, 'merged', 'different fields merge')
        if (result.kind !== 'merged') return
        const merged = result.doc.nodes.find(n => n.id === 'a')
        assertEqual(merged?.description, 'Local description', 'local field kept')
        assertEqual(merged?.done, false, 'stored field kept')
    })

    it('carries local document metadata', () => {
        const original = { ...base(), dataVersion: 7 }
        const local = { ...original, dataVersion: 11 }
        const stored = { ...original, dataVersion: 3 }

        const result = mergeWithBase(original, local, stored)
        assertEqual(result.kind, 'merged', 'no changes')
        if (result.kind !== 'merged') return
        assertEqual(result.doc.dataVersion, 11, 'local dataVersion carried')
    })

    it('keeps additions made on both sides', () => {
        const original = base()
        const local = doc([
            node({ id: 'root', parentId: null, children: ['a', 'b'] }),
            node({ id: 'a', text: 'Alpha', children: ['local-only'] }),
            node({ id: 'b', text: 'Beta' }),
            node({ id: 'local-only', text: 'Local node' })
        ])
        const stored = doc([
            node({ id: 'root', parentId: null, children: ['a', 'b'] }),
            node({ id: 'a', text: 'Alpha' }),
            node({ id: 'b', text: 'Beta', children: ['stored-only'] }),
            node({ id: 'stored-only', text: 'Stored node' })
        ])

        const result = mergeWithBase(original, local, stored)
        assertEqual(result.kind, 'merged', 'additions under different parents merge')
        if (result.kind !== 'merged') return
        const ids = result.doc.nodes.map(n => n.id)
        assert(ids.includes('local-only'), 'local addition kept')
        assert(ids.includes('stored-only'), 'stored addition kept')
        const aChildren = result.doc.nodes.find(n => n.id === 'a')?.children ?? []
        const bChildren = result.doc.nodes.find(n => n.id === 'b')?.children ?? []
        assert(aChildren.includes('local-only'), 'local parent list updated')
        assert(bChildren.includes('stored-only'), 'stored parent list updated')
    })

    it('both sides adding to the same parent conflicts on its children', () => {
        const original = base()
        const local = doc([
            node({ id: 'root', parentId: null, children: ['a', 'b', 'local-only'] }),
            node({ id: 'a', text: 'Alpha' }),
            node({ id: 'b', text: 'Beta' }),
            node({ id: 'local-only', text: 'Local node' })
        ])
        const stored = doc([
            node({ id: 'root', parentId: null, children: ['a', 'b', 'stored-only'] }),
            node({ id: 'a', text: 'Alpha' }),
            node({ id: 'b', text: 'Beta' }),
            node({ id: 'stored-only', text: 'Stored node' })
        ])

        const result = mergeWithBase(original, local, stored)
        assertEqual(result.kind, 'conflict', 'concurrent sibling additions conflict')
        if (result.kind !== 'conflict') return
        assert(result.conflicts.some(c => c.nodeId === 'root' && c.field === 'children'), 'children conflict')
    })
})

describe('mergeWithBase - conflicts', () => {

    it('same field changed differently on both sides conflicts', () => {
        const original = base()
        const local = withNodes(original, node({ id: 'a', text: 'Local text' }))
        const stored = withNodes(original, node({ id: 'a', text: 'Stored text' }))

        const result = mergeWithBase(original, local, stored)
        assertEqual(result.kind, 'conflict', 'same field conflicts')
        if (result.kind !== 'conflict') return
        assertEqual(result.conflicts.length, 1, 'one conflict field')
        assertEqual(result.conflicts[0].nodeId, 'a', 'node id')
        assertEqual(result.conflicts[0].field, 'text', 'field')
        assertEqual(result.conflicts[0].localValue, 'Local text', 'local value')
        assertEqual(result.conflicts[0].remoteValue, 'Stored text', 'stored value')
    })

    it('the same change on both sides is not a conflict', () => {
        const original = base()
        const local = withNodes(original, node({ id: 'a', text: 'Same new text' }))
        const stored = withNodes(original, node({ id: 'a', text: 'Same new text' }))

        const result = mergeWithBase(original, local, stored)
        assertEqual(result.kind, 'merged', 'same value clean')
    })

    it('open uses last-writer-wins, never conflicts', () => {
        const original = base()
        const local = withNodes(original, node({ id: 'a', open: false, lastModified: 200 }))
        const stored = withNodes(original, node({ id: 'a', open: true, lastModified: 100 }))

        const result = mergeWithBase(original, local, stored)
        assertEqual(result.kind, 'merged', 'collapse never conflicts')
        if (result.kind !== 'merged') return
        assertEqual(result.doc.nodes.find(n => n.id === 'a')?.open, false, 'newer close wins')
    })
})

describe('mergeWithBase - presence', () => {

    it('deletion wins over an unchanged copy', () => {
        const original = base()
        const local = { ...original, nodes: original.nodes.filter(n => n.id !== 'b').map(n => n.id === 'root' ? { ...n, children: ['a'] } : n) }
        const stored = withNodes(original)

        const result = mergeWithBase(original, local, stored)
        assertEqual(result.kind, 'merged', 'no conflict')
        if (result.kind !== 'merged') return
        assert(!result.doc.nodes.some(n => n.id === 'b'), 'deleted node remains deleted')
    })

    it('a modified copy survives the other side deletion and is reattached', () => {
        const original = base()
        const local = withNodes(original, node({ id: 'b', text: 'Beta modified' }))
        const stored = { ...original, nodes: original.nodes.filter(n => n.id !== 'b').map(n => n.id === 'root' ? { ...n, children: ['a'] } : n) }

        const result = mergeWithBase(original, local, stored)
        assertEqual(result.kind, 'merged', 'modification beats deletion')
        if (result.kind !== 'merged') return
        assertEqual(result.doc.nodes.find(n => n.id === 'b')?.text, 'Beta modified', 'modified node kept')
        const rootChildren = result.doc.nodes.find(n => n.id === 'root')?.children ?? []
        assert(rootChildren.includes('b'), 'parent list restored')
    })

    it('drops an orphan node whose parent is gone', () => {
        const original = base()
        const local = doc([
            node({ id: 'root', parentId: null, children: ['a', 'orphan'] }),
            node({ id: 'a', text: 'Alpha' }),
            node({ id: 'orphan', parentId: 'missing', text: 'Orphan' })
        ])
        const stored = withNodes(original)

        const result = mergeWithBase(original, local, stored)
        assertEqual(result.kind, 'merged', 'tree repair')
        if (result.kind !== 'merged') return
        assert(!result.doc.nodes.some(n => n.id === 'orphan'), 'orphan dropped')
    })
})
