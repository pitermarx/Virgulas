import { describe, it, beforeEach } from 'bun:test'
import outline from "../../../source/js/outline.js"
import { CorruptDocumentError } from "../../../source/js/outline.js"
import { UnsupportedVersionError } from "../../../source/js/crypto2.js"
import { assert, assertEqual } from '../testing.js'

// ─── harness ──────────────────────────────────────────────────────────────────

beforeEach(() => outline.reset())

function addChild(...args: Parameters<typeof outline.addChild>) {
  return outline.addChild(...args)!
}

function assertChildren(nodeId: string, expectedIds: string[]) {
  const node = outline.get(nodeId)!
  assert(node !== undefined, `Node ${nodeId} should exist`)
  assertEqual(
    JSON.stringify(node.children.peek()),
    JSON.stringify(expectedIds),
    `Children of "${nodeId}"`
  )
}

// Outline tests execute at module load time. This helper streams those completed
// results incrementally so the UI can render progress in a reactive way.

// ─── helpers ──────────────────────────────────────────────────────────────────

// root → [A, B, C],  B → [D, E]
function buildTree() {
  addChild('root', { id: 'A', text: 'A' })
  addChild('root', { id: 'B', text: 'B' })
  addChild('root', { id: 'C', text: 'C' })
  addChild('B', { id: 'D', text: 'D' })
  addChild('B', { id: 'E', text: 'E' })
}

// ─── tests ────────────────────────────────────────────────────────────────────

const fixture = JSON.stringify({
  modelVersion: 'v1',
  dataVersion: 10,
  nodes: [
    { id: 'root', parentId: null, text: '', description: '', children: ['A', 'B'], open: true },
    { id: 'A', parentId: 'root', text: 'Alpha', description: 'desc A', children: [], open: false },
    { id: 'B', parentId: 'root', text: 'Beta', description: '', children: ['C'], open: true },
    { id: 'C', parentId: 'B', text: 'Gamma', description: '', children: [], open: true }
  ]
})
async function checkVersion(version: number, fn: () => any) {
  fn()
  assert(outline.isDirty, "Outline should be dirty after change")
  // wait for debounced version update
  await new Promise(resolve => setTimeout(resolve, 20))
  assert(!outline.isDirty, "Outline should not be dirty after version update")
  assertEqual(outline.version.peek(), version, `Version should be ${version}`)
}
// tree for this section: root → [A, B, C],  A → [D, E]
function buildNavTree() {
  addChild('root', { id: 'A', text: 'A' })
  addChild('root', { id: 'B', text: 'B' })
  addChild('root', { id: 'C', text: 'C' })
  addChild('A', { id: 'D', text: 'D' })
  addChild('A', { id: 'E', text: 'E' })
}
function vmdAllIds(): string[] {
  const ids: string[] = []
  function visit(id: string) {
    const node = outline.get(id)
    if (!node) return
    if (id !== 'root') ids.push(id)
    for (const child of node.children.peek()) visit(child)
  }
  visit('root')
  return ids
}

describe("Root node", () => {

  it("getRoot() and get('root') return the same instance", () => {
    assert(outline.getRoot()! === outline.get('root')!, "Should be same reference")
  })

  it("Root node has id 'root'", () => {
    assertEqual(outline.getRoot()!.id, 'root', "Root id")
  })

  it("Root node starts with no children", () => {
    assertChildren('root', [])
  })

  it("peek() returns a plain object, not the node itself", () => {
    const root = outline.getRoot()!
    const peeked = root.peek()
    assert((peeked as unknown) !== root, "peek() should return a new object")
    assert(typeof peeked === 'object', "peek() should return an object")
    assertEqual(peeked.id, 'root', "peek().id should be 'root'")
  })

  it("Two peek() calls return distinct objects", () => {
    const root = outline.getRoot()!
    assert(root.peek() !== root.peek(), "Each peek() call should produce a new object")
  })

  it("Cannot delete root node", () => {
    outline.deleteNode('root')
    assert(outline.getRoot()! !== undefined, "Root should still exist after attempted delete")
  })

})

describe("Adding nodes", () => {

  it("addChild returns the created node", () => {
    const node = addChild('root')
    assert(node !== undefined, "Should return a node")
    assert(node.id !== undefined, "Node should have an id")
  })

  it("New node has correct parentId", () => {
    const node = addChild('root')
    assertEqual(node.parentId, 'root', "parentId should be 'root'")
  })

  it("New node appears in parent's children", () => {
    const node = addChild('root')
    assert(outline.getRoot()!.children.peek().includes(node.id), "Root children should include new node")
  })

  it("addChild with explicit id, text, description, open", () => {
    const node = addChild('root', { id: 'X', text: 'hello', description: 'desc', open: false })
    assertEqual(node.id, 'X', "id")
    assertEqual(node.text.peek(), 'hello', "text")
    assertEqual(node.description.peek(), 'desc', "description")
    assertEqual(node.open.peek(), false, "open")
  })

  it("addChild to non-root parent", () => {
    addChild('root', { id: 'P' })
    const child = addChild('P', { id: 'CH' })
    assertEqual(child.parentId, 'P', "Child parentId should be 'P'")
    assertChildren('P', ['CH'])
  })

  it("Multiple children added in order", () => {
    addChild('root', { id: 'A' })
    addChild('root', { id: 'B' })
    addChild('root', { id: 'C' })
    assertChildren('root', ['A', 'B', 'C'])
  })
})

describe("Deleting nodes", () => {

  it("deleteNode removes node from map", () => {
    buildTree()
    outline.deleteNode('A')
    assert(outline.get('A')! === undefined, "Node A should be gone")
  })

  it("deleteNode removes node from parent's children", () => {
    buildTree()
    outline.deleteNode('A')
    assert(!outline.getRoot()!.children.peek().includes('A'), "Root should not include A")
  })

  it("deleteNode recursively removes descendants", () => {
    buildTree()
    outline.deleteNode('B')
    assert(outline.get('B')! === undefined, "B should be gone")
    assert(outline.get('D')! === undefined, "D (child of B) should be gone")
    assert(outline.get('E')! === undefined, "E (child of B) should be gone")
  })

  it("deleteNode does not affect siblings", () => {
    buildTree()
    outline.deleteNode('B')
    assert(outline.get('A')! !== undefined, "A should still exist")
    assert(outline.get('C')! !== undefined, "C should still exist")
    assertChildren('root', ['A', 'C'])
  })

  it("Deleting a non-existent node is a no-op", () => {
    buildTree()
    outline.deleteNode('nonexistent')
    // no error thrown
  })

})

describe("Updating nodes", () => {

  it("updateNode changes text", () => {
    buildTree()
    outline.updateNode('A', { text: 'updated' })
    assertEqual(outline.get('A')!.text.peek(), 'updated', "Text should be updated")
  })

  it("updateNode changes description", () => {
    buildTree()
    outline.updateNode('A', { description: 'a desc' })
    assertEqual(outline.get('A')!.description.peek(), 'a desc', "Description should be updated")
  })

  it("updateNode with only text leaves description unchanged", () => {
    addChild('root', { id: 'A', description: 'keep me' })
    outline.updateNode('A', { text: 'new text' })
    assertEqual(outline.get('A')!.description.peek(), 'keep me', "Description should be unchanged")
  })

  it("updateNode with only description leaves text unchanged", () => {
    addChild('root', { id: 'A', text: 'keep me' })
    outline.updateNode('A', { description: 'new desc' })
    assertEqual(outline.get('A')!.text.peek(), 'keep me', "Text should be unchanged")
  })

})

describe("toggleOpen", () => {

  it("toggleOpen flips open from true to false", () => {
    addChild('root', { id: 'A', open: true })
    outline.toggleOpen('A')
    assertEqual(outline.get('A')!.open.peek(), false, "Should be false after toggle")
  })

  it("toggleOpen flips open from false to true", () => {
    addChild('root', { id: 'A', open: false })
    outline.toggleOpen('A')
    assertEqual(outline.get('A')!.open.peek(), true, "Should be true after toggle")
  })

  it("toggleOpen twice restores original value", () => {
    addChild('root', { id: 'A', open: true })
    outline.toggleOpen('A')
    outline.toggleOpen('A')
    assertEqual(outline.get('A')!.open.peek(), true, "Should be back to true")
  })

})

