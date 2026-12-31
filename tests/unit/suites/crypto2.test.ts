import { describe, it } from 'bun:test'
import {
    randomId,
    generateSalt,
    encrypt,
    decrypt,
    encryptVGB1,
    decryptVGB1,
    getVGB1Salt,
    v2EnvelopeToVGB1,
    VGB1_HEADER_LEN,
    VGB1_MIN_ENVELOPE_BYTES,
    getEnvelopeIterations,
    needsKdfUpgrade,
    DEFAULT_ITERATIONS,
    MIN_ENVELOPE_ITERATIONS,
    MAX_ENVELOPE_ITERATIONS,
    MIN_PASSPHRASE_LENGTH,
    CorruptEnvelopeError,
    WrongPassphraseError,
    UnsupportedVersionError,
    UnsupportedBrowserError
} from '../../../source/js/crypto2.js'
import { assert, assertEqual, assertNotEqual } from '../testing.js'


describe('Identifiers and salt', () => {

  it('randomId values are unique across multiple calls', async () => {
      const ids = new Set()
      for (let i = 0; i < 24; i++) ids.add(randomId())
      assertEqual(ids.size, 24, 'randomId should not collide in a small sample')
  })

  it('generateSalt returns base64 that decodes to 16 bytes', async () => {
      const salt = generateSalt()
      assert(typeof salt === 'string', 'generateSalt should return a string')
      const decoded = Uint8Array.from(atob(salt), c => c.charCodeAt(0))
      assertEqual(decoded.length, 16, 'Salt should decode to 16 bytes')
  })

  it('generateSalt values are unique across multiple calls', async () => {
      const salts = new Set()
      for (let i = 0; i < 24; i++) salts.add(generateSalt())
      assertEqual(salts.size, 24, 'generateSalt should not collide in a small sample')
  })
})

describe('Encryption and decryption', () => {

  it('Round-trip for plain ASCII text', async () => {
      const text = 'Virgulas test payload 12345'
      const passphrase = 'correct horse battery staple'
      const salt = generateSalt()
      const encrypted = await encrypt(text, passphrase, salt)
      const decrypted = await decrypt(encrypted, passphrase, salt)
      assertEqual(decrypted, text, 'Decrypted payload should match original')
  })

  it('Round-trip preserves multiline symbol text', async () => {
      const text = 'line 1\nline 2\nSymbols: [] {} <> ! ? / \\ = + * _'
      const passphrase = 'senha-super-segura'
      const salt = generateSalt()
      const encrypted = await encrypt(text, passphrase, salt)
      const decrypted = await decrypt(encrypted, passphrase, salt)
      assertEqual(decrypted, text, 'Unicode payload should remain identical')
  })

  it('Round-trip supports empty string payload', async () => {
      const text = ''
      const passphrase = 'empty-case'
      const salt = generateSalt()
      const encrypted = await encrypt(text, passphrase, salt)
      const decrypted = await decrypt(encrypted, passphrase, salt)
      assertEqual(decrypted, text, 'Empty payload should round-trip')
  })

  it('Large payload round-trip', async () => {
      const text = ('0123456789abcdef'.repeat(8192)) + '\nend'
      const passphrase = 'large-payload-key'
      const salt = generateSalt()
      const encrypted = await encrypt(text, passphrase, salt)
      const decrypted = await decrypt(encrypted, passphrase, salt)
      assertEqual(decrypted, text, 'Large payload should round-trip')
  })

  it('Same input encrypted twice yields different ciphertext', async () => {
      const text = 'same-message'
      const passphrase = 'same-pass'
      const salt = generateSalt()
      const encryptedA = await encrypt(text, passphrase, salt)
      const encryptedB = await encrypt(text, passphrase, salt)
      assertNotEqual(encryptedA, encryptedB, 'Ciphertexts should differ due to random IV')
  })

  it('Ciphertext carries IV + payload bytes inside a v2 envelope', async () => {
      const text = 'small message'
      const passphrase = 'shape-check'
      const salt = generateSalt()
      const encrypted = await encrypt(text, passphrase, salt)
      assert(typeof encrypted === 'string' && encrypted.length > 0, 'Encrypted output should be a non-empty string')

      const parts = encrypted.split(':')
      assertEqual(parts[0], 'v2', 'Envelope version prefix')
      const bytes = Uint8Array.from(atob(parts[2]), c => c.charCodeAt(0))
      assert(bytes.length > 12, 'Encrypted bytes should contain 12-byte IV plus ciphertext')
  })
})

