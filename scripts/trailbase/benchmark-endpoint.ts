// Phase 2 benchmark gate for the TrailBase document endpoint prototype
// (docs/trailbase-wasm-backend-proposal.md §9).
//
// Runs the same generated documents (1k, 5k, 20k nodes) against the real
// legacy `outlines` record API and the real binary VGB1 endpoint on a running
// TrailBase 0.36.3 test depot, comparing:
//   - poll response bytes (unchanged head probe),
//   - full-document transfer bytes (unlock/load),
//   - save-path transfer bytes (head probe + document upload),
//   - save and load p50/p95 latency,
//   - fixture-level client load/edit/memory baselines.
//
// Requires a test depot (never production) with:
//   - `auth.enable_anonymous_signin: true`,
//   - the `outlines` schema + record API from
//     scripts/trailbase/traildepot/config.textproto,
//   - the `vg_documents` migration from scripts/trailbase/traildepot/migrations,
//   - the built guest installed at `<depot>/wasm/virgulas_document.wasm`.
//
// Usage:
//   bun scripts/trailbase/benchmark-endpoint.ts [base-url]
//       [--saves=20] [--polls=25] [--loads=15] [--cold=5] [--json=<file>]
//
// The script talks to the real HTTP server through the app's own adapters
// (trailbaseRaw/encrypted and trailbaseDocumentRaw/encryptedVGB1), counts bytes
// at the fetch boundary (request/response headers + bodies), and keeps the
// timing pass free of byte-reading instrumentation.

import { writeFile } from 'node:fs/promises'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { OutlineDoc, OutlineNode } from '../../source/js/model.js'
import type { BinaryRawStore, BackendConfig, RawStore } from '../../source/js/storage.js'

export const FIXTURE_NODE_COUNTS = [1_000, 5_000, 20_000] as const
const DEFAULT_BASE = 'http://127.0.0.1:18101'
const PASSPHRASE = 'benchmark-passphrase-2026'
// 16 bytes, deterministic so both paths encrypt with the same salt shape.
const SALT = Buffer.from('0123456789abcdef', 'utf8').toString('base64')

const WORDS = [
    'alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel',
    'india', 'juliet', 'kilo', 'lima', 'mike', 'november', 'oscar', 'papa',
    'quebec', 'romeo', 'sierra', 'tango', 'uniform', 'victor', 'whiskey',
    'xray', 'yankee', 'zulu', 'project', 'review', 'planning', 'notes',
    'follow', 'checklist', 'meeting', 'summary', 'draft', 'urgent', 'later',
    'today', 'tomorrow', 'weekly', 'monthly', 'research', 'design', 'build',
    'deploy', 'verify', 'backlog', 'schedule', 'budget', 'report', 'write',
    'read', 'discuss', 'decide', 'prepare', 'send', 'call', 'email', 'ship',
    'test', 'fix', 'cleanup', 'document', 'outline', 'task'
] as const