describe("moveUp / moveDown", () => {

  it("moveUp swaps node with previous sibling", () => {
    buildTree()
    outline.moveUp('B')
    assertChildren('root', ['B', 'A', 'C'])
  })

  it("moveUp of first sibling moves node before parent in grandparent", () => {
    buildTree()
    // D is the first child of B; B is at index 1 in root → [A, B, C]
    outline.moveUp('D')
    // D should now be in root before B: [A, D, B, C], B's children: [E]
    assertChildren('root', ['A', 'D', 'B', 'C'])
    assertChildren('B', ['E'])
    assertEqual(outline.get('D')!.parentId, 'root', "D should be re-parented to root")
  })

  it("moveUp of first root child is a no-op", () => {
    buildTree()
    outline.moveUp('A') // A is first child of root, root has no parent
    assertChildren('root', ['A', 'B', 'C'])
  })

  it("moveDown swaps node with next sibling", () => {
    buildTree()
    outline.moveDown('B')
    assertChildren('root', ['A', 'C', 'B'])
  })

  it("moveDown of last sibling moves node after parent in grandparent", () => {
    buildTree()
    // E is the last child of B; B is at index 1 in root → [A, B, C]
    outline.moveDown('E')
    // E should now be in root after B: [A, B, E, C], B's children: [D]
    assertChildren('root', ['A', 'B', 'E', 'C'])
    assertChildren('B', ['D'])
    assertEqual(outline.get('E')!.parentId, 'root', "E should be re-parented to root")
  })

  it("moveDown of last root child is a no-op", () => {
    buildTree()
    outline.moveDown('C') // C is last child of root, root has no parent
    assertChildren('root', ['A', 'B', 'C'])
  })

})

describe("indent / outdent", () => {

  it("indent makes node a child of its previous sibling", () => {
    buildTree()
    // indent C → C becomes last child of B
    outline.indent('C')
    assertChildren('root', ['A', 'B'])
    assertChildren('B', ['D', 'E', 'C'])
    assertEqual(outline.get('C')!.parentId, 'B', "C should be re-parented to B")
  })

  it("indent first child is a no-op", () => {
    buildTree()
    outline.indent('A') // A has no previous sibling
    assertChildren('root', ['A', 'B', 'C'])
    assertEqual(outline.get('A')!.parentId, 'root', "A's parent should be unchanged")
  })

  it("outdent moves node to grandparent after its parent", () => {
    buildTree()
    // D is child of B, B is at index 1 in root → [A, B, C]
    outline.outdent('D')
    assertChildren('root', ['A', 'B', 'D', 'C'])
    assertEqual(outline.get('D')!.parentId, 'root', "D should be re-parented to root")
    assertChildren('D', ['E'])
  })

  it("outdent second child also positions correctly", () => {
    buildTree()
    outline.outdent('E')
    assertChildren('root', ['A', 'B', 'E', 'C'])
    assertChildren('B', ['D'])
  })

  it("outdent root child is a no-op", () => {
    buildTree()
    outline.outdent('A') // A's parent is root, root has no parent
    assertChildren('root', ['A', 'B', 'C'])
    assertEqual(outline.get('A')!.parentId, 'root', "A's parent should be unchanged")
  })

})

describe("Serialize", () => {

  it("serialize produces valid JSON", () => {
    buildTree()
    const json = outline.serialize()
    const parsed = JSON.parse(json) // throws on invalid JSON
    assert(parsed !== null, "Parsed result should not be null")
  })

  it("serialized output contains modelVersion, dataVersion, nodes", () => {
    buildTree()
    const parsed = JSON.parse(outline.serialize())
    assert('modelVersion' in parsed, "Should have modelVersion")
    assert('dataVersion' in parsed, "Should have dataVersion")
    assert('nodes' in parsed, "Should have nodes")
  })

  it("serialize pretty produces indented output", () => {
    addChild('root', { id: 'A' })
    const pretty = outline.serialize(true)
    assert(pretty.includes('\n'), "Pretty JSON should have newlines")
    assert(pretty.includes('  '), "Pretty JSON should have indentation")
  })

  it("serialize includes all nodes", () => {
    buildTree()
    const parsed = JSON.parse(outline.serialize())
    const ids = parsed.nodes.map((n: any) => n.id);
    ['root', 'A', 'B', 'C', 'D', 'E'].forEach(id => {
      assert(ids.includes(id), `Serialized output should include node ${id}`)
    })
  })

  it("root node serialized with null parentId", () => {
    const parsed = JSON.parse(outline.serialize())
    assert(!parsed.nodes.find((n: any) => n.id === 'root').parentId, "Root parentId should be null or undefined in serialized output")
  })

  it("serialize round-trip preserves open state", () => {
    addChild('root', { id: 'A', open: false })
    addChild('root', { id: 'B', open: true })
    const parsed = JSON.parse(outline.serialize())
    assertEqual(parsed.nodes.find((n: any) => n.id === 'A').open, false, "Node A open should be false")
    assertEqual(parsed.nodes.find((n: any) => n.id === 'B').open, undefined, "Node B open should be undefined (true is default)")
  })

})

