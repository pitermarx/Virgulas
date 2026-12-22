import type { BrowserContext } from '@playwright/test';
import { test, expect, setupDoc, unlockApp, submitLockSheet, type Page } from '../test';

/**
 * Multi-tab per-write merge locking. Every persistent document stays editable
 * in every tab; each save takes a short cross-tab Web Lock, merges its changes
 * against the stored document using the tab's base snapshot, and only writes
 * the merged result. Conflicting edits open the blocking conflict dialog.
 */

async function openSecondTab(page: Page, passphrase = 'password'): Promise<Page> {
    const context = page.context();
    const second = await context.newPage();
    await second.route('https://um.vps.pitermarx.com/**', route => route.abort());
    await second.goto('/');
    await unlockApp(second, passphrase);
    return second;
}

async function editNode(page: Page, id: string, text: string) {
    const node = page.locator(`[data-node-id="${id}"]`);
    await node.locator('.node-text-md').click();
    const input = node.locator('input.node-text-input');
    await expect(input).toBeVisible();
    await input.fill(text);
    await page.locator('body').click();
}

const nodeText = (page: Page, id: string) => page.locator(`[data-node-id="${id}"] .node-text-md`);

const storedCiphertext = (page: Page) => page.evaluate(() => localStorage.getItem('vmd_data_enc'));

async function expectStoredChange(page: Page, before: string | null) {
    await expect.poll(() => storedCiphertext(page), { timeout: 8000 }).not.toBe(before);
}

async function openTwoLocalTabs(page: Page) {
    await setupDoc(page, {
        id: 'root',
        text: 'Root',
        children: [
            { id: 'a', text: 'Alpha', children: [] },
            { id: 'b', text: 'Beta', children: [] }
        ]
    });
    const second = await openSecondTab(page);
    await expect(nodeText(page, 'a')).toHaveText('Alpha');
    await expect(nodeText(second, 'a')).toHaveText('Alpha');
    return second;
}

test.describe('multi-tab writes (Local mode)', () => {
    test('edits in two tabs to different nodes merge without loss', async ({ page }) => {
        const second = await openTwoLocalTabs(page);

        const beforeA = await storedCiphertext(page);
        await editNode(page, 'a', 'Alpha from tab 1');
        await expectStoredChange(page, beforeA);

        // Tab 2 still has the pre-edit in-memory document. Its save must merge
        // tab 1's write instead of overwriting it.
        const beforeB = await storedCiphertext(second);
        await editNode(second, 'b', 'Beta from tab 2');
        await expectStoredChange(second, beforeB);

        await expect(nodeText(second, 'a')).toHaveText('Alpha from tab 1');
        await expect(nodeText(second, 'b')).toHaveText('Beta from tab 2');

        // Tab 1 now edits again from its stale copy. The second merge must keep
        // tab 2's node edit too.
        const beforeA2 = await storedCiphertext(second);
        await editNode(page, 'a', 'Alpha final');
        await expectStoredChange(page, beforeA2);

        await expect(nodeText(page, 'a')).toHaveText('Alpha final');
        await expect(nodeText(page, 'b')).toHaveText('Beta from tab 2');

        // The merged document persists across reload + unlock.
        await page.reload();
        await unlockApp(page);
        await expect(nodeText(page, 'a')).toHaveText('Alpha final');
        await expect(nodeText(page, 'b')).toHaveText('Beta from tab 2');
    });

    test('editing the same node in two tabs opens the conflict dialog and keeps the choice', async ({ page }) => {
        const second = await openTwoLocalTabs(page);

        const before = await storedCiphertext(page);
        await editNode(page, 'a', 'Tab 1 wins');
        await expectStoredChange(page, before);

        // Tab 2 edits the same node from its stale base.
        await editNode(second, 'a', 'Tab 2 version');

        const dialog = second.getByRole('dialog', { name: /Sync conflict/i });
        await expect(dialog).toBeVisible({ timeout: 8000 });
        await expect(dialog).toContainText('Tab 1 wins');
        await expect(dialog).toContainText('Tab 2 version');

        // Keep the other tab's value.
        await dialog.locator('.conflict-keep-btn').nth(1).click();
        await dialog.getByRole('button', { name: 'Apply' }).click();
        await expect(dialog).toBeHidden({ timeout: 8000 });
        await expect(nodeText(second, 'a')).toHaveText('Tab 1 wins');

        await second.reload();
        await unlockApp(second);
        await expect(nodeText(second, 'a')).toHaveText('Tab 1 wins');
    });
});