function mulberry32(seed: number): () => number {
    let a = seed >>> 0
    return () => {
        a = (a + 0x6d2b79f5) >>> 0
        let t = Math.imul(a ^ (a >>> 15), 1 | a)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

function makeText(rng: () => number, wordCount: number): string {
    const words: string[] = []
    for (let i = 0; i < wordCount; i++) {
        words.push(WORDS[Math.floor(rng() * WORDS.length)])
    }
    return words.join(' ')
}

/** Deterministic, realistic-shaped document fixture. */
export function buildFixture(nodeCount: number): OutlineDoc {
    const rng = mulberry32(0x51f15e + nodeCount)
    const rootChildren: string[] = []
    const nodes: OutlineNode[] = []
    const baseTime = 1_790_000_000_000

    let index = 0
    let sectionCounter = 0
    while (index < nodeCount) {
        const sectionId = `n${index}`
        const sectionIdNumber = index
        const isClosed = sectionCounter % 5 === 0
        const section: OutlineNode = {
            id: sectionId,
            parentId: 'root',
            text: `${makeText(rng, 4)} section ${sectionCounter}`,
            children: [],
            lastModified: baseTime + sectionIdNumber * 1_000
        }
        if (isClosed) section.open = false
        if (sectionCounter % 3 === 0) {
            section.description = `${makeText(rng, 10)}\n- ${makeText(rng, 8)}`
        }
        nodes.push(section)
        rootChildren.push(sectionId)
        index++
        sectionCounter++

        const children = Math.min(24, nodeCount - index)
        for (let c = 0; c < children; c++, index++) {
            const child: OutlineNode = {
                id: `n${index}`,
                parentId: sectionId,
                text: makeText(rng, 8 + Math.floor(rng() * 7)),
                lastModified: baseTime + index * 1_000
            }
            if (index % 7 === 0) child.text += ` due:2030-${String((index % 12) + 1).padStart(2, '0')}-15`
            if (index % 11 === 0) child.text += ' rec:1w'
            if (index % 3 === 0 || index % 10 === 0) child.done = index % 6 === 0
            if (index % 4 === 0) {
                child.description = makeText(rng, 18) + '\n' + makeText(rng, 12)
            }
            if (index % 17 === 0) child.open = false
            section.children!.push(child.id)
            nodes.push(child)
        }
    }

    const root: OutlineNode = {
        id: 'root',
        parentId: null,
        children: rootChildren,
        lastModified: baseTime
    }
    return { modelVersion: 'v1', dataVersion: 42, nodes: [root, ...nodes] }
}

export function percentile(sorted: number[], p: number): number {
    if (sorted.length === 0) return 0
    const position = (sorted.length - 1) * p
    const lower = Math.floor(position)
    const upper = Math.ceil(position)
    if (lower === upper) return sorted[lower]
    return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower)
}

export interface LatencyStats {
    samples: number
    p50ms: number
    p95ms: number
    minMs: number
    maxMs: number
}

export function summarizeLatency(timesMs: number[]): LatencyStats {
    const sorted = [...timesMs].sort((a, b) => a - b)
    return {
        samples: sorted.length,
        p50ms: roundMs(percentile(sorted, 0.5)),
        p95ms: roundMs(percentile(sorted, 0.95)),
        minMs: roundMs(sorted[0] ?? 0),
        maxMs: roundMs(sorted[sorted.length - 1] ?? 0)
    }
}

function roundMs(value: number): number {
    return Math.round(value * 100) / 100
}

export interface CallBytes {
    method: string
    path: string
    requestBytes: number
    responseBytes: number
    responseBodyBytes: number
    status: number
}

export interface ByteStats {
    requests: number
    requestHeaderBytes: number
    requestBodyBytes: number
    responseHeaderBytes: number
    responseBodyBytes: number
    requestBytes: number
    responseBytes: number
    totalBytes: number
    calls: CallBytes[]
}

function emptyBytes(): ByteStats {
    return {
        requests: 0,
        requestHeaderBytes: 0,
        requestBodyBytes: 0,
        responseHeaderBytes: 0,
        responseBodyBytes: 0,
        requestBytes: 0,
        responseBytes: 0,
        totalBytes: 0,
        calls: []
    }
}

function encodeBodyLength(body: unknown): number {
    if (body === undefined || body === null) return 0
    if (typeof body === 'string') return new TextEncoder().encode(body).byteLength
    if (body instanceof Uint8Array) return body.byteLength
    if (body instanceof ArrayBuffer) return body.byteLength
    if (ArrayBuffer.isView(body)) return body.byteLength
    if (body instanceof Blob) return body.size
    return new TextEncoder().encode(String(body)).byteLength
}

function headerBytes(headers: Headers): number {
    let total = 0
    headers.forEach((value, name) => {
        total += name.length + 2 + value.length + 2 // "name: value\r\n"
    })
    return total
}

const realFetch = globalThis.fetch.bind(globalThis)
let activeBytes: ByteStats | null = null
let fetchCounterInstalled = false

function installFetchCounter(): void {
    if (fetchCounterInstalled) return
    fetchCounterInstalled = true
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
        const url = typeof input === 'string'
            ? new URL(input, 'http://127.0.0.1')
            : input instanceof URL
                ? input
                : new URL(input.url)
        const method = String(init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
        const requestHeaders = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
        const requestBodyBytes = encodeBodyLength(init?.body)
        const requestHeaderBytes =
            `${method} ${url.pathname}${url.search} HTTP/1.1\r\n`.length + headerBytes(requestHeaders) + 2

        const response = await realFetch(input, init)
        if (!activeBytes) return response

        const clone = response.clone()
        const responseBodyBytes = method === 'HEAD'
            ? 0
            : (await clone.arrayBuffer()).byteLength
        const responseHeaderBytes =
            `HTTP/1.1 ${response.status} ${response.statusText}\r\n`.length
            + headerBytes(response.headers) + 2
        const call: CallBytes = {
            method,
            path: `${url.pathname}${url.search}`,
            requestBytes: requestHeaderBytes + requestBodyBytes,
            responseBytes: responseHeaderBytes + responseBodyBytes,
            responseBodyBytes,
            status: response.status
        }
        activeBytes.requests++
        activeBytes.requestHeaderBytes += requestHeaderBytes
        activeBytes.requestBodyBytes += requestBodyBytes
        activeBytes.responseHeaderBytes += responseHeaderBytes
        activeBytes.responseBodyBytes += responseBodyBytes
        activeBytes.requestBytes += call.requestBytes
        activeBytes.responseBytes += call.responseBytes
        activeBytes.totalBytes += call.requestBytes + call.responseBytes
        activeBytes.calls.push(call)
        return response
    }) as typeof fetch
}

