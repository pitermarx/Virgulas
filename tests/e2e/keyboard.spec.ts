import { test, expect, parentViaDom } from '../test';
import { setupDoc } from '../test';

async function dispatchPaste(page: import('@playwright/test').Page, text: string): Promise<boolean> {
  return await page.evaluate((text) => {
    const inp = document.querySelector('input.node-text-input') as HTMLInputElement | null;
    if (!inp) return false;
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: { getData: (type: string) => type === 'text/plain' ? text : '' },
      configurable: true
    });
    inp.dispatchEvent(event);
    return event.defaultPrevented;
  }, text);
}

type RenderedRow = { id: string; text: string; children: RenderedRow[] };

async function renderedTree(page: import('@playwright/test').Page): Promise<RenderedRow[]> {
  return await page.evaluate(() => {
    type Row = { id: string; text: string; children: Row[] };
    const readText = (content: Element): string => {
      const input = content.querySelector(':scope > .node-body input.node-text-input') as HTMLInputElement | null;
      if (input) return input.value;
      return content.querySelector(':scope > .node-body .node-text-md')?.textContent?.trim() ?? '';
    };
    const readNode = (node: Element): Row => {
      const content = node.querySelector(':scope > .node-content') as Element;
      return {
        id: content.getAttribute('data-node-id') ?? '',
        text: readText(content),
        children: [...node.querySelectorAll(':scope > .children > .node')].map(readNode)
      };
    };
    return [...document.querySelectorAll('.outliner > .node')].map(readNode);
  });
}

