import { describe, it } from 'bun:test'
// TrailBase adapter suite (PR 3): auth flows against a fake fetch, the
// 401/403 → refresh → retry cycle, record mapping, error mapping, and the
// deleteUser capability (TrailBase supports self-service account deletion).

import { trailbaseRaw, trailbaseAuth } from '../../../source/js/trailbaseBackend.js'
import { StoreError } from '../../../source/js/storage.js'
import { store } from '../../../source/js/utils.js'
import { assert, assertEqual } from '../testing.js'

const CONFIG = { backend: 'trailbase' as const, url: 'https://trail.example.com' }

// ─── fake fetch ──────────────────────────────────────────────────────────────

interface FetchCall {
    url: string
    method: string
    body: any
    authHeader?: string
}

type FakeResponse = { status: number; json?: any; text?: string }

function fakeFetch(routes: Array<(call: FetchCall) => FakeResponse | null> = []) {
    const calls: FetchCall[] = []
    const original = globalThis.fetch
    globalThis.fetch = (async (input: any, init?: any): Promise<Response> => {
        const call: FetchCall = {
            url: String(input),
            method: init?.method || 'GET',
            body: init?.body ? JSON.parse(init.body) : null,
            authHeader: init?.headers instanceof Headers ? (init.headers.get('Authorization') ?? undefined) : (init?.headers?.Authorization ?? undefined)
        }
        calls.push(call)
        for (const route of routes) {
            const result = route(call)
            if (result) {
                // `text` answers with a plain-text body (TrailBase's validation
                // failures), `json` with an application/json body.
                const body = result.text !== undefined ? result.text : (result.json ? JSON.stringify(result.json) : null)
                return new Response(body, { status: result.status, headers: result.text !== undefined ? { 'Content-Type': 'text/plain' } : undefined })
            }
        }
        return new Response(null, { status: 404 })
    }) as unknown as typeof fetch
    return {
        calls,
        routes,
        restore() { globalThis.fetch = original }
    }
}

function seedSession(authToken = 'tok-1', refreshToken = 'ref-1') {
    store.backendSession.set(JSON.stringify({
        tokens: { auth_token: authToken, refresh_token: refreshToken },
        userId: 'user-1',
        email: 'u@example.com'
    }))
}

async function expectStoreError(fn: () => Promise<unknown>, code: string, label: string): Promise<StoreError> {
    let threw: any = null
    try { await fn() } catch (e) { threw = e }
    assert(threw instanceof StoreError, `${label}: threw StoreError (got ${threw?.constructor?.name})`)
    assertEqual(threw.code, code, `${label}: code`)
    return threw
}

// ─── auth ────────────────────────────────────────────────────────────────────