describe("Deserialize", () => {


  it("Deserialize restores nodes", () => {
    outline.deserialize(fixture)
    assert(outline.get('A')! !== undefined, "A should exist")
    assert(outline.get('B')! !== undefined, "B should exist")
    assert(outline.get('C')! !== undefined, "C should exist")
  })

  it("Deserialize restores text and description", () => {
    outline.deserialize(fixture)
    assertEqual(outline.get('A')!.text.peek(), 'Alpha', "A text")
    assertEqual(outline.get('A')!.description.peek(), 'desc A', "A description")
  })

  it("Deserialize restores open state", () => {
    outline.deserialize(fixture)
    assertEqual(outline.get('A')!.open.peek(), false, "A open")
    assertEqual(outline.get('B')!.open.peek(), true, "B open")
  })

  it("Deserialize restores parent-child relationships", () => {
    outline.deserialize(fixture)
    assertChildren('root', ['A', 'B'])
    assertChildren('B', ['C'])
    assertEqual(outline.get('C')!.parentId, 'B', "C parentId")
  })

  outline.dirtyDebounceTimeout = 10 // speed up tests that check dirty state after deserialize

  it("Deserialize restores dataVersion", async () => {
    outline.deserialize(fixture)
    assert(!outline.isDirty, "Outline should not be dirty after deserialize")
    // wait for debounced version update
    await new Promise(resolve => setTimeout(resolve, 20))
    assert(!outline.isDirty, "Outline should not be dirty after deserialize")
    assertEqual(outline.version.peek(), 10, `Version should be 10`)
  })

  it("Deserialize throws on wrong modelVersion", () => {
    let error: unknown
    try {
      outline.deserialize(JSON.stringify({ modelVersion: 'v99', nodes: { root: {} } }))
    } catch (caught) {
      error = caught
    }
    assert(error instanceof UnsupportedVersionError, "Unknown modelVersion should have a typed unsupported-version error")
  })

  it("Deserialize throws on missing root node", () => {
    let error: unknown
    try {
      outline.deserialize(JSON.stringify({ modelVersion: 'v1', nodes: { X: {} } }))
    } catch (caught) {
      error = caught
    }
    assert(error instanceof CorruptDocumentError, "A missing root should have a typed corruption error")
  })

  it("Deserialize classifies invalid JSON without replacing the existing outline", () => {
    outline.reset()
    outline.addChild('root', { id: 'preserved', text: 'Preserved' })
    let error: unknown
    try {
      outline.deserialize('{')
    } catch (caught) {
      error = caught
    }
    assert(error instanceof CorruptDocumentError, "Invalid JSON should have a typed corruption error")
    assertEqual(outline.get('preserved')?.text.peek(), 'Preserved', "Invalid JSON should not reset the existing outline")
  })

  it("Deserialize skips node with invalid parentId", () => {
    const data = JSON.stringify({
      modelVersion: 'v1',
      dataVersion: 0,
      nodes: [
        { id: 'root', parentId: null, text: '', description: '', children: [], open: true },
        { id: 'orphan', parentId: 'nonexistent', text: 'orphan', description: '', children: [], open: true }
      ]
    })
    outline.deserialize(data)
    assert(outline.get('orphan')! === undefined, "Orphan node should be skipped")
  })

  it("Deserialize falls back to valid root children when the root is invalid", () => {
    const data = JSON.stringify({
      modelVersion: 'v1',
      dataVersion: 0,
      nodes: [
        { id: 'root', parentId: 'missing', text: '', description: '' },
        { id: 'A', parentId: 'root', text: 'A', description: '', children: [] }
      ]
    })
    outline.deserialize(data)
    assertChildren('root', ['A'])
  })

  it("Deserialize skips child whose parentId does not match", () => {
    // B claims to have child C, but C's parentId is 'root', not 'B'
    const data = JSON.stringify({
      modelVersion: 'v1',
      dataVersion: 0,
      nodes: [
        { id: 'root', parentId: null, text: '', description: '', children: ['B'], open: true },
        { id: 'B', parentId: 'root', text: 'B', description: '', children: ['C'], open: true },
        { id: 'C', parentId: 'root', text: 'C', description: '', children: [], open: true }
      ]
    })
    outline.deserialize(data)
    assertChildren('B', [])
  })

  it("Deserialize deduplicates repeated child references", () => {
    const data = JSON.stringify({
      modelVersion: 'v1',
      dataVersion: 0,
      nodes: [
        { id: 'root', parentId: null, text: '', description: '', children: ['A', 'A'], open: true },
        { id: 'A', parentId: 'root', text: 'A', description: '', children: [], open: true }
      ]
    })
    outline.deserialize(data)
    assertChildren('root', ['A'])
  })

  it("Deserialize skips self-referential child", () => {
    const data = JSON.stringify({
      modelVersion: 'v1',
      dataVersion: 0,
      nodes: [
        { id: 'root', parentId: null, text: '', description: '', children: ['A'], open: true },
        { id: 'A', parentId: 'root', text: 'A', description: '', children: ['A'], open: true }
      ]
    })
    outline.deserialize(data)
    assertChildren('A', [])
  })

  it("Full serialize → deserialize round-trip", () => {
    buildTree()
    outline.updateNode('A', { text: 'Alfa', description: 'first' })
    outline.toggleOpen('B')
    const json = outline.serialize()
    outline.reset()
    outline.deserialize(json)
    assertEqual(outline.get('A')!.text.peek(), 'Alfa', "A text after round-trip")
    assertEqual(outline.get('A')!.description.peek(), 'first', "A description after round-trip")
    assertEqual(outline.get('B')!.open.peek(), false, "B open after round-trip")
    assertChildren('root', ['A', 'B', 'C'])
    assertChildren('B', ['D', 'E'])
  })

  it("Serialize-deserialize preserves reordered root children", () => {
    buildTree()
    outline.moveUp('C')
    const json = outline.serialize()
    outline.reset()
    outline.deserialize(json)
    assertChildren('root', ['A', 'C', 'B'])
  })

  it("Deserialize appends root children missing from the stored order", () => {
    buildTree()
    const document = JSON.parse(outline.serialize())
    const root = document.nodes.find((node: any) => node.id === 'root')
    root.children = ['C', 'A']
    outline.reset()
    outline.deserialize(JSON.stringify(document))
    assertChildren('root', ['C', 'A', 'B'])
  })

})

// The storage seam consumes OutlineDoc values, never serialized text:
// snapshot() is the model-side producer and load() the model-side consumer.
// Text only exists inside the codecs (jsonCodec / vmdCodec).
describe("snapshot / load", () => {

  it("snapshot returns a document value with modelVersion, dataVersion and nodes", () => {
    buildTree()
    const doc = outline.snapshot()
    assertEqual(doc.modelVersion, 'v1', "modelVersion")
    assertEqual(doc.dataVersion, outline.version.peek(), "dataVersion")
    assert(Array.isArray(doc.nodes), "nodes should be an array")
    assert(doc.nodes.some(node => node.id === 'root'), "snapshot should include the root")
  })

  it("snapshot matches the JSON payload of serialize", () => {
    buildTree()
    outline.updateNode('A', { text: 'Alfa', description: 'first' })
    outline.toggleOpen('B')
    assertEqual(JSON.stringify(outline.snapshot()), outline.serialize(), "snapshot and serialize must agree")
  })

  it("snapshot captures text, description, open state and child order", () => {
    buildTree()
    outline.updateNode('A', { text: 'Alfa', description: 'first' })
    outline.toggleOpen('B')
    outline.moveUp('C')
    const doc = outline.snapshot()
    const byId = (id: string) => doc.nodes.find(node => node.id === id)!
    assertEqual(byId('A').text, 'Alfa', "A text")
    assertEqual(byId('A').description, 'first', "A description")
    assertEqual(byId('B').open, false, "B open")
    assertEqual(JSON.stringify(byId('root').children), JSON.stringify(['A', 'C', 'B']), "root child order")
    assertEqual(JSON.stringify(byId('B').children), JSON.stringify(['D', 'E']), "B children")
  })

  it("snapshot is a value: mutating it does not touch the live outline", () => {
    buildTree()
    const doc = outline.snapshot()
    doc.nodes.find(node => node.id === 'root')!.children!.push('mutated')
    doc.nodes.find(node => node.id === 'A')!.text = 'mutated'
    assertChildren('root', ['A', 'B', 'C'])
    assertEqual(outline.get('A')!.text.peek(), 'A', "live text unchanged")
  })

  it("load restores a snapshot without going through JSON text", () => {
    buildTree()
    outline.updateNode('A', { text: 'Alfa', description: 'first' })
    outline.toggleOpen('B')
    const doc = outline.snapshot()
    outline.reset()
    outline.load(doc)
    assertEqual(outline.get('A')!.text.peek(), 'Alfa', "A text after load")
    assertEqual(outline.get('A')!.description.peek(), 'first', "A description after load")
    assertEqual(outline.get('B')!.open.peek(), false, "B open after load")
    assertChildren('root', ['A', 'B', 'C'])
    assertChildren('B', ['D', 'E'])
  })

  it("snapshot / load preserve task state and lastModified", () => {
    addChild('root', { id: 'A', text: 'Task' })
    outline.toggleDone('A') // null → false
    const doc = outline.snapshot()
    const before = doc.nodes.find(node => node.id === 'A')!
    assertEqual(before.done, false, "done: false is kept (not omitted as falsy)")
    assert(typeof before.lastModified === 'number' && before.lastModified > 0, "lastModified captured")

    outline.reset()
    outline.load(doc)
    const after = outline.snapshot().nodes.find(node => node.id === 'A')!
    assertEqual(after.done, false, "done survives the round-trip")
    assertEqual(after.lastModified, before.lastModified, "lastModified survives the round-trip")
  })

  it("load sanitises like deserialize (drops orphan nodes)", () => {
    outline.load({
      modelVersion: 'v1',
      dataVersion: 0,
      nodes: [
        { id: 'root', parentId: null, text: '', children: [] },
        { id: 'orphan', parentId: 'missing', text: 'orphan' }
      ]
    })
    assertEqual(outline.get('orphan'), undefined, "orphan should be skipped")
  })

  it("load throws on a wrong model version", () => {
    let error: unknown
    try {
      outline.load({ modelVersion: 'v99', dataVersion: 0, nodes: [{ id: 'root', text: '' }] })
    } catch (caught) {
      error = caught
    }
    assert(error instanceof UnsupportedVersionError, "Unknown modelVersion should have a typed unsupported-version error")
  })

  it("load throws on a document without a root node", () => {
    let error: unknown
    try {
      outline.load({ modelVersion: 'v1', dataVersion: 0, nodes: [{ id: 'X', text: 'X' }] })
    } catch (caught) {
      error = caught
    }
    assert(error instanceof CorruptDocumentError, "A missing root should have a typed corruption error")
  })

  it("load rejects a non-object document without replacing the existing outline", () => {
    outline.reset()
    outline.addChild('root', { id: 'preserved', text: 'Preserved' })
    let error: unknown
    try {
      outline.load(null as any)
    } catch (caught) {
      error = caught
    }
    assert(error instanceof CorruptDocumentError, "A non-object should have a typed corruption error")
    assertEqual(outline.get('preserved')?.text.peek(), 'Preserved', "Invalid document should not reset the existing outline")
  })

})

