// Background Remote poll lifecycle: only a visible, online tab polls, and one
// such tab holds the Web Lock leadership so multiple open tabs do not each
// hammer the backend.

import { holdExclusiveLock, type HeldLock } from './writeLock.js'

const POLL_LOCK_NAME = 'virgulas-remote-poll'

export interface PollScheduler {
    start(): void
    stop(): void
}

/** Whether this tab is eligible to run the background poll. */
export function pollEligible(): boolean {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return false
    return true
}

/**
 * Build one tab's poll scheduler. `poll` runs every `intervalMs()` while this
 * tab leads, and immediately on becoming visible or online again. Hidden or
 * offline tabs stop polling and release leadership; the next queued visible,
 * online tab takes over. Without Web Locks every eligible tab polls on its own.
 */
export function createPollScheduler(poll: () => void, intervalMs: () => number): PollScheduler {
    let timer: ReturnType<typeof setInterval> | null = null
    let active = false
    let leader = false
    let leadership: HeldLock | null = null
    let cleanup: (() => void) | null = null

    function stopTimer() {
        if (timer !== null) {
            clearInterval(timer)
            timer = null
        }
    }

    function releaseLeadership() {
        stopTimer()
        leader = false
        const held = leadership
        leadership = null
        held?.release()
    }

    function pollNow() {
        if (!active || !leader || !pollEligible()) return
        poll()
    }

    function reconcile(immediate = false) {
        if (!active || !pollEligible()) {
            releaseLeadership()
            return
        }
        if (leadership) {
            if (immediate) pollNow()
            return
        }
        let declined = false
        let held: HeldLock | null = null
        held = holdExclusiveLock(POLL_LOCK_NAME, () => {
            if (!active || !pollEligible()) {
                declined = true
                if (leadership === held) leadership = null
                return false
            }
            leader = true
            if (immediate) pollNow()
            stopTimer()
            timer = setInterval(pollNow, intervalMs())
            return true
        })
        if (declined) {
            // Synchronous fallback invocation declined before `held` was assigned.
            leadership = null
            return
        }
        leadership = held
    }

    function start() {
        stop()
        active = true
        const onChange = () => reconcile(true)
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onChange)
        if (typeof window !== 'undefined') {
            window.addEventListener('online', onChange)
            window.addEventListener('offline', onChange)
        }
        cleanup = () => {
            if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onChange)
            if (typeof window !== 'undefined') {
                window.removeEventListener('online', onChange)
                window.removeEventListener('offline', onChange)
            }
        }
        // The unlock already read the remote state; the first poll waits for
        // the interval. Visibility/online transitions poll immediately.
        reconcile(false)
    }

    function stop() {
        active = false
        cleanup?.()
        cleanup = null
        releaseLeadership()
    }

    return { start, stop }
}
