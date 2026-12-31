// ── KDF parameters and envelope format ───────────────────────────────────────
//
// The derived key comes from PBKDF2-HMAC-SHA256 (AES-GCM-256, non-extractable).
// The iteration count is not a compile-time constant any more: it is recorded in
// the stored envelope so it can be raised without breaking existing documents.
//
//   v2:<iterations>:<base64(iv || ciphertext)>
//
// A payload without the `v2:` prefix predates the header and is rejected as
// corrupt (decided 2026-11-18, D9: no known payload predates the format).
// `needsKdfUpgrade` reports when a stored envelope is below the current target;
// the normal debounced save then re-encrypts it transparently.
export const DEFAULT_ITERATIONS = 600000
/** Minimum length for a *new* encryption passphrase (existing ones still unlock). */
export const MIN_PASSPHRASE_LENGTH = 10

/**
 * The recognised iteration range for versioned envelopes (sec-04).
 *
 * PBKDF2 work is attacker-controlled through the envelope: a compromised or
 * malicious backend (or a corrupted row) can return `v2:4294967295:…` and make
 * unlock run an effectively unbounded derivation, hanging the tab. Legitimate
 * documents record at most the current target (600k); older envelopes may
 * record less. The GCM tag still fails for hostile values, so this is a
 * denial-of-service guard, not a confidentiality one.
 */
export const MIN_ENVELOPE_ITERATIONS = 100000
export const MAX_ENVELOPE_ITERATIONS = 5000000

/**
 * PBKDF2 work divisor for the Playwright build. Dividing the work keeps E2E
 * setup and unlock from dominating the suite while the stored envelope still
 * records the nominal iteration count, so the key format and the KDF-upgrade
 * behaviour are unchanged.
 *
 * The scale is a build-time constant for every derivation the app performs; it is
 * never read from a mutable global or any other runtime source a same-origin
 * script could set. The runner-side seeding helper passes the value explicitly to
 * `encrypt`, which cannot influence how the app derives keys on unlock or save.
 */
export const TEST_KDF_SCALE = 60

// Production defines __TEST_KDF_SCALE__ as 1 and this folds away. Unit tests run
// the source directly, where the constant is undefined.
function kdfScale(): number {
    return typeof __TEST_KDF_SCALE__ === 'number' && __TEST_KDF_SCALE__ > 1 ? __TEST_KDF_SCALE__ : 1
}

const ENVELOPE_PREFIX = 'v2'

// VGB1 is the binary wire envelope (docs/trailbase-wasm-backend-proposal.md §5.3):
// 40-byte header (magic, version, flags, KDF, iterations, salt, IV) followed by
// the raw AES-GCM ciphertext + tag. The plaintext payload is the same gzipped
// text the v2 envelope carries; only the representation changes.
const VGB1_MAGIC = [0x56, 0x47, 0x42, 0x31] as const // "VGB1"
const VGB1_VERSION = 1
const VGB1_FLAG_GZIP = 1
const VGB1_KDF_PBKDF2_SHA256 = 1
const VGB1_SALT_LEN = 16
const VGB1_IV_LEN = 12
const VGB1_TAG_LEN = 16
export const VGB1_HEADER_LEN = 40
export const VGB1_MIN_ENVELOPE_BYTES = VGB1_HEADER_LEN + VGB1_TAG_LEN

export class WrongPassphraseError extends Error {
    constructor() {
        super('Invalid passphrase.')
        this.name = 'WrongPassphraseError'
    }
}

export class CorruptEnvelopeError extends Error {
    constructor(message = 'Encrypted data is corrupted or incomplete.') {
        super(message)
        this.name = 'CorruptEnvelopeError'
    }
}

export class UnsupportedVersionError extends Error {
    constructor(message = 'This document uses an unsupported version. Reload the app to get the latest version.') {
        super(message)
        this.name = 'UnsupportedVersionError'
    }
}

export class UnsupportedBrowserError extends Error {
    constructor() {
        super('This browser cannot decrypt the document. Update your browser and reload.')
        this.name = 'UnsupportedBrowserError'
    }
}

async function compress(string: string): Promise<ArrayBuffer> {
    const compressionStream = new CompressionStream('gzip')
    const writer = compressionStream.writable.getWriter()
    writer.write(new TextEncoder().encode(string))
    writer.close()
    return await new Response(compressionStream.readable).arrayBuffer()
}

