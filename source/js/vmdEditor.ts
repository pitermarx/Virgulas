import { parseVmdTree, vmdNodeId, writeVmd } from './docCodec.js'
import type { Node, NodeInput } from './node.js'
import type { OutlineDoc } from './model.js'
import { log } from './utils.js'

// The VMD editing surface over the live model:
//   - getVMD serialises a node's subtree through the shared writer.
//   - insertVMD inserts a pasted VMD tree before an existing node (moving that
//     node and its subtree down) after parsing with the codec's pure parser;
//     a plain-text paste never reaches this path.
//   - setRootVMD replaces the zoom root's children with a whole VMD document
//     after parsing it first, so an invalid document never touches the tree.
//
// Everything shared (the node map, zoom, CRUD, serialize/deserialize for the
// revert-on-error paths, the dirty counter) is injected by outline.ts, which
// remains the single owner of the document state.

export interface VmdEditorContext {
    map: Map<string, Node>
    rootNodeId: string
    zoomId: { readonly value: string }
    addChild: (parentId?: string, data?: NodeInput, previousSiblingId?: string | false) => Node | undefined
    deleteNode: (id: string, force?: boolean) => void
    serialize: () => string
    deserialize: (json: string) => void
    markDirty: () => void
}

export function createVmdEditor(ctx: VmdEditorContext) {
    const { map, rootNodeId, zoomId, addChild, deleteNode, serialize, deserialize, markDirty } = ctx

    function getVMD(nodeId: string, level = 0): string {
        // The writer is shared with vmdCodec (docCodec.ts): the root is a
        // container and is not rendered, so its children start at level 0.
        return writeVmd(nodeId, id => map.get(id)?.peek(), nodeId === rootNodeId || level < 0 ? -1 : level)
    }

    /** Append a VMD-parsed child, preferring the stable positional ID shared
     * with vmdCodec (see vmdNodeId there). */
    function addVmdChild(parentId: string, nodeData: NodeInput, siblingIndex: number, previousSiblingId: string | false): Node | undefined {
        const stable = addChild(parentId, { ...nodeData, id: vmdNodeId(parentId, siblingIndex) }, previousSiblingId)
        if (stable) return stable
        // The positional ID can only be taken if the same VMD was parsed into a
        // subtree that still holds it. Fall back to a fresh ID so the rest of the
        // document still parses instead of aborting.
        return addChild(parentId, nodeData, previousSiblingId)
    }

    /**
     * Insert a parsed VMD tree before `beforeNodeId`, keeping that node and
     * its subtree intact below the pasted nodes. Parsing happens first, so an
     * invalid fragment leaves the document untouched.
     */
    function insertVMD(text: string, beforeNodeId: string): boolean {
        if (beforeNodeId === rootNodeId) {
            log('Cannot insert VMD before root node, skipping')
            return false
        }
        const target = map.get(beforeNodeId)
        if (!target) {
            log('Node not found, cannot insert VMD')
            return false
        }
        const parent = target.parentId ? map.get(target.parentId) : undefined
        if (!parent) {
            log('Parent node not found, cannot insert VMD')
            return false
        }

        let parsedDoc: OutlineDoc
        try {
            parsedDoc = parseVmdTree(text)
        } catch (error) {
            log('Error parsing VMD, document left unchanged', error)
            return false
        }
        const byId = new Map(parsedDoc.nodes.map(node => [node.id, node]))
        const parsedRoot = byId.get('root')
        if (!parsedRoot) return false

        const replay = (parentId: string, parsedParentId: string, previousStart: string | false): boolean => {
            let previous = previousStart
            let createdAny = false
            const parsedParent = byId.get(parsedParentId)
            for (const parsedChildId of parsedParent?.children ?? []) {
                const parsedChild = byId.get(parsedChildId)
                if (!parsedChild) continue
                const created = addChild(parentId, {
                    text: parsedChild.text,
                    description: parsedChild.description,
                    done: parsedChild.done ?? null,
                    open: parsedChild.open ?? true
                }, previous)
                if (!created) continue
                createdAny = true
                replay(created.id, parsedChildId, false)
                previous = created.id
            }
            return createdAny
        }

        const siblings = parent.children.peek()
        const targetIndex = siblings.indexOf(beforeNodeId)
        const previousSibling: string | false = targetIndex > 0 ? siblings[targetIndex - 1] : false
        const inserted = replay(parent.id, parsedRoot.id, previousSibling)
        if (inserted) markDirty()
        return inserted
    }

    function setRootVMD(text: string) {
        const root = map.get(zoomId.value)
        if (!root) return

        // Parse first: an invalid VMD leaves the live document untouched. The
        // parser is the codec's (docCodec.parseVmdTree), so File import and the
        // root editor cannot disagree about the format.
        let parsedDoc: OutlineDoc
        try {
            parsedDoc = parseVmdTree(text)
        } catch (error) {
            log('Error parsing root VMD, document left unchanged', error)
            throw new Error('Invalid VMD: each description line must belong to a node.')
        }

        const serializedBeforeChange = serialize()
        try {
            const byId = new Map(parsedDoc.nodes.map(node => [node.id, node]))
            const parsedRoot = byId.get('root')!

            // Delete all existing children of the zoom root, then replay the
            // parsed tree onto it through addChild so IDs, open/done state and
            // the dirty counter keep the live-model semantics.
            const existingChildren = [...root.children.peek()]
            existingChildren.forEach(id => deleteNode(id, true))

            const appendParsed = (parentId: string, parsedParentId: string) => {
                const parsedParent = byId.get(parsedParentId)!
                for (const parsedChildId of parsedParent.children || []) {
                    const parsedChild = byId.get(parsedChildId)!
                    const siblings = map.get(parentId)!.children.peek()
                    const previousSiblingId = siblings[siblings.length - 1]
                    const newNode = addVmdChild(parentId, {
                        text: parsedChild.text,
                        description: parsedChild.description,
                        done: parsedChild.done ?? null,
                        open: parsedChild.open ?? true
                    }, siblings.length, previousSiblingId)
                    if (newNode) appendParsed(newNode.id, parsedChildId)
                }
            }
            appendParsed(root.id, parsedRoot.id)

            markDirty()
        } catch (error) {
            log('Error parsing root VMD, reverting to previous state', error)
            deserialize(serializedBeforeChange)
            throw new Error('Invalid VMD: each description line must belong to a node.')
        }
    }

    return { getVMD, insertVMD, setRootVMD }
}
