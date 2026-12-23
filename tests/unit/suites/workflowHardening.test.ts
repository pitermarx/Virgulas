import { describe, it } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, assertEqual } from '../testing.js'

// Guards the supply-chain and schema hardening tracked in docs/SECURITY.md:
// every workflow action pinned to a commit SHA, and the outlines table bounded.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const read = (p: string) => readFileSync(path.join(ROOT, p), 'utf8')

const workflowDir = path.join(ROOT, '.github/workflows')
const workflowFiles = readdirSync(workflowDir).filter((f) => f.endsWith('.yml'))
const outlinesSchema = read('supabase/schemas/outlines.sql')

describe('Workflow action pinning', () => {


  it('every workflow action is pinned to a commit SHA with a version comment', () => {
      for (const file of workflowFiles) {
          const lines = read(path.join('.github/workflows', file)).split('\n')
          for (const line of lines) {
              const match = line.match(/uses:\s*(\S+)/)
              if (!match) continue
              const ref = match[1]
              // Local composite actions (`./...`) and docker refs are out of scope.
              if (ref.startsWith('./') || ref.startsWith('docker://')) continue
              assert(
                  /@[0-9a-f]{40}$/.test(ref),
                  `${file}: "${ref}" must be pinned to a 40-character commit SHA`
              )
              assert(
                  /#\s*v\d/.test(line),
                  `${file}: "${ref}" must keep a "# vN" comment so Dependabot can bump it`
              )
          }
      }
  })

  it('every workflow pins an exact Bun version, and they agree (ci-02)', () => {
      const versions = new Set<string>()
      for (const file of workflowFiles) {
          const text = read(path.join('.github/workflows', file))
          assert(!/bun-version:\s*latest/.test(text), `${file} must not use bun-version: latest`)
          for (const match of text.matchAll(/bun-version:\s*(\S+)/g)) {
              assert(/^\d+\.\d+\.\d+$/.test(match[1]), `${file}: bun-version "${match[1]}" must be an exact x.y.z`)
              versions.add(match[1])
          }
      }
      assertEqual(versions.size, 1, `all workflows must pin the same Bun version (found ${[...versions].join(', ')})`)
  })

  it('CI audits dependencies and scans the code (dep-01)', () => {
      const ci = read('.github/workflows/ci.yml')
      assert(/run: bun audit/.test(ci), 'ci.yml must run bun audit')
      const codeql = read('.github/workflows/codeql.yml')
      assert(codeql.includes('github/codeql-action/analyze@'), 'CodeQL must analyze the code')
  })

  it('the workflows are discovered (the guard is not vacuous)', () => {
      assert(workflowFiles.length >= 2, `expected ci.yml and daily.yml, found ${workflowFiles.join(', ')}`)
  })
})

describe('Outlines table hardening', () => {


  it('client roles cannot truncate, alter triggers, or add references', () => {
      assert(
          /revoke\s+truncate\s*,\s*trigger\s*,\s*references\s+on\s+public\.outlines\s+from\s+anon\s*,\s*authenticated;/i.test(
              outlinesSchema
          ),
          'anon/authenticated must not hold TRUNCATE, TRIGGER, or REFERENCES'
      )
  })

  it('the row size is bounded', () => {
      assert(/outlines_data_size_check\s+check\s*\(\s*octet_length\(data\)\s*</i.test(outlinesSchema), 'data needs a size cap')
      assert(/outlines_salt_size_check\s+check\s*\(\s*octet_length\(salt\)\s*</i.test(outlinesSchema), 'salt needs a size cap')
  })

  it('the generated migration exists for the schema change', () => {
      const migrations = readdirSync(path.join(ROOT, 'supabase/migrations'))
      assertEqual(
          migrations.filter((f) => f.includes('harden-outlines-grants-and-size')).length,
          1,
          'exactly one generated migration should carry the hardening'
      )
  })

  it('ciphertext data skips TOAST compression and has a migration', () => {
      assert(
          /alter\s+table\s+public\.outlines\s+alter\s+column\s+data\s+set\s+storage\s+external\s*;/i.test(outlinesSchema),
          'outlines.data must use STORAGE EXTERNAL so Postgres skips futile compression'
      )
      const migrationName = '20261223100921_outlines-data-storage-external.sql'
      const migration = read(`supabase/migrations/${migrationName}`)
      assert(
          /alter\s+table\s+"public"\."outlines"\s+alter\s+column\s+"data"\s+set\s+storage\s+external\s*;/i.test(migration),
          'the generated migration must carry the storage-mode change'
      )
  })
})