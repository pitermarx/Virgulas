import { test, expect, encryptMockDoc, installMockSupabase, unlockRemote, type Page } from '../test';

/**
 * The background poll against a mocked remote: it starts after a Remote unlock,
 * stops at lock and sign-out, pauses while conflicts are pending, and never
 * writes back a merged document the remote already holds.
 *
 * The merge algorithm itself is covered by the unit suites (`merge.test.ts`,
 * `sync.test.ts`); these specs only exercise the browser-side scheduling.
 */
const PASSPHRASE = 'sync-pass';

const bootRemote = async (page: Page) => {
    const record = await encryptMockDoc(
        { id: 'root', text: 'Root', children: [{ id: 'n1', text: 'Sync Node', children: [] }] },
        PASSPHRASE
    );
    await installMockSupabase(page, {
        downloadData: record,
        rememberedMode: 'remote',
        resetStorage: true,
        // Every head probe reports a fresh timestamp, so each poll pulls.
        headAdvances: true,
        speedUpPolling: true,
        userEmail: 'poll@test.com'
    });
    await page.goto('/');
    await unlockRemote(page, { email: 'poll@test.com', password: 'pass', passphrase: PASSPHRASE });
};

const headCalls = (page: Page) => page.evaluate(() => (window as any).__mockSupabase.headCalls);
const tabHeadCalls = (page: Page) => page.evaluate(() => (window as any).__mockSupabaseTabHeadCalls);
const upsertCount = (page: Page) => page.evaluate(() => (window as any).__mockSupabase.upsertCallCount);

const setVisibility = (page: Page, state: 'visible' | 'hidden') => page.evaluate((state) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new Event('visibilitychange'));
}, state);

const setOnline = (page: Page, online: boolean) => page.evaluate((online) => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online });
    window.dispatchEvent(new Event(online ? 'online' : 'offline'));
}, online);

/** Advance the fake clock and prove no poll completed after an in-flight one settles. */
const expectNoPollsFor = async (page: Page, ms = 300) => {
    await expect.poll(async () => {
        const before = await tabHeadCalls(page);
        await page.clock.fastForward(ms);
        return (await tabHeadCalls(page)) - before;
    }, { timeout: 5000, intervals: [50] }).toBe(0);
};

