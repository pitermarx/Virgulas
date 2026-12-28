import { describe, it, afterEach } from 'bun:test'
import { createPollScheduler, pollEligible } from '../../../source/js/polling.js'
import { holdExclusiveLock } from '../../../source/js/writeLock.js'
import { assert, assertEqual } from '../testing.js'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const docVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
const navOwn = Object.getOwnPropertyDescriptor(navigator, 'onLine')
const navLocks = Object.getOwnPropertyDescriptor(navigator, 'locks')

function setVisibility(state: 'visible' | 'hidden', dispatch = false) {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    if (dispatch) document.dispatchEvent(new Event('visibilitychange'))
}

function setOnline(online: boolean, dispatch = false) {
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online })
    if (dispatch) window.dispatchEvent(new Event(online ? 'online' : 'offline'))
}

afterEach(() => {
    if (docVisibility) Object.defineProperty(document, 'visibilityState', docVisibility)
    else delete (document as any).visibilityState
    if (navOwn) Object.defineProperty(navigator, 'onLine', navOwn)
    else delete (navigator as any).onLine
    if (navLocks) Object.defineProperty(navigator, 'locks', navLocks)
    else {
        try { delete (navigator as any).locks } catch { /* leave undefined */ }
    }
})

describe('poll eligibility', () => {
    it('requires a visible, online tab', () => {
        setVisibility('visible'); setOnline(true)
        assertEqual(pollEligible(), true, 'visible online')
        setVisibility('hidden')
        assertEqual(pollEligible(), false, 'hidden')
        setVisibility('visible'); setOnline(false)
        assertEqual(pollEligible(), false, 'offline')
    })
})

describe('background poll scheduler', () => {
    it('skips a hidden tab and polls immediately when visible again', async () => {
        setVisibility('hidden'); setOnline(true)
        let polls = 0
        const scheduler = createPollScheduler(() => { polls++ }, () => 10)
        scheduler.start()
        await sleep(40)
        assertEqual(polls, 0, 'no polls while hidden')

        setVisibility('visible', true)
        assertEqual(polls, 1, 'immediate poll on becoming visible')
        await sleep(60)
        assert(polls >= 2, `interval resumed after visible (polls=${polls})`)

        setVisibility('hidden', true)
        const hiddenBaseline = polls
        await sleep(40)
        assertEqual(polls, hiddenBaseline, 'no polls after hiding')
        scheduler.stop()
    })

    it('stops offline and polls immediately when back online', async () => {
        setVisibility('visible'); setOnline(false)
        let polls = 0
        const scheduler = createPollScheduler(() => { polls++ }, () => 10)
        scheduler.start()
        await sleep(40)
        assertEqual(polls, 0, 'no polls while offline')

        setOnline(true, true)
        assertEqual(polls, 1, 'immediate poll on online')

        setOnline(false, true)
        const offlineBaseline = polls
        await sleep(40)
        assertEqual(polls, offlineBaseline, 'no polls after going offline')
        scheduler.stop()
    })

    it('removes listeners and timers on stop', async () => {
        setVisibility('visible'); setOnline(true)
        let polls = 0
        const scheduler = createPollScheduler(() => { polls++ }, () => 10)
        scheduler.start()
        assertEqual(polls, 0, 'initial start waits for the interval')
        await sleep(40)
        assert(polls >= 1, 'leader interval runs')
        scheduler.stop()
        const baseline = polls
        setVisibility('hidden', true)
        setVisibility('visible', true)
        setOnline(false, true)
        setOnline(true, true)
        await sleep(40)
        assertEqual(polls, baseline, 'stopped scheduler ignores events and timers')
    })
})

interface FakeWaiter {
    callback: () => Promise<unknown>
    resolve: (value: unknown) => void
    reject: (reason: unknown) => void
    signal?: AbortSignal
    abortHandler?: () => void
    started?: boolean
}