describe('trailbaseAuth — flows', () => {

  it('login exchanges credentials for tokens, persists the session and reports the user', async () => {
      const fetcher = fakeFetch([
          (call) => call.url.endsWith('/api/auth/v1/login')
              ? { status: 200, json: { auth_token: 'a.b.c', refresh_token: 'r-1', csrf_token: 'c-1' } }
              : null
      ])
      try {
          const jwt = 'h.' + btoa(JSON.stringify({ sub: 'user-7', email: 'u@example.com' })) + '.s'
          fetcher.routes.length = 0
          fetcher.routes.push((call) => call.url.endsWith('/api/auth/v1/login')
              ? { status: 200, json: { auth_token: jwt, refresh_token: 'r-1' } }
              : null)

          const auth = trailbaseAuth(CONFIG)
          const user = await auth.signIn('u@example.com', 'pw-123456')

          assertEqual(user.id, 'user-7', 'user id from the JWT sub claim')
          assertEqual(user.email, 'u@example.com', 'email from the JWT')
          const persisted = JSON.parse(store.backendSession.get()!)
          assertEqual(persisted.userId, 'user-7', 'session persisted (Rule 7: via a store slot)')
          assertEqual(persisted.tokens.auth_token, jwt, 'auth token persisted')
      } finally {
          fetcher.restore()
          store.backendSession.del()
      }
  })

  it('sign-up below the 8-char minimum is rejected without a round-trip', async () => {
      const fetcher = fakeFetch([
          (call) => call.url.endsWith('/api/auth/v1/register') ? { status: 200, json: {} } : null
      ])
      try {
          const auth = trailbaseAuth(CONFIG)
          const error = await expectStoreError(() => auth.signUp('u@example.com', 'test'), 'invalid-input', 'short password')
          assert(error.message.includes('at least 8 characters'), `friendly message (got: ${error.message})`)
          assertEqual(fetcher.calls.length, 0, 'no network round-trip for the common miss')
      } finally {
          fetcher.restore()
      }
  })

  it('a plain-text 400 (password policy) surfaces the server\'s own words', async () => {
      const fetcher = fakeFetch([
          (call) => call.url.endsWith('/api/auth/v1/register') ? { status: 400, text: 'Password too short' } : null
      ])
      try {
          const auth = trailbaseAuth(CONFIG)
          const error = await expectStoreError(() => auth.signUp('u@example.com', 'longenough1'), 'invalid-input', 'policy 400')
          assert(error.message === 'Password too short', `the server's text is the message (got: ${error.message})`)
      } finally {
          fetcher.restore()
      }
  })

  it('register reports session: false and never signs in (anti-enumeration)', async () => {
      let loginCalled = false
      const fetcher = fakeFetch([
          (call) => {
              if (call.url.endsWith('/api/auth/v1/register')) {
                  assertEqual(call.body.password_repeat, call.body.password, 'password_repeat sent')
                  return { status: 200, json: {} }
              }
              if (call.url.endsWith('/api/auth/v1/login')) loginCalled = true
              return null
          }
      ])
      try {
          const auth = trailbaseAuth(CONFIG)
          const result = await auth.signUp('u@example.com', 'pw-123456')
          assertEqual(result.session, false, 'register never signs in')
          assertEqual(loginCalled, false, 'no login attempt after register')
          assertEqual(result.user.email, 'u@example.com', 'user email echoed')
      } finally {
          fetcher.restore()
      }
  })

  it('getUser is the server-verified probe: validates via /status', async () => {
      seedSession()
      let statusCalled = false
      const fetcher = fakeFetch([
          (call) => {
              if (call.url.endsWith('/api/auth/v1/status')) {
                  statusCalled = true
                  assert(!!call.authHeader?.startsWith('Bearer tok-1'), 'Bearer auth attached')
                  return { status: 200, json: {} }
              }
              return null
          }
      ])
      try {
          const auth = trailbaseAuth(CONFIG)
          const user = await auth.getUser()
          assert(statusCalled, 'status endpoint used (server-verified)')
          assertEqual(user?.id, 'user-1', 'user from the persisted session')
      } finally {
          fetcher.restore()
          store.backendSession.del()
      }
  })

  it('getUser returns null without a session', async () => {
      store.backendSession.del()
      const fetcher = fakeFetch([])
      try {
          const auth = trailbaseAuth(CONFIG)
          assertEqual(await auth.getUser(), null, 'no session → null')
      } finally {
          fetcher.restore()
      }
  })

  it('deleteUser is present (TrailBase supports self-service deletion)', async () => {
      seedSession()
      let deleteCalled = false
      const fetcher = fakeFetch([
          (call) => {
              if (call.url.endsWith('/api/auth/v1/delete')) { deleteCalled = true; return { status: 200, json: {} } }
              return null
          }
      ])
      try {
          const auth = trailbaseAuth(CONFIG)
          await auth.deleteUser!()
          assert(deleteCalled, 'POST /api/auth/v1/delete issued')
          assertEqual(store.backendSession.get(), null, 'session dropped after deletion')
      } finally {
          fetcher.restore()
          store.backendSession.del()
      }
  })

  // ─── 401 → refresh → retry ───────────────────────────────────────────────────
})

