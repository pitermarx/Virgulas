// TrailBase backend adapter (docs/storage-interface.md §4.2/§4.5, rollout PR 3).
// RawStore + AuthProvider over a TrailBase instance's JSON APIs — pure fetch,
// no SDK (Rule 6: no new dependencies).
//
// TrailBase model: JWT auth tokens (~1h) + long-lived opaque refresh tokens;
// requests attach `Authorization: Bearer <auth_token>`; a 401 or 403 is
// answered by one token refresh + one retry before surfacing unauthenticated.
// (TrailBase reports an expired auth token as 403 on the record API, so a
// refresh that only reacted to 401 left a session stuck until sign-out.)
// Records are exposed through a Record API over an `outlines` table whose ACL
// scopes every row to its owner (`create: _REQ_.user = _USER_.id`,
// `update/delete: _ROW_.user = _USER_.id`) — the client supplies `user` and the
// ACL server-verifies it against the JWT, the same trust shape as Supabase RLS.
// `updated_at` is client-supplied (the same documented limitation as Supabase,
// docs §5); the fix is the shared server-managed-stamp follow-up.
//
// Unlike Supabase, TrailBase exposes self-service account deletion
// (`POST /api/auth/v1/delete`), so this AuthProvider's `deleteUser` is PRESENT
// and the account-deletion flow can honestly remove the auth record.
//
// Setup (self-hosting): build the app and serve it WITH TrailBase —
// `trail run --public-dir dist` — so the API and the UI share an origin and
// the client needs no URL: an empty config url means same-origin. The origin
// needs a STRICT `outlines` table with columns (id, user, data, salt,
// updated_at; the owner column a uuid BLOB referencing _user(id)) and a
// record API named `outlines` with authenticated READ/LIST/CREATE/UPDATE/
// DELETE and the owner ACL rules above. See scripts/trailbase/ for a working
// local setup and the README's self-hosting section.

import { StoreError, type AuthProvider, type AuthUser, type BackendConfig, type RawRecord, type RawStore, type SignUpResult } from './storage.js'
import { store } from './utils.js'

const RECORD_API = 'outlines'

interface TrailbaseTokens {
    auth_token: string
    refresh_token: string | null
}

interface PersistedSession {
    tokens: TrailbaseTokens
    userId: string
    email?: string
    /** The outlines row id, cached after the first write so saves stop
     * re-downloading the record just to learn the id (the records API has no
     * column projection — verified against the real server, 2026-11). */
    rowId?: string | null
}

// ── Session persistence (Rule 7: via a store slot) ───────────────────────────

function readSession(): PersistedSession | null {
    try {
        const raw = store.backendSession.get()
        if (!raw) return null
        const parsed = JSON.parse(raw)
        if (!parsed?.tokens?.auth_token || !parsed?.userId) return null
        return parsed as PersistedSession
    } catch {
        return null
    }
}

function writeSession(session: PersistedSession | null) {
    if (session) store.backendSession.set(JSON.stringify(session))
    else store.backendSession.del()
}

// ── JWT helpers (the claims carry the user identity) ─────────────────────────

function decodeJwtClaims(jwt: string): { sub?: string; email?: string } | null {
    try {
        const payload = jwt.split('.')[1]
        if (!payload) return null
        const base64 = payload.replace(/-/g, '+').replace(/_/g, '/')
        const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
        return JSON.parse(atob(padded))
    } catch {
        return null
    }
}

// ── Fetch plumbing ───────────────────────────────────────────────────────────

interface TrailbaseResponse {
    status: number
    json: any
}

function mapTrailbaseError(status: number, json: any): StoreError {
    const message = json?.error || json?.message || `The TrailBase instance returned ${status}.`
    if (status === 401 || status === 403) return new StoreError('unauthenticated', message, json)
    if (status === 404) return new StoreError('not-found', message, json)
    // The request itself was rejected — malformed email, password policy, a
    // conflicting write: retrying the same request cannot succeed. Timeout
    // and rate-limit responses stay retryable, as do 5xx server failures.
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
        return new StoreError('invalid-input', message, json)
    }
    return new StoreError('network', message, json)
}

async function parseJson(response: Response): Promise<any> {
    let text = ''
    try {
        text = await response.text()
    } catch {
        return null
    }
    if (!text) return null
    try {
        return JSON.parse(text)
    } catch {
        // TrailBase answers some validation failures with plain text (e.g. the
        // register password policy: "Password too short") — surface the text.
        return { error: text }
    }
}