async function captureBytes<T>(work: () => Promise<T>): Promise<{ result: T; bytes: ByteStats }> {
    installFetchCounter()
    const stats = emptyBytes()
    activeBytes = stats
    try {
        const result = await work()
        return { result, bytes: stats }
    } finally {
        activeBytes = null
    }
}

async function measureTimes(samples: number, work: (sample: number) => Promise<void>): Promise<LatencyStats> {
    const times: number[] = []
    for (let sample = 0; sample < samples; sample++) {
        const start = performance.now()
        await work(sample)
        times.push(performance.now() - start)
    }
    return summarizeLatency(times)
}

interface AnonymousSession {
    tokens: { auth_token: string; refresh_token: string | null }
    userId: string
}

async function anonymousSession(baseUrl: string, decodeJwtClaims: (jwt: string) => { sub?: string } | null): Promise<AnonymousSession> {
    const response = await realFetch(`${baseUrl}/api/auth/v1/login_anonymous`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
    })
    const body = await response.json() as {
        auth_token?: string
        refresh_token?: string | null
    }
    if (!response.ok || !body.auth_token) {
        throw new Error(
            `anonymous login failed (${response.status}); the depot needs auth.enable_anonymous_signin: true`
        )
    }
    const claims = decodeJwtClaims(body.auth_token)
    return {
        tokens: {
            auth_token: body.auth_token,
            refresh_token: body.refresh_token ?? null
        },
        userId: claims?.sub ?? ''
    }
}

interface BenchmarkContext {
    baseUrl: string
    config: BackendConfig
    saves: number
    polls: number
    loads: number
    cold: number
    app: {
        trailbaseRaw: (config: BackendConfig) => RawStore
        trailbaseDocumentRaw: (config: BackendConfig) => BinaryRawStore
        encrypted: (raw: RawStore, session: any) => any
        encryptedVGB1: (raw: BinaryRawStore, session: any) => any
        createKeySession: () => any
        clearKeyCache: () => void
        decodeJwtClaims: (jwt: string) => { sub?: string; email?: string } | null
        writeSession: (session: any) => void
        jsonCodec: { serialize: (doc: OutlineDoc) => string; parse: (text: string) => OutlineDoc }
    }
}

interface PathMeasurement {
    path: 'legacy' | 'endpoint'
    poll: {
        bytes: ByteStats
        latency: LatencyStats
    }
    save: {
        bytes: ByteStats
        latency: LatencyStats
    }
    load: {
        bytes: ByteStats
        warmLatency: LatencyStats
        coldUnlockLatency: LatencyStats
    }
    headTokens: { before: string | null; after: string | null }
}