describe("dataVersion tracking", () => {

  it("Starts at 0 after reset", () => {
    assertEqual(outline.version.peek(), 0, "version should be 0")
  })

  it("addChild increments version", async () =>
    await checkVersion(1, () => addChild('root')))

  it("deleteNode increments version", async () => {
    addChild('root', { id: 'A' })
    const v = outline.version.peek()
    await checkVersion(v + 1, () => {
      outline.deleteNode('A')
      assert(outline.isDirty, "Outline should be dirty after deleteNode")
    })
  })

  it("updateNode increments version", async () => {
    addChild('root', { id: 'A' })
    const v = outline.version.peek()
    await checkVersion(v + 1, () => outline.updateNode('A', { text: 'x' }))
  })

  it("toggleOpen increments version", async () => {
    addChild('root', { id: 'A' })
    const v = outline.version.peek()
    await checkVersion(v + 1, () => outline.toggleOpen('A'))
  })

  it("moveUp increments version", async () => {
    buildTree()
    const v = outline.version.peek()
    await checkVersion(v + 1, () => outline.moveUp('B'))
  })

  it("indent increments version", async () => {
    buildTree()
    const v = outline.version.peek()
    await checkVersion(v + 1, () => outline.indent('C'))
  })

  })

describe("getVMD", () => {

  it("Flat list", () => {
    addChild('root', { id: 'A', text: 'Alpha' })
    addChild('root', { id: 'B', text: 'Beta' })
    const vmd = outline.getVMD()
    assertEqual(vmd, "- Alpha\n- Beta\n", "Flat VMD")
  })

  it("Nested list", () => {
    addChild('root', { id: 'A', text: 'A' })
    addChild('A', { id: 'B', text: 'B' })
    addChild('A', { id: 'C', text: 'C' })
    const vmd = outline.getVMD()
    assertEqual(vmd, "- A\n  - B\n  - C\n", "Nested VMD")
  })

  it("Collapsed node with children uses + bullet", () => {
    addChild('root', { id: 'A', text: 'A', open: false })
    addChild('A', { id: 'B', text: 'B' })
    const vmd = outline.getVMD()
    assertEqual(vmd, "+ A\n  - B\n", "Collapsed parent should use +")
  })

  it("Leaf node with open:false still uses - bullet", () => {
    addChild('root', { id: 'A', text: 'A', open: false })
    const vmd = outline.getVMD()
    assertEqual(vmd, "- A\n", "Leaf open:false should still use -")
  })

  it("Description lines are indented under their node", () => {
    addChild('root', { id: 'A', text: 'A', description: 'line one\nline two' })
    const vmd = outline.getVMD()
    assertEqual(vmd, "- A\n  line one\n  line two\n", "Description should be indented")
  })

  it("getVMD for a specific subtree", () => {
    buildTree()
    outline.updateNode('D', { text: 'D-text' })
    outline.updateNode('E', { text: 'E-text' })
    const vmd = outline.getVMD('B')
    assertEqual(vmd, "- B\n  - D-text\n  - E-text\n", "Subtree VMD should start from given node")
  })

})

describe("insertVMD", () => {

  it("inserts parsed nodes before the target and moves it down", () => {
    addChild('root', { id: 'P', text: 'P' })
    outline.insertVMD("- X\n- Y\n", 'P')
    const children = outline.getRoot()!.children.peek()
    assertEqual(children.length, 3, "existing node plus two inserted siblings")
    assertEqual(outline.get(children[0])!.text.peek(), 'X', "first pasted sibling")
    assertEqual(outline.get(children[1])!.text.peek(), 'Y', "second pasted sibling")
    assertEqual(children[2], 'P', "existing node moved down")
    assertEqual(outline.get('P')!.text.peek(), 'P', "existing node text preserved")
  })

  it("preserves the existing node's children when a tree is pasted", () => {
    addChild('root', { id: 'P', text: 'P' })
    addChild('P', { id: 'OLD', text: 'Old child' })
    outline.insertVMD("+ Closed\n  - child\n", 'P')
    const children = outline.getRoot()!.children.peek()
    assertEqual(children.length, 2, "pasted node plus existing node")
    const pasted = outline.get(children[0])!
    assertEqual(pasted.text.peek(), 'Closed', "pasted node text")
    assertEqual(pasted.open.peek(), false, "+ bullet sets open false")
    assertEqual(pasted.children.peek().length, 1, "pasted child kept")
    assertEqual(outline.get(pasted.children.peek()[0])!.text.peek(), 'child', "pasted child text")
    assertEqual(children[1], 'P', "existing node moved down")
    assertEqual(outline.get('P')!.children.peek()[0], 'OLD', "existing child preserved")
  })

  it("- bullet sets open to true on the inserted node", () => {
    addChild('root', { id: 'P' })
    outline.insertVMD("- Open\n", 'P')
    const inserted = outline.get(outline.getRoot()!.children.peek()[0])!
    assertEqual(inserted.text.peek(), 'Open')
    assertEqual(inserted.open.peek(), true, "open node")
  })

  it("attaches description lines to the inserted node", () => {
    addChild('root', { id: 'P' })
    outline.insertVMD("- A\n  some description\n", 'P')
    const pastedNode = outline.get(outline.getRoot()!.children.peek()[0])!.peek()
    assertEqual(pastedNode.description, 'some description', "Description should be attached")
  })

  it("joins multi-line descriptions", () => {
    addChild('root', { id: 'P' })
    outline.insertVMD("- A\n  line one\n    line two\n", 'P')
    const pastedNode = outline.get(outline.getRoot()!.children.peek()[0])!.peek()
    assertEqual(pastedNode.description, 'line one\nline two', "Multi-line description")
  })

  it("accepts legacy backtick escapes in description lines", () => {
    addChild('root', { id: 'P' })
    outline.insertVMD("- A\n  `- not a bullet\n  `+ also not\n", 'P')
    const pastedNode = outline.get(outline.getRoot()!.children.peek()[0])!.peek()
    assertEqual(pastedNode.description, '- not a bullet\n+ also not', "Escaped description lines")
  })

  it("preserves markdown code fences in pasted descriptions", () => {
    addChild('root', { id: 'P' })
    outline.insertVMD("- A\n  ```\n  code line\n  ```\n", 'P')
    const pastedNode = outline.get(outline.getRoot()!.children.peek()[0])!.peek()
    assertEqual(pastedNode.description, '```\ncode line\n```', "fences untouched")
  })

  it("handles nested bullet structure and keeps following siblings in order", () => {
    addChild('root', { id: 'A', text: 'A' })
    addChild('root', { id: 'P', text: 'P' })
    addChild('root', { id: 'B', text: 'B' })
    outline.insertVMD("- X\n  - Y\n    - Z\n- W\n", 'P')
    const children = outline.getRoot()!.children.peek()
    assertEqual(children.length, 5, "A, X, W, P, B")
    assertEqual(outline.get(children[0])!.id, 'A')
    const x = outline.get(children[1])!
    const w = outline.get(children[2])!
    assertEqual(x.text.peek(), 'X')
    assertEqual(w.text.peek(), 'W')
    assertEqual(children[3], 'P', "target moved below the pasted top-level nodes")
    assertEqual(children[4], 'B', "following sibling stays after the target")
    const y = outline.get(x.children.peek()[0])!
    assertEqual(y.text.peek(), 'Y')
    assertEqual(outline.get(y.children.peek()[0])!.text.peek(), 'Z')
  })

  it("preserves checkbox and collapse metadata from the pasted tree", () => {
    addChild('root', { id: 'P' })
    outline.insertVMD("- [x] done\n+ [ ] pending\n", 'P')
    const children = outline.getRoot()!.children.peek()
    const done = outline.get(children[0])!.peek()
    const pending = outline.get(children[1])!.peek()
    assertEqual(done.text, 'done')
    assertEqual(done.done, true, "done checkbox")
    assertEqual(pending.text, 'pending')
    assertEqual(pending.done, false, "pending checkbox")
    assertEqual(pending.open, false, "collapsed + bullet")
  })

  it("inserting before root or a missing node is a no-op", () => {
    const versionBefore = outline.version.peek()
    assertEqual(outline.insertVMD("- Should not appear\n", 'root'), false)
    assertEqual(outline.insertVMD("- X\n", 'nonexistent'), false)
    assertEqual(outline.version.peek(), versionBefore, "version should not change")
    assertChildren('root', [])
  })

  it("invalid VMD leaves the document unchanged", () => {
    addChild('root', { id: 'P', text: 'P' })
    const before = outline.getVMD('root')
    assertEqual(outline.insertVMD("stray description\n- X\n", 'P'), false)
    assertEqual(outline.getVMD('root'), before, "document untouched")
  })

  it("VMD getVMD → insertVMD round-trip", () => {
    buildTree()
    outline.updateNode('A', { text: 'Alfa', description: 'first node' })
    outline.updateNode('D', { text: 'Delta' })
    outline.updateNode('E', { text: 'Echo' })
    const originalVmd = outline.getVMD()

    outline.reset()
    const fresh = addChild('root')
    outline.insertVMD(originalVmd, fresh.id)
    const rebuiltVmd = outline.getVMD()
    assertEqual(rebuiltVmd, `${originalVmd}- \n`, "Round-trip VMD keeps pasted tree before the blank target")
  })

  // ─── addChild positioning ────────────────────────────────────────────────
})

