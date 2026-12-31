// Smoke test for the Virgulas document endpoint prototype
// (docs/trailbase-wasm-backend-proposal.md).
//
// Requires a test TrailBase depot with `auth.enable_anonymous_signin: true` and
// the guest installed under `<depot>/wasm/virgulas_document.wasm`; never use
// anonymous sign-in on a production depot. It creates two throwaway anonymous
// users and leaves only the second user's document behind.
//
// Usage: bun scripts/trailbase/smoke-endpoint.ts [base-url]

const base = (process.argv[2] ?? 'http://127.0.0.1:8099').replace(/\/+$/, '')
const DOC = `${base}/api/virgulas/v1/document`
const META = `${DOC}/meta`
const CONTENT_TYPE = 'application/vnd.virgulas.document'

let failures = 0
function check(name: string, ok: boolean, detail = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures++
}

function makePayload(size: number, seed = 1): Uint8Array {
  const bytes = new Uint8Array(Math.max(size, 56))
  bytes.set([0x56, 0x47, 0x42, 0x31]) // "VGB1"
  bytes[4] = 1 // version
  bytes[5] = 1 // gzip flag
  bytes[6] = 1 // PBKDF2-HMAC-SHA256
  bytes[7] = 0 // reserved
  new DataView(bytes.buffer).setUint32(8, 600_000, false)
  const tail = new Uint8Array(bytes.buffer, 12)
  // Deterministic filler after the fixed header, seeded per call.
  for (let i = 0; i < tail.length; i++) tail[i] = (i * 31 + seed) & 0xff
  return bytes
}

async function anonymousToken(): Promise<string> {
  const res = await fetch(`${base}/api/auth/v1/login_anonymous`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
  const body = await res.json() as { auth_token?: string }
  if (!res.ok || !body.auth_token) {
    throw new Error(
      `anonymous login failed (${res.status}); use a test depot with auth.enable_anonymous_signin: true`,
    )
  }
  return body.auth_token
}

const auth = (token: string, extra: Record<string, string> = {}) => ({
  Authorization: `Bearer ${token}`,
  ...extra,
})
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index])

const firstToken = await anonymousToken()
const secondToken = await anonymousToken()
const small = makePayload(1024, 1)
const large = makePayload(5_000_000, 2)

