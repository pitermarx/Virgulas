// Shared TrailBase session, token refresh and error plumbing for the REST
// adapters (trailbaseBackend.ts for auth/records and trailbaseDocument.ts for
// the VGB1 document endpoint prototype).
//
// Rule 7: session tokens are persisted only through the `store.backendSession`
// slot; nothing here touches document payloads.

import { StoreError, type BackendConfig } from './storage.js'
import { store } from './utils.js'

export interface TrailbaseTokens {
    auth_token: string
    refresh_token: string | null
}

export interface PersistedSession {
    tokens: TrailbaseTokens
    userId: string
    email?: string
    /** The outlines row id, cached by the record adapter after the first write. */
    rowId?: string | null
}

export function readSession(): PersistedSession | null {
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

export function writeSession(session: PersistedSession | null) {
    if (session) store.backendSession.set(JSON.stringify(session))
    else store.backendSession.del()
}

export function decodeJwtClaims(jwt: string): { sub?: string; email?: string } | null {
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

export interface TrailbaseResponse {
    status: number
    json: any
}

export interface TrailbaseBytesResponse extends TrailbaseResponse {
    headers: Headers
    bytes: Uint8Array
}

export function mapTrailbaseError(status: number, json: any): StoreError {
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

export async function rawFetch(config: BackendConfig, path: string, init: RequestInit): Promise<TrailbaseResponse> {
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
async function fetchWithSession(config: BackendConfig, path: string, init: RequestInit): Promise<Response> {
    const session = readSession()
    if (!session) throw new StoreError('unauthenticated', 'Not signed in.')

    const base = (config.url || '').replace(/\/+$/, '')
    const doFetch = async (authToken: string): Promise<Response> => {
        const headers = new Headers(init.headers)
        headers.set('Authorization', `Bearer ${authToken}`)
        try {
            return await fetch(`${base}${path}`, { ...init, headers })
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

export async function authedFetch(config: BackendConfig, path: string, init: RequestInit): Promise<TrailbaseResponse> {
    const response = await fetchWithSession(config, path, init)
    return { status: response.status, json: await parseJson(response) }
}

/** Authenticated fetch that preserves the raw response bytes and headers — for
 * binary endpoints (VGB1 documents). Error bodies are decoded as the small JSON
 * or plain-text shape the TrailBase adapters map; successful binary bodies are
 * never parsed as JSON. */
export async function authedFetchBytes(config: BackendConfig, path: string, init: RequestInit): Promise<TrailbaseBytesResponse> {
    const response = await fetchWithSession(config, path, init)
    let bytes: Uint8Array
    try {
        bytes = new Uint8Array(await response.arrayBuffer())
    } catch (error) {
        throw new StoreError('network', 'The TrailBase response could not be read.', error)
    }
    let json: any = null
    if (response.status >= 400 && bytes.length > 0) {
        let text = ''
        try {
            text = new TextDecoder().decode(bytes)
        } catch { /* leave json null */ }
        if (text) {
            try {
                json = JSON.parse(text)
            } catch {
                json = { error: text }
            }
        }
    }
    return { status: response.status, headers: response.headers, bytes, json }
}
