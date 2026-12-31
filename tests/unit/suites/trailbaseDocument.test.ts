import { describe, it } from 'bun:test'
// The document-endpoint adapter + VGB1 crypto decorator (prototype,
// docs/trailbase-wasm-backend-proposal.md §5): conditional binary transport,
// ETag CAS, typed stale-write errors and encrypted end-to-end round-trips.

import {
    trailbaseDocumentRaw,
    DOCUMENT_ENDPOINT_PATH,
    DOCUMENT_META_PATH,
    VGB1_CONTENT_TYPE
} from '../../../source/js/trailbaseDocument.js'
import { encryptedVGB1, createKeySession } from '../../../source/js/encryptedStore.js'
import { codecStore, jsonCodec } from '../../../source/js/docCodec.js'
import { encrypt, encryptVGB1, decryptVGB1, generateSalt, getVGB1Salt } from '../../../source/js/crypto2.js'
import { StoreError, type RawRecord, type RawStore } from '../../../source/js/storage.js'
import { store } from '../../../source/js/utils.js'
import { assert, assertEqual } from '../testing.js'

const CONFIG = { backend: 'trailbase' as const, url: 'https://trail.example.test' }

interface DocCall {
    url: string
    path: string
    method: string
    headers: Headers
    body: Uint8Array | null
}

interface FakeResult {
    status: number
    etag?: string
    json?: any
    bytes?: Uint8Array
}

function installFetch(handler: (call: DocCall) => FakeResult | Promise<FakeResult>) {
    const calls: DocCall[] = []
    const original = globalThis.fetch
    globalThis.fetch = (async (input: any, init?: RequestInit): Promise<Response> => {
        const headers = new Headers(init?.headers)
        let body: Uint8Array | null = null
        if (init?.body !== undefined && init?.body !== null) {
            if (init.body instanceof Uint8Array) body = new Uint8Array(init.body)
            else if (init.body instanceof ArrayBuffer) body = new Uint8Array(init.body)
            else if (ArrayBuffer.isView(init.body)) {
                const view = init.body as ArrayBufferView
                body = new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice()
            } else body = new TextEncoder().encode(String(init.body))
        }
        const url = new URL(String(input), CONFIG.url)
        const call: DocCall = {
            url: String(input),
            path: url.pathname,
            method: (init?.method ?? 'GET').toUpperCase(),
            headers,
            body
        }
        calls.push(call)
        const result = await handler(call)
        const responseHeaders: Record<string, string> = {}
        if (result.etag) responseHeaders['etag'] = result.etag
        if (result.json !== undefined) responseHeaders['content-type'] = 'application/json'
        const responseBody = result.bytes ?? (result.json !== undefined ? JSON.stringify(result.json) : null)
        return new Response(responseBody as BodyInit | null, { status: result.status, headers: responseHeaders })
    }) as unknown as typeof fetch
    return {
        calls,
        restore() { globalThis.fetch = original }
    }
}

function seedSession(authToken = 'tok-1', refreshToken = 'ref-1') {
    store.backendSession.set(JSON.stringify({
        tokens: { auth_token: authToken, refresh_token: refreshToken },
        userId: 'user-1',
        email: 'u@example.test'
    }))
}

async function expectStoreError(fn: () => Promise<unknown>, code: string, label: string): Promise<StoreError> {
    let threw: any = null
    try { await fn() } catch (error) { threw = error }
    assert(threw instanceof StoreError, `${label}: threw StoreError (got ${threw?.constructor?.name})`)
    assertEqual(threw.code, code, `${label}: code`)
    return threw
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
    return a.length === b.length && a.every((value, index) => value === b[index])
}

