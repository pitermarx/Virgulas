// Short-lived cross-tab write lock.
//
// Every persistent write in the browser serializes through this one Web Lock.
// The lock is held only for the read-merge-write itself (never for a network
// push or a modal), so a contended save waits for another tab's storage write,
// not for its backend round trip. Browsers in the supported floor all ship Web
// Locks; when the API is absent the write still runs (best effort, same as the
// rest of the unsupported-API checks) instead of blocking the app.

const WRITE_LOCK_NAME = 'virgulas-document-write'
const SYNC_LOCK_NAME = 'virgulas-remote-sync'

type LockRequest = (
    name: string,
    options: { mode?: 'exclusive' | 'shared' },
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