async function decompress(bytes: ArrayBuffer | Uint8Array): Promise<string> {
    let decompressionStream: DecompressionStream
    try {
        decompressionStream = new DecompressionStream('gzip')
    } catch {
        throw new UnsupportedBrowserError()
    }

    try {
        const writer = decompressionStream.writable.getWriter()
        const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
        const decompressedPromise = new Response(decompressionStream.readable).arrayBuffer()
        await writer.write(input as unknown as BufferSource)
        await writer.close()
        const decompressed = await decompressedPromise
        return new TextDecoder().decode(decompressed)
    } catch {
        throw new CorruptEnvelopeError('The decrypted data is not a valid compressed document.')
    }
}

async function deriveKey(passphrase: string, saltBase64: string, iterations: number, scale: number): Promise<CryptoKey> {
    const enc = new TextEncoder()
    const keyMaterial = await window.crypto.subtle.importKey(
        "raw",
        enc.encode(passphrase),
        { name: "PBKDF2" },
        false,
        ["deriveKey"]
    )

    const salt = fromBase64(saltBase64)

    // Derive at the scaled work factor while callers keep using the nominal
    // iteration count for the envelope and the derived-key cache.
    const workIterations = scale > 1 ? Math.max(1, Math.round(iterations / scale)) : iterations

    return await window.crypto.subtle.deriveKey(
        {
            name: "PBKDF2",
            salt: salt as unknown as BufferSource,
            iterations: workIterations,
            hash: "SHA-256"
        },
        keyMaterial,
        { name: "AES-GCM", length: 256 },
        false, // Key is not extractable
        ["encrypt", "decrypt"]
    )
}

// Deriving a 600k-iteration key is deliberately slow, and autosave encrypts on
// every pause. Derived keys are cached so the cost is paid once per
// (passphrase, salt, iterations) instead of on every write.
//
// The cache is multi-entry (bounded, LRU) rather than single-entry: the
// storage seam's cached() composition shares one session between the local
// slot and the remote row, and a passphrase rotated on another device puts a
// foreign salt in the remote record — alternating salts must cost one
// derivation each, not one per operation (sync-10, docs §4.3).
//
// The cache key contains the plaintext passphrase, so the cache is part of the
// session's secret retention surface: KeySession.lock() calls clearKeyCache()
// so a lock, sign-out or teardown leaves no passphrase (and no key) behind
// (docs §4.3 item 6).
const KEY_CACHE_MAX = 4
const keyCache = new Map<string, { key: CryptoKey }>()

async function getDerivedKey(passphrase: string, salt: string, iterations: number, scale: number): Promise<CryptoKey> {
    const cacheId = `${iterations}|${scale}|${salt}|${passphrase}`
    const cached = keyCache.get(cacheId)
    if (cached) {
        // Refresh LRU order
        keyCache.delete(cacheId)
        keyCache.set(cacheId, cached)
        return cached.key
    }
    const key = await deriveKey(passphrase, salt, iterations, scale)
    keyCache.set(cacheId, { key })
    if (keyCache.size > KEY_CACHE_MAX) {
        const oldest = keyCache.keys().next().value
        if (oldest !== undefined) keyCache.delete(oldest)
    }
    return key
}

/**
 * Drops every cached derived key (and with each entry the passphrase the cache
 * key holds). Called by `KeySession.lock()`, so locking, signing out and
 * tearing the session down really do leave no key material behind (docs §4.3
 * item 6); the next unlock derives again.
 *
 * The cache is module-wide rather than per session, so this also drops entries
 * another live session could reuse. That only costs one derivation there;
 * correctness is unaffected, and a single session is the normal shape (Local
 * and Remote share one).
 */
export function clearKeyCache(): void {
    keyCache.clear()
}

function randomId(): string {
    return Math.random().toString(36).substring(2, 10)
}

function generateSalt(): string {
    return toBase64(window.crypto.getRandomValues(new Uint8Array(16)))
}

// Chunked so a large document does not overflow the argument limit of
// `String.fromCharCode(...bytes)` (which throws RangeError past ~64k bytes).
const BASE64_CHUNK_SIZE = 0x8000

export function toBase64(bytes: Uint8Array): string {
    let binary = ''
    for (let i = 0; i < bytes.length; i += BASE64_CHUNK_SIZE) {
        binary += String.fromCharCode(...bytes.subarray(i, i + BASE64_CHUNK_SIZE))
    }
    return btoa(binary)
}