async function benchmarkPath(
    context: BenchmarkContext,
    path: 'legacy' | 'endpoint',
    fixtureJson: string,
    expectedNodes: number
): Promise<PathMeasurement> {
    const { app, baseUrl, config } = context
    const session = await anonymousSession(baseUrl, app.decodeJwtClaims)
    if (!session.userId) throw new Error('anonymous login did not return a JWT sub claim')
    app.writeSession(session)

    const keySession = app.createKeySession()
    keySession.activate(PASSPHRASE, SALT)

    function makeFreshEncrypted() {
        const freshKeySession = app.createKeySession()
        if (path === 'legacy') {
            const raw = app.trailbaseRaw(config)
            return app.encrypted(raw, freshKeySession)
        }
        const raw = app.trailbaseDocumentRaw(config)
        return app.encryptedVGB1(raw, freshKeySession)
    }

    const raw = path === 'legacy' ? app.trailbaseRaw(config) : app.trailbaseDocumentRaw(config)
    const encrypted = path === 'legacy'
        ? app.encrypted(raw as RawStore, keySession)
        : app.encryptedVGB1(raw as BinaryRawStore, keySession)

    // Seed one document through the real write path (initial create).
    const seededHead = await encrypted.write(fixtureJson)
    let baselineHead = await encrypted.head() as string | null
    if (!seededHead || !baselineHead) {
        throw new Error(`${path}: seeding did not produce a head token`)
    }

    // ── Unchanged poll ─────────────────────────────────────────────────────
    const pollBytes = await captureBytes(async () => {
        const observed = await encrypted.head() as string | null
        if (observed !== baselineHead) throw new Error(`${path}: poll head changed unexpectedly`)
    })

    const pollLatency = await measureTimes(context.polls, async () => {
        const observed = await encrypted.head() as string | null
        if (observed !== baselineHead) throw new Error(`${path}: poll head changed unexpectedly`)
    })

    // ── Save (head probe + upload) ─────────────────────────────────────────
    const workingDoc = JSON.parse(fixtureJson) as OutlineDoc
    const editTarget = workingDoc.nodes.find(node => node.id === 'n1') ?? workingDoc.nodes[1]
    if (!editTarget) throw new Error(`${path}: fixture has no editable node`)
    const baseModified = editTarget.lastModified ?? 0

    const saveLatency = await measureTimes(context.saves, async (sample) => {
        editTarget.text = `Benchmark save edit ${sample} due:2030-01-01`
        editTarget.lastModified = baseModified + sample + 1
        const observed = await encrypted.head() as string | null
        if (observed !== baselineHead) throw new Error(`${path}: save head probe drifted`)
        const next = await encrypted.write(app.jsonCodec.serialize(workingDoc)) as string | null
        if (!next) throw new Error(`${path}: save returned no head token`)
        baselineHead = next
    })

    const bytePassDoc = JSON.parse(fixtureJson) as OutlineDoc
    const bytePassTarget = bytePassDoc.nodes.find(node => node.id === 'n1') ?? bytePassDoc.nodes[1]
    if (!bytePassTarget) throw new Error(`${path}: fixture has no editable node`)
    bytePassTarget.text = 'Benchmark save byte pass due:2030-01-01'
    bytePassTarget.lastModified = (bytePassTarget.lastModified ?? 0) + 1
    const saveBytes = await captureBytes(async () => {
        const observed = await encrypted.head() as string | null
        if (observed !== baselineHead) throw new Error(`${path}: save byte-pass head probe drifted`)
        const next = await encrypted.write(app.jsonCodec.serialize(bytePassDoc)) as string | null
        if (!next) throw new Error(`${path}: save byte pass returned no head token`)
        baselineHead = next
    })

    // ── Unlock / load (fresh store, full download + decrypt + parse) ───────
    async function freshUnlockAndParse() {
        const fresh = makeFreshEncrypted()
        const unlocked = await fresh.unlock(PASSPHRASE) as { text: string | null; headToken: string | null }
        if (!unlocked?.text) throw new Error(`${path}: unlock returned no document text`)
        const doc = app.jsonCodec.parse(unlocked.text)
        if (doc.nodes.length !== expectedNodes + 1) {
            throw new Error(`${path}: loaded ${doc.nodes.length} nodes, expected ${expectedNodes + 1}`)
        }
    }

    const loadBytes = await captureBytes(async () => {
        await freshUnlockAndParse()
    })

    // Warm load keeps the derived key cached (same passphrase/salt) so the
    // measurement isolates download + decrypt + parse. Cold unlock clears the
    // key cache before each sample and includes the full 600k PBKDF2 derivation.
    const warmLoadLatency = await measureTimes(context.loads, async () => {
        await freshUnlockAndParse()
    })

    const coldUnlockLatency = await measureTimes(context.cold, async () => {
        app.clearKeyCache()
        await freshUnlockAndParse()
    })

    const finalHead = await encrypted.head() as string | null
    if (finalHead !== baselineHead) {
        throw new Error(`${path}: final head ${finalHead} does not match the last uploaded head ${baselineHead}`)
    }

    return {
        path,
        poll: { bytes: pollBytes.bytes, latency: pollLatency },
        save: { bytes: saveBytes.bytes, latency: saveLatency },
        load: {
            bytes: loadBytes.bytes,
            warmLatency: warmLoadLatency,
            coldUnlockLatency
        },
        headTokens: {
            before: seededHead,
            after: finalHead
        }
    }
}