describe("addChild positioning", () => {

  it("addChild appends in order when no previousSiblingId given", () => {
    addChild('root', { id: 'A' })
    addChild('root', { id: 'B' })
    addChild('root', { id: 'C' })
    assertChildren('root', ['A', 'B', 'C'])
  })

  it("addChild inserts immediately after previousSiblingId", () => {
    addChild('root', { id: 'A' })
    addChild('root', { id: 'C' })
    addChild('root', { id: 'B' }, 'A')
    assertChildren('root', ['A', 'B', 'C'])
  })

  it("addChild with previousSiblingId inserts at end when sibling is last", () => {
    addChild('root', { id: 'A' })
    addChild('root', { id: 'B' })
    addChild('root', { id: 'C' }, 'B')
    assertChildren('root', ['A', 'B', 'C'])
  })

  it("addChild with invalid parentId returns undefined and does not modify the tree", () => {
    const result = addChild('nonexistent', { id: 'X' })
    assert(result === undefined, "Should return undefined for unknown parent")
    assert(outline.get('X')! === undefined, "Node should not have been created")
    assertChildren('root', [])
  })

  it("addChild with duplicate id is rejected and returns undefined", () => {
    addChild('root', { id: 'A' })
    const result = addChild('root', { id: 'A' })
    assert(result === undefined, "Duplicate id should return undefined")
    assertChildren('root', ['A'])
  })

  // ─── deleteNode edge cases ───────────────────────────────────────────────────
})

describe("deleteNode edge cases", () => {

  it("deleteNode clears text instead of removing the only child of the zoom root", () => {
    addChild('root', { id: 'A', text: 'keep structure' })
    outline.deleteNode('A')
    assert(outline.get('A')! !== undefined, "Only child should survive deletion")
    assertEqual(outline.get('A')!.text.peek(), '', "Text should be cleared to empty string")
    assertChildren('root', ['A'])
  })

  it("deleteNode can remove a non-only child even when parent is zoom root", () => {
    addChild('root', { id: 'A' })
    addChild('root', { id: 'B' })
    outline.deleteNode('A')
    assert(outline.get('A')! === undefined, "A should be removed when B is still present")
    assertChildren('root', ['B'])
  })

  it("deleteNode cannot delete the currently zoomed node", () => {
    addChild('root', { id: 'A' })
    addChild('A', { id: 'B' })
    outline.zoomIn('A')
    outline.deleteNode('A')
    assert(outline.get('A')! !== undefined, "Zoomed node cannot be deleted")
  })

  // ─── indent / outdent (extended) ────────────────────────────────────────────
})

describe("indent / outdent (extended)", () => {

  it("indent opens the new parent if it was closed", () => {
    addChild('root', { id: 'A', open: false })
    addChild('root', { id: 'B' })
    outline.indent('B')
    assertEqual(outline.get('A')!.open.peek(), true, "A should be opened when B is indented into it")
    assertEqual(outline.get('B')!.parentId, 'A', "B should be re-parented to A")
  })

  it("outdent carries all subsequent siblings as children of the outdented node", () => {
    // root → [A, B], B → [D, E, F]
    // outdenting D should pull E and F along with it: root → [A, B, D], D → [E, F], B → []
    addChild('root', { id: 'A' })
    addChild('root', { id: 'B' })
    addChild('B', { id: 'D' })
    addChild('B', { id: 'E' })
    addChild('B', { id: 'F' })
    outline.outdent('D')
    assertChildren('root', ['A', 'B', 'D'])
    assertChildren('B', [])
    assertChildren('D', ['E', 'F'])
    assertEqual(outline.get('E')!.parentId, 'D', "E should be re-parented to D")
    assertEqual(outline.get('F')!.parentId, 'D', "F should be re-parented to D")
  })

  it("outdent of last child carries no siblings (no siblings after it)", () => {
    buildTree()
    // E is the last child of B, so no siblings follow it
    outline.outdent('E')
    assertChildren('root', ['A', 'B', 'E', 'C'])
    assertChildren('B', ['D'])
    assertChildren('E', [])
  })

  it("outdent opens the outdented node when siblings are moved into it", () => {
    addChild('root', { id: 'B' })
    addChild('B', { id: 'D', open: false })
    addChild('B', { id: 'E' })
    outline.outdent('D')
    assertEqual(outline.get('D')!.open.peek(), true, "D should be opened to show its newly adopted children")
    assertChildren('D', ['E'])
  })

  // ─── reset ───────────────────────────────────────────────────────────────────
})

describe("reset", () => {

  it("reset removes all non-root nodes", () => {
    buildTree()
    outline.reset()
    assert(outline.get('A')! === undefined, "A should not exist after reset")
    assert(outline.get('B')! === undefined, "B should not exist after reset")
    assert(outline.get('D')! === undefined, "D should not exist after reset")
  })

  it("reset preserves the root node", () => {
    buildTree()
    outline.reset()
    assert(outline.get('root')! !== undefined, "Root should still exist after reset")
    assertChildren('root', [])
  })

  it("reset sets version to 0", async () => {
    buildTree()
    await new Promise(r => setTimeout(r, 50)) // let version bump settle
    outline.reset()
    assertEqual(outline.version.peek(), 0, "version should be 0 after reset")
  })

  it("reset resets zoom to root", () => {
    addChild('root', { id: 'A' })
    outline.zoomIn('A')
    outline.reset()
    assertEqual(outline.zoomId.peek(), 'root', "zoomId should be 'root' after reset")
  })

  // ─── zoom ────────────────────────────────────────────────────────────────────
})