function fakeLocks() {
    const held = new Set<string>()
    const queues = new Map<string, FakeWaiter[]>()

    function pump(name: string) {
        const queue = queues.get(name)
        if (!queue?.length || held.has(name)) return
        const waiter = queue.shift()!
        waiter.started = true
        if (waiter.signal && waiter.abortHandler) {
            waiter.signal.removeEventListener('abort', waiter.abortHandler)
        }
        held.add(name)
        void (async () => {
            try {
                const value = await waiter.callback()
                waiter.resolve(value)
            } catch (error) {
                waiter.reject(error)
            } finally {
                held.delete(name)
                pump(name)
            }
        })()
    }

    return {
        held,
        waiting: (name: string) => queues.get(name)?.length ?? 0,
        request(name: string, options: { signal?: AbortSignal }, callback: () => Promise<unknown>) {
            return new Promise((resolve, reject) => {
                const waiter: FakeWaiter = { callback, resolve, reject, signal: options.signal }
                const queue = queues.get(name) ?? []
                queue.push(waiter)
                queues.set(name, queue)
                if (options.signal) {
                    if (options.signal.aborted) {
                        queue.pop()
                        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
                        return
                    }
                    const onAbort = () => {
                        if (waiter.started) return
                        const index = queue.indexOf(waiter)
                        if (index >= 0) queue.splice(index, 1)
                        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
                    }
                    waiter.abortHandler = onAbort
                    options.signal.addEventListener('abort', onAbort, { once: true })
                }
                pump(name)
            })
        }
    }
}

describe('poll leadership', () => {
    it('lets one tab hold the poll lock and hands over when it releases', async () => {
        const locks = fakeLocks()
        Object.defineProperty(navigator, 'locks', { configurable: true, value: locks })
        setVisibility('visible'); setOnline(true)

        let first = 0
        let second = 0
        const a = createPollScheduler(() => { first++ }, () => 100_000)
        const b = createPollScheduler(() => { second++ }, () => 10)
        try {
            a.start()
            assertEqual(first, 0, 'initial start waits for the interval')
            assertEqual(second, 0, 'second tab has not polled')
            b.start()
            await sleep(5)
            assertEqual(second, 0, 'second tab waits behind the leader')
            assertEqual(locks.held.has('virgulas-remote-poll'), true, 'leader holds the lock')
            assertEqual(locks.waiting('virgulas-remote-poll'), 1, 'second tab is queued')

            a.stop()
            await sleep(40)
            assert(second >= 1, `queued tab takes over and starts its interval (polls=${second})`)
            assertEqual(locks.held.has('virgulas-remote-poll'), true, 'new leader holds the lock')

            setVisibility('hidden', true)
            await sleep(5)
            assertEqual(locks.held.has('virgulas-remote-poll'), false, 'hidden tab releases leadership')
            assertEqual(locks.waiting('virgulas-remote-poll'), 0, 'no waiter after release')
        } finally {
            a.stop()
            b.stop()
        }
    })

    it('cancels a queued leader request when the scheduler stops', async () => {
        const locks = fakeLocks()
        Object.defineProperty(navigator, 'locks', { configurable: true, value: locks })
        setVisibility('visible'); setOnline(true)

        let first = 0
        let second = 0
        const a = createPollScheduler(() => { first++ }, () => 100_000)
        const b = createPollScheduler(() => { second++ }, () => 100_000)
        try {
            a.start()
            b.start()
            await sleep(5)
            assertEqual(locks.waiting('virgulas-remote-poll'), 1, 'second tab waiting')

            // The waiting tab stops before it takes over: the queued request is cancelled.
            b.stop()
            await sleep(5)
            assertEqual(locks.waiting('virgulas-remote-poll'), 0, 'cancelled waiter removed')
            assertEqual(second, 0, 'cancelled waiter never polls')

            a.stop()
            await sleep(5)
            assertEqual(locks.held.has('virgulas-remote-poll'), false, 'lock released after leader stops')
            assertEqual(first, 0, 'initial leader waited for its interval')
        } finally {
            a.stop()
            b.stop()
        }
    })

    it('releases a queued grant that arrives while ineligible and recovers when eligible again', async () => {
        const locks = fakeLocks()
        Object.defineProperty(navigator, 'locks', { configurable: true, value: locks })
        setVisibility('visible'); setOnline(true)

        let first = 0
        let second = 0
        const a = createPollScheduler(() => { first++ }, () => 100_000)
        const b = createPollScheduler(() => { second++ }, () => 100_000)
        try {
            a.start()
            b.start()
            await sleep(5)
            assertEqual(locks.waiting('virgulas-remote-poll'), 1, 'second tab queued behind leader')

            // The queued tab becomes ineligible before its visibilitychange task
            // runs, then the leader releases and grants it the lock anyway.
            setVisibility('hidden')
            a.stop()
            await sleep(5)
            assertEqual(locks.held.has('virgulas-remote-poll'), false, 'declined grant releases the lock immediately')
            assertEqual(second, 0, 'ineligible grant does not lead or poll')

            // It becomes visible before the queued visibilitychange events run.
            setVisibility('visible', true)
            await sleep(5)
            assertEqual(locks.held.has('virgulas-remote-poll'), true, 'visible tab reacquires the lock')
            assert(second >= 1, `polling resumes after the stale grant (polls=${second})`)
        } finally {
            a.stop()
            b.stop()
        }
    })
})

