import { test, expect, encryptMockDoc, installMockSupabase, unlockRemote, type Page } from '../test';

/**
 * Remote mode with two tabs sharing one browser-origin cache and one backend
 * account. Both tabs stay editable; the cache merge keeps the browser copy
 * current, and the server sync merges before pushing instead of trusting the
 * other tab's shared sync clocks.
 */
const PASSPHRASE = 'remote-tab-pass';

const nodeText = (page: Page, id: string) => page.locator(`[data-node-id="${id}"] .node-text-md`);

async function editNode(page: Page, id: string, text: string) {
    const node = page.locator(`[data-node-id="${id}"]`);
    await node.locator('.node-text-md').click();
    const input = node.locator('input.node-text-input');
    await expect(input).toBeVisible();
    await input.fill(text);
    await page.locator('body').click();
}

async function remoteNodeTexts(page: Page, ids: string[]): Promise<Record<string, string>> {
    return page.evaluate(async ({ ids, passphrase }) => {
        const { decrypt } = (await import('/js/app.js' as string)).e2e;
        const shared = JSON.parse(localStorage.getItem('virgulas-mock-supabase-shared') || 'null');
        const record = shared?.serverRecord;
        if (!record?.data || !record?.salt) return {};
        const doc = JSON.parse(await decrypt(record.data, passphrase, record.salt));
        const result: Record<string, string> = {};
        for (const id of ids) {
            result[id] = doc.nodes.find((node: any) => node.id === id)?.text ?? '';
        }
        return result;
    }, { ids, passphrase: PASSPHRASE });
}

test.describe('multi-tab writes (Remote mode)', () => {
    test('two remote tabs merge their edits into the shared cache and server', async ({ page }) => {
        const record = await encryptMockDoc(
            {
                id: 'root',
                text: 'Root',
                children: [
                    { id: 'a', text: 'Alpha', children: [] },
                    { id: 'b', text: 'Beta', children: [] }
                ]
            },
            PASSPHRASE
        );
        await installMockSupabase(page, {
            downloadData: record,
            rememberedMode: 'remote',
            resetStorage: true,
            sharedState: true,
            retryBaseMs: 30
        });
        await page.goto('/');
        await unlockRemote(page, { email: 'a@b.com', password: 'pw123456', passphrase: PASSPHRASE });

        const second = await page.context().newPage();
        await second.route('https://um.vps.pitermarx.com/**', route => route.abort());
        await installMockSupabase(second, {
            downloadData: record,
            rememberedMode: 'remote',
            resetStorage: false,
            sharedState: true,
            retryBaseMs: 30
        });
        await second.goto('/');
        await unlockRemote(second, { email: 'a@b.com', password: 'pw123456', passphrase: PASSPHRASE });

        await expect(nodeText(page, 'a')).toHaveText('Alpha');
        await expect(nodeText(second, 'a')).toHaveText('Alpha');

        await editNode(page, 'a', 'Alpha from tab 1');
        await expect.poll(
            () => remoteNodeTexts(page, ['a', 'b']),
            { timeout: 10000, intervals: [100] }
        ).toMatchObject({ a: 'Alpha from tab 1' });

        // Tab 2's in-memory doc predates tab 1's push. Saving here must merge
        // the cache and the server before writing rather than clobber tab 1.
        await editNode(second, 'b', 'Beta from tab 2');
        await expect.poll(
            () => remoteNodeTexts(second, ['a', 'b']),
            { timeout: 10000, intervals: [100] }
        ).toMatchObject({ a: 'Alpha from tab 1', b: 'Beta from tab 2' });

        await expect(nodeText(second, 'a')).toHaveText('Alpha from tab 1');
        await expect(nodeText(second, 'b')).toHaveText('Beta from tab 2');

        // Tab 1 is still stale and edits again; it must pull/merge tab 2's b
        // before pushing its final edit.
        await editNode(page, 'a', 'Alpha final');
        await expect.poll(
            () => remoteNodeTexts(page, ['a', 'b']),
            { timeout: 10000, intervals: [100] }
        ).toMatchObject({ a: 'Alpha final', b: 'Beta from tab 2' });

        await expect(nodeText(page, 'a')).toHaveText('Alpha final');
        await expect(nodeText(page, 'b')).toHaveText('Beta from tab 2');
    });
});