describe('KDF envelope parameters', () => {

  it('New payloads record the current iteration count', async () => {
      const encrypted = await encrypt('hello', 'envelope-pass-123', generateSalt())
      assert(encrypted.startsWith(`v2:${DEFAULT_ITERATIONS}:`), `unexpected envelope prefix: ${encrypted.slice(0, 24)}`)
      assertEqual(getEnvelopeIterations(encrypted), DEFAULT_ITERATIONS, 'recorded iterations')
      assert(!needsKdfUpgrade(encrypted), 'fresh payload needs no upgrade')
  })

  it('Payloads without the v2 header are rejected as corrupt', async () => {
      const text = 'pre-header payload'
      const passphrase = 'old-pass-123456'
      const salt = generateSalt()
      // Build the pre-header shape: encrypt, then strip the version header.
      const versioned = await encrypt(text, passphrase, salt, 310000)
      const headerless = versioned.split(':').slice(2).join(':')

      assert(!headerless.startsWith('v2:'), 'payload has no version header')
      assertEqual(getEnvelopeIterations(headerless), DEFAULT_ITERATIONS, 'unreadable envelopes report the current target')
      assert(!needsKdfUpgrade(headerless), 'no upgrade hint for an envelope that cannot be read')
      let threw = false
      try {
          await decrypt(headerless, passphrase, salt)
      } catch (e) {
          threw = true
          assert(e instanceof CorruptEnvelopeError, 'a headerless payload is classified as corruption')
      }
      assert(threw, 'decrypt must reject a headerless payload')
  })

  it('Versioned payloads written at older iterations still decrypt', async () => {
      const text = 'old v2 payload'
      const passphrase = 'v2-old-pass-123'
      const salt = generateSalt()
      const old = await encrypt(text, passphrase, salt, 310000)

      assert(old.startsWith('v2:310000:'), 'records the iteration count it was written with')
      assert(needsKdfUpgrade(old), 'reports upgrade needed')
      assertEqual(await decrypt(old, passphrase, salt), text, 'decrypts at the recorded iterations')
  })

  it('Malformed envelopes fail with a typed corruption error', async () => {
      const salt = generateSalt()
      let threw = false
      try {
          await decrypt('v2:not-a-number:abc', 'pass-1234567', salt)
      } catch (e) {
          threw = true
          assert(e instanceof CorruptEnvelopeError, 'malformed envelope should be classified as corruption')
      }
      assert(threw, 'malformed envelope should be rejected')
  })

  it('Out-of-range iteration counts fail without deriving (sec-04)', async () => {
      // PBKDF2 work is attacker-controlled through the stored envelope. The
      // wrap below counts any KDF attempt: an out-of-range envelope must be
      // rejected before the derivation even starts.
      const subtle = (window.crypto as unknown as Crypto).subtle
      let derivationAttempted = false
      const originalImportKey = subtle.importKey.bind(subtle) as (...args: unknown[]) => Promise<CryptoKey>
      Object.defineProperty(subtle, 'importKey', {
          configurable: true,
          value: (alg: unknown, key: unknown, out: unknown, ext: unknown, usages: unknown) => {
              derivationAttempted = true
              return originalImportKey(alg, key, out, ext, usages)
          }
      })
      try {
          const hostile = (iterations: string) => `v2:${iterations}:${generateSalt()}`
          const envelopes = [
              hostile(String(MIN_ENVELOPE_ITERATIONS - 1)),
              hostile(String(MAX_ENVELOPE_ITERATIONS + 1)),
              hostile('4294967295')
          ]
          for (const envelope of envelopes) {
              let error: unknown
              try {
                  await decrypt(envelope, 'pass-1234567', generateSalt())
              } catch (caught) {
                  error = caught
              }
              assert(error instanceof CorruptEnvelopeError, 'out-of-range iteration counts should be classified as corruption')
              assert((error as Error | undefined)?.message === 'The stored iteration count is outside the supported range.',
                  'the rejection should name the unsupported range')
          }
          assertEqual(derivationAttempted, false, 'the KDF must not run for out-of-range envelopes')
      } finally {
          // Deleting the own property restores the prototype method.
          delete (subtle as unknown as { importKey?: unknown }).importKey
      }
  })

  it('encrypt refuses to write an out-of-range envelope (sec-04)', async () => {
      let low: unknown
      let high: unknown
      try {
          await encrypt('text', 'pass-1234567', generateSalt(), MIN_ENVELOPE_ITERATIONS - 1)
      } catch (caught) {
          low = caught
      }
      try {
          await encrypt('text', 'pass-1234567', generateSalt(), MAX_ENVELOPE_ITERATIONS + 1)
      } catch (caught) {
          high = caught
      }
      assert(low instanceof RangeError, 'below-range iteration counts must be rejected at write time')
      assert(high instanceof RangeError, 'above-range iteration counts must be rejected at write time')
  })

  it('Unsupported envelope versions fail with a typed version error', async () => {
      let error: unknown
      try {
          await decrypt('v3:600000:YWJj', 'pass-1234567', generateSalt())
      } catch (caught) {
          error = caught
      }
      assert(error instanceof UnsupportedVersionError, 'unknown envelope versions should be classified separately')
  })

  it('Missing decompression support fails with a typed browser error', async () => {
      const original = globalThis.DecompressionStream
      Object.defineProperty(globalThis, 'DecompressionStream', { configurable: true, value: undefined })
      let error: unknown
      try {
          await decrypt('invalid', 'pass-1234567', generateSalt())
      } catch (caught) {
          error = caught
      } finally {
          Object.defineProperty(globalThis, 'DecompressionStream', { configurable: true, value: original })
      }
      assert(error instanceof UnsupportedBrowserError, 'missing decompression support should be classified separately')
  })

  it('Payloads larger than the base64 chunk size round-trip', async () => {
      const bytes = window.crypto.getRandomValues(new Uint8Array(200_000))
      const text = Array.from(bytes, b => String.fromCharCode(33 + (b % 90))).join('')
      const passphrase = 'large-payload-pass'
      const salt = generateSalt()
      const encrypted = await encrypt(text, passphrase, salt)

      assert(encrypted.length > 200_000, 'envelope exceeds the old spread-argument limit')
      assertEqual(await decrypt(encrypted, passphrase, salt), text, 'large payload round-trips')
  })

  it('minimum passphrase length is enforced for new passphrases', () => {
      assertEqual(MIN_PASSPHRASE_LENGTH, 10, 'documented minimum')
  })
})