export function fromBase64(base64: string): Uint8Array<ArrayBuffer> {
    const binary = atob(base64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i)
    }
    return bytes
}

interface ParsedEnvelope {
    iterations: number
    combined: Uint8Array
}

function encodeEnvelope(combined: Uint8Array, iterations: number): string {
    return `${ENVELOPE_PREFIX}:${iterations}:${toBase64(combined)}`
}

function parsePayload(payload: string): Uint8Array {
    try {
        const combined = fromBase64(payload)
        if (combined.length < 28) throw new CorruptEnvelopeError()
        return combined
    } catch (error) {
        if (error instanceof CorruptEnvelopeError) throw error
        throw new CorruptEnvelopeError()
    }
}

function decodeSaltBase64(salt: string): Uint8Array {
    try {
        const decoded = fromBase64(String(salt ?? ''))
        if (decoded.length !== VGB1_SALT_LEN) throw new CorruptEnvelopeError('Encrypted data has an invalid salt.')
        return decoded
    } catch (error) {
        if (error instanceof CorruptEnvelopeError) throw error
        throw new CorruptEnvelopeError('Encrypted data has an invalid salt.')
    }
}

function requireCryptoSupport(): SubtleCrypto {
    const subtle = typeof window === 'undefined' ? undefined : window.crypto?.subtle
    if (!subtle
        || typeof subtle.importKey !== 'function'
        || typeof subtle.deriveKey !== 'function'
        || typeof subtle.decrypt !== 'function'
        || typeof CompressionStream !== 'function'
        || typeof DecompressionStream !== 'function') {
        throw new UnsupportedBrowserError()
    }
    return subtle
}

function validateWriterIterations(iterations: number): void {
    if (iterations < MIN_ENVELOPE_ITERATIONS || iterations > MAX_ENVELOPE_ITERATIONS) {
        throw new RangeError(`Iteration count ${iterations} is outside the supported range ${MIN_ENVELOPE_ITERATIONS}-${MAX_ENVELOPE_ITERATIONS}.`)
    }
    if (!Number.isInteger(iterations)) {
        throw new RangeError(`Iteration count ${iterations} must be an integer.`)
    }
}

function parseEnvelope(envelope: string): ParsedEnvelope {
    const value = String(envelope ?? '')
    const version = /^v(\d+):/.exec(value)
    if (version) {
        if (version[1] !== ENVELOPE_PREFIX.slice(1)) {
            throw new UnsupportedVersionError(`Encrypted data uses unsupported envelope version ${version[1]}. Reload the app to get the latest version.`)
        }
        const [prefix, iterationsRaw, payload, ...extra] = value.split(':')
        const iterations = Number(iterationsRaw)
        if (prefix !== ENVELOPE_PREFIX || extra.length > 0 || !Number.isInteger(iterations) || iterations <= 0 || !payload) {
            throw new CorruptEnvelopeError()
        }
        // sec-04: reject implausible iteration counts before any derivation work
        // starts, so a hostile stored value cannot burn the main thread.
        if (iterations < MIN_ENVELOPE_ITERATIONS || iterations > MAX_ENVELOPE_ITERATIONS) {
            throw new CorruptEnvelopeError('The stored iteration count is outside the supported range.')
        }
        return { iterations, combined: parsePayload(payload) }
    }
    // No version header: predates the envelope format. Rejected as corrupt
    // rather than decrypted with guessed parameters (D9, 2026-11-18).
    throw new CorruptEnvelopeError('Encrypted data has no version header and cannot be decrypted.')
}

/** Iteration count recorded in a stored envelope (unreadable ones report the current target). */
export function getEnvelopeIterations(envelope: string): number {
    try {
        return parseEnvelope(envelope).iterations
    } catch {
        return DEFAULT_ITERATIONS
    }
}

/** True when a stored envelope was written with fewer iterations than the current target. */
export function needsKdfUpgrade(envelope: string): boolean {
    return getEnvelopeIterations(envelope) < DEFAULT_ITERATIONS
}

