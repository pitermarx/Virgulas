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
    type BinaryRawStore
} from './storage.js'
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

export function trailbaseDocumentRaw(config: BackendConfig): BinaryRawStore {
    // undefined = nothing observed yet (a write is therefore a create attempt);
    // null = observed absent (also a create); string = the ETag to require.
    let observedHead: string | null | undefined = undefined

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
            if (response.status === 404) return false
            throw endpointError(response)
        },

        async head(): Promise<string | null> {
            const response = await authedFetchBytes(config, DOCUMENT_META_PATH, { method: 'GET' })
            if (response.status === 404) {
                observedHead = null
                return null
            }
            if (response.status !== 200) throw endpointError(response)
            const token = requireHeadToken(response, 'meta')
            observedHead = token
            return token
        },

        async readRaw(): Promise<BinaryRawRecord | null> {
            const response = await authedFetchBytes(config, DOCUMENT_ENDPOINT_PATH, { method: 'GET' })
            if (response.status === 404) {
                observedHead = null
                return null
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
            return token
        },

        async clearRaw(): Promise<void> {
            const response = await authedFetchBytes(config, DOCUMENT_ENDPOINT_PATH, { method: 'DELETE' })
            if (response.status === 200 || response.status === 204 || response.status === 404) {
                observedHead = null
                return
            }
            throw endpointError(response)
        }
    }
}