describe('Failure behavior', () => {

  it('Decrypt classifies an AES-GCM authentication failure as a wrong passphrase', async () => {
      const text = 'top secret'
      const salt = generateSalt()
      const encrypted = await encrypt(text, 'correct-pass', salt)

      let threw = false
      try {
          await decrypt(encrypted, 'wrong-pass', salt)
      } catch (e) {
          threw = true
          assert(e instanceof WrongPassphraseError, 'wrong passphrase should be a typed authentication failure')
      }

      assert(threw, 'Decrypt should fail with wrong passphrase')
  })

  it('Decrypt classifies a mismatched salt as an authentication failure', async () => {
      const text = 'salt mismatch test'
      const encrypted = await encrypt(text, 'same-pass', generateSalt())

      let threw = false
      try {
          await decrypt(encrypted, 'same-pass', generateSalt())
      } catch (e) {
          threw = true
          assert(e instanceof WrongPassphraseError, 'a mismatched salt cannot be distinguished from a wrong passphrase')
      }

      assert(threw, 'Decrypt should fail with wrong salt')
  })

  it('Decrypt classifies a tampered authentication tag as an authentication failure', async () => {
      const text = 'integrity check'
      const passphrase = 'tamper-check-pass'
      const salt = generateSalt()
      const encrypted = await encrypt(text, passphrase, salt)

      const parts = encrypted.split(':')
      const bytes = Uint8Array.from(atob(parts[2]), c => c.charCodeAt(0))
      bytes[bytes.length - 1] = bytes[bytes.length - 1] ^ 0x01
      const tampered = `${parts[0]}:${parts[1]}:${btoa(String.fromCharCode(...bytes))}`

      let threw = false
      try {
          await decrypt(tampered, passphrase, salt)
      } catch (e) {
          threw = true
          assert(e instanceof WrongPassphraseError, 'tampered ciphertext cannot be distinguished from a wrong passphrase')
      }

      assert(threw, 'Decrypt should fail when ciphertext integrity is broken')
  })
})