interface ClientBaseline {
    loadMs: number
    serializeMs: number
    editMs: number
    heapUsedDeltaBytes: number
    nodeCount: number
}

function measureClientBaseline(
    fixtureJson: string,
    outline: any,
    jsonCodec: { serialize: (doc: OutlineDoc) => string },
    expectedNodes: number
): ClientBaseline {
    const bun = (globalThis as { Bun?: { gc?: (force?: boolean) => void } }).Bun
    outline.dirtyDebounceTimeout = 1_000_000_000

    outline.reset()
    bun?.gc?.(true)
    const heapBefore = process.memoryUsage().heapUsed

    let start = performance.now()
    outline.deserialize(fixtureJson)
    const loadMs = performance.now() - start
    bun?.gc?.(true)
    const heapAfterLoad = process.memoryUsage().heapUsed

    const doc = outline.snapshot() as OutlineDoc
    start = performance.now()
    jsonCodec.serialize(doc)
    const serializeMs = performance.now() - start

    const target = doc.nodes.find(node => node.id === 'n1') ?? doc.nodes[1]
    if (!target) throw new Error('client baseline: fixture has no editable node')
    const iterations = 200
    start = performance.now()
    for (let i = 0; i < iterations; i++) {
        outline.update(target.id, (node: any) => {
            node.text.value = `keystroke ${i}`
        })
    }
    const editMs = (performance.now() - start) / iterations

    if (outline.nodeCount !== expectedNodes + 1) {
        throw new Error(`client baseline: outline has ${outline.nodeCount} nodes, expected ${expectedNodes + 1}`)
    }
    return {
        loadMs: roundMs(loadMs),
        serializeMs: roundMs(serializeMs),
        editMs: Math.round(editMs * 1000) / 1000,
        heapUsedDeltaBytes: heapAfterLoad - heapBefore,
        nodeCount: outline.nodeCount
    }
}

export interface FixtureResult {
    nodes: number
    fixturePlaintextBytes: number
    legacy: PathMeasurement
    endpoint: PathMeasurement
    client: ClientBaseline
}

export interface GateCheck {
    name: string
    passed: boolean
    detail: string
}

export interface BenchmarkReport {
    server: string
    generatedAt: string
    fixtureNodeCounts: readonly number[]
    samples: { saves: number; polls: number; loads: number; cold: number }
    results: FixtureResult[]
    gates: GateCheck[]
    kdf: { iterations: 600000; coldSamples: number }
}

function findLegacySaveDownload(result: PathMeasurement): CallBytes | undefined {
    return result.save.bytes.calls.find(call =>
        call.path.startsWith('/api/records/v1/outlines') && call.method === 'GET'
    )
}

function findEndpointSaveCalls(result: PathMeasurement): { meta?: CallBytes; put?: CallBytes } {
    return {
        meta: result.save.bytes.calls.find(call =>
            call.path === '/api/virgulas/v1/document/meta' && call.method === 'GET'
        ),
        put: result.save.bytes.calls.find(call =>
            call.path === '/api/virgulas/v1/document' && call.method === 'PUT'
        )
    }
}