describe('holdExclusiveLock', () => {
    it('releases a declined lock immediately for the next waiter', async () => {
        const locks = fakeLocks()
        Object.defineProperty(navigator, 'locks', { configurable: true, value: locks })
        let firstCalls = 0
        let secondCalls = 0
        const first = holdExclusiveLock('decline-test', () => {
            firstCalls++
            return false
        })
        try {
            await sleep(5)
            assertEqual(firstCalls, 1, 'acquisition callback ran')
            assertEqual(locks.held.has('decline-test'), false, 'declined acquisition released the lock')

            const second = holdExclusiveLock('decline-test', () => {
                secondCalls++
                return true
            })
            try {
                await sleep(5)
                assertEqual(secondCalls, 1, 'next waiter acquired the lock')
                assertEqual(locks.held.has('decline-test'), true, 'next waiter holds it')
            } finally {
                second.release()
            }
        } finally {
            first.release()
        }
    })

    it('falls back to running onAcquired when the lock request throws synchronously', () => {
        Object.defineProperty(navigator, 'locks', {
            configurable: true,
            value: { request() { throw new Error('locks unavailable') } }
        })
        let calls = 0
        const held = holdExclusiveLock('throw-test', () => {
            calls++
            return true
        })
        try {
            assertEqual(calls, 1, 'synchronous failure falls back to local polling')
        } finally {
            held.release()
        }
    })

    it('falls back on a rejected request and ignores AbortError', async () => {
        let calls = 0
        Object.defineProperty(navigator, 'locks', {
            configurable: true,
            value: { request() { return Promise.reject(new Error('lock failed')) } }
        })
        const failed = holdExclusiveLock('reject-test', () => {
            calls++
            return true
        })
        try {
            await sleep(5)
            assertEqual(calls, 1, 'non-abort rejection falls back to local polling')
        } finally {
            failed.release()
        }

        calls = 0
        Object.defineProperty(navigator, 'locks', {
            configurable: true,
            value: {
                request() {
                    const error = new Error('aborted')
                    error.name = 'AbortError'
                    return Promise.reject(error)
                }
            }
        })
        const aborted = holdExclusiveLock('abort-test', () => {
            calls++
            return true
        })
        try {
            await sleep(5)
            assertEqual(calls, 0, 'AbortError is not a fallback acquisition')
        } finally {
            aborted.release()
        }
    })
})