/** In-memory document server speaking the prototype HTTP contract. */
function documentServer(initial: { revision: number; bytes: Uint8Array } | null = null) {
    let stored: { revision: number; bytes: Uint8Array<ArrayBufferLike> } | null =
        initial ? { revision: initial.revision, bytes: Uint8Array.from(initial.bytes) } : null
    const server = {
        get stored() { return stored },
        put(revision: number, bytes: Uint8Array) {
            stored = { revision, bytes: Uint8Array.from(bytes) }
        },
        response(call: DocCall): FakeResult {
            const etag = (revision: number) => `"r${revision}"`
            if (call.path === DOCUMENT_META_PATH) {
                if (!stored) return { status: 404, json: { error: 'No document exists.' } }
                return { status: 200, etag: etag(stored.revision) }
            }
            if (call.path !== DOCUMENT_ENDPOINT_PATH) return { status: 404, json: { error: 'not found' } }
            if (call.method === 'GET') {
                if (!stored) return { status: 404, json: { error: 'No document exists.' } }
                return { status: 200, etag: etag(stored.revision), bytes: Uint8Array.from(stored.bytes) }
            }
            if (call.method === 'PUT') {
                const ifNoneMatch = call.headers.get('if-none-match')
                const ifMatch = call.headers.get('if-match')
                const body: Uint8Array<ArrayBufferLike> = call.body ?? new Uint8Array()
                if (!stored) {
                    if (ifNoneMatch !== '*') {
                        return { status: 412, json: { error: 'The document does not exist.', code: 'stale-write' } }
                    }
                    if (call.headers.get('content-type') !== VGB1_CONTENT_TYPE) {
                        return { status: 415, json: { error: 'wrong content type' } }
                    }
                    stored = { revision: 1, bytes: body }
                    return { status: 200, etag: etag(1) }
                }
                if (ifMatch !== etag(stored.revision)) {
                    return {
                        status: 412,
                        etag: etag(stored.revision),
                        json: { error: 'The document changed.', code: 'stale-write' }
                    }
                }
                if (call.headers.get('content-type') !== VGB1_CONTENT_TYPE) {
                    return { status: 415, json: { error: 'wrong content type' } }
                }
                if (body.length >= 5 * 1024 * 1024) {
                    return { status: 413, json: { error: 'Too large.' } }
                }
                const next = { revision: stored.revision + 1, bytes: body }
                stored = next
                return { status: 200, etag: etag(next.revision) }
            }
            if (call.method === 'DELETE') {
                stored = null
                return { status: 204 }
            }
            return { status: 405, json: { error: 'method not allowed' } }
        }
    }
    return server
}

const PAYLOAD_A = new Uint8Array([0x56, 0x47, 0x42, 0x31, 1, 1, 1, 0, ...Array.from({ length: 48 }, (_, i) => i & 0xff)])
const PAYLOAD_B = new Uint8Array([0x56, 0x47, 0x42, 0x31, 1, 1, 1, 0, ...Array.from({ length: 96 }, (_, i) => (i * 7) & 0xff)])