// Encrypts text with AES-GCM-256.
// Returns a versioned envelope: v2:<iterations>:<base64(iv || ciphertext)>
async function encrypt(text: string, passphrase: string, salt: string, iterations: number = DEFAULT_ITERATIONS, scale: number = kdfScale()): Promise<string> {
    // The writer guard mirrors the reader guard in parseEnvelope: an envelope we
    // could not decrypt later must never be written in the first place.
    validateWriterIterations(iterations)
    const encodedText = await compress(text)

    const iv = window.crypto.getRandomValues(new Uint8Array(12))
    const key = await getDerivedKey(passphrase, salt, iterations, scale)
    const ciphertext = await window.crypto.subtle.encrypt(
        { name: "AES-GCM", iv: iv },
        key,
        encodedText
    )

    // Concatenate IV and Ciphertext
    const combined = new Uint8Array(iv.length + ciphertext.byteLength)
    combined.set(iv)
    combined.set(new Uint8Array(ciphertext), iv.length)

    const result = encodeEnvelope(combined, iterations)
    return result
}

// Decrypts a stored v2 envelope with AES-GCM-256. Returns decrypted text.
async function decrypt(envelope: string, passphrase: string, salt: string): Promise<string> {
    const subtle = requireCryptoSupport()

    const { iterations, combined } = parseEnvelope(envelope)
    decodeSaltBase64(salt)

    // Extract IV (first 12 bytes) and Ciphertext. parsePayload validates that
    // the ciphertext also contains the minimum AES-GCM authentication tag.
    const iv = combined.slice(0, 12)
    const ciphertext = combined.slice(12)

    let key: CryptoKey
    try {
        key = await getDerivedKey(passphrase, salt, iterations, kdfScale())
    } catch (error) {
        if ((error as { name?: string } | null)?.name === 'NotSupportedError') {
            throw new UnsupportedBrowserError()
        }
        throw error
    }

    try {
        const decrypted = await subtle.decrypt(
            { name: "AES-GCM", iv: iv },
            key,
            ciphertext
        )
        return await decompress(decrypted)
    } catch (error) {
        if (error instanceof CorruptEnvelopeError || error instanceof UnsupportedBrowserError) throw error
        if ((error as { name?: string } | null)?.name === 'NotSupportedError') {
            throw new UnsupportedBrowserError()
        }
        throw new WrongPassphraseError()
    }
}

interface ParsedVGB1 {
    iterations: number
    salt: Uint8Array<ArrayBuffer>
    iv: Uint8Array<ArrayBuffer>
    ciphertext: Uint8Array<ArrayBuffer>
}

function copyVGB1Bytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
    const copy = new Uint8Array(bytes.length)
    copy.set(bytes)
    return copy
}

function parseVGB1(payload: Uint8Array): ParsedVGB1 {
    if (!(payload instanceof Uint8Array) || payload.byteLength < VGB1_MIN_ENVELOPE_BYTES) {
        throw new CorruptEnvelopeError('The encrypted document is too short to be a VGB1 envelope.')
    }
    for (let i = 0; i < VGB1_MAGIC.length; i++) {
        if (payload[i] !== VGB1_MAGIC[i]) throw new CorruptEnvelopeError('The encrypted document is not a VGB1 envelope.')
    }
    if (payload[4] !== VGB1_VERSION) {
        throw new UnsupportedVersionError(`Encrypted data uses unsupported envelope version ${payload[4]}. Reload the app to get the latest version.`)
    }
    if ((payload[5] & ~VGB1_FLAG_GZIP) !== 0) throw new CorruptEnvelopeError('The VGB1 envelope has invalid flags.')
    if (payload[6] !== VGB1_KDF_PBKDF2_SHA256) throw new CorruptEnvelopeError('The VGB1 envelope uses an unsupported KDF.')
    if (payload[7] !== 0) throw new CorruptEnvelopeError('The VGB1 envelope has a non-zero reserved byte.')

    const view = new DataView(payload.buffer, payload.byteOffset, VGB1_HEADER_LEN)
    const iterations = view.getUint32(8, false)
    if (iterations < MIN_ENVELOPE_ITERATIONS || iterations > MAX_ENVELOPE_ITERATIONS) {
        throw new CorruptEnvelopeError('The stored iteration count is outside the supported range.')
    }

    return {
        iterations,
        salt: copyVGB1Bytes(payload.subarray(12, 12 + VGB1_SALT_LEN)),
        iv: copyVGB1Bytes(payload.subarray(28, 28 + VGB1_IV_LEN)),
        ciphertext: copyVGB1Bytes(payload.subarray(VGB1_HEADER_LEN))
    }
}