export function evaluateGates(results: FixtureResult[]): GateCheck[] {
    const gates: GateCheck[] = []

    const pollByFixture = results.map(result => ({
        nodes: result.nodes,
        legacyResponse: result.legacy.poll.bytes.responseBytes,
        legacyBody: result.legacy.poll.bytes.responseBodyBytes,
        endpointResponse: result.endpoint.poll.bytes.responseBytes,
        endpointBody: result.endpoint.poll.bytes.responseBodyBytes
    }))
    const endpointBodyValues = pollByFixture.map(entry => entry.endpointBody)
    const endpointResponseValues = pollByFixture.map(entry => entry.endpointResponse)
    const constantBody = Math.max(...endpointBodyValues) === Math.min(...endpointBodyValues)
    const biggestMetaResponse = Math.max(...endpointResponseValues)
    gates.push({
        name: 'unchanged poll response is document-independent and <= 512 bytes',
        passed: constantBody && biggestMetaResponse <= 512,
        detail: `endpoint body ${endpointBodyValues.join('/')} B; endpoint response incl. headers ${endpointResponseValues.join('/')} B (max ${biggestMetaResponse} B); legacy response ${pollByFixture.map(entry => entry.legacyResponse).join('/')} B`
    })

    const loadReductions = results.map(result => {
        const oldBytes = result.legacy.load.bytes.responseBodyBytes
        const newBytes = result.endpoint.load.bytes.responseBodyBytes
        return {
            nodes: result.nodes,
            oldBytes,
            newBytes,
            reductionPct: oldBytes > 0 ? (oldBytes - newBytes) / oldBytes * 100 : 0
        }
    })
    const minLoadReduction = Math.min(...loadReductions.map(entry => entry.reductionPct))
    gates.push({
        name: 'full-document wire payload is >= 20% smaller (base64 removal)',
        passed: minLoadReduction >= 20,
        detail: loadReductions.map(entry =>
            `${entry.nodes}: ${entry.oldBytes} -> ${entry.newBytes} B (${entry.reductionPct.toFixed(1)}%)`
        ).join('; ')
    })

    const saveReductions = results.map(result => {
        const oldBytes = result.legacy.save.bytes.totalBytes
        const newBytes = result.endpoint.save.bytes.totalBytes
        return {
            nodes: result.nodes,
            oldBytes,
            newBytes,
            reductionPct: oldBytes > 0 ? (oldBytes - newBytes) / oldBytes * 100 : 0
        }
    })
    gates.push({
        name: 'save transfer is smaller (meta probe + binary upload)',
        passed: saveReductions.every(entry => entry.reductionPct >= 20),
        detail: saveReductions.map(entry =>
            `${entry.nodes}: ${entry.oldBytes} -> ${entry.newBytes} B (${entry.reductionPct.toFixed(1)}%)`
        ).join('; ')
    })

    const savePathNoPreDownload = results.every(result => {
        const legacyHead = findLegacySaveDownload(result.legacy)
        const endpoint = findEndpointSaveCalls(result.endpoint)
        const endpointReadsDocument = result.endpoint.save.bytes.calls.some(call =>
            call.method === 'GET' && call.path === '/api/virgulas/v1/document'
        )
        return !!legacyHead
            && legacyHead.responseBodyBytes > 0
            && !!endpoint.meta
            && endpoint.meta.responseBodyBytes === 0
            && !!endpoint.put
            && !endpointReadsDocument
    })
    gates.push({
        name: 'save path removes the pre-save full document download',
        passed: savePathNoPreDownload,
        detail: 'legacy save probes GET /api/records/v1/outlines?_limit=1 with a full row body; endpoint save probes GET /meta with an empty body and writes PUT /api/virgulas/v1/document without a full GET'
    })

    // The backend change touches no render/keystroke code. Guard the client
    // model baseline against the existing generous perf budgets (load 5 s,
    // serialize 500 ms; a single keystroke must stay sub-millisecond-ish, with
    // 5 ms allowing for host jitter); full DOM render plus keyboard journeys
    // remain covered by the Playwright e2e suite.
    const renderStable = results.every(result =>
        result.client.nodeCount === result.nodes + 1
        && Number.isFinite(result.client.loadMs)
        && result.client.loadMs > 0
        && result.client.loadMs <= 5_000
        && Number.isFinite(result.client.serializeMs)
        && result.client.serializeMs > 0
        && result.client.serializeMs <= 500
        && Number.isFinite(result.client.editMs)
        && result.client.editMs >= 0
        && result.client.editMs <= 5
    )
    const maxLoad = Math.max(...results.map(result => result.client.loadMs))
    const maxSerialize = Math.max(...results.map(result => result.client.serializeMs))
    const maxEdit = Math.max(...results.map(result => result.client.editMs))
    gates.push({
        name: 'render/keystroke path has no backend regression',
        passed: renderStable,
        detail: `outline model path is backend-independent; max load ${maxLoad} ms, max snapshot+serialize ${maxSerialize} ms, max edit ${maxEdit} ms/keystroke (budgets 5000/500/5 ms); DOM render and keyboard journeys covered by e2e`
    })

    return gates
}