describe('trailbaseAuth — token refresh', () => {

  it('a 401 refreshes the token once and retries; a failed refresh surfaces unauthenticated', async () => {
      seedSession('stale-token', 'ref-1')
      const fetcher = fakeFetch([
          (call) => {
              if (call.url.endsWith('/api/records/v1/outlines?_limit=1')) {
                  // 401 for the stale token, 200 after the refresh
                  return call.authHeader?.includes('fresh-token') ? { status: 200, json: { records: [] } } : { status: 401, json: {} }
              }
              if (call.url.endsWith('/api/auth/v1/refresh')) {
                  assertEqual(call.body.refresh_token, 'ref-1', 'refresh token sent')
                  return { status: 200, json: { auth_token: 'fresh-token', refresh_token: 'ref-2' } }
              }
              return null
          }
      ])
      try {
          const raw = trailbaseRaw(CONFIG)
          const record = await raw.readRaw()
          assertEqual(record, null, 'empty list reads null after the refresh+retry')
          const persisted = JSON.parse(store.backendSession.get()!)
          assertEqual(persisted.tokens.auth_token, 'fresh-token', 'refreshed tokens persisted')
          assertEqual(persisted.tokens.refresh_token, 'ref-2', 'rotated refresh token persisted')
      } finally {
          fetcher.restore()
          store.backendSession.del()
      }
  })

  it('a 403 from the record API (expired auth token) also refreshes and retries', async () => {
      seedSession('expired-token', 'ref-1')
      const fetcher = fakeFetch([
          (call) => {
              if (call.url.endsWith('/api/records/v1/outlines?_limit=1')) {
                  // TrailBase reports an expired auth token as 403, not 401.
                  return call.authHeader?.includes('fresh-token') ? { status: 200, json: { records: [] } } : { status: 403, json: { error: 'unauthorized' } }
              }
              if (call.url.endsWith('/api/auth/v1/refresh')) {
                  assertEqual(call.body.refresh_token, 'ref-1', 'refresh token sent')
                  return { status: 200, json: { auth_token: 'fresh-token', refresh_token: 'ref-2' } }
              }
              return null
          }
      ])
      try {
          const raw = trailbaseRaw(CONFIG)
          const record = await raw.readRaw()
          assertEqual(record, null, 'the read recovers after the refresh')
          const persisted = JSON.parse(store.backendSession.get()!)
          assertEqual(persisted.tokens.auth_token, 'fresh-token', 'refreshed token persisted')
      } finally {
          fetcher.restore()
          store.backendSession.del()
      }
  })

  it('a revoked refresh token surfaces unauthenticated', async () => {
      seedSession('stale-token', 'ref-dead')
      const fetcher = fakeFetch([
          (call) => {
              if (call.url.endsWith('/api/records/v1/outlines?_limit=1')) {
                  return call.authHeader?.includes('fresh') ? { status: 200, json: { records: [] } } : { status: 401, json: {} }
              }
              if (call.url.endsWith('/api/auth/v1/refresh')) return { status: 401, json: { error: 'revoked' } }
              return null
          }
      ])
      try {
          const raw = trailbaseRaw(CONFIG)
          await expectStoreError(() => raw.readRaw(), 'unauthenticated', 'revoked session')
          assertEqual(store.backendSession.get(), null, 'session dropped')
      } finally {
          fetcher.restore()
          store.backendSession.del()
      }
  })

  // ─── records ─────────────────────────────────────────────────────────────────
})

