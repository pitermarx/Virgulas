import { test, expect, type Page } from '../test';

/**
 * The sync server is TrailBase on the origin serving the app (`trail run
 * --public-dir dist`, docs: server resolution) — there is no backend picker
 * and no URL to configure. These tests route-mock the same-origin
 * `/api/...` endpoints (the app is served by the static dev server; the
 * same-origin probe finds the mocked TrailBase), and drive the wizard and a
 * full register/sign-in/push flow against it.
 */

type TrailRow = { revision: number; owner: string; data: Uint8Array }

type TrailState = {
    users: Map<string, { id: string; email: string; password: string }>
    row: TrailRow | null
    loginCalls: number
    registerCalls: number
    putCalls: number
    documentDeleteCalls: number
    authDeleteCalls: number
    stalePutOnce?: boolean
}

function makeTrailState(): TrailState {
    return { users: new Map(), row: null, loginCalls: 0, registerCalls: 0, putCalls: 0, documentDeleteCalls: 0, authDeleteCalls: 0 };
}

/** Installs the route-mocked TrailBase API. The state lives in the Node scope:
 * Playwright route handlers run here, not in the page. */
const installTrailbaseMock = async (page: Page, state: TrailState) => {
    // The e2e fixture pins Supabase in `backendconfig` for every navigation,
    // and an explicit override outranks the same-origin probe. Remove it so
    // the probe decides and resolves the mocked TrailBase on this origin.
    // Init scripts run in registration order, so this runs after the fixture's.
    await page.addInitScript(() => localStorage.removeItem('backendconfig'));

    const fulfill = (route: any, status: number, body?: any) =>
        route.fulfill({ status, contentType: 'application/json', body: body ? JSON.stringify(body) : undefined });

    await page.route('**/api/auth/v1/**', async (route) => {
        const path = new URL(route.request().url()).pathname;
        const body = route.request().postData() ? JSON.parse(route.request().postData()!) : {};

        if (path.endsWith('/api/auth/v1/register')) {
            state.registerCalls++;
            if (!body.email || !body.password || body.password !== body.password_repeat) {
                return fulfill(route, 400, { error: 'bad registration' });
            }
            state.users.set(body.email, { id: 'tb-user-1', email: body.email, password: body.password });
            return fulfill(route, 200, {});
        }
        if (path.endsWith('/api/auth/v1/login')) {
            state.loginCalls++;
            const user = state.users.get(body.email_or_username);
            if (!user || user.password !== body.password) return fulfill(route, 401, { error: 'Invalid login credentials' });
            const jwt = 'h.' + btoa(JSON.stringify({ sub: user.id, email: user.email })) + '.s';
            return fulfill(route, 200, { auth_token: jwt, refresh_token: 'ref-' + state.loginCalls, csrf_token: 'c' });
        }
        if (path.endsWith('/api/auth/v1/status')) {
            // Unauthenticated: the same-origin probe's marker — a 200 JSON body
            // carrying an `auth_token` key says "TrailBase lives here".
            const auth = route.request().headers()['authorization'] || '';
            if (!auth.startsWith('Bearer ')) return fulfill(route, 200, { auth_token: null, refresh_token: null, csrf_token: null });
            return fulfill(route, 200, { user: { id: 'tb-user-1' } });
        }
        if (path.endsWith('/api/auth/v1/delete')) {
            state.authDeleteCalls++;
            return fulfill(route, 200, {});
        }
        return fulfill(route, 404, {});
    });

    // The custom TrailBase document endpoint (binary VGB1 transport + ETag CAS).
    // `state.stalePutOnce` lets a test simulate another writer winning between
    // the app's head probe and its PUT.
    await page.route('**/api/virgulas/v1/document**', async (route) => {
        const path = new URL(route.request().url()).pathname;
        const method = route.request().method();
        const auth = route.request().headers()['authorization'] || '';
        if (!auth.startsWith('Bearer ')) return fulfill(route, 401, { error: 'no auth' });

        const etag = state.row ? `"r${state.row.revision}"` : null;
        const headers = (extra: Record<string, string> = {}) => ({
            ...(etag ? { ETag: etag, 'X-VG-Revision': String(state.row!.revision) } : {}),
            ...extra
        });

        if (path.endsWith('/meta')) {
            if (!state.row) return fulfill(route, 404, { error: 'No document exists.' });
            return route.fulfill({ status: 200, headers: headers(), body: '' });
        }
        if (method === 'GET') {
            if (!state.row) return fulfill(route, 404, { error: 'No document exists.' });
            return route.fulfill({
                status: 200,
                headers: headers({ 'Content-Type': 'application/vnd.virgulas.document' }),
                body: Buffer.from(state.row.data)
            });
        }
        if (method === 'PUT') {
            state.putCalls++;
            const raw = route.request().postDataBuffer();
            const bytes = raw ? Uint8Array.from(raw) : new Uint8Array();
            if (state.stalePutOnce) {
                state.stalePutOnce = false;
                // Another device wins the revision race; the client retry must
                // re-read this newer row and merge rather than overwrite it.
                const base = state.row ?? { revision: 0, owner: 'tb-user-1', data: bytes };
                state.row = { ...base, revision: base.revision + 1, data: bytes };
                return route.fulfill({
                    status: 412,
                    headers: { 'Content-Type': 'application/json', ETag: `"r${state.row.revision}"` },
                    body: JSON.stringify({ error: 'The document changed.', code: 'stale-write' })
                });
            }
            const ifNoneMatch = route.request().headers()['if-none-match'];
            const ifMatch = route.request().headers()['if-match'];
            if (!state.row) {
                if (ifNoneMatch !== '*') {
                    return fulfill(route, 412, { error: 'The document does not exist.', code: 'stale-write' });
                }
                state.row = { revision: 1, owner: 'tb-user-1', data: bytes };
            } else {
                if (ifMatch !== etag) {
                    return route.fulfill({
                        status: 412,
                        headers: { 'Content-Type': 'application/json', ETag: etag! },
                        body: JSON.stringify({ error: 'The document changed.', code: 'stale-write' })
                    });
                }
                state.row = { revision: state.row.revision + 1, owner: 'tb-user-1', data: bytes };
            }
            return route.fulfill({
                status: 200,
                headers: {
                    ETag: `"r${state.row.revision}"`,
                    'X-VG-Revision': String(state.row.revision)
                },
                body: ''
            });
        }
        if (method === 'DELETE') {
            state.documentDeleteCalls++;
            state.row = null;
            return route.fulfill({ status: 204, body: '' });
        }
        return fulfill(route, 404, {});
    });
};