/** Whether the app's own origin is a TrailBase instance. Probed once per
 * remote flow: TrailBase answers `/api/auth/v1/status` with a 200 JSON body
 * carrying an `auth_token` key; a static file server 404s it. */
export async function sameOriginTrailbase(): Promise<boolean> {
    try {
        const response = await fetch('/api/auth/v1/status', { headers: { 'Accept': 'application/json' } })
        if (!response.ok) return false
        const body = await parseJson(response)
        return !!body && typeof body === 'object' && 'auth_token' in body
    } catch {
        return false
    }
}

async function rawFetch(config: BackendConfig, path: string, init: RequestInit): Promise<TrailbaseResponse> {
    const base = (config.url || '').replace(/\/+$/, '')
    let response: Response
    try {
        response = await fetch(`${base}${path}`, init)
    } catch (error) {
        throw new StoreError('network', 'The TrailBase instance could not be reached. Check the instance URL.', error)
    }
    return { status: response.status, json: await parseJson(response) }
}

/**
 * Authenticated fetch with one transparent 401/403 → refresh → retry cycle.
 * TrailBase answers an expired auth token with 403 on the record API (verified
 * against the live instance, 2026-12), not only 401: refreshing on 401 alone
 * left the ~1h JWT unrecoverable until the user signed out and back in.
 */
async function authedFetch(config: BackendConfig, path: string, init: RequestInit): Promise<TrailbaseResponse> {
    const session = readSession()
    if (!session) throw new StoreError('unauthenticated', 'Not signed in.')

    const base = (config.url || '').replace(/\/+$/, '')
    const doFetch = async (authToken: string): Promise<TrailbaseResponse> => {
        const headers = new Headers(init.headers)
        headers.set('Authorization', `Bearer ${authToken}`)
        try {
            const response = await fetch(`${base}${path}`, { ...init, headers })
            return { status: response.status, json: await parseJson(response) }
        } catch (error) {
            throw new StoreError('network', 'The TrailBase instance could not be reached. Check the instance URL.', error)
        }
    }

    let response = await doFetch(session.tokens.auth_token)
    if ((response.status === 401 || response.status === 403) && session.tokens.refresh_token) {
        const refreshed = await rawFetch(config, '/api/auth/v1/refresh', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ refresh_token: session.tokens.refresh_token })
        })
        if (refreshed.status === 200 && refreshed.json?.auth_token) {
            session.tokens = {
                auth_token: refreshed.json.auth_token,
                refresh_token: refreshed.json.refresh_token ?? session.tokens.refresh_token
            }
            writeSession(session)
            response = await doFetch(session.tokens.auth_token)
        } else {
            // The refresh token is revoked or expired: the session is over.
            writeSession(null)
            throw new StoreError('unauthenticated', 'The session expired. Sign in again.')
        }
    }
    return response
}

// ── RawStore (§4.2) ──────────────────────────────────────────────────────────

/**
 * Normalises a row's `updated_at` to the string form used by every head token.
 * The at-rest column is INTEGER, but `RawRecord.updatedAt`, `UnlockResult.headToken`
 * and `head()` are strings; leaking the number from `readRaw()` would store a
 * number in `vmd_sync_head` and never compare equal to `head()`'s string.
 */
function headToken(updatedAt: unknown): string | null {
    return updatedAt === null || updatedAt === undefined ? null : String(updatedAt)
}

/** Lists the signed-in user's own outlines rows (the ACL scopes the list).
 * Returns the FULL record: the TrailBase records API offers no column
 * projection — `select`/`_select`/`columns`/`fields` are silently ignored
 * (probed against the real server, 2026-11) — so a cheap `head()` cannot be
 * built from this endpoint; only the write path avoids it, via the cached
 * row id. */
async function listOwn(config: BackendConfig): Promise<any | null> {
    const response = await authedFetch(config, `/api/records/v1/${RECORD_API}?_limit=1`, { method: 'GET' })
    if (response.status === 404) return null
    if (response.status === 401 || response.status === 403) throw mapTrailbaseError(response.status, response.json)
    if (response.status !== 200) throw mapTrailbaseError(response.status, response.json)
    const records = Array.isArray(response.json?.records) ? response.json.records : Array.isArray(response.json) ? response.json : []
    return records[0] ?? null
}