describe("Zoom", () => {

  it("zoomId starts at 'root'", () => {
    assertEqual(outline.zoomId.peek(), 'root', "Initial zoomId should be 'root'")
  })

  it("zoomIn changes zoomId", () => {
    addChild('root', { id: 'A' })
    outline.zoomIn('A')
    assertEqual(outline.zoomId.peek(), 'A', "zoomId should update to 'A'")
  })

  it("getRoot returns the zoomed node after zoomIn", () => {
    addChild('root', { id: 'A' })
    outline.zoomIn('A')
    assertEqual(outline.getRoot()!.id, 'A', "getRoot() should return the zoomed node")
  })

  it("zoomOut moves zoomId to parent", () => {
    addChild('root', { id: 'A' })
    addChild('A', { id: 'B' })
    outline.zoomIn('B')
    outline.zoomOut()
    assertEqual(outline.zoomId.peek(), 'A', "zoomOut should move up one level")
  })

  it("zoomOut at root is a no-op", () => {
    outline.zoomOut()
    assertEqual(outline.zoomId.peek(), 'root', "zoomOut at root should stay at root")
  })

  it("addChild without parentId adds to the current zoom root", () => {
    addChild('root', { id: 'A' })
    outline.zoomIn('A')
    const child = addChild(undefined, { id: 'B' })
    assertEqual(child.parentId, 'A', "Child should be parented to the zoom root A")
    assertChildren('A', ['B'])
  })

  it("getVMD respects zoom — only renders subtree under zoomed node", () => {
    buildTree()
    outline.updateNode('D', { text: 'Delta' })
    outline.updateNode('E', { text: 'Echo' })
    outline.zoomIn('B')
    const vmd = outline.getVMD()
    // A and C are outside the zoom, should not appear
    assert(!vmd.includes('A'), "A should not appear in zoomed VMD")
    assert(!vmd.includes('C'), "C should not appear in zoomed VMD")
    assert(vmd.includes('Delta'), "D should appear in zoomed VMD")
  })

  it("deserialize resets zoom to root when the zoomed node is absent from the new data", () => {
    addChild('root', { id: 'A' })
    outline.zoomIn('A')
    const data = JSON.stringify({
      modelVersion: 'v1',
      dataVersion: 0,
      nodes: [{ id: 'root', parentId: null, text: '', description: '', children: [], open: true }]
    })
    outline.deserialize(data)
    assertEqual(outline.zoomId.peek(), 'root', "zoomId should fall back to root after deserialization removes the zoomed node")
  })

  // ─── navigation (next / prev) ────────────────────────────────────────────────
})

describe("Navigation (next / prev)", () => {


  it("next from an open parent returns its first child", () => {
    buildNavTree()
    assertEqual(outline.next('A'), 'D', "next(A) should be D")
  })

  it("next from an intermediate leaf returns the next sibling", () => {
    buildNavTree()
    assertEqual(outline.next('D'), 'E', "next(D) should be E")
  })

  it("next from the last child ascends to the parent's next sibling", () => {
    buildNavTree()
    assertEqual(outline.next('E'), 'B', "next(E) should be B, skipping back up past A")
  })

  it("next from the last node in the tree returns null", () => {
    buildNavTree()
    assert(outline.next('C') === null, "next(C) should be null — end of tree")
  })

  it("next skips into children of closed nodes", () => {
    // closed nodes skip drill-down, so next goes to next sibling
    buildNavTree()
    outline.toggleOpen('A') // close A so its children are skipped
    assertEqual(outline.next('A'), 'B', "next(A) when closed should skip D and go to B")
  })

  it("next on an unknown id returns null", () => {
    assert(outline.next('nonexistent') === null, "next on unknown id should return null")
  })

  it("prev from the first child returns its parent", () => {
    buildNavTree()
    assertEqual(outline.prev('D'), 'A', "prev(D) should be A, its parent")
  })

  it("prev returns the last open descendant of the previous sibling", () => {
    buildNavTree()
    // B's previous sibling is A, whose last open descendant is E
    assertEqual(outline.prev('B'), 'E', "prev(B) should be E, the deepest last child of A")
  })

  it("prev returns the previous sibling directly when it is closed", () => {
    buildNavTree()
    outline.toggleOpen('A') // close A — its children are not traversed
    assertEqual(outline.prev('B'), 'A', "prev(B) with A closed should return A itself")
  })

  it("prev from the first child of root returns root", () => {
    buildNavTree()
    assertEqual(outline.prev('A'), 'root', "prev(A) should return root")
  })

  it("prev on an unknown id returns null", () => {
    assert(outline.prev('nonexistent') === null, "prev on unknown id should return null")
  })

  // ─── dataVersion tracking (extended) ────────────────────────────────────────
})

describe("dataVersion tracking (extended)", () => {

  it("moveDown increments version", async () => {
    buildTree()
    const v = outline.version.peek()
    await checkVersion(v + 1, () => outline.moveDown('A'))
  })

  it("outdent increments version", async () => {
    buildTree()
    const v = outline.version.peek()
    await checkVersion(v + 1, () => outline.outdent('D'))
  })

  it("deleteNode on a non-existent id does not increment version", async () => {
    const v = outline.version.peek()
    outline.deleteNode('nonexistent')
    await new Promise(r => setTimeout(r, 50))
    assertEqual(outline.version.peek(), v, "version should be unchanged after a no-op deleteNode")
  })
})

describe("Navigation Edge Cases", () => {

  it("next() returns null when at the absolute end of the tree", () => {
    // Setup: root -> A -> B (B is the last leaf)
    addChild('root', { id: 'A' })
    addChild('A', { id: 'B' })

    // Logic check: next('B') should bubble up to root, find no next sibling, and return null
    const result = outline.next('B')
    assertEqual(result, null, "Should return null instead of throwing TypeError on parent.getChild")
  })

  it("prev() returns null when called on the root node", () => {
    // The root has no parent, so prev() should handle the null parent gracefully
    const result = outline.prev('root')
    assertEqual(result, null, "Should return null for root navigation")
  })

  it("next() skipping deep closed branches", () => {
    addChild('root', { id: 'A', open: false })
    addChild('A', { id: 'A1' })
    addChild('root', { id: 'B' })

    assertEqual(outline.next('A'), 'B', "Should skip hidden child A1 and jump to sibling B")
  })
})

describe("VMD Parser Edge Cases", () => {

  it("insertVMD handles input starting with indentation", () => {
    addChild('root', { id: 'P' })
    // Simulating a partial paste that might have leading spaces
    const indentedVMD = "  - Indented Node\n    - Child"

    outline.insertVMD(indentedVMD, 'P')
    const rootChildren = outline.getRoot()!.children.peek()
    assertEqual(rootChildren.length, 2, "inserted node before existing P")
    const inserted = outline.get(rootChildren[0])!
    assertEqual(inserted.text.peek(), 'Indented Node', "leading indentation normalized")
    assertEqual(outline.get(inserted.children.peek()[0])!.text.peek(), 'Child', "nested child kept")
    assertEqual(rootChildren[1], 'P', "existing node moved down")
  })

  it("insertVMD attaches multi-line descriptions to the correct nested node", () => {
    addChild('root', { id: 'P', text: 'Existing' })
    const complexVMD = "- Parent\n  - Child\n    Description for child\n    More description"

    outline.insertVMD(complexVMD, 'P')
    const rootChildren = outline.getRoot()!.children.peek()
    const parentNode = outline.get(rootChildren[0])!
    const childId = parentNode.children.peek()[0]
    const childNode = outline.get(childId)!

    assertEqual(parentNode.text.peek(), 'Parent', "inserted parent text")
    assertEqual(childNode.text.peek(), 'Child', "Child node text")
    assertEqual(childNode.description.peek(), "Description for child\nMore description", "Nested description mapping")
    assertEqual(outline.get('P')!.text.peek(), 'Existing', "existing node untouched")
  })
})

describe("Integrity & Lifecycle", () => {

  it("outdent updates parentId for all adopted siblings", () => {
    // B -> [D, E, F]. Outdent D. 
    // D should become sibling of B, and adopt [E, F].
    addChild('root', { id: 'B' })
    addChild('B', { id: 'D' })
    addChild('B', { id: 'E' })
    addChild('B', { id: 'F' })

    outline.outdent('D')

    assertEqual(outline.get('E')!.parentId, 'D', "Sibling E parentId must be updated to D")
    assertEqual(outline.get('F')!.parentId, 'D', "Sibling F parentId must be updated to D")
  })

  it("deleteNode does not leave orphaned IDs in the parent's children array", () => {
    addChild('root', { id: 'A' })
    addChild('root', { id: 'B' })
    outline.deleteNode('A')

    const rootChildren = outline.get('root')!.children.peek()
    assertEqual(rootChildren.length, 1, "Array length should be 1")
    assert(!rootChildren.includes('A'), "Deleted ID should not exist in child array")
  })
})

