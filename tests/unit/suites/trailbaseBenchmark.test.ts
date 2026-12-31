import { describe, it } from 'bun:test'
import {
    buildFixture,
    evaluateGates,
    percentile,
    summarizeLatency,
    type FixtureResult
} from '../../../scripts/trailbase/benchmark-endpoint.js'
import { assert, assertEqual } from '../testing.js'

function bodyBytes(body: number) {
    return {
        requests: 1,
        requestHeaderBytes: 0,
        requestBodyBytes: 0,
        responseHeaderBytes: 100,
        responseBodyBytes: body,
        requestBytes: 100,
        responseBytes: 100 + body,
        totalBytes: 100 + (100 + body),
        calls: []
    }
}

function makePath(
    path: 'legacy' | 'endpoint',
    pollBody: number,
    loadBody: number,
    saveTotal: number
): FixtureResult['legacy'] {
    const poll = { bytes: bodyBytes(pollBody), latency: summarizeLatency([1, 2, 3]) }
    const load = {
        bytes: bodyBytes(loadBody),
        warmLatency: summarizeLatency([2, 3]),
        coldUnlockLatency: summarizeLatency([20, 21])
    }
    if (path === 'legacy') {
        const saveBytes = {
            ...bodyBytes(0),
            totalBytes: saveTotal,
            calls: [
                {
                    method: 'GET',
                    path: '/api/records/v1/outlines?_limit=1',
                    requestBytes: 400,
                    responseBytes: saveTotal / 2,
                    responseBodyBytes: saveTotal / 2 - 100,
                    status: 200
                },
                {
                    method: 'PATCH',
                    path: '/api/records/v1/outlines/id',
                    requestBytes: saveTotal / 2,
                    responseBytes: 89,
                    responseBodyBytes: 0,
                    status: 200
                }
            ]
        }
        return {
            path,
            poll,
            save: { bytes: saveBytes, latency: summarizeLatency([10, 12]) },
            load,
            headTokens: { before: 'old-1', after: 'old-2' }
        }
    }
    const saveBytes = {
        ...bodyBytes(0),
        totalBytes: saveTotal,
        calls: [
            {
                method: 'GET',
                path: '/api/virgulas/v1/document/meta',
                requestBytes: 400,
                responseBytes: 160,
                responseBodyBytes: 0,
                status: 200
            },
            {
                method: 'PUT',
                path: '/api/virgulas/v1/document',
                requestBytes: saveTotal - 560,
                responseBytes: 144,
                responseBodyBytes: 0,
                status: 200
            }
        ]
    }
    return {
        path,
        poll,
        save: { bytes: saveBytes, latency: summarizeLatency([5, 6]) },
        load,
        headTokens: { before: '"r1"', after: '"r2"' }
    }
}

function makeResult(nodes: number, endpointPollBody = 0, endpointPollResponse = 160): FixtureResult {
    const endpointPoll = bodyBytes(endpointPollBody)
    endpointPoll.responseBytes = endpointPollResponse
    endpointPoll.totalBytes = 100 + endpointPollResponse
    const endpoint = makePath('endpoint', endpointPollBody, 740, 750)
    endpoint.poll.bytes = endpointPoll
    return {
        nodes,
        fixturePlaintextBytes: nodes * 200,
        legacy: makePath('legacy', nodes * 50, nodes * 60, 2_000),
        endpoint,
        client: {
            loadMs: 10,
            serializeMs: 1,
            editMs: 0.01,
            heapUsedDeltaBytes: 1024,
            nodeCount: nodes + 1
        }
    }
}

describe('TrailBase endpoint benchmark helpers', () => {
    it('builds deterministic fixtures with the requested node count and valid tree links', () => {
        const first = buildFixture(1_000)
        const second = buildFixture(1_000)
        assertEqual(JSON.stringify(first), JSON.stringify(second), 'fixture is deterministic')
        assertEqual(first.nodes.length, 1_001, 'root + requested nodes')
        const root = first.nodes.find(node => node.id === 'root')
        assert(root && Array.isArray(root.children) && root.children.length > 0, 'root has children')
        const byId = new Map(first.nodes.map(node => [node.id, node]))
        for (const childId of root!.children!) {
            const child = byId.get(childId)
            assertEqual(child?.parentId, 'root', 'root child points at root')
        }
        const withDescription = first.nodes.filter(node => node.description).length
        const tasks = first.nodes.filter(node => node.done !== undefined).length
        assert(withDescription > 0, 'fixture has descriptions')
        assert(tasks > 0, 'fixture has task nodes')
    })

    it('computes percentiles and latency summaries', () => {
        assertEqual(percentile([1, 2, 3, 4, 5], 0.5), 3, 'p50')
        assertEqual(percentile([1, 2, 3, 4, 5], 1), 5, 'p95 max')
        const summary = summarizeLatency([10, 20, 30])
        assertEqual(summary.samples, 3, 'samples')
        assertEqual(summary.p50ms, 20, 'p50 ms')
        assertEqual(summary.minMs, 10, 'min')
        assertEqual(summary.maxMs, 30, 'max')
    })

    it('passes the gates for a passing measurement set and fails a large poll response', () => {
        const passing = [makeResult(1_000), makeResult(5_000), makeResult(20_000)]
        const gates = evaluateGates(passing)
        assert(gates.every(gate => gate.passed), `all gates pass: ${gates.map(gate => gate.name)}`)

        const failingPoll = [makeResult(1_000, 0, 600), makeResult(5_000, 0, 600), makeResult(20_000, 0, 600)]
        const failed = evaluateGates(failingPoll).find(gate => gate.name.includes('unchanged poll'))
        assert(failed && !failed.passed, 'poll response over 512 bytes fails the gate')
    })
})
