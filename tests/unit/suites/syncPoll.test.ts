import { afterEach, describe, it } from 'bun:test'
import { canPollNow } from '../../../source/js/sync.js'
import { assert } from '../testing.js'

function setVisibility(value: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value })
}

function setOnline(value: boolean) {
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => value })
}

afterEach(() => {
  delete (document as { visibilityState?: string }).visibilityState
  delete (navigator as { onLine?: boolean }).onLine
})

describe('sync poll gating', () => {
  it('runs only while the page is visible and online', () => {
    setVisibility('visible')
    setOnline(true)
    assert(canPollNow())

    setVisibility('hidden')
    assert(!canPollNow())

    setVisibility('visible')
    setOnline(false)
    assert(!canPollNow())

    setOnline(true)
    assert(canPollNow())
  })
})