describe("Reactivity & Timing", () => {

  it("Multiple rapid updates are batched into a single version increment", async () => {
    const initialVersion = outline.version.peek()
    addChild('root', { text: '1' })
    addChild('root', { text: '2' })
    addChild('root', { text: '3' })

    assert(outline.isDirty, "Should be dirty immediately")

    // Wait for the debounce timeout defined in outline.js (800ms default)
    await new Promise(r => setTimeout(r, outline.dirtyDebounceTimeout + 50))

    assertEqual(outline.version.peek(), initialVersion + 1, "Multiple changes should result in one version bump")
    assert(!outline.isDirty, "Should be clean after debounce")
  })

  // ─── lastModified ─────────────────────────────────────────────────────────────
})

describe("lastModified", () => {

  it("New nodes have lastModified = 0", () => {
    const { id } = addChild('root', { text: 'Alpha' })
    assertEqual(outline.get(id)!.lastModified, 0, "Fresh node should have lastModified 0")
  })

  it("addChild sets lastModified on the parent node", () => {
    const before = Date.now()
    addChild('root', { text: 'Beta' })
    const after = Date.now()
    const root = outline.get('root')!
    assert(root.lastModified >= before && root.lastModified <= after,
      `Root lastModified ${root.lastModified} should be in [${before}, ${after}]`)
  })

  it("update() sets lastModified when text changes", () => {
    const { id } = addChild('root', { text: 'Original', lastModified: 0 })
    const node = outline.get(id)!
    // Verify starts at 0
    assertEqual(node.lastModified, 0, "Should start at 0 before update")
    const before = Date.now()
    node.update({ text: 'Changed' })
    const after = Date.now()
    assert(node.lastModified >= before && node.lastModified <= after,
      `lastModified should be set after text change: ${node.lastModified}`)
  })

  it("update() sets lastModified when description changes", () => {
    const { id } = addChild('root', { text: 'Node', lastModified: 0 })
    const node = outline.get(id)!
    assertEqual(node.lastModified, 0, "Should start at 0")
    const before = Date.now()
    node.update({ description: 'some desc' })
    const after = Date.now()
    assert(node.lastModified >= before && node.lastModified <= after,
      `lastModified should be set after description change`)
  })

  it("update() does NOT change lastModified when nothing changes", () => {
    const { id } = addChild('root', { text: 'Static', lastModified: 0 })
    const node = outline.get(id)!
    assertEqual(node.lastModified, 0, "Should be 0 initially")
    node.update({ text: 'Static' })
    assertEqual(node.lastModified, 0, "lastModified should remain 0 when text is unchanged")
  })

  it("toggleOpen() sets lastModified", () => {
    const { id } = addChild('root', { text: 'Togglable', lastModified: 0 })
    const node = outline.get(id)!
    assertEqual(node.lastModified, 0, "Should start at 0")
    const before = Date.now()
    node.toggleOpen()
    const after = Date.now()
    assert(node.lastModified >= before && node.lastModified <= after,
      `lastModified should be set by toggleOpen`)
  })

  it("removeChild() sets lastModified on parent", () => {
    // Add a child, then remove it — parent's lastModified should become non-zero
    const { id: childId } = addChild('root', { text: 'Child' })
    // Reset root lastModified tracking by re-reading it; we can't reset it, so
    // just record the timestamp before the removeChild and verify it moves forward
    const root = outline.get('root')!
    const before = Date.now()
    root.removeChild(childId)
    const after = Date.now()
    assert(root.lastModified >= before && root.lastModified <= after,
      `Root lastModified should be set after removeChild`)
  })

  it("serialize() includes lastModified when non-zero", () => {
    // Build a doc with a node that has lastModified > 0 via deserialize
    const doc = {
      modelVersion: 'v1',
      dataVersion: 1,
      nodes: [
        { id: 'root', text: '', description: '', children: ['ts-node'], parentId: null, open: true },
        { id: 'ts-node', text: 'TS', description: '', children: [], parentId: 'root', open: true, lastModified: 999 }
      ]
    }
    outline.deserialize(JSON.stringify(doc))
    const raw = outline.serialize()
    const obj = JSON.parse(raw)
    const found = obj.nodes.find((n: any) => n.id === 'ts-node')
    assertEqual(found?.lastModified, 999, "serialize() should include lastModified")
  })

  it("serialize() omits lastModified when 0", () => {
    // Fresh addChild → lastModified stays 0 until something modifies it
    addChild('root', { id: 'no-ts', text: 'No TS', lastModified: 0 })
    const raw = outline.serialize()
    const obj = JSON.parse(raw)
    const found = obj.nodes.find((n: any) => n.id === 'no-ts')
    assert(!('lastModified' in found), "serialize() should omit lastModified when 0")
  })

  it("deserialize() reads lastModified from payload", () => {
    const raw = outline.serialize()
    const obj = JSON.parse(raw)
    obj.nodes.push({ id: 'restored', text: 'R', parentId: 'root', lastModified: 7777 })
    const rootNode = obj.nodes.find((n: any) => n.id === 'root')
    rootNode.children = [...(rootNode.children || []), 'restored']
    outline.deserialize(JSON.stringify(obj))
    assertEqual(outline.get('restored')!.lastModified, 7777, "Deserialized node should have lastModified 7777")
  })

  it("deserialize() defaults lastModified to 0 when absent", () => {
    const raw = outline.serialize()
    const obj = JSON.parse(raw)
    obj.nodes.push({ id: 'no-ts-node', text: 'NTS', parentId: 'root' })
    const rootNode = obj.nodes.find((n: any) => n.id === 'root')
    rootNode.children = [...(rootNode.children || []), 'no-ts-node']
    outline.deserialize(JSON.stringify(obj))
    assertEqual(outline.get('no-ts-node')!.lastModified, 0, "Absent lastModified should default to 0")
  })

  // ─── Task model ───────────────────────────────────────────────────────────────
})

describe("Task model — toggleDone / checkboxToggleDone / removeTaskMark", () => {

  it("toggleDone cycles null → false → true → null", () => {
    addChild('root', { id: 'T', text: 'task' })
    assert(outline.get('T')!.done.peek() === null, 'starts plain')
    outline.toggleDone('T')
    assertEqual(outline.get('T')!.done.peek(), false, '1st press: unchecked task')
    outline.toggleDone('T')
    assertEqual(outline.get('T')!.done.peek(), true, '2nd press: done')
    outline.toggleDone('T')
    assertEqual(outline.get('T')!.done.peek(), null, '3rd press: back to plain')
  })

  it("checkboxToggleDone toggles false ↔ true and never removes task state", () => {
    addChild('root', { id: 'C', text: 'cb', done: false })
    outline.checkboxToggleDone('C')
    assertEqual(outline.get('C')!.done.peek(), true, 'unchecked → done')
    outline.checkboxToggleDone('C')
    assertEqual(outline.get('C')!.done.peek(), false, 'done → unchecked (not null)')
    outline.checkboxToggleDone('C')
    assertEqual(outline.get('C')!.done.peek(), true, 'unchecked → done again')
  })

  it("checkboxToggleDone on a plain node makes it an unchecked task (guard)", () => {
    addChild('root', { id: 'P', text: 'plain' })
    assertEqual(outline.get('P')!.done.peek(), null, 'starts plain')
    outline.checkboxToggleDone('P')
    assertEqual(outline.get('P')!.done.peek(), false, 'promoted to unchecked task')
  })
})