describe('trailbaseRaw — records', () => {

  it('writeRaw creates when no row exists (user supplied, ACL-verified) and updates when it does', async () => {
      seedSession()
      let stored: { updated_at: number } | null = null
      const fetcher = fakeFetch([
          (call) => {
              if (call.url.endsWith('/api/records/v1/outlines?_limit=1')) {
                  return {
                      status: 200,
                      json: { records: stored ? [{ id: 42, data: 'the envelope', salt: 'salt-x', ...stored }] : [] }
                  }
              }
              if (call.url.endsWith('/api/records/v1/outlines') && call.method === 'POST') {
                  assertEqual(call.body.user, 'user-1', 'owner supplied (ACL verifies against the JWT)')
                  assertEqual(call.body.data, 'the envelope', 'data sent')
                  assertEqual(typeof call.body.updated_at, 'number', 'INTEGER column stores epoch ms')
                  stored = { updated_at: call.body.updated_at }
                  return { status: 200, json: { ids: [42] } }
              }
              return null
          }
      ])
      try {
          const raw = trailbaseRaw(CONFIG)
          const token = await raw.writeRaw({ data: 'the envelope', salt: 'salt-x' })
          assert(typeof token === 'string' && token.length > 0, 'write resolves with the client stamp')
          assertEqual(await raw.head!(), token, 'head equals the write token')
      } finally {
          fetcher.restore()
          store.backendSession.del()
      }
  })

  it('writeRaw patches the existing row (upsert semantics, no read-before-write by the consumer)', async () => {
      seedSession()
      let patched = false
      const stored = { updated_at: 1761000000000 }
      const fetcher = fakeFetch([
          (call) => {
              if (call.url.endsWith('/api/records/v1/outlines?_limit=1')) {
                  return { status: 200, json: { records: [{ id: 42, data: 'old', salt: 's', ...stored }] } }
              }
              if (call.url.endsWith('/api/records/v1/outlines/42') && call.method === 'PATCH') {
                  patched = true
                  assertEqual(call.body.data, 'new envelope', 'patch body')
                  stored.updated_at = call.body.updated_at
                  return { status: 200, json: { record: { id: 42 } } }
              }
              return null
          }
      ])
      try {
          const raw = trailbaseRaw(CONFIG)
          const token = await raw.writeRaw({ data: 'new envelope', salt: 's' })
          assert(patched, 'PATCH issued to the existing row id')
          assert(typeof token === 'string', 'token resolved')
          assertEqual(await raw.head!(), token, 'head equals the write token')
          const saved = JSON.parse(store.backendSession.get()!)
          assertEqual(saved.rowId, '42', 'the discovered row id is cached for the next save')
      } finally {
          fetcher.restore()
          store.backendSession.del()
      }
  })

  it('a cached row id writes without the pre-read download', async () => {
      seedSession()
      const session = JSON.parse(store.backendSession.get()!)
      session.rowId = '42'
      store.backendSession.set(JSON.stringify(session))

      let listed = false
      let patched = false
      const fetcher = fakeFetch([
          (call) => {
              if (call.url.endsWith('/api/records/v1/outlines?_limit=1')) {
                  listed = true
                  return { status: 200, json: { records: [{ id: 42, data: 'old', updated_at: 1 }] } }
              }
              if (call.url.endsWith('/api/records/v1/outlines/42') && call.method === 'PATCH') {
                  patched = true
                  return { status: 200, json: { record: { id: 42 } } }
              }
              return null
          }
      ])
      try {
          const raw = trailbaseRaw(CONFIG)
          const token = await raw.writeRaw({ data: 'direct write' })
          assert(patched, 'PATCH issued to the cached row id')
          assert(!listed, 'no full-record download before the write')
          assert(typeof token === 'string', 'token resolved')
      } finally {
          fetcher.restore()
          store.backendSession.del()
      }
  })

  it('a 404 on the cached row falls back to the lookup and re-caches the new id', async () => {
      seedSession()
      const session = JSON.parse(store.backendSession.get()!)
      session.rowId = 'gone-row'
      store.backendSession.set(JSON.stringify(session))

      const seen: string[] = []
      const fetcher = fakeFetch([
          (call) => {
              if (call.url.endsWith('/api/records/v1/outlines/gone-row') && call.method === 'PATCH') {
                  seen.push('404')
                  return { status: 404, json: {} }
              }
              if (call.url.endsWith('/api/records/v1/outlines?_limit=1')) {
                  seen.push('list')
                  return { status: 200, json: { records: [{ id: 7, data: 'old', updated_at: 1 }] } }
              }
              if (call.url.endsWith('/api/records/v1/outlines/7') && call.method === 'PATCH') {
                  seen.push('patch7')
                  return { status: 200, json: { record: { id: 7 } } }
              }
              return null
          }
      ])
      try {
          const raw = trailbaseRaw(CONFIG)
          await raw.writeRaw({ data: 'after remote delete' })
          assertEqual(seen.join(','), '404,list,patch7', 'the cache miss falls back to the lookup')
          const saved = JSON.parse(store.backendSession.get()!)
          assertEqual(saved.rowId, '7', 'the new row id is cached')
      } finally {
          fetcher.restore()
          store.backendSession.del()
      }
  })

  it('readRaw maps the record fields; head/exists track the row', async () => {
      seedSession()
      const fetcher = fakeFetch([
          (call) => call.url.endsWith('/api/records/v1/outlines?_limit=1')
              ? { status: 200, json: { records: [{ id: 7, data: 'envelope-bytes', salt: 'salt-9', updated_at: 'stamp-1' }] } }
              : null
      ])
      try {
          const raw = trailbaseRaw(CONFIG)
          const record = await raw.readRaw()
          assertEqual(record?.data, 'envelope-bytes', 'data mapped')
          assertEqual(record?.salt, 'salt-9', 'salt mapped')
          assertEqual(record?.updatedAt, 'stamp-1', 'updatedAt mapped')
          assertEqual(await raw.head!(), 'stamp-1', 'head = the row stamp')
          assertEqual(await raw.exists(), true, 'exists')
      } finally {
          fetcher.restore()
          store.backendSession.del()
      }
  })

  it('readRaw normalises the INTEGER updated_at to the string head()/unlock use', async () => {
      seedSession()
      const fetcher = fakeFetch([
          (call) => call.url.endsWith('/api/records/v1/outlines?_limit=1')
              ? { status: 200, json: { records: [{ id: 7, data: 'envelope-bytes', salt: 'salt-9', updated_at: 1761000000000 }] } }
              : null
      ])
      try {
          const raw = trailbaseRaw(CONFIG)
          const record = await raw.readRaw()
          assertEqual(record?.updatedAt, '1761000000000', 'readRaw exposes a string token')
          assertEqual(await raw.head!(), record?.updatedAt, 'head matches the unlock token')
      } finally {
          fetcher.restore()
          store.backendSession.del()
      }
  })

  it('an existence probe reuses its listed record for the next readRaw', async () => {
      seedSession()
      let listCalls = 0
      const fetcher = fakeFetch([
          (call) => {
              if (!call.url.endsWith('/api/records/v1/outlines?_limit=1')) return null
              listCalls++
              return { status: 200, json: { records: [{ id: 7, data: 'envelope-bytes', salt: 'salt-9', updated_at: 'stamp-1' }] } }
          }
      ])
      try {
          const raw = trailbaseRaw(CONFIG)
          assertEqual(await raw.exists(), true, 'row exists')
          assertEqual(listCalls, 1, 'probe lists once')
          const record = await raw.readRaw()
          assertEqual(record?.data, 'envelope-bytes', 'the unlocked read reuses the probed row')
          assertEqual(listCalls, 1, 'no second full-record download for the next read')
          await raw.readRaw()
          assertEqual(listCalls, 2, 'the cache is one-shot: a later read fetches again')
      } finally {
          fetcher.restore()
          store.backendSession.del()
      }
  })

  it('a probed row is not reused after the session changes or signs out', async () => {
      seedSession('tok-1', 'ref-1')
      let listCalls = 0
      const fetcher = fakeFetch([
          (call) => {
              if (!call.url.endsWith('/api/records/v1/outlines?_limit=1')) return null
              listCalls++
              const owner = call.authHeader?.includes('tok-2') ? 'second' : 'first'
              return { status: 200, json: { records: [{ id: 7, data: `envelope-${owner}`, salt: 'salt-9', updated_at: `stamp-${listCalls}` }] } }
          }
      ])
      try {
          const raw = trailbaseRaw(CONFIG)
          assertEqual(await raw.exists(), true, 'first-session probe')
          seedSession('tok-2', 'ref-2')
          const record = await raw.readRaw()
          assertEqual(record?.data, 'envelope-second', 'a changed session fetches its own row')
          assertEqual(listCalls, 2, 'the cached row was not replayed across sessions')

          assertEqual(await raw.exists(), true, 'second-session probe')
          store.backendSession.del()
          await expectStoreError(() => raw.readRaw(), 'unauthenticated', 'signed out with a probe cached')
          assertEqual(listCalls, 3, 'no network read or cached row after sign-out')
      } finally {
          fetcher.restore()
          store.backendSession.del()
      }
  })

  it('head does not cache its probe, so a pull reads the latest row', async () => {
      seedSession()
      let listCalls = 0
      const fetcher = fakeFetch([
          (call) => {
              if (!call.url.endsWith('/api/records/v1/outlines?_limit=1')) return null
              listCalls++
              return { status: 200, json: { records: [{ id: 7, data: `envelope-${listCalls}`, salt: 'salt-9', updated_at: `stamp-${listCalls}` }] } }
          }
      ])
      try {
          const raw = trailbaseRaw(CONFIG)
          assertEqual(await raw.head!(), 'stamp-1', 'poll head probe')
          const record = await raw.readRaw()
          assertEqual(record?.data, 'envelope-2', 'readRaw fetches a fresh row after head')
          assertEqual(listCalls, 2, 'head does not feed readRaw')
      } finally {
          fetcher.restore()
          store.backendSession.del()
      }
  })

  it('clearRaw deletes the row; exists/head read as empty afterwards', async () => {
      seedSession()
      let deleted = false
      const fetcher = fakeFetch([
          (call) => {
              if (call.url.endsWith('/api/records/v1/outlines?_limit=1')) {
                  return deleted ? { status: 200, json: { records: [] } } : { status: 200, json: { records: [{ id: 7, data: 'x', updated_at: 't' }] } }
              }
              if (call.url.endsWith('/api/records/v1/outlines/7') && call.method === 'DELETE') {
                  deleted = true
                  return { status: 200, json: {} }
              }
              return null
          }
      ])
      try {
          const raw = trailbaseRaw(CONFIG)
          await raw.clearRaw()
          assert(deleted, 'DELETE issued to the row id')
          assertEqual(await raw.exists(), false, 'exists false after clear')
          assertEqual(await raw.head!(), null, 'head null after clear')
      } finally {
          fetcher.restore()
          store.backendSession.del()
      }
  })

  it('a transport failure maps to network with the URL hint', async () => {
      seedSession()
      const original = globalThis.fetch
      globalThis.fetch = (() => Promise.reject(new TypeError('Failed to fetch'))) as unknown as typeof fetch
      try {
          const raw = trailbaseRaw(CONFIG)
          await expectStoreError(() => raw.readRaw(), 'network', 'unreachable instance')
      } finally {
          globalThis.fetch = original
          store.backendSession.del()
      }
  })

  it('HTTP rejections separate input errors from retryable failures', async () => {
      seedSession()
      const cases: Array<{ status: number; code: string; label: string }> = [
          { status: 400, code: 'invalid-input', label: 'malformed request' },
          { status: 409, code: 'invalid-input', label: 'conflicting write' },
          { status: 422, code: 'invalid-input', label: 'validation failure' },
          { status: 408, code: 'network', label: 'timeout stays retryable' },
          { status: 429, code: 'network', label: 'rate limit stays retryable' },
          { status: 500, code: 'network', label: 'server failure stays retryable' },
          { status: 503, code: 'network', label: 'unavailable stays retryable' }
      ]
      try {
          for (const { status, code, label } of cases) {
              const fetcher = fakeFetch([
                  (call) => {
                      if (call.url.endsWith('/api/records/v1/outlines?_limit=1')) {
                          return { status: 200, json: { records: [] } }
                      }
                      if (call.url.includes('/api/records/v1/outlines') && call.method === 'POST') {
                          return { status, json: { error: `status ${status}` } }
                      }
                      return null
                  }
              ])
              try {
                  const raw = trailbaseRaw(CONFIG)
                  await expectStoreError(() => raw.writeRaw({ data: 'x' }), code, label)
              } finally {
                  fetcher.restore()
              }
          }
      } finally {
          store.backendSession.del()
      }
  })

  it('capabilities describe the backend honestly', () => {
      const caps = trailbaseRaw(CONFIG).capabilities
      assertEqual(caps.durable, 'always', 'server-side durability')
      assertEqual(caps.authenticated, true, 'requires sign-in')
      assertEqual(caps.encrypted, false, 'raw level is not encrypted')
      const auth = trailbaseAuth(CONFIG)
      assertEqual('deleteUser' in auth, true, 'deleteUser present (unlike Supabase)')
      assertEqual(auth.capabilities.passwordReset, true, 'passwordReset capability (self-service reset exists)')
  })

  it('requestPasswordReset posts to the reset endpoint and never signs in', async () => {
      let loginCalled = false
      const fetcher = fakeFetch([
          (call) => {
              if (call.url.endsWith('/api/auth/v1/reset_password/request')) {
                  assertEqual(call.method, 'POST', 'POST')
                  assertEqual(call.body.email, 'u@example.com', 'email in the body')
                  assertEqual(call.body.redirect_uri, undefined, 'no redirect: TrailBase hosts the confirm page')
                  return { status: 200, json: {} }
              }
              if (call.url.endsWith('/api/auth/v1/login')) loginCalled = true
              return null
          }
      ])
      try {
          const auth = trailbaseAuth(CONFIG)
          await auth.requestPasswordReset!('u@example.com')
          assertEqual(loginCalled, false, 'no sign-in attempt')
      } finally {
          fetcher.restore()
      }
  })

  it('requestPasswordReset maps a malformed-email 400 to the server\'s words', async () => {
      const fetcher = fakeFetch([
          (call) => call.url.endsWith('/api/auth/v1/reset_password/request') ? { status: 400, text: 'Malformed email' } : null
      ])
      try {
          const auth = trailbaseAuth(CONFIG)
          const error = await expectStoreError(() => auth.requestPasswordReset!('not-an-email'), 'invalid-input', 'malformed email')
          assert(error.message === 'Malformed email', `the server's text is the message (got: ${error.message})`)
      } finally {
          fetcher.restore()
      }
  })
})