/** Decrypts the mocked row's VGB1 envelope in the page (the app's e2e crypto). */
const decryptRow = async (page: Page, passphrase: string): Promise<string> => {
    const data = state?.row ? Buffer.from(state.row.data).toString('base64') : null;
    return await page.evaluate(async ({ passphrase, data }: { passphrase: string; data: string | null }) => {
        const app: any = (await import('/js/app.js' as string)).e2e;
        if (!data) return '';
        const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        return await app.decryptVGB1(bytes, passphrase);
    }, { passphrase, data });
};

let state: TrailState;

/** Signs into the mocked TrailBase from a remembered Remote boot. */
const unlockRememberedRemote = async (page: Page) => {
    await page.goto('/');
    await page.evaluate(() => {
        localStorage.clear();
        localStorage.setItem('vmd_last_mode', 'remote');
    });
    await page.reload();

    await expect(page.getByText('Remote — this server')).toBeVisible({ timeout: 15000 });
    await page.getByLabel('Email').fill('owner@virgulas.com');
    await page.getByLabel('Account password').fill('pw-123456');
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.getByLabel('Encryption passphrase').fill('trail-pass-1');
    await page.getByRole('button', { name: 'Unlock' }).click();
    await expect(page.locator('body')).toHaveAttribute('data-main-view', 'rendered');
};

/** A fresh first-run: no remembered mode and no pinned backend config — so the
 * same-origin probe decides the backend. Seeds local mode so the boot lands
 * on the lock screen (memory mode would bypass it). */
const freshVisit = async (page: Page) => {
    await page.goto('/');
    await page.evaluate(() => {
        localStorage.clear();
        localStorage.setItem('vmd_last_mode', 'local');
    });
    await page.reload();
};

const expectLockScreen = async (page: Page) => {
    // The boot for a remembered-local/'empty' state lands on the unlock step;
    // reach the Remote credentials form via the wizard (as the other specs do).
    await expect(page.locator('.bottom-sheet')).toBeVisible({ timeout: 15000 });
    const wizard = page.locator('.wizard-options');
    if (!(await wizard.isVisible().catch(() => false))) {
        await page.getByRole('button', { name: /Change mode/i }).click();
    }
    await page.getByRole('button', { name: /In the cloud/ }).click();
};

test.describe('same-origin server resolution', () => {
    test('the wizard\'s cloud step goes straight to the credentials form, naming the server', async ({ page }) => {
        state = makeTrailState();
        await installTrailbaseMock(page, state);
        await freshVisit(page);
        await expectLockScreen(page);

        // The same-origin probe resolved the mocked TrailBase: the form names
        // it, and no backend picker or URL field exists anywhere.
        await expect(page.getByText('Remote — this server')).toBeVisible();
        await expect(page.getByRole('radiogroup')).toHaveCount(0);
        await expect(page.getByLabel(/URL/)).toHaveCount(0);
        await expect(page.getByLabel('Email')).toBeVisible();
    });
});