test.describe('Sync polling', () => {
    test('starts after a remote unlock and stops at lock', async ({ page }) => {
        await bootRemote(page);

        await expect.poll(() => headCalls(page), { timeout: 10000, intervals: [100] }).toBeGreaterThan(0);

        await page.evaluate(async () => {
            const persistence = (await import('/js/app.js' as string)).e2e.persistence;
            persistence.lock();
        });
        await expect(page.getByRole('heading', { name: /Unlock Virgulas/i })).toBeVisible();

        const baseline = await headCalls(page);
        await expect.poll(
            () => headCalls(page).then(count => count - baseline),
            { timeout: 10000, intervals: [200, 200, 200, 200] }
        ).toBeLessThanOrEqual(1);
    });

    test('a pull whose merged document matches the remote does not write it back', async ({ page }) => {
        await bootRemote(page);
        const pollBaseline = await headCalls(page);
        const upsertBaseline = await upsertCount(page);

        await expect.poll(
            () => headCalls(page).then(count => count - pollBaseline),
            { timeout: 10000, intervals: [100] }
        ).toBeGreaterThanOrEqual(2);

        // Every poll pulls; none may create a new revision.
        await expect.poll(() => upsertCount(page), { timeout: 5000, intervals: [100] }).toBe(upsertBaseline);
    });

    test('stops after the remote sign-out flow', async ({ page }) => {
        await bootRemote(page);
        await expect.poll(() => headCalls(page), { timeout: 10000, intervals: [100] }).toBeGreaterThan(0);

        await page.getByRole('button', { name: 'Options' }).click();
        page.once('dialog', (dialog) => dialog.accept());
        await page.getByRole('button', { name: 'Sign out', exact: true }).click();
        await expect(page.locator('.status-memory-badge')).toBeVisible({ timeout: 5000 });

        const baseline = await headCalls(page);
        await expect.poll(
            () => headCalls(page).then(count => count - baseline),
            { timeout: 10000, intervals: [200, 200, 200, 200] }
        ).toBeLessThanOrEqual(1);
    });

    test('pauses while conflicts are pending and resumes after resolution', async ({ page }) => {
        await bootRemote(page);
        await expect.poll(() => headCalls(page), { timeout: 10000, intervals: [100] }).toBeGreaterThan(0);

        await page.evaluate(async () => {
            const { pendingConflicts } = (await import('/js/app.js' as string)).e2e;
            pendingConflicts.value = [{
                nodeId: 'n1',
                nodeText: 'Sync Node',
                field: 'text',
                localValue: 'Local Value',
                remoteValue: 'Remote Value'
            }];
        });
        // A poll already in flight when the conflict was published may still
        // probe once; measure from after the publish.
        const baseline = await headCalls(page);
        await expect.poll(
            () => headCalls(page).then(count => count - baseline),
            { timeout: 3000, intervals: [120, 120, 120, 120] }
        ).toBeLessThanOrEqual(1);

        await page.evaluate(async () => {
            const { pendingConflicts } = (await import('/js/app.js' as string)).e2e;
            pendingConflicts.value = [];
        });

        await expect.poll(() => headCalls(page), { timeout: 10000, intervals: [100] }).toBeGreaterThan(baseline);
    });

    test('stops polling while hidden or offline and resumes immediately', async ({ page }) => {
        // Fake clock before boot: the poll interval (sped up to 60 ms by the
        // mock) is deterministic, and fast-forwarding proves absence of polls.
        await page.clock.install();
        await bootRemote(page);
        await page.clock.fastForward(60);
        await expect.poll(() => tabHeadCalls(page), { timeout: 5000 }).toBeGreaterThan(0);

        const beforeHidden = await tabHeadCalls(page);
        await page.clock.fastForward(120);
        await expect.poll(() => tabHeadCalls(page), { timeout: 5000 }).toBeGreaterThanOrEqual(beforeHidden + 2);

        await setVisibility(page, 'hidden');
        await expectNoPollsFor(page);
        const hiddenBaseline = await tabHeadCalls(page);

        await setVisibility(page, 'visible');
        await expect.poll(() => tabHeadCalls(page), { timeout: 5000 }).toBeGreaterThan(hiddenBaseline);

        const offlineBaseline = await tabHeadCalls(page);
        await setOnline(page, false);
        await expectNoPollsFor(page);
        expect(await tabHeadCalls(page)).toBeGreaterThanOrEqual(offlineBaseline);

        const beforeOnline = await tabHeadCalls(page);
        await setOnline(page, true);
        await expect.poll(() => tabHeadCalls(page), { timeout: 5000 }).toBeGreaterThan(beforeOnline);
    });

    test('elects one visible poll leader and hands over when it hides', async ({ page }) => {
        const record = await encryptMockDoc(
            { id: 'root', text: 'Root', children: [{ id: 'n1', text: 'Sync Node', children: [] }] },
            PASSPHRASE
        );
        await installMockSupabase(page, {
            downloadData: record,
            rememberedMode: 'remote',
            resetStorage: true,
            sharedState: true,
            speedUpPolling: true,
            userEmail: 'poll@test.com'
        });
        await page.goto('/');
        await unlockRemote(page, { email: 'poll@test.com', password: 'pass', passphrase: PASSPHRASE });

        const second = await page.context().newPage();
        await second.route('https://um.vps.pitermarx.com/**', route => route.abort());
        await installMockSupabase(second, {
            downloadData: record,
            rememberedMode: 'remote',
            resetStorage: false,
            sharedState: true,
            speedUpPolling: true,
            userEmail: 'poll@test.com'
        });
        await second.goto('/');
        await unlockRemote(second, { email: 'poll@test.com', password: 'pass', passphrase: PASSPHRASE });

        // Headless pages do not reliably report visibility, so make both
        // visible explicitly and let the Web Lock choose the leader.
        await Promise.all([setVisibility(page, 'visible'), setVisibility(second, 'visible')]);
        const firstBaseline = await tabHeadCalls(page);
        const secondBaseline = await tabHeadCalls(second);
        await expect.poll(async () => Math.max(
            (await tabHeadCalls(page)) - firstBaseline,
            (await tabHeadCalls(second)) - secondBaseline
        ), { timeout: 5000, intervals: [100] }).toBeGreaterThanOrEqual(3);

        const firstPolls = (await tabHeadCalls(page)) - firstBaseline;
        const secondPolls = (await tabHeadCalls(second)) - secondBaseline;
        expect(firstPolls === 0 || secondPolls === 0, 'only one tab polls').toBe(true);
        const firstLeads = firstPolls > 0;
        const leader = firstLeads ? page : second;
        const follower = firstLeads ? second : page;
        const followerBaseline = await tabHeadCalls(follower);

        await setVisibility(leader, 'hidden');
        await expect.poll(() => tabHeadCalls(follower), { timeout: 5000, intervals: [100] })
            .toBeGreaterThan(followerBaseline);

        const followerAfterTakeover = await tabHeadCalls(follower);
        const leaderAfterHide = await tabHeadCalls(leader);
        await expect.poll(() => tabHeadCalls(follower), { timeout: 5000, intervals: [100] })
            .toBeGreaterThanOrEqual(followerAfterTakeover + 3);
        expect((await tabHeadCalls(leader)) - leaderAfterHide).toBeLessThanOrEqual(1);
    });
});