describe('trailbaseDocumentRaw — endpoint transport', () => {

    it('exposes the binary authenticated capability descriptor', () => {
        const raw = trailbaseDocumentRaw(CONFIG)
        assertEqual(raw.capabilities.durable, 'always', 'durable')
        assertEqual(raw.capabilities.authenticated, true, 'authenticated')
        assertEqual(raw.capabilities.changeDetection, true, 'change detection')
        assertEqual(raw.capabilities.encrypted, false, 'raw layer is opaque')
        assertEqual(raw.capabilities.available, true, 'available')
    })

    it('head()/exists() use the meta endpoint and require a session', async () => {
        seedSession()
        let hasDoc = true
        const fetcher = installFetch((call) => {
            if (call.path === DOCUMENT_META_PATH) {
                return hasDoc ? { status: 200, etag: '"r7"' } : { status: 404, json: { error: 'missing' } }
            }
            return { status: 404, json: { error: 'unexpected' } }
        })
        try {
            const raw = trailbaseDocumentRaw(CONFIG)
            assertEqual(await raw.head!(), '"r7"', 'head token is the ETag')
            assertEqual(fetcher.calls[0].method, 'GET', 'meta GET')
            assertEqual(fetcher.calls[0].headers.get('Authorization'), 'Bearer tok-1', 'auth header')
            assertEqual(await raw.exists(), true, 'exists true when meta is 200')
            hasDoc = false
            assertEqual(await raw.exists(), false, 'exists false when meta is 404')
            assertEqual(await raw.head!(), null, 'head null when absent')
            assertEqual(fetcher.calls.every(call => call.path === DOCUMENT_META_PATH), true, 'no payload reads')
        } finally {
            fetcher.restore()
            store.backendSession.del()
        }
    })

    it('requires a session before touching the network', async () => {
        store.backendSession.del()
        const fetcher = installFetch(() => ({ status: 200 }))
        try {
            const raw = trailbaseDocumentRaw(CONFIG)
            await expectStoreError(() => raw.head!(), 'unauthenticated', 'head without session')
            await expectStoreError(() => raw.readRaw(), 'unauthenticated', 'read without session')
            await expectStoreError(() => raw.writeRaw({ data: PAYLOAD_A }), 'unauthenticated', 'write without session')
            assertEqual(fetcher.calls.length, 0, 'no network calls')
        } finally {
            fetcher.restore()
        }
    })

    it('creates with If-None-Match: *, updates with If-Match, reads exact bytes and deletes', async () => {
        seedSession()
        const server = documentServer()
        const fetcher = installFetch((call) => server.response(call))
        try {
            const raw = trailbaseDocumentRaw(CONFIG)

            const first = await raw.writeRaw({ data: PAYLOAD_A })
            assertEqual(first, '"r1"', 'create returns revision 1 ETag')
            const put1 = fetcher.calls[0]
            assertEqual(put1.method, 'PUT', 'first call is PUT')
            assertEqual(put1.headers.get('If-None-Match'), '*', 'create precondition')
            assertEqual(put1.headers.get('If-Match'), null, 'no If-Match on create')
            assertEqual(put1.headers.get('Content-Type'), VGB1_CONTENT_TYPE, 'binary content type')
            assertEqual(put1.headers.get('Authorization'), 'Bearer tok-1', 'auth header')
            assert(bytesEqual(put1.body!, PAYLOAD_A), 'request body carries exact VGB1 bytes')
            assert(bytesEqual(server.stored!.bytes, PAYLOAD_A), 'server holds exact bytes')

            assertEqual(await raw.head!(), '"r1"', 'head sees revision 1')
            const second = await raw.writeRaw({ data: PAYLOAD_B })
            assertEqual(second, '"r2"', 'update returns revision 2 ETag')
            const put2 = fetcher.calls[fetcher.calls.length - 1]
            assertEqual(put2.headers.get('If-Match'), '"r1"', 'update precondition')
            assertEqual(put2.headers.get('If-None-Match'), null, 'no create header on update')
            assert(bytesEqual(put2.body!, PAYLOAD_B), 'update body carries exact bytes')

            const record = await raw.readRaw()
            assert(record !== null, 'read returns a record')
            assert(bytesEqual(record!.data, PAYLOAD_B), 'read returns exact bytes')
            assertEqual(record!.updatedAt, '"r2"', 'record updatedAt is the ETag')
            const getCall = fetcher.calls[fetcher.calls.length - 1]
            assertEqual(getCall.path, DOCUMENT_ENDPOINT_PATH, 'document GET path')
            assertEqual(getCall.method, 'GET', 'GET method')

            const afterRead = await raw.writeRaw({ data: PAYLOAD_A })
            assertEqual(afterRead, '"r3"', 'write after read uses observed head')
            assertEqual(fetcher.calls[fetcher.calls.length - 1].headers.get('If-Match'), '"r2"', 'read refreshes observed head')

            await raw.clearRaw()
            assertEqual(fetcher.calls[fetcher.calls.length - 1].method, 'DELETE', 'DELETE method')
            assertEqual(await raw.readRaw(), null, 'read null after delete')
            assertEqual(await raw.exists(), false, 'exists false after delete')
            assertEqual(await raw.head!(), null, 'head null after delete')
        } finally {
            fetcher.restore()
            store.backendSession.del()
        }
    })

    it('maps a 412 to stale-write without advancing the observed head', async () => {
        seedSession()
        const server = documentServer({ revision: 1, bytes: PAYLOAD_A })
        const fetcher = installFetch((call) => server.response(call))
        try {
            const raw = trailbaseDocumentRaw(CONFIG)
            assertEqual(await raw.head!(), '"r1"', 'observed revision 1')

            // Another device writes revision 2 behind this adapter's back.
            server.put(2, PAYLOAD_B)

            const error = await expectStoreError(() => raw.writeRaw({ data: PAYLOAD_A }), 'stale-write', 'stale update')
            const cause = error.cause as { status: number; currentHead: string }
            assertEqual(cause.status, 412, 'cause status')
            assertEqual(cause.currentHead, '"r2"', 'cause current head')
            assertEqual(server.stored!.revision, 2, 'server revision untouched')
            assert(bytesEqual(server.stored!.bytes, PAYLOAD_B), 'server payload untouched')

            // A blind retry still sends the stale precondition: no silent overwrite.
            await expectStoreError(() => raw.writeRaw({ data: PAYLOAD_A }), 'stale-write', 'blind retry fails')
            assertEqual(fetcher.calls[fetcher.calls.length - 1].headers.get('If-Match'), '"r1"', 'observed head unchanged on 412')

            // Pulling the new head (then reading/merging) recovers the write path.
            assertEqual(await raw.head!(), '"r2"', 'head refreshes observed revision')
            const read = await raw.readRaw()
            assert(bytesEqual(read!.data, PAYLOAD_B), 'read sees the other device document')
            const retried = await raw.writeRaw({ data: PAYLOAD_A })
            assertEqual(retried, '"r3"', 'retry succeeds with refreshed base')
            assertEqual(fetcher.calls[fetcher.calls.length - 1].headers.get('If-Match'), '"r2"', 'retry uses current revision')
        } finally {
            fetcher.restore()
            store.backendSession.del()
        }
    })

    it('treats a missing document as empty and resets the observed head for the next create', async () => {
        seedSession()
        const server = documentServer()
        const fetcher = installFetch((call) => server.response(call))
        try {
            const raw = trailbaseDocumentRaw(CONFIG)
            assertEqual(await raw.head!(), null, 'empty meta is null')
            assertEqual(await raw.readRaw(), null, '404 document reads null')
            assertEqual(await raw.writeRaw({ data: PAYLOAD_A }), '"r1"', 'write after 404 creates')
            assertEqual(fetcher.calls[fetcher.calls.length - 1].headers.get('If-None-Match'), '*', 'create header after empty read')

            await raw.clearRaw()
            assertEqual(await raw.writeRaw({ data: PAYLOAD_B }), '"r1"', 'write after clear creates')
            assertEqual(fetcher.calls[fetcher.calls.length - 1].headers.get('If-None-Match'), '*', 'create header after clear')
        } finally {
            fetcher.restore()
            store.backendSession.del()
        }
    })

    it('maps endpoint failures to typed store errors', async () => {
        seedSession()
        let result: FakeResult = { status: 500, json: { error: 'boom' } }
        const fetcher = installFetch(() => result)
        try {
            const raw = trailbaseDocumentRaw(CONFIG)
            result = { status: 413, json: { error: 'too large' } }
            await expectStoreError(() => raw.writeRaw({ data: PAYLOAD_A }), 'too-large', '413')
            result = { status: 400, json: { error: 'bad input' } }
            await expectStoreError(() => raw.readRaw(), 'invalid-input', '400')
            result = { status: 415, json: { error: 'bad media' } }
            await expectStoreError(() => raw.writeRaw({ data: PAYLOAD_A }), 'invalid-input', '415')
            result = { status: 500, json: { error: 'boom' } }
            await expectStoreError(() => raw.head!(), 'network', '500')
            result = { status: 200 }
            await expectStoreError(() => raw.head!(), 'network', '200 without ETag')
            result = { status: 200 }
            await expectStoreError(() => raw.readRaw(), 'network', '200 without ETag on read')
            result = { status: 200, etag: '"r1"', bytes: new Uint8Array() }
            await expectStoreError(() => raw.readRaw(), 'corrupt-data', 'empty payload')
        } finally {
            fetcher.restore()
            store.backendSession.del()
        }
    })

    it('refreshes an expired token once and retries the endpoint call', async () => {
        seedSession('stale-token', 'ref-1')
        const fetcher = installFetch((call) => {
            if (call.path.endsWith('/api/auth/v1/refresh')) {
                return { status: 200, json: { auth_token: 'fresh-token', refresh_token: 'ref-2' } }
            }
            if (call.path === DOCUMENT_META_PATH) {
                return call.headers.get('Authorization') === 'Bearer fresh-token'
                    ? { status: 200, etag: '"r9"' }
                    : { status: 403, json: { error: 'expired' } }
            }
            return { status: 404, json: { error: 'unexpected' } }
        })
        try {
            const raw = trailbaseDocumentRaw(CONFIG)
            assertEqual(await raw.head!(), '"r9"', 'meta succeeds after one refresh')
            assertEqual(fetcher.calls.length, 3, 'original + refresh + retry')
            const persisted = JSON.parse(store.backendSession.get()!)
            assertEqual(persisted.tokens.auth_token, 'fresh-token', 'auth token persisted')
            assertEqual(persisted.tokens.refresh_token, 'ref-2', 'refresh token persisted')
        } finally {
            fetcher.restore()
            store.backendSession.del()
        }
    })
})

