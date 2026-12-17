import { afterEach, beforeEach, describe, it } from 'bun:test'
import {
  acquireDocumentLock,
  documentLockHeldElsewhere,
  releaseDocumentLock,
  requestTakeover,
  resetTabLockForTests,
  tabLockState
} from '../../../source/js/tabLock.js'
import { assert, assertEqual } from '../testing.js'

class FakeLocks {
  held = false
  queued: Array<() => void> = []

  request(name: string, optionsOrCallback: any, maybeCallback?: any): Promise<void> {
    const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback
    const ifAvailable = typeof optionsOrCallback === 'object' && optionsOrCallback?.ifAvailable
    if (ifAvailable) {
      if (this.held) return Promise.resolve().then(() => callback(null))
      return this.acquire(name, callback)
    }
    if (!this.held) return this.acquire(name, callback)
    return new Promise<void>((resolve) => {
      this.queued.push(() => {
        void this.acquire(name, callback).then(resolve)
      })
    })
  }

  query() {
    return Promise.resolve({ held: this.held ? [{ name: 'virgulas-document' }] : [] })
  }

  releaseExternal() {
    this.held = false
    this.flush()
  }

  private acquire(name: string, callback: (lock: unknown) => Promise<void>): Promise<void> {
    this.held = true
    return Promise.resolve().then(() => callback({ name })).finally(() => {
      this.held = false
      this.flush()
    })
  }

  private flush() {
    const next = this.queued.shift()
    if (next) queueMicrotask(next)
  }
}

let fake: FakeLocks
let originalLocks: PropertyDescriptor | undefined

beforeEach(() => {
  resetTabLockForTests()
  fake = new FakeLocks()
  originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks')
  Object.defineProperty(navigator, 'locks', { configurable: true, value: fake })
})

afterEach(() => {
  resetTabLockForTests()
  if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks)
  else delete (navigator as { locks?: unknown }).locks
})

const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0))

describe('tab lock', () => {
  it('lets the first tab become the leader and releases the lock on demand', async () => {
    assert(await acquireDocumentLock())
    assertEqual(tabLockState.value, 'leader')
    assert(await documentLockHeldElsewhere())

    releaseDocumentLock()
    await settle()
    assertEqual(tabLockState.value, 'idle')
    assert(!(await documentLockHeldElsewhere()))

    assert(await acquireDocumentLock())
    assertEqual(tabLockState.value, 'leader')
  })

  it('refuses a second writer while another tab holds the lock', async () => {
    fake.held = true

    assert(!(await acquireDocumentLock()))
    assertEqual(tabLockState.value, 'secondary')

    fake.releaseExternal()
    assert(await acquireDocumentLock())
    assertEqual(tabLockState.value, 'leader')
  })

  it('waits for the holder to release and becomes the leader', async () => {
    fake.held = true

    const takeover = requestTakeover()
    assertEqual(tabLockState.value, 'waiting')

    fake.releaseExternal()
    assert(await takeover)
    assertEqual(tabLockState.value, 'leader')
  })

  it('leaves a handed-over tab on the takeover screen', async () => {
    assert(await acquireDocumentLock())
    releaseDocumentLock('handed-over')
    assertEqual(tabLockState.value, 'secondary')
    await settle()
    assert(!(await documentLockHeldElsewhere()))
  })

  it('treats a browser without Web Locks as a leader', async () => {
    Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined })

    assert(await acquireDocumentLock())
    assertEqual(tabLockState.value, 'leader')
  })
})
