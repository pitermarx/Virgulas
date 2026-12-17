// The single-writer tab lock.
//
// A persistent document (Local, Remote or File) may be open for editing in one
// tab at a time. The first tab to unlock takes a Web Lock and holds it for the
// session; another tab that tries to unlock gets a `TabLockedError` and the app
// shows the takeover screen. "Take over here" asks the holder to lock and
// release over BroadcastChannel, so the old tab stops writing before the new one
// starts. Memory mode has no stored document and is deliberately not exclusive.
//
// The lock is acquired at unlock, not at boot: two tabs may sit on the lock
// screen, and the first one to unlock wins.

import { signal } from '@preact/signals'

export type TabLockState = 'idle' | 'leader' | 'secondary' | 'waiting'

/** What the app shell should show. `secondary` and `waiting` render the takeover screen. */
export const tabLockState = signal<TabLockState>('idle')

const LOCK_NAME = 'virgulas-document'
const CHANNEL_NAME = 'virgulas-tab-lock'

type LockCallback = (lock: unknown) => Promise<void>

interface LockManagerLike {
  request(name: string, callback: LockCallback): Promise<void>
  request(name: string, options: { ifAvailable?: boolean }, callback: LockCallback): Promise<void>
  query?: () => Promise<{ held: Array<{ name?: string }> }>
}

type TabMessage = { type: 'takeover-request' }

let releaseHold: (() => void) | null = null
let acquisition: Promise<boolean> | null = null
let lockGeneration = 0
let channel: BroadcastChannel | null = null
let takeoverHandler: (() => Promise<void>) | null = null

function lockManager(): LockManagerLike | null {
  if (typeof navigator === 'undefined') return null
  const locks = (navigator as Navigator & { locks?: LockManagerLike }).locks
  return locks && typeof locks.request === 'function' ? locks : null
}

/** True when this browser can enforce the single-writer rule. */
export function isDocumentLockSupported(): boolean {
  return !!lockManager()
}

/** True when another tab currently holds the document lock. */
export async function documentLockHeldElsewhere(): Promise<boolean> {
  const manager = lockManager()
  if (!manager?.query) return false
  try {
    const state = await manager.query()
    return state.held.some(lock => lock.name === LOCK_NAME)
  } catch {
    return false
  }
}

function ensureChannel() {
  if (channel || typeof BroadcastChannel === 'undefined') return
  channel = new BroadcastChannel(CHANNEL_NAME)
  channel.addEventListener('message', (event: MessageEvent<TabMessage>) => {
    if (event.data?.type === 'takeover-request') void handleTakeoverRequest()
  })
}

/** The app registers this so a takeover request flushes and locks the holder. */
export function setTakeoverHandler(handler: (() => Promise<void>) | null) {
  takeoverHandler = handler
}

async function handleTakeoverRequest() {
  if (tabLockState.peek() !== 'leader') return
  // Without a handler the holder cannot stop writing safely, so it keeps the lock.
  if (!takeoverHandler) return
  try {
    await takeoverHandler()
  } catch {
    // The handler's job is to stop writes; even a failed flush must release.
  } finally {
    releaseDocumentLock('handed-over')
  }
}

/**
 * Takes the document lock. Returns false when another tab holds it.
 *
 * `wait` is the takeover path: it waits for the holder to release instead of
 * failing immediately.
 */
export function acquireDocumentLock(options: { wait?: boolean } = {}): Promise<boolean> {
  if (tabLockState.peek() === 'leader') return Promise.resolve(true)
  if (acquisition) return acquisition

  const generation = lockGeneration
  const manager = lockManager()
  if (!manager) {
    // No Web Locks API: never block the app on a guard the browser cannot enforce.
    tabLockState.value = 'leader'
    ensureChannel()
    return Promise.resolve(true)
  }

  ensureChannel()
  const pending = new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (value: boolean) => {
      if (settled) return
      settled = true
      resolve(value)
    }

    const callback = async (lock: unknown) => {
      if (!lock) {
        tabLockState.value = 'secondary'
        finish(false)
        return
      }
      // A release while this request was queued (a mode switch, for example)
      // invalidates it: return immediately so the lock is not held by a tab
      // that is no longer using the document.
      if (generation !== lockGeneration) {
        finish(false)
        return
      }
      let release!: () => void
      const hold = new Promise<void>(resolveHold => { release = resolveHold })
      releaseHold = release
      tabLockState.value = 'leader'
      finish(true)
      await hold
      if (releaseHold === release) releaseHold = null
    }

    try {
      const request = options.wait
        ? manager.request(LOCK_NAME, callback)
        : manager.request(LOCK_NAME, { ifAvailable: true }, callback)
      void request.catch(() => {
        tabLockState.value = 'secondary'
        finish(false)
      })
    } catch {
      tabLockState.value = 'secondary'
      finish(false)
    }
  })

  acquisition = pending
  void pending.then(
    () => { if (acquisition === pending) acquisition = null },
    () => { if (acquisition === pending) acquisition = null }
  )
  return pending
}

/** Releases this tab's lock. `handed-over` leaves the old tab on the takeover screen. */
export function releaseDocumentLock(reason: 'idle' | 'handed-over' = 'idle') {
  lockGeneration += 1
  const release = releaseHold
  releaseHold = null
  release?.()
  tabLockState.value = reason === 'handed-over' ? 'secondary' : 'idle'
}

/**
 * Asks the current holder to lock and release, then waits for the lock.
 * Resolves true once this tab is the writer.
 */
export async function requestTakeover(): Promise<boolean> {
  if (tabLockState.peek() === 'leader') return true
  ensureChannel()
  tabLockState.value = 'waiting'
  channel?.postMessage({ type: 'takeover-request' } satisfies TabMessage)
  const acquired = await acquireDocumentLock({ wait: true })
  if (!acquired && tabLockState.peek() === 'waiting') tabLockState.value = 'secondary'
  return acquired
}

/** Test seam: drop the lock and the channel so a suite starts from idle. */
export function resetTabLockForTests() {
  lockGeneration += 1
  const release = releaseHold
  releaseHold = null
  release?.()
  channel?.close()
  channel = null
  takeoverHandler = null
  acquisition = null
  tabLockState.value = 'idle'
}

export class TabLockedError extends Error {
  constructor() {
    super('This document is open in another tab. Take it over here or close the other tab.')
    this.name = 'TabLockedError'
  }
}