export function trailbaseRaw(config: BackendConfig): RawStore {
    // The records API has no column projection: the boot existence probe
    // downloads the whole record. Keep that listed record for the readRaw()
    // that follows (boot probe -> unlock decrypt) instead of downloading it a
    // second time. Only exists() caches: head() is the sync poller's probe and
    // readRaw() must fetch fresh after it so a concurrent update is merged.
    // The cache is bound to the session that listed it, so a sign-out, another
    // account, or a refreshed token never replays the previous user's row.
    // Writes and clears invalidate the cached row; a missing record is not
    // cached, so a row created elsewhere before unlock is still fetched fresh.
    let cachedRecord: any | null = null
    let cachedSessionKey: string | null = null

    function currentSessionKey(): string | null {
        const session = readSession()
        return session
            ? `${session.userId}:${session.tokens.auth_token}:${session.tokens.refresh_token ?? ''}`
            : null
    }

    async function probeExists(): Promise<boolean> {
        const record = await listOwn(config)
        cachedRecord = record
        cachedSessionKey = record !== null ? currentSessionKey() : null
        return record !== null
    }

    function takeCachedRecord(): any | null | undefined {
        const record = cachedRecord
        const key = cachedSessionKey
        cachedRecord = null
        cachedSessionKey = null
        if (!record || !key) return undefined
        return currentSessionKey() === key ? record : undefined
    }

    function clearCachedRecord() {
        cachedRecord = null
        cachedSessionKey = null
    }

    return {
        capabilities: {
            durable: 'always',
            encrypted: false,
            authenticated: true,
            changeDetection: true,
            available: true
        },

        async readRaw(): Promise<RawRecord | null> {
            let record = takeCachedRecord()
            if (record === undefined) record = await listOwn(config)
            if (!record) return null
            return {
                data: record.data,
                salt: record.salt ?? undefined,
                updatedAt: headToken(record.updated_at) ?? undefined
            }
        },

        async writeRaw(record: RawRecord): Promise<string | null> {
            clearCachedRecord()
            const session = readSession()
            if (!session) throw new StoreError('unauthenticated', 'Not signed in.')
            // Client-supplied stamp — the same documented limitation as
            // Supabase (docs §5); the server-managed-stamp follow-up covers both.
            // The at-rest column is INTEGER STRICT, so the RawRecord's ISO
            // string is normalized to epoch ms; the head token is compared
            // only against itself.
            const updatedAtMs = record.updatedAt && !Number.isNaN(Date.parse(record.updatedAt))
                ? Date.parse(record.updatedAt)
                : Date.now()

            // The row id is stable per account: cached in the session after
            // the first write, saves PATCH directly and stop re-downloading
            // the whole record just to learn the id. A 404 (the row was
            // deleted remotely, e.g. a reset on another device) drops the
            // cache and falls back to the lookup.
            if (session.rowId != null) {
                const response = await authedFetch(config, `/api/records/v1/${RECORD_API}/${session.rowId}`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ data: record.data, salt: record.salt ?? null, updated_at: updatedAtMs })
                })
                if (response.status === 200) return headToken(updatedAtMs)
                if (response.status !== 404) throw mapTrailbaseError(response.status, response.json)
                session.rowId = null
                writeSession(session)
            }

            const existing = await listOwn(config)
            if (existing?.id !== undefined && existing?.id !== null) {
                session.rowId = String(existing.id)
                writeSession(session)
                const response = await authedFetch(config, `/api/records/v1/${RECORD_API}/${existing.id}`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ data: record.data, salt: record.salt ?? null, updated_at: updatedAtMs })
                })
                if (response.status !== 200) throw mapTrailbaseError(response.status, response.json)
            } else {
                // The ACL verifies `user` against the authenticated identity.
                const response = await authedFetch(config, `/api/records/v1/${RECORD_API}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ user: session.userId, data: record.data, salt: record.salt ?? null, updated_at: updatedAtMs })
                })
                if (response.status !== 200) throw mapTrailbaseError(response.status, response.json)
                const created = Array.isArray(response.json?.ids) ? response.json.ids[0] : null
                if (created !== undefined && created !== null) {
                    session.rowId = String(created)
                    writeSession(session)
                }
            }
            return headToken(updatedAtMs)
        },

        async clearRaw(): Promise<void> {
            clearCachedRecord()
            const session = readSession()
            if (session?.rowId != null) {
                const response = await authedFetch(config, `/api/records/v1/${RECORD_API}/${session.rowId}`, { method: 'DELETE' })
                session.rowId = null
                writeSession(session)
                // 404 means the row is already gone: the cache is cleared either way.
                if (response.status === 200 || response.status === 404) return
                throw mapTrailbaseError(response.status, response.json)
            }
            const existing = await listOwn(config)
            if (existing?.id === undefined || existing?.id === null) return
            const response = await authedFetch(config, `/api/records/v1/${RECORD_API}/${existing.id}`, { method: 'DELETE' })
            if (response.status !== 200) throw mapTrailbaseError(response.status, response.json)
        },

        async exists(): Promise<boolean> {
            return probeExists()
        },

        async head(): Promise<string | null> {
            const record = await listOwn(config)
            return headToken(record?.updated_at)
        }
    }
}

// ── AuthProvider (§4.5) ──────────────────────────────────────────────────────

function userFromSession(session: PersistedSession): AuthUser {
    return { id: session.userId, email: session.email, emailVerified: true }
}

export function trailbaseAuth(config: BackendConfig): AuthProvider {
    return {
        async signUp(email, password): Promise<SignUpResult> {
            // TrailBase's register NEVER signs the user in, and reports success
            // even when the account already exists (anti-enumeration). The
            // user always follows up with a sign-in (session: false, §4.5).
            // TrailBase's default password policy requires 8 characters (the
            // instance may configure more); save the round-trip for the common
            // miss and say so in the same words the server would.
            if (password.length < 8) {
                throw new StoreError('invalid-input', 'Password too short — use at least 8 characters.')
            }
            const response = await rawFetch(config, '/api/auth/v1/register', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email, password, password_repeat: password })
            })
            if (response.status !== 200) throw mapTrailbaseError(response.status, response.json)
            return { user: { id: '', email }, session: false }
        },

        async signIn(email, password): Promise<AuthUser> {
            const response = await rawFetch(config, '/api/auth/v1/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email_or_username: email, password })
            })
            if (response.status !== 200 || !response.json?.auth_token) {
                throw mapTrailbaseError(response.status, response.json)
            }
            const tokens: TrailbaseTokens = {
                auth_token: response.json.auth_token,
                refresh_token: response.json.refresh_token ?? null
            }
            const claims = decodeJwtClaims(tokens.auth_token)
            const session: PersistedSession = {
                tokens,
                userId: claims?.sub || email,
                email: claims?.email || email
            }
            writeSession(session)
            return userFromSession(session)
        },

        async signOut(): Promise<void> {
            const session = readSession()
            if (session?.tokens.refresh_token) {
                // Best-effort: revoke the server-side session even if the
                // request fails — the local tokens are dropped regardless.
                try {
                    await rawFetch(config, '/api/auth/v1/logout', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ refresh_token: session.tokens.refresh_token })
                    })
                } catch { /* ignore */ }
            }
            writeSession(null)
        },

        async getUser(): Promise<AuthUser | null> {
            const session = readSession()
            if (!session) return null
            // Server-verified probe (§4.5): /status validates the token.
            const response = await authedFetch(config, '/api/auth/v1/status', { method: 'GET' })
            if (response.status !== 200) return null
            return userFromSession(session)
        },

        async updatePassword(newPassword): Promise<void> {
            const response = await authedFetch(config, '/api/auth/v1/change_password', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password: newPassword })
            })
            if (response.status !== 200) throw mapTrailbaseError(response.status, response.json)
        },

        async updateEmail(newEmail): Promise<void> {
            const response = await authedFetch(config, '/api/auth/v1/change_email/request', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: newEmail })
            })
            if (response.status !== 200) throw mapTrailbaseError(response.status, response.json)
        },

        /** TrailBase's self-service reset: the email links to TrailBase's own
         * hosted page where the new password is set. Anti-enumeration: the
         * request succeeds even when the account does not exist, so the UI
         * message must never claim an account was found. */
        async requestPasswordReset(email): Promise<void> {
            const response = await rawFetch(config, '/api/auth/v1/reset_password/request', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email })
            })
            // 200 = sent (or unknown account); 303 is the redirect_uri variant,
            // which this flow never sends. 400 = malformed email.
            if (response.status !== 200 && response.status !== 303) {
                throw mapTrailbaseError(response.status, response.json)
            }
        },

        /**
         * TrailBase supports self-service account deletion — PRESENT, unlike
         * Supabase (§4.5): the account-deletion flow can honestly remove the
         * auth record on a TrailBase backend.
         */
        async deleteUser(): Promise<void> {
            const response = await authedFetch(config, '/api/auth/v1/delete', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' }
            })
            if (response.status !== 200) throw mapTrailbaseError(response.status, response.json)
            writeSession(null)
        },

        capabilities: {
            passwordReset: true,
            oauth: false
        }
    }
}