/** The base64 salt recorded in a valid VGB1 header. Throws a typed crypto
 * corruption/version error when the header is not a supported envelope. */
export function getVGB1Salt(payload: Uint8Array): string {
    return toBase64(parseVGB1(payload).salt)
}

/**
 * Repackages a legacy v2 text envelope plus its salt into a VGB1 binary
 * envelope without decrypting or re-encrypting. Used to read a pre-endpoint
 * `outlines` row through the binary VGB1 path; the first subsequent save
 * writes the VGB1 form to the document endpoint.
 */
export function v2EnvelopeToVGB1(envelope: string, salt: string): Uint8Array {
    const { iterations, combined } = parseEnvelope(envelope)
    const saltBytes = decodeSaltBase64(salt)
    // combined = IV(12) || ciphertext||tag; VGB1 places it at offset 28 after
    // the magic/version/flags/KDF/iterations/salt fields.
    const bytes = new Uint8Array(28 + combined.length)
    for (let i = 0; i < VGB1_MAGIC.length; i++) bytes[i] = VGB1_MAGIC[i]
    bytes[4] = VGB1_VERSION
    bytes[5] = VGB1_FLAG_GZIP
    bytes[6] = VGB1_KDF_PBKDF2_SHA256
    bytes[7] = 0
    new DataView(bytes.buffer).setUint32(8, iterations, false)
    bytes.set(saltBytes, 12)
    bytes.set(combined, 28)
    return bytes
}

/**
 * Encrypts text into the binary VGB1 envelope: 40-byte header + raw AES-GCM
 * ciphertext/tag. Plaintext is gzipped text, same as v2. The salt lives inside
 * the header so the remote record has no separate salt column.
 */
async function encryptVGB1(
    text: string,
    passphrase: string,
    salt: string,
    iterations: number = DEFAULT_ITERATIONS,
    scale: number = kdfScale()
): Promise<Uint8Array> {
    validateWriterIterations(iterations)
    const saltBytes = decodeSaltBase64(salt)
    const encodedText = await compress(text)
    const iv = window.crypto.getRandomValues(new Uint8Array(VGB1_IV_LEN))
    const key = await getDerivedKey(passphrase, salt, iterations, scale)
    const ciphertext = new Uint8Array(await window.crypto.subtle.encrypt(
        { name: "AES-GCM", iv },
        key,
        encodedText
    ))

    const envelope = new Uint8Array(VGB1_HEADER_LEN + ciphertext.length)
    for (let i = 0; i < VGB1_MAGIC.length; i++) envelope[i] = VGB1_MAGIC[i]
    envelope[4] = VGB1_VERSION
    envelope[5] = VGB1_FLAG_GZIP
    envelope[6] = VGB1_KDF_PBKDF2_SHA256
    envelope[7] = 0
    new DataView(envelope.buffer).setUint32(8, iterations, false)
    envelope.set(saltBytes, 12)
    envelope.set(iv, 28)
    envelope.set(ciphertext, VGB1_HEADER_LEN)
    return envelope
}

/** Decrypts a binary VGB1 envelope with the passphrase. The salt is read from
 * the envelope header; the caller need not know it separately. */
async function decryptVGB1(
    payload: Uint8Array,
    passphrase: string,
    scale: number = kdfScale()
): Promise<string> {
    const subtle = requireCryptoSupport()
    const { iterations, salt, iv, ciphertext } = parseVGB1(payload)
    const saltBase64 = toBase64(salt)

    let key: CryptoKey
    try {
        key = await getDerivedKey(passphrase, saltBase64, iterations, scale)
    } catch (error) {
        if ((error as { name?: string } | null)?.name === 'NotSupportedError') {
            throw new UnsupportedBrowserError()
        }
        throw error
    }

    try {
        const decrypted = await subtle.decrypt(
            { name: "AES-GCM", iv },
            key,
            ciphertext
        )
        return await decompress(decrypted)
    } catch (error) {
        if (error instanceof CorruptEnvelopeError || error instanceof UnsupportedBrowserError) throw error
        if ((error as { name?: string } | null)?.name === 'NotSupportedError') {
            throw new UnsupportedBrowserError()
        }
        throw new WrongPassphraseError()
    }
}

export {
    randomId,
    generateSalt,
    encrypt,
    decrypt,
    encryptVGB1,
    decryptVGB1
}
