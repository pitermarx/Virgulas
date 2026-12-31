// TrailBase document-endpoint adapter (prototype,
// docs/trailbase-wasm-backend-proposal.md §5).
//
// A BinaryRawStore over the custom WASM endpoint:
//   GET    /api/virgulas/v1/document/meta  -> ETag / existence, no payload
//   GET    /api/virgulas/v1/document       -> raw VGB1 bytes + ETag
//   PUT    /api/virgulas/v1/document       -> conditional create/update
//   DELETE /api/virgulas/v1/document       -> purge
//
// The adapter never encrypts or parses the document. It tracks the last
// revision it observed and sends If-Match with it (or If-None-Match: * when no
// document was observed). A 412 is a typed store error and deliberately leaves
// the observed revision untouched, so a blind retry keeps failing until the
// caller pulls/merges and observes the new head.

import {
    StoreError,
    type BackendConfig,
    type BinaryRawRecord,
    type BinaryRawStore,
    type RawStore
} from './storage.js'
import { v2EnvelopeToVGB1 } from './crypto2.js'
import {
    authedFetchBytes,
    mapTrailbaseError,
    type TrailbaseBytesResponse
} from './trailbaseSession.js'

export const DOCUMENT_ENDPOINT_PATH = '/api/virgulas/v1/document'
export const DOCUMENT_META_PATH = `${DOCUMENT_ENDPOINT_PATH}/meta`
export const VGB1_CONTENT_TYPE = 'application/vnd.virgulas.document'

function responseMessage(response: TrailbaseBytesResponse): string {
    return response.json?.error
        || response.json?.message
        || `The document endpoint returned ${response.status}.`
}

function endpointError(response: TrailbaseBytesResponse): StoreError {
    if (response.status === 413) {
        return new StoreError('too-large', responseMessage(response), response.json)
    }
    if (response.status === 412) {
        const cause = {
            status: 412,
            currentHead: response.headers.get('etag')
        }
        return new StoreError('stale-write', responseMessage(response), cause)
    }
    return mapTrailbaseError(response.status, response.json)
}

function requireHeadToken(response: TrailbaseBytesResponse, operation: string): string {
    const token = response.headers.get('etag')
    if (!token) {
        throw new StoreError(
            'network',
            `The document endpoint's ${operation} response carried no change token.`
        )
    }
    return token
}

export function trailbaseDocumentRaw(config: BackendConfig, legacy?: RawStore): BinaryRawStore {
    // undefined = nothing observed yet (a write is therefore a create attempt);
    // null = observed absent (also a create); string = the ETag to require.
    let observedHead: string | null | undefined = undefined
    // Set once a pre-endpoint `outlines` row is actually seen; lets a successful
    // endpoint write remove that legacy row best-effort without touching the
    // records API on normal saves.
    let legacyObserved = false

    async function cleanupLegacy(): Promise<void> {
        if (!legacy || !legacyObserved) return
        try {
            await legacy.clearRaw()
            legacyObserved = false
        } catch {
            // The endpoint is now authoritative; leave the flag set so a later
            // clear/save can retry the cleanup without failing the save.
        }
    }

    async function readLegacy(): Promise<BinaryRawRecord | null> {
        if (!legacy) return null
        const record = await legacy.readRaw()
        if (!record?.data) return null
        legacyObserved = true
        if (!record.salt) {
            throw new StoreError(
                'corrupt-data',
                'The legacy document row is missing its salt.'
            )
        }
        try {
            return {
                data: v2EnvelopeToVGB1(record.data, record.salt),
                updatedAt: record.updatedAt
            }
        } catch (error) {
            throw new StoreError('corrupt-data', 'The legacy document envelope is invalid.', error)
        }
    }

    return {
        capabilities: {
            durable: 'always',
            encrypted: false,
            authenticated: true,
            changeDetection: true,
            available: true
        },

        async exists(): Promise<boolean> {
            const response = await authedFetchBytes(config, DOCUMENT_META_PATH, { method: 'GET' })
            if (response.status === 200) return true
            if (response.status === 404) {
                if (!legacy) return false
                const exists = await legacy.exists()
                if (exists) legacyObserved = true
                return exists
            }
            throw endpointError(response)
        },

        async head(): Promise<string | null> {
            const response = await authedFetchBytes(config, DOCUMENT_META_PATH, { method: 'GET' })
            if (response.status === 404) {
                observedHead = null
                if (!legacy) return null
                const token = (await legacy.head?.()) ?? null
                if (token) legacyObserved = true
                return token
            }
            if (response.status !== 200) throw endpointError(response)
            const token = requireHeadToken(response, 'meta')
            observedHead = token
            return token
        },

        async readRaw(): Promise<BinaryRawRecord | null> {
            const response = await authedFetchBytes(config, DOCUMENT_ENDPOINT_PATH, { method: 'GET' })
            if (response.status === 404) {
                // Pre-endpoint TrailBase rows live in `outlines` as v2 text. Read
                // and repackage one once; the next save creates the VGB1 row.
                observedHead = null
                return readLegacy()
            }
            if (response.status !== 200) throw endpointError(response)
            const token = requireHeadToken(response, 'read')
            if (response.bytes.length === 0) {
                throw new StoreError('corrupt-data', 'The document endpoint returned an empty payload.')
            }
            observedHead = token
            return { data: response.bytes, updatedAt: token }
        },

        async writeRaw(record: BinaryRawRecord, expectedHead?: string | null): Promise<string | null> {
            const expected = expectedHead === undefined ? (observedHead ?? null) : expectedHead
            const headers: Record<string, string> = {
                'Content-Type': VGB1_CONTENT_TYPE
            }
            if (expected === null) headers['If-None-Match'] = '*'
            else headers['If-Match'] = expected

            const response = await authedFetchBytes(config, DOCUMENT_ENDPOINT_PATH, {
                method: 'PUT',
                headers,
                body: record.data as unknown as BodyInit
            })
            if (response.status !== 200) throw endpointError(response)
            const token = requireHeadToken(response, 'write')
            observedHead = token
            await cleanupLegacy()
            return token
        },

        async clearRaw(): Promise<void> {
            const response = await authedFetchBytes(config, DOCUMENT_ENDPOINT_PATH, { method: 'DELETE' })
            if (response.status !== 200 && response.status !== 204 && response.status !== 404) {
                throw endpointError(response)
            }
            observedHead = null
            if (legacy) {
                await legacy.clearRaw()
                legacyObserved = false
            }
        }
    }
}
