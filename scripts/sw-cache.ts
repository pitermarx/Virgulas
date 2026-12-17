// Build-time service worker cache hashing.
//
// `scripts/bump-sw-caches.mjs` hashes each cache group and bumps the version
// constant in `source/sw.js` when a group's content changed. The hash must
// describe the committed content, not how Git checked the tree out, so text
// files are normalised to LF before hashing: `core.autocrlf` and
// `.gitattributes` eol rules otherwise give the same commit different hashes on
// Windows and Linux, which bumps the cache on every CI run.

import { createHash } from 'node:crypto'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'

export interface CacheGroups {
    FONTS_CACHE: string[]
    APP_CACHE: string[]
}

/**
 * The files and directories hashed into each cache group under `root`.
 * Groups mirror the *_SHELL arrays in source/sw.js — update both together
 * when adding or removing files from a pre-cached shell.
 */
export function cacheGroups(root: string): CacheGroups {
    return {
        FONTS_CACHE: [
            join(root, 'source', 'fonts'),
            join(root, 'source', 'media'),
        ],
        APP_CACHE: [
            join(root, 'source', 'index.html'),
            // Not version.json: the release job rewrites it on every version bump,
            // and the worker serves it network-first, so a release would otherwise
            // force a cache bump on the next unrelated push.
            join(root, 'source', 'site.webmanifest'),
            join(root, 'source', 'css'),
            join(root, 'source', 'js'),
            join(root, 'source', 'components'),
            join(root, 'tsconfig.json'),
            // Dependencies change the built bundle, so the lockfile belongs to
            // the app shell. Not package.json: the release job rewrites its
            // version on every bump, like version.json.
            join(root, 'bun.lock'),
        ],
    }
}

async function exists(p: string): Promise<boolean> {
    try { await stat(p); return true } catch { return false }
}

/** Every file under `p`, in sorted directory order. */
export async function collectFiles(p: string): Promise<string[]> {
    const s = await stat(p)
    if (s.isFile()) return [p]
    const entries = (await readdir(p)).sort()
    const results: string[] = []
    for (const entry of entries) {
        results.push(...(await collectFiles(join(p, entry))))
    }
    return results
}

/**
 * Normalises line endings so a CRLF checkout hashes like an LF one. Binary
 * assets (fonts, icons) contain NUL bytes and are hashed byte for byte: Git
 * does not apply eol conversion to them, and rewriting their bytes would hide
 * real changes.
 */
function normalizeEol(bytes: Buffer): Buffer {
    if (bytes.includes(0)) return bytes
    return Buffer.from(bytes.toString('utf8').replace(/\r\n/g, '\n'), 'utf8')
}

/**
 * Hashes a group of files under `root`: the root-relative path (forward
 * slashes on every platform) followed by the file's normalised content.
 */
export async function hashGroup(root: string, paths: readonly string[]): Promise<string> {
    const hash = createHash('sha256')
    const files: string[] = []
    for (const p of paths) {
        if (await exists(p)) {
            files.push(...(await collectFiles(p)))
        }
    }
    for (const file of files.sort()) {
        hash.update(relative(root, file).replace(/\\/g, '/'))
        hash.update(normalizeEol(await readFile(file)))
    }
    return hash.digest('hex').slice(0, 16)
}