/**
 * Shared File System Access mock for two tabs in one context.
 *
 * The real File System Access API exposes the same on-disk file to every tab;
 * this mock keeps the fake file and handle store in localStorage so both pages
 * observe one file. (Existing file.spec.ts keeps its mock in sessionStorage,
 * which is tab-local and would give each tab a different file.)
 */
async function installSharedFilesystem(context: BrowserContext, initialContent: string) {
    await context.addInitScript((initialContent: string) => {
        localStorage.setItem('vmd_last_mode', 'filesystem');
        if (!localStorage.getItem('__sharedFsFiles')) {
            localStorage.setItem('__sharedFsFiles', JSON.stringify({
                'shared-file': { content: initialContent, writeCount: 0, lastModified: 1000 }
            }));
        }
        (window as any).__showOpenFilePickerCallCount = 0;

        const files = () => JSON.parse(localStorage.getItem('__sharedFsFiles') || '{}');
        const saveFiles = (next: any) => localStorage.setItem('__sharedFsFiles', JSON.stringify(next));

        function makeHandle(token: string): any {
            return {
                __token: token,
                kind: 'file',
                queryPermission: async () => 'granted',
                requestPermission: async () => 'granted',
                getFile: async () => {
                    const record = files()[token];
                    return {
                        name: `${token}.vmd`,
                        size: record?.content?.length ?? 0,
                        lastModified: record?.lastModified ?? 0,
                        text: async () => files()[token]?.content ?? ''
                    };
                },
                createWritable: async () => {
                    const chunks: string[] = [];
                    return {
                        write: async (data: string) => { chunks.push(data); },
                        close: async () => {
                            const next = files();
                            next[token] = {
                                content: chunks.join(''),
                                writeCount: (next[token]?.writeCount ?? 0) + 1,
                                lastModified: Math.max(Date.now(), (next[token]?.lastModified ?? 0) + 1)
                            };
                            saveFiles(next);
                        }
                    };
                }
            };
        }

        (window as any).showOpenFilePicker = async () => {
            (window as any).__showOpenFilePickerCallCount++;
            return [makeHandle('shared-file')];
        };

        // Fake IndexedDB (`virgulas-fs` / `handles`) backed by localStorage so
        // both tabs resolve the remembered handle to the shared file.
        const realIndexedDB = window.indexedDB;
        const fakeDb = () => ({
            createObjectStore() { },
            transaction(_store: string, _mode: string) {
                const tx: any = { oncomplete: null };
                tx.objectStore = () => ({
                    get(key: string) {
                        const req: any = {};
                        setTimeout(() => {
                            const token = localStorage.getItem(`__sharedFsIDB:${key}`);
                            req.result = token ? makeHandle(token) : undefined;
                            if (req.onsuccess) req.onsuccess({ target: req });
                        }, 0);
                        return req;
                    },
                    put(handle: any, key: string) {
                        const req: any = {};
                        setTimeout(() => {
                            localStorage.setItem(`__sharedFsIDB:${key}`, handle.__token);
                            if (req.onsuccess) req.onsuccess({ target: req });
                            setTimeout(() => { if (tx.oncomplete) tx.oncomplete(); }, 0);
                        }, 0);
                        return req;
                    },
                    delete(key: string) {
                        const req: any = {};
                        setTimeout(() => {
                            localStorage.removeItem(`__sharedFsIDB:${key}`);
                            if (req.onsuccess) req.onsuccess({ target: req });
                            setTimeout(() => { if (tx.oncomplete) tx.oncomplete(); }, 0);
                        }, 0);
                        return req;
                    }
                });
                return tx;
            }
        });
        const fakeIndexedDB = {
            open(name: string, _version: number) {
                if (name !== 'virgulas-fs') return realIndexedDB.open.call(realIndexedDB, name, _version);
                const db = fakeDb();
                const req: any = {};
                setTimeout(() => {
                    req.result = db;
                    if (req.onupgradeneeded) req.onupgradeneeded({ target: req });
                    if (req.onsuccess) req.onsuccess({ target: req });
                }, 0);
                return req;
            }
        };
        Object.defineProperty(window, 'indexedDB', { configurable: true, get: () => fakeIndexedDB });
    }, initialContent);
}