describe('trailbaseDocumentRaw — legacy outlines compatibility', () => {

    function legacyStore(initial: RawRecord | null): RawStore & { record: RawRecord | null; clears: number } {
        const legacy = {
            record: initial,
            clears: 0,
            capabilities: {
                durable: 'always' as const,
                encrypted: false,
                authenticated: true,
                changeDetection: true,
                available: true
            },
            async readRaw() { return legacy.record },
            async writeRaw(record: RawRecord) { legacy.record = record; return 'legacy-token' },
            async clearRaw() { legacy.clears++; legacy.record = null },
            async exists() { return legacy.record !== null },
            async head() { return legacy.record?.updatedAt ?? null }
        }
        return legacy
    }

    it('reads and upgrades a pre-endpoint outlines row without losing the document', async () => {
        seedSession()
        const plaintext = JSON.stringify({ modelVersion: 'v1', dataVersion: 1, nodes: [{ id: 'root', children: [] }] })
        const salt = generateSalt()
        const v2 = await encrypt(plaintext, 'legacy-pass-123', salt)
        const legacy = legacyStore({ data: v2, salt, updatedAt: 'legacy-ts-1' })
        const endpoint = documentServer()
        const fetcher = installFetch((call) => endpoint.response(call))
        try {
            const raw = trailbaseDocumentRaw(CONFIG, legacy)
            assertEqual(await raw.exists(), true, 'exists includes the legacy row')
            assertEqual(await raw.head!(), 'legacy-ts-1', 'head falls back to legacy timestamp')
            const record = await raw.readRaw()
            assert(record !== null, 'legacy row reads as a binary record')
            assertEqual(getVGB1Salt(record!.data), salt, 'salt carried into VGB1')
            assertEqual(await decryptVGB1(record!.data, 'legacy-pass-123'), plaintext, 'legacy plaintext preserved')
            assertEqual(legacy.clears, 0, 'reading does not delete the legacy row')

            const token = await raw.writeRaw({ data: record!.data })
            assertEqual(token, '"r1"', 'first endpoint write creates revision 1')
            assertEqual(endpoint.stored!.revision, 1, 'endpoint now authoritative')
            assertEqual(legacy.clears, 1, 'legacy row cleaned up after the endpoint write')
            assert(legacy.record === null, 'legacy row removed')
        } finally {
            fetcher.restore()
            store.backendSession.del()
        }
    })

    it('maps a corrupt legacy row and clears both stores on purge', async () => {
        seedSession()
        const legacy = legacyStore({ data: 'not-a-v2-envelope', salt: generateSalt(), updatedAt: 'ts' })
        const endpoint = documentServer()
        const fetcher = installFetch((call) => endpoint.response(call))
        try {
            const raw = trailbaseDocumentRaw(CONFIG, legacy)
            await expectStoreError(() => raw.readRaw(), 'corrupt-data', 'bad legacy envelope')

            // When the endpoint has a document, the legacy row is ignored.
            endpoint.put(1, PAYLOAD_A)
            legacy.record = { data: 'ignored', salt: 'x', updatedAt: 'ts' }
            const record = await raw.readRaw()
            assert(bytesEqual(record!.data, PAYLOAD_A), 'endpoint document wins')

            endpoint.put(1, PAYLOAD_A)
            await raw.clearRaw()
            assertEqual(endpoint.stored, null, 'endpoint cleared')
            assertEqual(legacy.record, null, 'legacy cleared too')
        } finally {
            fetcher.restore()
            store.backendSession.del()
        }
    })
})

