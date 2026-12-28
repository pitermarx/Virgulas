// Cross-tab Web Locks.
//
// Every persistent write in the browser serializes through one Web Lock, and
// every Remote backend step through another. Those locks are held only for the
// read-merge-write / sync step itself (never for a network push or a modal), so
// a contended save waits for another tab's storage write, not for its backend
// round trip. The Remote poll leader holds a third lock for as long as its
// visible, online tab owns the poll loop (polling.ts).
//
// Browsers in the supported floor all ship Web Locks; when the API is absent
// each caller runs its work locally (best effort, same as the rest of the
// unsupported-API checks) instead of blocking the app.

import { log } from './utils.js'

const WRITE_LOCK_NAME = 'virgulas-document-write'
const SYNC_LOCK_NAME = 'virgulas-remote-sync'

type LockRequest = (
    name: string,
    options: { mode?: 'exclusive' | 'shared'; signal?: AbortSignal },
    callback: () => Promise<unknown>
) => Promise<unknown>

function lockManager(): { request: LockRequest } | null {
    if (typeof navigator === 'undefined') return null
    const locks = (navigator as Navigator & { locks?: { request?: LockRequest } }).locks
    return locks && typeof locks.request === 'function' ? (locks as { request: LockRequest }) : null
}

function withLock<T>(name: string, work: () => Promise<T>): Promise<T> {
    const manager = lockManager()
    if (!manager) return work()
    return manager.request(name, { mode: 'exclusive' }, work) as Promise<T>
}

/** Serialize a local/remote duplicate read-merge-write across tabs. */
export function withDocumentWriteLock<T>(work: () => Promise<T>): Promise<T> {
    return withLock(WRITE_LOCK_NAME, work)
}

/** Serialize the Remote backend pull/push step across tabs. */
export function withRemoteSyncLock<T>(work: () => Promise<T>): Promise<T> {
    return withLock(SYNC_LOCK_NAME, work)
}

export interface HeldLock {
    release(): void
}

/**
 * Request an exclusive cross-tab lock and hold it until `release()`.
 * `onAcquired` runs when this context becomes the holder; while another context
 * holds the lock the request waits in the browser queue and takes over
 * automatically when the holder releases or closes. Returning `false` from
 * `onAcquired` declines the lock and releases it immediately. Without Web
 * Locks the callback runs immediately (best-effort local fallback).
 */
export function holdExclusiveLock(name: string, onAcquired: () => boolean | void): HeldLock {
    let active = true
    let acquired = false
    let endHold: (() => void) | null = null
    const abort = new AbortController()
    const manager = lockManager()

    function beginHold(): boolean {
        acquired = true
        return onAcquired() !== false
    }

    if (!manager) {
        beginHold()
        return { release() { active = false } }
    }

    const release = () => {
        if (!active) return
        active = false
        if (endHold) {
            const end = endHold
            endHold = null
            end()
        } else if (!acquired) {
            abort.abort()
        }
    }

    const fallback = (error: unknown) => {
        if ((error as { name?: string } | null)?.name === 'AbortError') return
        if (!active || acquired) return
        log('[Sync] Poll leadership lock failed; polling without a leader:', error)
        beginHold()
    }

    let request: Promise<unknown>
    try {
        request = manager.request(name, { mode: 'exclusive', signal: abort.signal }, async () => {
            if (!active) return
            if (!beginHold()) return
            await new Promise<void>((resolve) => {
                if (!active) {
                    resolve()
                    return
                }
                endHold = resolve
            })
            endHold = null
        })
    } catch (error) {
        fallback(error)
        return { release: () => { active = false } }
    }
    void request.catch(fallback)
    return { release }
}