const sharedFileContent = (page: Page) => page.evaluate(() => {
    const files = JSON.parse(localStorage.getItem('__sharedFsFiles') || '{}');
    return files['shared-file']?.content ?? '';
});

async function expectFileChange(page: Page, before: string) {
    await expect.poll(() => sharedFileContent(page), { timeout: 8000 }).not.toBe(before);
}

async function openSecondFileTab(page: Page): Promise<Page> {
    const second = await page.context().newPage();
    await second.route('https://um.vps.pitermarx.com/**', route => route.abort());
    await second.goto('/');
    await submitLockSheet(second);
    await expect(second.locator('body')).toHaveAttribute('data-main-view', 'rendered');
    return second;
}

test.describe('multi-tab writes (File mode)', () => {
    test('edits in two tabs merge into one file without loss', async ({ page }) => {
        await installSharedFilesystem(page.context(), '- Alpha\n- Beta');

        await page.goto('/');
        await submitLockSheet(page);
        await expect(nodeText(page, 'v_root_0')).toHaveText('Alpha');

        const second = await openSecondFileTab(page);
        await expect(nodeText(second, 'v_root_0')).toHaveText('Alpha');
        await expect(nodeText(second, 'v_root_1')).toHaveText('Beta');

        const before = await sharedFileContent(page);
        await editNode(page, 'v_root_0', 'Alpha from tab 1');
        await expectFileChange(page, before);

        const beforeSecond = await sharedFileContent(second);
        await editNode(second, 'v_root_1', 'Beta from tab 2');
        await expectFileChange(second, beforeSecond);

        await expect(nodeText(second, 'v_root_0')).toHaveText('Alpha from tab 1');
        await expect(nodeText(second, 'v_root_1')).toHaveText('Beta from tab 2');

        const content = await sharedFileContent(second);
        expect(content).toContain('Alpha from tab 1');
        expect(content).toContain('Beta from tab 2');

        // The merged document persists across a reload of a new File tab.
        await second.reload();
        await submitLockSheet(second);
        await expect(nodeText(second, 'v_root_0')).toHaveText('Alpha from tab 1');
        await expect(nodeText(second, 'v_root_1')).toHaveText('Beta from tab 2');
    });

    test('same-node edits in two File tabs open the conflict dialog', async ({ page }) => {
        await installSharedFilesystem(page.context(), '- Original');

        await page.goto('/');
        await submitLockSheet(page);
        await expect(nodeText(page, 'v_root_0')).toHaveText('Original');
        const second = await openSecondFileTab(page);

        const before = await sharedFileContent(page);
        await editNode(page, 'v_root_0', 'File tab 1');
        await expectFileChange(page, before);

        await editNode(second, 'v_root_0', 'File tab 2');
        const dialog = second.getByRole('dialog', { name: /Sync conflict/i });
        await expect(dialog).toBeVisible({ timeout: 8000 });
        await expect(dialog).toContainText('File tab 1');
        await expect(dialog).toContainText('File tab 2');

        await dialog.getByRole('button', { name: 'Use all local' }).click();
        await dialog.getByRole('button', { name: 'Apply' }).click();
        await expect(dialog).toBeHidden({ timeout: 8000 });
        await expect(nodeText(second, 'v_root_0')).toHaveText('File tab 2');

        await second.reload();
        await submitLockSheet(second);
        await expect(nodeText(second, 'v_root_0')).toHaveText('File tab 2');
    });
});