describe('encryptedVGB1 + document adapter', () => {

    const DOC = {
        modelVersion: 'v1',
        dataVersion: 1,
        nodes: [{ id: 'root', parentId: null, text: '', children: [] as string[] }]
    }

    it('round-trips a document through VGB1 with no plaintext or base64 on the wire', async () => {
        seedSession()
        const server = documentServer()
        const fetcher = installFetch((call) => server.response(call))
        try {
            const session = createKeySession()
            const raw = trailbaseDocumentRaw(CONFIG)
            const docStore = codecStore(jsonCodec, encryptedVGB1(raw, session))

            const fresh = await docStore.unlock!('vgb1-client-pass-123')
            assertEqual(fresh?.text, null, 'first unlock on empty')
            await docStore.write(DOC)

            const stored = server.stored!
            assertEqual(stored.revision, 1, 'first write is revision 1')
            assertEqual(String.fromCharCode(stored.bytes[0], stored.bytes[1], stored.bytes[2], stored.bytes[3]), 'VGB1', 'stored bytes are VGB1')
            assert(stored.bytes.length >= 56, 'complete envelope')
            const wireText = new TextDecoder('latin1').decode(stored.bytes)
            assert(!wireText.includes('"nodes"'), 'plaintext JSON is not on the wire')
            assert(!wireText.includes('root'), 'node ids are not on the wire')
            assertEqual(await docStore.head!(), '"r1"', 'head is the revision ETag')

            const read = await docStore.read()
            assertEqual(read?.nodes[0].id, 'root', 'document read back')

            await docStore.lock!()
            const reopened = await docStore.unlock!('vgb1-client-pass-123')
            assertEqual(typeof reopened?.text, 'string', 'unlock returns the decrypted text')
            const reopenedDoc = await docStore.read()
            assertEqual(reopenedDoc?.nodes[0].id, 'root', 'unlocked read')
        } finally {
            fetcher.restore()
            store.backendSession.del()
        }
    })

    it('surfaces a stale write to the caller and preserves the other device document', async () => {
        seedSession()
        const server = documentServer()
        const fetcher = installFetch((call) => server.response(call))
        try {
            const session = createKeySession()
            const raw = trailbaseDocumentRaw(CONFIG)
            const docStore = codecStore(jsonCodec, encryptedVGB1(raw, session))
            await docStore.unlock!('vgb1-client-pass-123')
            await docStore.write(DOC) // revision 1, adapter observed r1

            const otherDevice = await encryptVGB1(JSON.stringify({ ...DOC, dataVersion: 2 }), 'vgb1-client-pass-123', session.activeSalt!)
            server.put(2, otherDevice) // remote moved to revision 2

            await expectStoreError(() => docStore.write({ ...DOC, dataVersion: 3 }), 'stale-write', 'stale document write')
            assertEqual(server.stored!.revision, 2, 'server revision stays 2')
            assert(bytesEqual(server.stored!.bytes, otherDevice), 'server keeps the other device payload')
            assertEqual(fetcher.calls[fetcher.calls.length - 1].headers.get('If-Match'), '"r1"', 'no stolen overwrite on stale retry')

            // Explicitly observe/pull, then write: recovers to revision 3.
            assertEqual(await raw.head!(), '"r2"', 'observe the remote head')
            const remote = await docStore.read()
            assertEqual(remote?.dataVersion, 2, 'read returns the other device document')
            assertEqual(await docStore.write({ ...DOC, dataVersion: 3 }), '"r3"', 'write after refresh succeeds')
            assertEqual(server.stored!.revision, 3, 'server now at revision 3')
        } finally {
            fetcher.restore()
            store.backendSession.del()
        }
    })

    it('detects a remote rekey from the VGB1 salt without pushing back', async () => {
        seedSession()
        const initial = await encryptVGB1(JSON.stringify(DOC), 'old-pass-123', 'AAAAAAAAAAAAAAAAAAAAAA==')
        const server = documentServer({ revision: 1, bytes: initial })
        const fetcher = installFetch((call) => server.response(call))
        try {
            const session = createKeySession()
            const raw = trailbaseDocumentRaw(CONFIG)
            const store = encryptedVGB1(raw, session)
            await store.unlock!('old-pass-123') // session active on the old salt
            const callsBefore = fetcher.calls.length

            const rotated = await encryptVGB1(JSON.stringify({ ...DOC, dataVersion: 9 }), 'new-pass-456', 'BBBBBBBBBBBBBBBBBBBBBB==')
            server.put(2, rotated)

            const error = await expectStoreError(() => store.read(), 'remote-rekeyed', 'remote rotation')
            assert(error.cause, 'original crypto error preserved')
            assertEqual(fetcher.calls.length, callsBefore + 1, 'one GET, no push')
            assert(bytesEqual(server.stored!.bytes, rotated), 'rotated remote payload untouched')
            assertEqual(await decryptVGB1(server.stored!.bytes, 'new-pass-456'), JSON.stringify({ ...DOC, dataVersion: 9 }), 'new passphrase still decrypts')
        } finally {
            fetcher.restore()
            store.backendSession.del()
        }
    })
})