describe("Task model — recurrence", () => {

  it("checkboxToggleDone on a recurring task advances due date instead of becoming done", () => {
    addChild('root', { id: 'Rec1', text: 'Pay bill due:2026-08-28 rec:1m', done: false })
    outline.checkboxToggleDone('Rec1')
    assertEqual(outline.get('Rec1')!.done.peek(), false, 'stays unchecked')
    assertEqual(outline.get('Rec1')!.text.peek(), 'Pay bill due:2026-09-28 rec:1m', 'due date advanced by 1 month')
  })

  it("toggleDone (Ctrl+Enter) on a recurring task advances due date instead of becoming done", () => {
    addChild('root', { id: 'Rec2', text: 'Pay bill due:2026-08-28 rec:1m', done: false })
    outline.toggleDone('Rec2')
    assertEqual(outline.get('Rec2')!.done.peek(), false, 'stays unchecked')
    assertEqual(outline.get('Rec2')!.text.peek(), 'Pay bill due:2026-09-28 rec:1m', 'due date advanced by 1 month')
  })

  it("recurring task with no due date behaves like a normal task (rec is inert)", () => {
    addChild('root', { id: 'Rec3', text: 'Water plants rec:1w', done: false })
    outline.checkboxToggleDone('Rec3')
    assertEqual(outline.get('Rec3')!.done.peek(), true, 'marked done normally since there is no due date')
  })

  it("unchecking a recurring done task behaves like a normal toggle", () => {
    addChild('root', { id: 'Rec4', text: 'Pay bill due:2026-08-28 rec:1m', done: true })
    outline.checkboxToggleDone('Rec4')
    assertEqual(outline.get('Rec4')!.done.peek(), false, 'unchecked normally')
    assertEqual(outline.get('Rec4')!.text.peek(), 'Pay bill due:2026-08-28 rec:1m', 'due date unchanged')
  })

  it("removeTaskMark resets done to null", () => {
    addChild('root', { id: 'R', text: 'rmtask', done: true })
    outline.removeTaskMark('R')
    assertEqual(outline.get('R')!.done.peek(), null, 'done cleared')
  })

  it("getAllTasks includes only nodes with done !== null", () => {
    addChild('root', { id: 'P1', text: 'plain' })
    addChild('root', { id: 'T1', text: 'undone', done: false })
    addChild('root', { id: 'T2', text: 'done', done: true })
    const ids = outline.getAllTasks().map(n => n.id).sort()
    assertEqual(JSON.stringify(ids), JSON.stringify(['T1', 'T2']), 'only task nodes returned')
  })
})

describe("Task model — VMD round-trip", () => {

  it("getVMD encodes unchecked task with [ ]", () => {
    addChild('root', { id: 'V1', text: 'Buy milk', done: false })
    const vmd = outline.getVMD('root')
    assert(vmd.includes('[ ] Buy milk'), 'unchecked task encoded as [ ]')
  })

  it("getVMD encodes done task with [x]", () => {
    addChild('root', { id: 'V2', text: 'Done thing', done: true })
    const vmd = outline.getVMD('root')
    assert(vmd.includes('[x] Done thing'), 'done task encoded as [x]')
  })

  it("getVMD encodes plain nodes without task annotations", () => {
    addChild('root', { id: 'V4', text: 'Plain node' })
    const vmd = outline.getVMD('root')
    assert(!vmd.includes('['), 'no task annotation for plain node')
  })

  it("setRootVMD round-trip preserves unchecked task", () => {
    addChild('root', { id: 'RT1', text: 'Buy milk', done: false })
    const vmd = outline.getVMD('root')
    outline.setRootVMD(vmd)
    const id = outline.getRoot()!.children.peek()[0]
    const node = outline.get(id)!
    assertEqual(node.text.peek(), 'Buy milk', 'text preserved')
    assertEqual(node.done.peek(), false, 'done=false preserved')
  })

  it("setRootVMD round-trip preserves done=true", () => {
    addChild('root', { id: 'RT2', text: 'Done thing', done: true })
    const vmd = outline.getVMD('root')
    outline.setRootVMD(vmd)
    const node = outline.get(outline.getRoot()!.children.peek()[0])!
    assertEqual(node.done.peek(), true, 'done=true preserved')
  })

  it("setRootVMD plain node after task node clears old task metadata (stale node reuse)", () => {
    // Populate via VMD then re-import without task annotations to ensure update() clears fields
    outline.setRootVMD('- [x] Buy milk\n')
    const id = outline.getRoot()!.children.peek()[0]
    assertEqual(outline.get(id)!.done.peek(), true, 'sanity: task parsed')
    // Re-import with plain text
    outline.setRootVMD('- Buy milk\n')
    const id2 = outline.getRoot()!.children.peek()[0]
    assertEqual(outline.get(id2)!.done.peek(), null, 'stale done cleared')
  })

  it("setRootVMD parses onto the current zoom root and keeps its identity", () => {
    addChild('root', { id: 'A', text: 'A' })
    addChild('root', { id: 'B', text: 'B' })
    outline.zoomIn('A')

    outline.setRootVMD('- Child\n  - Grandchild\n')

    assertEqual(outline.zoomId.peek(), 'A', 'zoom root unchanged')
    assertEqual(outline.get('A')!.text.peek(), 'A', 'the zoom root itself is not replaced')
    const childId = outline.get('A')!.children.peek()[0]
    assertEqual(childId, 'v_A_0', 'positional id under the zoom root')
    assertEqual(outline.get(childId)!.text.peek(), 'Child', 'parsed under the zoom root')
    assertEqual(outline.get(childId)!.children.peek()[0], 'v_A_0_0', 'nested id extends the zoom path')
  })

  it("setRootVMD reverts and rethrows when the VMD is invalid", () => {
    addChild('root', { id: 'A', text: 'Keep me' })
    const before = outline.serialize()

    let threw: any = null
    try { outline.setRootVMD('stray description') } catch (error) { threw = error }

    assert(threw instanceof Error && threw.message.includes('Invalid VMD'), 'invalid VMD throws')
    assertEqual(outline.serialize(), before, 'the document is unchanged')
  })
})

describe("VMD stable IDs", () => {


  it("setRootVMD derives node IDs from tree position", () => {
    outline.setRootVMD('- Parent\n  - Child\n- Sibling\n')
    const firstId = outline.getRoot()!.children.peek()[0]
    const childId = outline.get(firstId)!.children.peek()[0]
    const secondId = outline.getRoot()!.children.peek()[1]
    assertEqual(firstId, 'v_root_0', "first root child id")
    assertEqual(childId, 'v_root_0_0', "nested child id extends the parent path")
    assertEqual(secondId, 'v_root_1', "second root child id")
  })

  it("setRootVMD keeps deep positional IDs free of repeated prefixes", () => {
    outline.setRootVMD('- A\n  - A1\n    - A1a\n- B\n')
    const a = outline.getRoot()!.children.peek()[0]
    const a1 = outline.get(a)!.children.peek()[0]
    const a1a = outline.get(a1)!.children.peek()[0]
    assertEqual(a, 'v_root_0', "A id")
    assertEqual(a1, 'v_root_0_0', "A1 id")
    assertEqual(a1a, 'v_root_0_0_0', "A1a id")
    assert(!a1a.includes('v_v_'), 'the parent path is not re-prefixed')
  })

  it("setRootVMD produces the same IDs for the same VMD across parses", () => {
    const vmd = '- A\n  - A1\n- B\n  - B1\n    - B1a\n'
    outline.setRootVMD(vmd)
    const first = vmdAllIds()
    outline.setRootVMD(vmd)
    const second = vmdAllIds()
    assert(first.length > 0, "should collect IDs")
    assertEqual(JSON.stringify(first), JSON.stringify(second), "IDs stable across reloads")
  })

  it("insertVMD creates fresh ids without overwriting the target", () => {
    addChild('root', { id: 'P', text: 'P' })
    outline.insertVMD('- X\n  - X1\n- Y\n', 'P')
    const children = outline.getRoot()!.children.peek()
    assertEqual(children.length, 3, "X, Y, then existing P")
    assertEqual(outline.get('P')!.text.peek(), 'P', "P text untouched")
    assertEqual(outline.get('P')!.children.peek().length, 0, "P children untouched")
    const x = outline.get(children[0])!
    const y = outline.get(children[1])!
    assertEqual(x.text.peek(), 'X', "first pasted node")
    assertEqual(y.text.peek(), 'Y', "second pasted node")
    const x1Id = x.children.peek()[0]
    assertEqual(outline.get(x1Id)!.text.peek(), 'X1', "nested pasted child")
    assertEqual(outline.get(x1Id)!.parentId, x.id, "nested child parent")
  })
})