function parseArgs(argv: string[]): {
    baseUrl: string
    saves: number
    polls: number
    loads: number
    cold: number
    jsonPath: string | null
} {
    let baseUrl = DEFAULT_BASE
    let saves = 20
    let polls = 25
    let loads = 15
    let cold = 5
    let jsonPath: string | null = null
    for (const arg of argv) {
        if (arg.startsWith('--saves=')) saves = Number(arg.slice('--saves='.length))
        else if (arg.startsWith('--polls=')) polls = Number(arg.slice('--polls='.length))
        else if (arg.startsWith('--loads=')) loads = Number(arg.slice('--loads='.length))
        else if (arg.startsWith('--cold=')) cold = Number(arg.slice('--cold='.length))
        else if (arg.startsWith('--json=')) jsonPath = arg.slice('--json='.length)
        else if (arg.startsWith('--')) throw new Error(`unknown option: ${arg}`)
        else baseUrl = arg
    }
    if (![saves, polls, loads, cold].every(n => Number.isInteger(n) && n > 0)) {
        throw new Error('sample counts must be positive integers')
    }
    return { baseUrl: baseUrl.replace(/\/+$/, ''), saves, polls, loads, cold, jsonPath }
}

function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

function printReport(report: BenchmarkReport): void {
    console.log(`TrailBase Phase 2 endpoint benchmark — ${report.server}`)
    console.log(`Generated: ${report.generatedAt}`)
    console.log(`Samples: saves=${report.samples.saves}, polls=${report.samples.polls}, loads=${report.samples.loads}, cold=${report.samples.cold}`)
    console.log('')
    for (const result of report.results) {
        console.log(`## ${result.nodes.toLocaleString('en-US')} nodes (fixture JSON ${formatBytes(result.fixturePlaintextBytes)}, ${result.fixturePlaintextBytes} B)`)
        console.log(`  poll response bytes: legacy ${result.legacy.poll.bytes.responseBytes} B (body ${result.legacy.poll.bytes.responseBodyBytes} B) | endpoint ${result.endpoint.poll.bytes.responseBytes} B (body ${result.endpoint.poll.bytes.responseBodyBytes} B)`)
        console.log(`  poll p50/p95: legacy ${result.legacy.poll.latency.p50ms}/${result.legacy.poll.latency.p95ms} ms | endpoint ${result.endpoint.poll.latency.p50ms}/${result.endpoint.poll.latency.p95ms} ms`)
        console.log(`  full load bytes: legacy ${result.legacy.load.bytes.responseBodyBytes} B body (${result.legacy.load.bytes.responseBytes} B response) | endpoint ${result.endpoint.load.bytes.responseBodyBytes} B body (${result.endpoint.load.bytes.responseBytes} B response)`)
        console.log(`  warm load p50/p95: legacy ${result.legacy.load.warmLatency.p50ms}/${result.legacy.load.warmLatency.p95ms} ms | endpoint ${result.endpoint.load.warmLatency.p50ms}/${result.endpoint.load.warmLatency.p95ms} ms`)
        console.log(`  cold unlock p50/p95: legacy ${result.legacy.load.coldUnlockLatency.p50ms}/${result.legacy.load.coldUnlockLatency.p95ms} ms | endpoint ${result.endpoint.load.coldUnlockLatency.p50ms}/${result.endpoint.load.coldUnlockLatency.p95ms} ms`)
        console.log(`  save transfer total: legacy ${result.legacy.save.bytes.totalBytes} B | endpoint ${result.endpoint.save.bytes.totalBytes} B`)
        console.log(`  save p50/p95: legacy ${result.legacy.save.latency.p50ms}/${result.legacy.save.latency.p95ms} ms | endpoint ${result.endpoint.save.latency.p50ms}/${result.endpoint.save.latency.p95ms} ms`)
        console.log(`  save calls legacy: ${result.legacy.save.bytes.calls.map(call => `${call.method} ${call.path} req=${call.requestBytes} resp=${call.responseBytes}`).join(' | ')}`)
        console.log(`  save calls endpoint: ${result.endpoint.save.bytes.calls.map(call => `${call.method} ${call.path} req=${call.requestBytes} resp=${call.responseBytes}`).join(' | ')}`)
        console.log(`  client: deserialize ${result.client.loadMs} ms, snapshot+serialize ${result.client.serializeMs} ms, edit ${result.client.editMs} ms/keystroke, heap delta ${result.client.heapUsedDeltaBytes} B`)
        console.log('')
    }
    console.log('## Gates')
    for (const gate of report.gates) {
        console.log(`${gate.passed ? 'PASS' : 'FAIL'}  ${gate.name}`)
        console.log(`      ${gate.detail}`)
    }
    const failed = report.gates.filter(gate => !gate.passed)
    console.log('')
    console.log(failed.length === 0 ? 'ALL GATES PASSED' : `GATES FAILED: ${failed.length}`)
}