{
  const res = await fetch(META)
  check('unauthenticated meta is 401', res.status === 401, `status ${res.status}`)
}
{
  const res = await fetch(META, { headers: auth(firstToken) })
  check('empty user meta is 404', res.status === 404, `status ${res.status}`)
}
{
  const res = await fetch(DOC, {
    method: 'PUT',
    headers: auth(firstToken, { 'Content-Type': CONTENT_TYPE }),
    body: small,
  })
  check('PUT without precondition is 400', res.status === 400, `status ${res.status}`)
}
{
  const res = await fetch(DOC, {
    method: 'PUT',
    headers: auth(firstToken, { 'Content-Type': 'text/plain', 'If-None-Match': '*' }),
    body: small,
  })
  check('PUT with wrong content-type is 415', res.status === 415, `status ${res.status}`)
}
{
  const badMagic = makePayload(100)
  badMagic[0] = 0x58
  const res = await fetch(DOC, {
    method: 'PUT',
    headers: auth(firstToken, { 'Content-Type': CONTENT_TYPE, 'If-None-Match': '*' }),
    body: badMagic,
  })
  check('PUT with bad magic is 400', res.status === 400, `status ${res.status}`)
}
{
  const res = await fetch(DOC, {
    method: 'PUT',
    headers: auth(firstToken, { 'Content-Type': CONTENT_TYPE, 'If-None-Match': '*' }),
    body: small,
  })
  check(
    'first PUT creates revision 1',
    res.status === 200 && res.headers.get('etag') === '"r1"',
    `status ${res.status}, etag ${res.headers.get('etag')}`,
  )
}
{
  const res = await fetch(META, { headers: auth(firstToken) })
  const text = await res.text()
  check(
    'meta reports revision and bytes with empty body',
    res.status === 200 &&
      res.headers.get('etag') === '"r1"' &&
      res.headers.get('x-vg-revision') === '1' &&
      res.headers.get('x-vg-bytes') === String(small.length) &&
      text === '',
    `status ${res.status}, etag ${res.headers.get('etag')}, bytes ${res.headers.get('x-vg-bytes')}`,
  )
}
{
  const res = await fetch(DOC, { headers: auth(firstToken) })
  const body = new Uint8Array(await res.arrayBuffer())
  check('GET returns the exact payload', res.status === 200 && sameBytes(body, small), `len ${body.length}`)
}
{
  const res = await fetch(DOC, { headers: auth(firstToken, { 'If-None-Match': '"r1"' }) })
  const body = await res.arrayBuffer()
  check(
    'conditional GET returns 304 with an empty body',
    res.status === 304 && body.byteLength === 0,
    `status ${res.status}, len ${body.byteLength}`,
  )
}
{
  const res = await fetch(DOC, {
    method: 'PUT',
    headers: auth(firstToken, { 'Content-Type': CONTENT_TYPE, 'If-Match': '"r1"' }),
    body: large,
  })
  check(
    'If-Match update creates revision 2',
    res.status === 200 && res.headers.get('etag') === '"r2"',
    `status ${res.status}, etag ${res.headers.get('etag')}`,
  )
}
{
  const res = await fetch(META, { headers: auth(firstToken) })
  check(
    'meta reports the 5 MB byte count',
    res.status === 200 && res.headers.get('x-vg-bytes') === String(large.length),
    `bytes ${res.headers.get('x-vg-bytes')}`,
  )
}
{
  const res = await fetch(DOC, { headers: auth(firstToken) })
  const body = new Uint8Array(await res.arrayBuffer())
  check('GET returns the exact 5 MB payload', res.status === 200 && sameBytes(body, large), `len ${body.length}`)
}
{
  const res = await fetch(DOC, {
    method: 'PUT',
    headers: auth(firstToken, { 'Content-Type': CONTENT_TYPE, 'If-Match': '"r1"' }),
    body: small,
  })
  const body = await res.json().catch(() => ({})) as { code?: string }
  check(
    'stale If-Match returns 412 with the current ETag',
    res.status === 412 && res.headers.get('etag') === '"r2"' && body.code === 'stale-write',
    `status ${res.status}, etag ${res.headers.get('etag')}, code ${body.code}`,
  )
}
{
  const res = await fetch(DOC, {
    method: 'PUT',
    headers: auth(firstToken, { 'Content-Type': CONTENT_TYPE, 'If-None-Match': '*' }),
    body: small,
  })
  check(
    'create when one exists returns 412 with the current ETag',
    res.status === 412 && res.headers.get('etag') === '"r2"',
    `status ${res.status}, etag ${res.headers.get('etag')}`,
  )
}
{
  const res = await fetch(META, { headers: auth(secondToken) })
  check('a second user cannot see the first user document', res.status === 404, `status ${res.status}`)
}
{
  const res = await fetch(DOC, {
    method: 'PUT',
    headers: auth(secondToken, { 'Content-Type': CONTENT_TYPE, 'If-None-Match': '*' }),
    body: small,
  })
  check(
    'the second user gets its own revision 1',
    res.status === 200 && res.headers.get('etag') === '"r1"',
    `status ${res.status}, etag ${res.headers.get('etag')}`,
  )
}
{
  const res = await fetch(META, { headers: auth(firstToken) })
  check(
    'the first user document is unchanged by the second user',
    res.status === 200 && res.headers.get('etag') === '"r2"',
    `status ${res.status}, etag ${res.headers.get('etag')}`,
  )
}
{
  const res = await fetch(DOC, {
    method: 'PUT',
    headers: auth(firstToken, { 'Content-Type': CONTENT_TYPE, 'If-Match': '"r2"' }),
    body: makePayload(5 * 1024 * 1024, 3),
  })
  check('a payload at 5 MiB is rejected with 413', res.status === 413, `status ${res.status}`)
}
{
  const res = await fetch(DOC, { method: 'DELETE', headers: auth(firstToken) })
  check('DELETE returns 204', res.status === 204, `status ${res.status}`)
}
{
  const res = await fetch(META, { headers: auth(firstToken) })
  check('meta is 404 after DELETE', res.status === 404, `status ${res.status}`)
}
{
  const res = await fetch(DOC, { method: 'DELETE', headers: auth(firstToken) })
  check('a second DELETE is idempotent 204', res.status === 204, `status ${res.status}`)
}

console.log(failures ? `FAILED: ${failures}` : 'ALL PASSED')
process.exit(failures ? 1 : 0)