describe('VGB1 binary envelope', () => {

  it('lays out the fixed header and salt, then round-trips', async () => {
      const text = 'Virgulas binary wire envelope'
      const passphrase = 'vgb1-passphrase-123'
      const salt = generateSalt()
      const envelope = await encryptVGB1(text, passphrase, salt)

      assert(envelope instanceof Uint8Array, 'encryptVGB1 returns bytes')
      assertEqual(String.fromCharCode(envelope[0], envelope[1], envelope[2], envelope[3]), 'VGB1', 'magic')
      assertEqual(envelope[4], 1, 'version')
      assertEqual(envelope[5], 1, 'gzip flag')
      assertEqual(envelope[6], 1, 'PBKDF2-HMAC-SHA256 KDF')
      assertEqual(envelope[7], 0, 'reserved byte')
      const view = new DataView(envelope.buffer, envelope.byteOffset, VGB1_HEADER_LEN)
      assertEqual(view.getUint32(8, false), DEFAULT_ITERATIONS, 'big-endian iteration count')
      assertEqual(getVGB1Salt(envelope), salt, 'embedded salt')
      assert(envelope.length >= VGB1_MIN_ENVELOPE_BYTES, 'minimum envelope length')
      assertEqual(await decryptVGB1(envelope, passphrase), text, 'round-trip')
  })

  it('round-trips empty, unicode, large and older-parameter payloads', async () => {
      const passphrase = 'vgb1-multi-pass'
      const salt = generateSalt()
      const payloads = [
          '',
          'line 1\nline 2\nUnicode: çãé 🚀',
          '0123456789abcdef'.repeat(20_000)
      ]
      for (const text of payloads) {
          const envelope = await encryptVGB1(text, passphrase, salt)
          assertEqual(await decryptVGB1(envelope, passphrase), text, `round-trip length ${text.length}`)
      }
      const legacy = await encryptVGB1('older parameters', passphrase, salt, 310000)
      assertEqual(new DataView(legacy.buffer, legacy.byteOffset, VGB1_HEADER_LEN).getUint32(8, false), 310000, 'records its iterations')
      assertEqual(await decryptVGB1(legacy, passphrase), 'older parameters', 'decrypts at recorded iterations')
  })

  it('uses a fresh IV for every envelope', async () => {
      const passphrase = 'same-vgb1-pass'
      const salt = generateSalt()
      const a = await encryptVGB1('same-message', passphrase, salt)
      const b = await encryptVGB1('same-message', passphrase, salt)
      assert(a.length === b.length, 'same plaintext length')
      assert(a.some((byte, index) => byte !== b[index]), 'ciphertexts differ')
      assertEqual(await decryptVGB1(a, passphrase), 'same-message')
      assertEqual(await decryptVGB1(b, passphrase), 'same-message')
  })

  it('classifies a wrong passphrase as an auth failure and a tampered salt/tag as wrong-key', async () => {
      const passphrase = 'vgb1-wrong-pass'
      const salt = generateSalt()
      const envelope = await encryptVGB1('secret', passphrase, salt)
      let wrongKey: unknown
      try { await decryptVGB1(envelope, 'not-the-pass') } catch (error) { wrongKey = error }
      assert(wrongKey instanceof WrongPassphraseError, 'wrong passphrase')

      const tampered = envelope.slice()
      tampered[tampered.length - 1] ^= 1
      let tagError: unknown
      try { await decryptVGB1(tampered, passphrase) } catch (error) { tagError = error }
      assert(tagError instanceof WrongPassphraseError, 'tampered tag is an auth failure')

      const saltTampered = envelope.slice()
      saltTampered[12] ^= 1
      let saltError: unknown
      try { await decryptVGB1(saltTampered, passphrase) } catch (error) { saltError = error }
      assert(saltError instanceof WrongPassphraseError, 'tampered salt derives a different key')
  })

  it('rejects malformed headers with typed corruption/version errors', async () => {
      const envelope = await encryptVGB1('header checks', 'header-pass-123', generateSalt())
      const cases: Array<[string, (bytes: Uint8Array) => void, new (...args: any[]) => Error]> = [
          ['too short', bytes => { void bytes }, CorruptEnvelopeError],
          ['bad magic', bytes => { bytes[0] = 0x58 }, CorruptEnvelopeError],
          ['future version', bytes => { bytes[4] = 2 }, UnsupportedVersionError],
          ['bad flags', bytes => { bytes[5] = 2 }, CorruptEnvelopeError],
          ['bad KDF', bytes => { bytes[6] = 2 }, CorruptEnvelopeError],
          ['reserved set', bytes => { bytes[7] = 1 }, CorruptEnvelopeError],
          ['iterations low', bytes => { new DataView(bytes.buffer).setUint32(8, MIN_ENVELOPE_ITERATIONS - 1, false) }, CorruptEnvelopeError],
          ['iterations high', bytes => { new DataView(bytes.buffer).setUint32(8, MAX_ENVELOPE_ITERATIONS + 1, false) }, CorruptEnvelopeError]
      ]
      for (const [label, mutate, expected] of cases) {
          const bytes = label === 'too short' ? envelope.slice(0, VGB1_MIN_ENVELOPE_BYTES - 1) : envelope.slice()
          mutate(bytes)
          let error: unknown
          try { await decryptVGB1(bytes, 'header-pass-123') } catch (caught) { error = caught }
          assert(error instanceof expected, `${label}: typed error`)
      }
  })

  it('rejects out-of-range envelope iterations before deriving a key', async () => {
      const envelope = await encryptVGB1('guard', 'guard-pass-123', generateSalt())
      new DataView(envelope.buffer).setUint32(8, MAX_ENVELOPE_ITERATIONS + 1, false)
      const subtle = (window.crypto as unknown as Crypto).subtle
      let derived = false
      const originalImportKey = subtle.importKey.bind(subtle) as (...args: unknown[]) => Promise<CryptoKey>
      Object.defineProperty(subtle, 'importKey', {
          configurable: true,
          value: (alg: unknown, key: unknown, out: unknown, ext: unknown, usages: unknown) => {
              derived = true
              return originalImportKey(alg, key, out, ext, usages)
          }
      })
      try {
          let error: unknown
          try { await decryptVGB1(envelope, 'guard-pass-123') } catch (caught) { error = caught }
          assert(error instanceof CorruptEnvelopeError, 'out-of-range header')
          assertEqual(derived, false, 'KDF must not run')
      } finally {
          delete (subtle as unknown as { importKey?: unknown }).importKey
      }
  })

  it('writer guards reject invalid salts and iterations', async () => {
      let saltError: unknown
      try { await encryptVGB1('x', 'pass-1234567', 'not-a-salt') } catch (caught) { saltError = caught }
      assert(saltError instanceof CorruptEnvelopeError, 'invalid salt')
      let iterationError: unknown
      try { await encryptVGB1('x', 'pass-1234567', generateSalt(), MAX_ENVELOPE_ITERATIONS + 1) } catch (caught) { iterationError = caught }
      assert(iterationError instanceof RangeError, 'out-of-range iterations')
  })

  it('missing decompression support fails with a typed browser error', async () => {
      const envelope = await encryptVGB1('decompress', 'decompress-pass', generateSalt())
      const original = globalThis.DecompressionStream
      Object.defineProperty(globalThis, 'DecompressionStream', { configurable: true, value: undefined })
      let error: unknown
      try { await decryptVGB1(envelope, 'decompress-pass') } catch (caught) { error = caught }
      finally { Object.defineProperty(globalThis, 'DecompressionStream', { configurable: true, value: original }) }
      assert(error instanceof UnsupportedBrowserError, 'missing DecompressionStream')
  })

  it('repackages a legacy v2 envelope into VGB1 without re-encrypting', async () => {
      const text = 'legacy v2 payload'
      const passphrase = 'legacy-pass-123'
      const salt = generateSalt()
      const v2 = await encrypt(text, passphrase, salt, 310000)
      const vgb1 = v2EnvelopeToVGB1(v2, salt)
      assertEqual(String.fromCharCode(vgb1[0], vgb1[1], vgb1[2], vgb1[3]), 'VGB1', 'magic')
      assertEqual(new DataView(vgb1.buffer, vgb1.byteOffset, VGB1_HEADER_LEN).getUint32(8, false), 310000, 'preserves iterations')
      assertEqual(getVGB1Salt(vgb1), salt, 'preserves salt')
      assertEqual(await decryptVGB1(vgb1, passphrase), text, 'same plaintext decrypts under VGB1')
      assertEqual(vgb1.length, 28 + atob(v2.split(':')[2]).length, 'same ciphertext bytes, no IV copied twice')
  })

  it('v2-to-VGB1 conversion rejects bad envelopes and salts', async () => {
      const salt = generateSalt()
      const v2 = await encrypt('x', 'pass-1234567', salt)
      let envelopeError: unknown
      try { v2EnvelopeToVGB1('not an envelope', salt) } catch (caught) { envelopeError = caught }
      assert(envelopeError instanceof CorruptEnvelopeError, 'bad envelope')
      let saltError: unknown
      try { v2EnvelopeToVGB1(v2, 'bad-salt') } catch (caught) { saltError = caught }
      assert(saltError instanceof CorruptEnvelopeError, 'bad salt')
  })
})