async function main(argv: string[]): Promise<void> {
    const args = parseArgs(argv)

    if (typeof globalThis.localStorage === 'undefined') {
        GlobalRegistrator.register({ url: 'http://localhost/' })
    }
    if (!globalThis.crypto?.subtle) {
        // Match tests/setup/dom.ts: keep Bun/Node WebCrypto if happy-dom lacks subtle.
        ;(globalThis as { crypto: Crypto }).crypto = (await import('node:crypto')).webcrypto as unknown as Crypto
    }

    const [
        trailbaseBackend,
        trailbaseDocument,
        encryptedStore,
        crypto2,
        docCodec,
        trailbaseSession,
        outlineModule
    ] = await Promise.all([
        import('../../source/js/trailbaseBackend.js'),
        import('../../source/js/trailbaseDocument.js'),
        import('../../source/js/encryptedStore.js'),
        import('../../source/js/crypto2.js'),
        import('../../source/js/docCodec.js'),
        import('../../source/js/trailbaseSession.js'),
        import('../../source/js/outline.js')
    ])

    const app: BenchmarkContext['app'] = {
        trailbaseRaw: trailbaseBackend.trailbaseRaw,
        trailbaseDocumentRaw: trailbaseDocument.trailbaseDocumentRaw,
        encrypted: encryptedStore.encrypted,
        encryptedVGB1: encryptedStore.encryptedVGB1,
        createKeySession: encryptedStore.createKeySession,
        clearKeyCache: crypto2.clearKeyCache,
        decodeJwtClaims: trailbaseSession.decodeJwtClaims,
        writeSession: trailbaseSession.writeSession,
        jsonCodec: docCodec.jsonCodec
    }

    const config: BackendConfig = { backend: 'trailbase', url: args.baseUrl }
    const context: BenchmarkContext = {
        baseUrl: args.baseUrl,
        config,
        saves: args.saves,
        polls: args.polls,
        loads: args.loads,
        cold: args.cold,
        app
    }

    const results: FixtureResult[] = []
    for (const nodeCount of FIXTURE_NODE_COUNTS) {
        const doc = buildFixture(nodeCount)
        const fixtureJson = app.jsonCodec.serialize(doc)
        const fixturePlaintextBytes = new TextEncoder().encode(fixtureJson).byteLength
        const client = measureClientBaseline(
            fixtureJson,
            outlineModule.default,
            app.jsonCodec,
            nodeCount
        )
        const legacy = await benchmarkPath(context, 'legacy', fixtureJson, nodeCount)
        const endpoint = await benchmarkPath(context, 'endpoint', fixtureJson, nodeCount)
        results.push({
            nodes: nodeCount,
            fixturePlaintextBytes,
            legacy,
            endpoint,
            client
        })
    }

    const gates = evaluateGates(results)
    const report: BenchmarkReport = {
        server: args.baseUrl,
        generatedAt: new Date().toISOString(),
        fixtureNodeCounts: FIXTURE_NODE_COUNTS,
        samples: { saves: args.saves, polls: args.polls, loads: args.loads, cold: args.cold },
        results,
        gates,
        kdf: { iterations: 600_000, coldSamples: args.cold }
    }

    printReport(report)
    if (args.jsonPath) {
        await writeFile(args.jsonPath, JSON.stringify(report, null, 2) + '\n', 'utf8')
        console.log(`\nWrote ${args.jsonPath}`)
    }
    // `outline.ts` keeps a long debounce timer alive after the client
    // baseline; this is a one-shot CLI harness, so exit explicitly once all
    // output and files are flushed.
    process.exit(report.gates.some(gate => !gate.passed) ? 1 : 0)
}

if (import.meta.main) {
    await main(process.argv.slice(2))
}