test.describe('TrailBase end-to-end (same origin)', () => {
    test('registers, signs in and pushes the document to the TrailBase instance', async ({ page }) => {
        state = makeTrailState();
        await installTrailbaseMock(page, state);
        await freshVisit(page);
        await expectLockScreen(page);

        // Register first: TrailBase's register never signs the user in.
        await page.getByLabel('Email').fill('owner@virgulas.com');
        await page.getByLabel('Account password').fill('pw-123456');
        await page.getByRole('button', { name: 'Sign up' }).click();
        // The anti-enumeration register reports success; the app stays on the
        // credentials form (email prefilled) with the explainer. Sign in with
        // the same credentials.
        await expect(page.getByText(/Sign-up submitted/)).toBeVisible();
        await page.getByRole('button', { name: 'Continue', exact: true }).click();
        await page.getByLabel('Encryption passphrase').fill('trail-pass-1');
        await page.getByRole('button', { name: 'Unlock' }).click();
        await expect(page.locator('body')).toHaveAttribute('data-main-view', 'rendered');

        // Edit: the unlock's first-time write created revision 1 through the
        // binary endpoint; the edit's save must conditionally update it (If-Match).
        await page.locator('.node-text-md').first().click();
        await page.locator('.node-content input').first().fill('TrailBase edit');
        await page.locator('body').click();

        await expect.poll(() => state.putCalls, { timeout: 15000 }).toBe(2);
        expect(state.row?.owner).toBe('tb-user-1'); // identity comes from the verified auth context
        expect(state.row?.revision).toBe(2);        // create on unlock + conditional edit update
        expect(Array.from(state.row!.data.slice(0, 4))).toEqual([0x56, 0x47, 0x42, 0x31]); // "VGB1"

        // The row's data is ciphertext — decrypt the binary envelope in the page.
        const firstDecrypt = await decryptRow(page, 'trail-pass-1');
        expect(firstDecrypt).toContain('TrailBase edit');

        // The second save conditionally updates the same row.
        await page.locator('.node-text-md').first().click();
        await page.locator('.node-content input').first().fill('TrailBase edit 2');
        await page.locator('body').click();

        await expect.poll(async () => await decryptRow(page, 'trail-pass-1'), { timeout: 15000 }).toContain('TrailBase edit 2');
        expect(state.putCalls).toBe(3);
        expect(state.row?.owner).toBe('tb-user-1');
        expect(state.row?.revision).toBe(3);
    });

    test('a stale write pulls and merges instead of overwriting the winner', async ({ page }) => {
        state = makeTrailState();
        state.users.set('owner@virgulas.com', { id: 'tb-user-1', email: 'owner@virgulas.com', password: 'pw-123456' });
        await installTrailbaseMock(page, state);
        await unlockRememberedRemote(page);
        expect(state.putCalls).toBe(1); // first-time seed created revision 1

        // The next PUT loses the revision race (another writer won and wrote
        // the same content); the client must pull/merge the new revision rather
        // than retrying with the stale precondition or overwriting blindly.
        state.stalePutOnce = true;
        await page.locator('.node-text-md').first().click();
        await page.locator('.node-content input').first().fill('Stale race edit');
        await page.locator('body').click();

        await expect.poll(async () => await decryptRow(page, 'trail-pass-1'), { timeout: 15000 }).toContain('Stale race edit');
        expect(state.putCalls).toBe(2); // create + the one stale attempt; no blind second PUT
        expect(state.row?.revision).toBe(2);
        expect(state.row?.owner).toBe('tb-user-1');
    });

    test('the remembered remote mode boots straight into its unlock flow', async ({ page }) => {
        state = makeTrailState();
        // An existing account on the instance: this flow signs in directly.
        state.users.set('owner@virgulas.com', { id: 'tb-user-1', email: 'owner@virgulas.com', password: 'pw-123456' });
        await installTrailbaseMock(page, state);
        await unlockRememberedRemote(page);
        expect(state.loginCalls).toBeGreaterThanOrEqual(1);
    });

    test('deletes the account itself when the backend supports self-service deletion', async ({ page }) => {
        state = makeTrailState();
        state.users.set('owner@virgulas.com', { id: 'tb-user-1', email: 'owner@virgulas.com', password: 'pw-123456' });
        await installTrailbaseMock(page, state);
        await unlockRememberedRemote(page);

        await page.getByRole('button', { name: 'Options' }).click();
        await expect(page.getByRole('heading', { name: 'Options' })).toBeVisible();
        // TrailBase's deleteUser is present, so the copy promises the account
        // deletion rather than Supabase's kept-record caveat.
        await expect(page.getByText(/and the account itself, then signs out/)).toBeVisible();
        await expect(page.getByText(/The account itself is kept/)).toHaveCount(0);

        page.once('dialog', (dialog) => dialog.accept());
        await page.getByRole('button', { name: 'Delete account' }).click();

        await expect(page.locator('.status-memory-badge')).toBeVisible({ timeout: 5000 });
        expect(state.documentDeleteCalls).toBe(1);
        expect(state.authDeleteCalls).toBe(1);
        expect(state.row).toBeNull();
    });
});