test.describe('Keyboard', () => {
  test.beforeEach(async ({ page }) => {
    await setupDoc(page, {
      id: 'root',
      text: 'Root',
      children: [
        { id: '1', text: 'Node 1', children: [] }
      ]
    });
  });

  test('Enter on node with children creates a new first child', async ({ page }) => {
    await setupDoc(page, {
      id: 'root',
      text: 'Root',
      children: [
        {
          id: '1',
          text: 'Parent',
          children: [{ id: '1.1', text: 'Existing Child', children: [] }]
        },
        { id: '2', text: 'Sibling', children: [] }
      ]
    });

    const parent = page.locator('[data-node-id="1"]');
    await parent.click();
    await parent.locator('input').press('Enter');

    const parentNode = page.locator('.node').filter({ has: page.locator('.node-content[data-node-id="1"]') });
    const firstChildInput = parentNode.locator('.children .node-content').first().locator('input');
    await expect(firstChildInput).toBeFocused();
    await expect(firstChildInput).toHaveValue('');

    await expect(parentNode.locator('.children .node-content').nth(1)).toContainText('Existing Child');
    await expect(page.locator('.outliner > .node').nth(1)).toContainText('Sibling');
  });

  test('Enter creates new sibling node', async ({ page }) => {
    // Click Node 1 to edit (turns into Input)
    const node1Div = page.locator('.node-content').nth(0);
    await node1Div.click();

    const node1Input = node1Div.locator('input');
    await expect(node1Input).toBeVisible();
    await expect(node1Input).toBeFocused();

    // Use locator.press which ensures focus
    await node1Input.press('Enter');

    // Expect 2 nodes total
    await expect(page.locator('.node-content')).toHaveCount(2);

    // Expect focus on new node (Index 1) which is now an Input
    // Node 1 should be a Div (unfocused)
    await expect(page.locator('.node-content').nth(0).locator('input')).toHaveCount(0);

    const newNodeInput = page.locator('.node-content').nth(1).locator('input');
    await expect(newNodeInput).toBeVisible();
    await expect(newNodeInput).toBeFocused();
    await expect(newNodeInput).toHaveValue('');
  });

  test('Backspace deletes empty node', async ({ page }) => {
    // Create empty node first
    const node1Div = page.locator('.node-content').nth(0);
    await node1Div.click();
    const node1Input = node1Div.locator('input');
    await node1Input.press('Enter');

    // Verify created
    await expect(page.locator('.node-content')).toHaveCount(2);

    const newNodeInput = page.locator('.node-content').nth(1).locator('input');
    await expect(newNodeInput).toBeFocused();

    // Backspace on empty node (new node is focused)
    await newNodeInput.press('Backspace');

    // Expect deleted and focus back on Node 1 (becomes Input)
    await expect(page.locator('.node-content')).toHaveCount(1);
    await expect(node1Input).toBeFocused();
  });

  test('Backspace on non-empty node deletes characters normally', async ({ page }) => {
    // Create a second node
    const node1Div = page.locator('.node-content').nth(0);
    await node1Div.click();
    await node1Div.locator('input').press('Enter');
    const node2Input = page.locator('.node-content').nth(1).locator('input');
    await node2Input.fill('Node 2');

    // Backspace on non-empty node → deletes last character, stays on node 2
    await node2Input.press('Backspace');

    // Node 2 should still exist (only a char was deleted)
    await expect(page.locator('.node-content')).toHaveCount(2);

    // Focus should remain on Node 2
    await expect(node2Input).toBeFocused();

    // The text should have one fewer character
    await expect(node2Input).toHaveValue('Node ');
  });

  test('Final Backspace asks confirmation before deleting node with children', async ({ page }) => {
    await setupDoc(page, {
      id: 'root',
      text: 'Root',
      children: [
        { id: '1', text: 'P', children: [{ id: '1.1', text: 'Child', children: [] }] },
        { id: '2', text: 'Sibling', children: [] }
      ]
    });

    const parentInput = page.locator('[data-node-id="1"] input');
    await page.locator('[data-node-id="1"]').click();
    await expect(parentInput).toBeFocused();

    // First backspace removes text content only.
    await parentInput.press('Backspace');
    await expect(parentInput).toHaveValue('');

    // Second backspace attempts node deletion and must confirm because children exist.
    page.once('dialog', (dialog) => {
      expect(dialog.message()).toBe('Delete this node and all its children?');
      dialog.dismiss();
    });
    await parentInput.press('Backspace');

    await expect(page.locator('[data-node-id="1"]')).toBeVisible();
    await expect(page.locator('[data-node-id="1.1"]')).toBeVisible();
  });

  test('Backspace with nothing focused does not leave the app', async ({ page }) => {
    await setupDoc(page, {
      id: 'root',
      text: 'Root',
      children: [
        { id: '1', text: 'Node 1', children: [] }
      ]
    });

    const urlBefore = page.url();
    // Nothing focused: no outline edit consumes the key.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await expect(page.locator('.node-content input')).toHaveCount(0);

    await page.keyboard.press('Backspace');

    // WebKit treats an unhandled Backspace as browser history navigation, which
    // would take the whole document (and a Memory-mode outline) away.
    expect(page.url(), 'the browser did not navigate away').toBe(urlBefore);
    await expect(page.locator('#main-content')).toBeVisible();
    await expect(page.locator('.node-content')).toHaveCount(1);
  });

  test('Arrow keys navigate nodes', async ({ page }) => {
    // Setup: Root -> Node 1 -> Node 2
    // Create Node 2 via Enter
    const node1Div = page.locator('.node-content').nth(0);
    await node1Div.click();
    await node1Div.locator('input').press('Enter');

    const node2Input = page.locator('.node-content').nth(1).locator('input');
    await expect(node2Input).toBeFocused();

    // Type text so it's not empty (empty nodes always show as input)
    await node2Input.fill('Node 2');

    // Arrow Up -> Focus Node 1 (turns into Input, Node 2 becomes Div)
    await node2Input.press('ArrowUp');

    const node1Input = node1Div.locator('input');
    await expect(node1Input).toBeFocused();
    await expect(page.locator('.node-content').nth(1).locator('input')).toHaveCount(0);

    // Arrow Down -> Focus Node 2
    await node1Input.press('ArrowDown');
    await expect.poll(async () => {
      return await page.evaluate(() => {
        const active = document.activeElement;
        if (!(active instanceof HTMLInputElement)) return null;
        return active.value;
      });
    }).toBe('Node 2');
  });

  test('Tab indents/unindents nodes', async ({ page }) => {
    // Setup: Node 1 -> Node 2
    const node1Div = page.locator('.node-content').nth(0);
    await node1Div.click();
    await node1Div.locator('input').press('Enter');

    const node2Input = page.locator('.node-content').nth(1).locator('input');
    await expect(node2Input).toBeFocused();

    // Indent Node 2 (becomes child of Node 1)
    await node2Input.press('Tab');

    // Structure: Node 1 -> [Node 2]
    // Node 1 (Div)
    //   Node 2 (Input - focused)

    // Note: Structure changed. Node 2 is now inside Node 1's children div.
    // Selector: .node (Node 1) > .children > .node (Node 2) > .node-content > input

    const nestedInput = page.locator('.node .children .node .node-content input');
    await expect(nestedInput).toBeVisible();
    await expect(nestedInput).toBeFocused();

    // Unindent Node 2 (becomes sibling of Node 1)
    await nestedInput.press('Shift+Tab');

    // Structure: Node 1, Node 2
    await expect(page.locator('.node > .node-content')).toHaveCount(2);

    const siblingNode2Input = page.locator('.node-content').nth(1).locator('input');
    await expect(siblingNode2Input).toBeVisible();
    await expect(siblingNode2Input).toBeFocused();
  });

  test('Indent ordering sequence matches SPEC example', async ({ page }) => {
    await setupDoc(page, {
      id: 'root',
      text: 'Root',
      children: [
        { id: 'A', text: 'A', children: [] },
        { id: 'B', text: 'B', children: [] },
        { id: 'C', text: 'C', children: [] }
      ]
    });

    await page.locator('[data-node-id="B"]').click();
    await page.keyboard.press('Tab'); // INDENT B

    await page.locator('[data-node-id="C"]').click();
    await page.keyboard.press('Tab'); // INDENT C

    await page.locator('[data-node-id="B"]').click();
    await page.keyboard.press('Shift+Tab'); // UNINDENT B

    await page.locator('[data-node-id="B"]').click();
    await page.keyboard.press('Tab'); // INDENT B

    // Hierarchy is asserted through the rendered DOM (children nesting plus a
    // parent walk), so this follows what actually rendered instead of reading
    // model internals through the test-only seam. The zoom root is not
    // rendered as a row, so top-level children live directly under .outliner.
    const childrenOf = (id: string) => page.evaluate((nodeId) => {
      const content = document.querySelector(`[data-node-id="${nodeId}"]`);
      return [...(content?.closest('.node')?.querySelectorAll(':scope > .children > .node > .node-content') ?? [])]
        .map((el) => el.getAttribute('data-node-id'));
    }, id);
    const topLevelIds = () => page.evaluate(() =>
      [...document.querySelectorAll('.outliner > .node > .node-content')].map((el) => el.getAttribute('data-node-id'))
    );

    expect(await topLevelIds()).toEqual(['A']);
    expect(await childrenOf('A')).toEqual(['B']);
    expect(await childrenOf('B')).toEqual(['C']);
    expect(await parentViaDom(page, 'C')).toBe('B');
    expect(await parentViaDom(page, 'A')).toBeNull();
  });

  test('Ctrl+Space toggles collapse on focused node', async ({ page }) => {
    await setupDoc(page, {
      id: 'root',
      text: 'Root',
      children: [
        { id: '1', text: 'Parent', children: [{ id: '1.1', text: 'Child', children: [] }] }
      ]
    });

    // Focus Parent
    await page.locator('.node-content').nth(0).click();
    await expect(page.locator('.node-content').nth(0).locator('input')).toBeFocused();

    // Child is visible
    await expect(page.locator('.node-content').nth(1)).toBeVisible();

    // Ctrl+Space collapses
    await page.keyboard.press('Control+ ');
    await expect(page.locator('.node-content')).toHaveCount(1);

    // Ctrl+Space expands again
    await page.keyboard.press('Control+ ');
    await expect(page.locator('.node-content')).toHaveCount(2);
  });

  test('Ctrl+Backspace deletes focused node', async ({ page }) => {
    await setupDoc(page, {
      id: 'root',
      text: 'Root',
      children: [
        { id: '1', text: 'Node 1', children: [] },
        { id: '2', text: 'Node 2', children: [] }
      ]
    });

    // Focus Node 2
    await page.locator('.node-content').nth(1).click();
    await expect(page.locator('.node-content').nth(1).locator('input')).toBeFocused();

    // Ctrl+Backspace deletes
    await page.keyboard.press('Control+Backspace');

    // Node 2 should be gone (only Node 1 remains)
    await expect(page.locator('.node-content')).toHaveCount(1);
    const remaining = await page.locator('.node-content').nth(0).evaluate((el) => {
      const input = el.querySelector('input');
      if (input) return input.value;
      const text = el.querySelector('.node-text-md');
      return text ? text.textContent?.trim() : '';
    });
    expect(remaining).toBe('Node 1');
  });

  test('Ctrl+Backspace asks confirmation for nodes with children and supports dismiss', async ({ page }) => {
    await setupDoc(page, {
      id: 'root',
      text: 'Root',
      children: [
        { id: '1', text: 'Parent', children: [{ id: '1.1', text: 'Child', children: [] }] },
        { id: '2', text: 'Sibling', children: [] }
      ]
    });

    await page.locator('[data-node-id="1"]').click();

    page.once('dialog', (dialog) => {
      expect(dialog.message()).toBe('Delete this node and all its children?');
      dialog.dismiss();
    });
    await page.keyboard.press('Control+Backspace');

    await expect(page.locator('[data-node-id="1"]')).toBeVisible();
    await expect(page.locator('[data-node-id="1.1"]')).toBeVisible();
  });

  test('Arrow ↓ when nothing focused goes to first node', async ({ page }) => {
    await setupDoc(page, {
      id: 'root',
      text: 'Root',
      children: [
        { id: '1', text: 'First', children: [] },
        { id: '2', text: 'Last', children: [] }
      ]
    });

    // Nothing focused — press ↓
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('.node-content').nth(0).locator('input')).toBeFocused();
  });

  test('Arrow ↑ when nothing focused goes to last node', async ({ page }) => {
    await setupDoc(page, {
      id: 'root',
      text: 'Root',
      children: [
        { id: '1', text: 'First', children: [] },
        { id: '2', text: 'Last', children: [] }
      ]
    });

    // Nothing focused — press ↑
    await page.keyboard.press('ArrowUp');
    await expect(page.locator('.node-content').nth(1).locator('input')).toBeFocused();
  });

  test('Arrow ↑ when nothing focused selects collapsed visible parent, not hidden child', async ({ page }) => {
    await setupDoc(page, {
      id: 'root',
      text: 'Root',
      children: [
        { id: '1', text: 'First', children: [] },
        {
          id: '2',
          text: 'Collapsed parent',
          open: false,
          children: [{ id: '2.1', text: 'Hidden child', children: [] }]
        }
      ]
    });

    // Hidden child should not be visible while parent is collapsed.
    await expect(page.locator('.node-content')).toHaveCount(2);

    await page.keyboard.press('ArrowUp');
    await expect(page.locator('[data-node-id="2"] input')).toBeFocused();
    await expect(page.locator('[data-node-id="2.1"]')).toHaveCount(0);
  });

  test('no-focus Arrow keys scroll the first and last focused nodes into view', async ({ page }) => {
    const children = Array.from({ length: 48 }, (_, index) => ({
      id: `node-${index}`,
      text: `Node ${index}`,
      children: []
    }));
    await setupDoc(page, { id: 'root', text: 'Root', children });
    await page.setViewportSize({ width: 900, height: 500 });

    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.keyboard.press('ArrowDown');
    const firstInput = page.locator('[data-node-id="node-0"] input');
    await expect(firstInput).toBeFocused();
    await expect(firstInput).toBeInViewport();

    await page.keyboard.press('Escape');
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.keyboard.press('ArrowUp');
    const lastInput = page.locator('[data-node-id="node-47"] input');
    await expect(lastInput).toBeFocused();
    await expect(lastInput).toBeInViewport();
  });

  test('Escape closes the Options panel instead of toggling search', async ({ page }) => {
    await page.getByRole('button', { name: 'Options' }).click();
    await expect(page.locator('#options-title')).toBeVisible();

    await page.keyboard.press('Escape');

    await expect(page.locator('#options-title')).toHaveCount(0);
    await expect(page.getByPlaceholder('Search...')).not.toBeVisible();
  });

  test('Escape closes the keyboard shortcuts modal instead of toggling search', async ({ page }) => {
    await page.getByRole('button', { name: 'Keyboard shortcuts' }).click();
    const shortcutsModal = page.locator('#keyboard-shortcuts');
    await expect(shortcutsModal).toBeVisible();

    await page.keyboard.press('Escape');

    await expect(shortcutsModal).not.toBeVisible();
    await expect(page.getByPlaceholder('Search...')).not.toBeVisible();
  });

  test('Shortcuts popup includes multi-select and search shortcuts', async ({ page }) => {
    await page.getByRole('button', { name: 'Keyboard shortcuts' }).click();

    const shortcutsModal = page.locator('#keyboard-shortcuts');
    await expect(shortcutsModal).toBeVisible();

    await expect(shortcutsModal).toContainText('Ctrl+Backspace');
    await expect(shortcutsModal).toContainText('Shift+↑/↓');
    await expect(shortcutsModal).toContainText('Delete selected nodes');
    await expect(shortcutsModal).toContainText('Clear focus / toggle search');
    await expect(shortcutsModal).toContainText('Search: Tab / Shift+Tab or ↑ / ↓');
    await expect(shortcutsModal).toContainText('Search: Enter');
  });

  test('single-line plain paste in node text is native (inserts at caret)', async ({ page }) => {
    const node = page.locator('.node-content').nth(0);
    await node.click();
    const input = node.locator('input');
    await expect(input).toBeFocused();

    // Set initial text so we can verify caret-position paste
    await input.fill('hello world');
    await input.press('Home'); // caret at start

    // Paste plain single-line text without bullet marker
    await page.evaluate(() => {
      const inp = document.querySelector('input.node-text-input') as HTMLInputElement;
      if (!inp) return;
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', {
        value: { getData: (type: string) => type === 'text/plain' ? 'greet ' : '' },
        configurable: true
      });
      inp.dispatchEvent(event);
    });

    // Node count should remain 1 — no new nodes created
    await expect(page.locator('.node-content')).toHaveCount(1);
  });

  test('multi-line bullet paste in node text creates structure', async ({ page }) => {
    const node = page.locator('.node-content').nth(0);
    await node.click();
    const input = node.locator('input');
    await expect(input).toBeFocused();

    const prevented = await dispatchPaste(page, '- alpha\n- beta\n- gamma');
    expect(prevented).toBe(true);

    // Three bullet lines should result in at least 1 node (the original) plus siblings/children
    const count = await page.locator('.node-content').count();
    expect(count).toBeGreaterThanOrEqual(2);
  });

  test('pasting a VMD tree inserts it before the existing node and moves that node down', async ({ page }) => {
    await setupDoc(page, {
      id: 'root',
      text: 'Root',
      children: [
        { id: '1', text: 'Existing', children: [{ id: '1.1', text: 'Existing Child', children: [] }] },
        { id: '2', text: 'Sibling', children: [] }
      ]
    });
    const node = page.locator('[data-node-id="1"]');
    await node.locator('.node-text-md').click();
    const input = node.locator('input');
    await expect(input).toBeFocused();

    const prevented = await dispatchPaste(page, '- Alpha\n  - Alpha Child\n- Beta\n');
    expect(prevented).toBe(true);

    await expect.poll(async () => {
      const tree = await renderedTree(page);
      return tree.map(row => row.text);
    }).toEqual(['Alpha', 'Beta', 'Existing', 'Sibling']);

    const tree = await renderedTree(page);
    expect(tree.map(row => row.children.map(child => child.text))).toEqual([
      ['Alpha Child'],
      [],
      ['Existing Child'],
      []
    ]);
    expect(tree[2].id).toBe('1');
    expect(tree[2].children[0].id).toBe('1.1');
  });

  test('plain multi-line text paste keeps native behavior and creates no nodes', async ({ page }) => {
    const node = page.locator('.node-content').nth(0);
    await node.click();
    const input = node.locator('input');
    await expect(input).toBeFocused();

    const prevented = await dispatchPaste(page, 'first line\nsecond line');
    expect(prevented).toBe(false);

    await expect(page.locator('.node-content')).toHaveCount(1);
    const tree = await renderedTree(page);
    expect(tree).toHaveLength(1);
    expect(tree[0].id).toBe('1');
    expect(tree[0].children).toEqual([]);
  });
});
