# TrailBase WASM backend and compact wire format — proposal

Status: **proposal with the Phase 1 prototype wired into the branch's TrailBase Remote path and
the Phase 2 benchmark gates passed** (§11). `docs/SPEC.vmd` is unchanged and the Phase 3 cutover
has not happened; Supabase remains the static-hosting fallback.

Date: 2026-12-30

## 1. Question and success criteria

Could Virgulas replace its generic remote storage path with a custom TrailBase backend endpoint
(a WASM endpoint module), and would that make large documents:

- render faster,
- save faster,
- simplify the code,
- improve stability, safety and reliability,

while making TrailBase the only Remote backend? The specific idea to evaluate is a custom backend
with SSR.

## 2. Recommendation in one page

**Adopt the custom TrailBase document endpoint. Do not adopt SSR for the document.** TrailBase's
WASM modules are a good fit for a small, dedicated document protocol, but not for rendering
Virgulas.

1. **A custom WASM endpoint is a strong fit.** TrailBase exposes an HTTP handler backed by Rust,
   JavaScript or TypeScript, with the authenticated user available on the request and parameterised
   SQLite access (including BLOB values and transactions). A handler can implement a compact binary
   document API, server-owned revisions and compare-and-swap (CAS). That directly removes known
   costs and failure modes in the current generic record API:
   - TrailBase's records API has no column projection, so `head()` currently downloads the whole
     `outlines` row. That happens on the 60-second poll **and on every save's pull-before-push
     probe**. A tiny revision probe fixes both.
   - The current row is base64 text inside JSON. A binary envelope removes the 4/3 base64 expansion
     and the JSON/row wrapper from both transfer and storage.
   - `updated_at` is client-written, and upserts have no CAS. A server revision with `If-Match`
     removes the overwrite race and gives future envelope authentication a server-owned number.
2. **SSR does not help large documents.** Remote documents are encrypted in the browser; the server
   only ever holds ciphertext. TrailBase can SSR an app shell, but it cannot render nodes, tasks,
   markdown or descriptions without breaking end-to-end encryption. The shell is already a static
   file cached by the service worker, and it is not where large-document cost lives. SSR would add a
   second rendering path, an extra dependency on the module filesystem, and a runtime request for
   something already offline-capable. Reject SSR as part of this change; rendering performance is
   a client UI problem (virtualisation, memoisation, task indexing), not a server problem.
3. **Be exact about the speed claim.** The endpoint should make **load/unlock transfer and saves**
   materially cheaper: constant-size polls, roughly 25% fewer bytes per full payload, and no full
   remote download before a save. It does **not** by itself make an already-loaded outline render
   faster; that remains on the client. A compact plaintext document codec or moving
   encode/compress/encrypt to a Worker is separate work, as is the UI render cost.
4. **TrailBase-only is a product and deployment decision, not just a refactor.** Removing the
   Supabase fallback removes the hosted static-deployment path, requires a TrailBase host for
   Remote mode, and cannot migrate Supabase account passwords. It should happen only after a
   measured prototype passes the gates in §9, with a documented migration path.
5. **Use a Rust guest, built in the existing Docker build, for the production endpoint.** The
   TypeScript guest runtime is easy to start with, but the local spike found multi-megabyte binary
   limits in its convenience APIs and response path (§4.3). A Rust guest avoids the JS runtime and
   its per-request instantiation, and fits the existing single-image deployment. This needs an
   explicit exception to AGENTS Rule 6 (new toolchain/dependency) before implementation.

## 3. What TrailBase WASM endpoint modules actually are

This section records the parts that are hard to see from the TrailBase documentation.

### 3.1 Lifecycle and routing

- On startup TrailBase loads every `*.wasm` file under `<traildepot>/wasm/`, compiles it with
  Wasmtime, and calls the component's `init-endpoint` export with a JSON initialization argument.
  The component returns a manifest of HTTP routes, optional cron jobs and optional SQLite scalar
  functions.
- Manifest HTTP routes are installed into the main Axum router **before** the `--public-dir`
  static-file fallback. A component that declares `GET /` therefore takes precedence over
  `public-dist/index.html`; other paths fall through to the static files/SPA fallback. Adding routes
  needs a server restart; in development mode the component can be reloaded on SIGHUP, but route
  changes still require restart.
- Each request enters the component's `incomingHandler`; the handler returns a response body and
  headers. TrailBase's host adapter buffers the **entire request body** before invoking the guest
  (`body.collect()`), then gives the guest the request. Responses are streamed back.
- The hosted adapter has a hard 20-second call timeout per HTTP invocation. The global request-size
  limit defaults to 10 MiB and is configurable through `server.request_size_limit_bytes` in
  `config.textproto`. (Virgulas' absolute document backstop is 5 MiB, so the default leaves room
  for the envelope and headers.)
- The host Unix/Windows process can expose the filesystem to the guest read-only only when started
  with a runtime root-filesystem option (`--runtime-root-fs` in the pinned 0.36.x CLI). Otherwise
  there is no application filesystem preopen. A guest can also bake its template or assets into
  the component. Key-value storage and preferences are available separately.

### 3.2 What the guest can see and call

The guest imports the TrailBase database WIT interface (`trailbase:database/sqlite@0.1.1` on the
pinned 0.36.3 server):

- parameterised `query` / `execute` with typed values including text, integer, real, null and
  **blob** (`list<u8>`), plus a transaction resource with commit/rollback.
- The guest's SQL runs against the same main SQLite database as the rest of TrailBase, including
  the `_user` table. There is no automatic row ownership rule on raw SQL: **the endpoint handler
  owns the ownership checks**.
- For every authenticated request, TrailBase extracts the user from the validated JWT and passes
  it in the request context: user id, optional email/username, and CSRF token. An unauthenticated
  request receives `null` user. The id is the auth user id in URL-safe base64 form, backed by a
  16-byte UUID BLOB in `_user.id`.
- The handler can return arbitrary headers and binary bodies; `ETag`, `If-None-Match`, `If-Match`
  and status codes are therefore available to a custom protocol. In the 0.36.3 Rust guest the
  `routing` helper module omits a `put()` convenience function, although the host manifest supports
  `PUT`; construct the route with `HttpRoute::new(Method::PUT, ...)` directly.
- The guest can make outbound HTTP requests through WASI HTTP; that is not required for this
  design and should stay unused by the document endpoint.

### 3.3 TypeScript guest vs Rust guest

Both compile to a WASI Preview 2 component and are loaded the same way, but the host executes them
differently:

| | TypeScript / JavaScript guest | Rust guest |
| --- | --- | --- |
| Build | Vite/bundle + `jco componentize` (or equivalent) | `cargo build --target wasm32-wasip2` with `trailbase-wasm` crate |
| Runtime | StarlingMonkey (or QuickJS) through jco | native WASM compiled by Wasmtime |
| Store reuse | a fresh store per request; no shared pool | pooled stores shared across requests |
| Size / cold start | the spike's TypeScript component was ~14.4 MB and took ~6 s to compile on first boot | generally much smaller; still needs a build stage |
| Database API | convenience `query`/`execute` bridge to the host; `Transaction` calls the WIT resource directly | typed WIT bindings; `Value::Blob` and transactions directly |

A TypeScript guest also needs `trailbase-wasm` plus a componentization toolchain; a Rust guest
needs a Rust toolchain and the `wasm32-wasip2` target. Either one is a new build dependency under
AGENTS Rule 6, so it is a decision for the user, not something this proposal silently adds.

### 3.4 Spike findings (Temporary, outside this repository)

To check the assumptions rather than relying on the documentation, I built a throwaway TypeScript
guest against TrailBase 0.36.3 and ran it locally. It declared test routes for a text ping, the auth
context, SQLite BLOB storage and raw byte echo. Results:

- Routes, headers, SQLite access and the auth-context code path load and run. A 5,000,000-byte
  request body was echoed into the guest correctly, under the 10 MiB default limit.
- A 1,000,000-byte binary response round-tripped exactly. A 5,000,000-byte binary response failed
  with a component error in the TypeScript runtime.
- The TypeScript guest convenience `execute()` failed for a 1,000,000-byte BLOB parameter with
  `RangeError: too many function arguments`; its helper base64-encodes blobs with
  `String.fromCharCode(...bytes)`. The same value inserted through the direct WIT `Transaction`
  resource succeeded (5,000,000 bytes were present in SQLite). Retrieving that size through the
  TypeScript guest still failed.
- `req.body()` in that guest is not reliably the same-realm `Uint8Array` that the TypeScript
  convenience helpers expect; converting it naively can also hit argument limits. The direct WIT
  types are the reliable path.
- The pinned 0.36.3 JavaScript response builder also contains a chunked-write accounting bug
  (`remaining -= written` after incrementing the total `written`); it did not show on the 1 MB
  response, but it is a reason not to make a multi-megabyte TypeScript response path a dependency.

**Conclusion:** a TypeScript guest is useful for a quick prototype, but it is not the production
choice for 1-5 MiB binary documents without upstream fixes and regression tests. The production
proposal is a small Rust guest. No Rust guest was built in this spike; that is the first task of the
prototype phase.

## 4. What SSR can and cannot do here

TrailBase can technically run a server-side rendered Preact page:

1. a Vite SSR build produces a server renderer (e.g. `entry-server.js`);
2. a guest bundles that renderer, imports the client HTML template (or reads it from a runtime
   root-filesystem preopen), calls `render(url)` and returns the filled HTML;
3. the client bundle hydrates it.

TrailBase's own `collab-clicker-ssr` example does exactly this with a `GET /` WASM route.

That pattern does not transfer to Virgulas' document:

- **The server has no plaintext.** In Remote mode the payload is AES-GCM ciphertext. Rendering
  nodes, tasks, descriptions, collapsed state, search results or markdown on the server would
  require sending the passphrase or plaintext to the server, which contradicts the product's core
  promise and SPEC's encryption model. `docs/SPEC.vmd` says the server never sees plaintext.
- **The shell is already the cheap part.** `index.html` plus the bundled app/CSS is static and
  cached by the service worker after first load. The time that scales with document size is the
  browser's decrypt, parse, hydration/signal construction and outline render — none of which SSR
  can perform on ciphertext.
- **SSR would make the app less static.** A WASM `GET /` shadows the static `index.html`, adds a
  per-request WASM invocation and cold-start/runtime failure surface, and adds a second HTML
  rendering path that must match the client. It would also need a template source through a
  runtime filesystem preopen or an embedded copy. All of that buys, at most, a faster first paint of
  a shell that is already small and cacheable.
- **Offline-first would need extra care.** The service worker currently serves the static shell
  offline; an SSR-only root would need network-first caching and a fallback that cannot guarantee
  the server-rendered markup matches the installed client bundle.

**Recommendation:** keep the app shell static and served by TrailBase's `--public-dir`. If a shell
optimisation later proves worthwhile, it can be a static HTML change with no server renderer. Do
not put the outline, decryption, markdown, merge or session logic on the server.

What *would* make a large document feel faster is browser work already visible in the roadmap:
virtualising long open subtrees, keeping task/render indexes incremental, avoiding repeated
serialise/parse passes, and moving snapshot/codec/compress/encrypt work off the main thread
(`docs/review/perf-02-*.md`, `perf-08-*.md`). A compact binary model codec is a possible follow-up
to the wire format, but it should be measured separately.

## 5. Proposed backend design (if adopted)

### 5.1 Shape

Remote mode becomes TrailBase-only:

- **Auth** stays on TrailBase's existing auth API (`/api/auth/v1/...`): register, verify email,
  login, refresh, logout, change password/email, forgot password, delete account. Rebuilding auth
  in the WASM endpoint would add risk without helping the document path. TrailBase's
  self-service account deletion remains a genuine capability, so the Supabase-specific "account
  record is kept" wording can go when Supabase is removed.
- **Documents** move to one custom WASM endpoint under `/api/virgulas/v1/...`.
- **The generic `outlines` record API** is removed from the TrailBase configuration (or at least
  not used for new writes). The endpoint owns the document table and its ownership rules.
- **Local, Memory and File** modes and the storage seam stay as they are for this phase. The
  browser still encrypts before the store; the endpoint never sees a passphrase, key or plaintext.
- The client keeps its encrypted offline cache in `vmd_data_enc` for now, so a lost connection or
  a reload still behaves as it does today. The wire format is independent of that slot in phase 1.

```mermaid
sequenceDiagram
  participant B as Browser (outline + crypto2)
  participant W as TrailBase WASM endpoint
  participant D as SQLite main.db
  B->>W: GET /api/virgulas/v1/document/meta (Bearer token)
  W->>D: SELECT revision FROM vg_documents WHERE owner = user
  W-->>B: 200 ETag "r7" / 404 (tiny, no document)
  B->>W: PUT /api/virgulas/v1/document (If-Match "r7", VGB1 bytes)
  W->>D: INSERT ... ON CONFLICT ... WHERE revision = 7 RETURNING revision
  alt current revision is 7
    D-->>W: 8
    W-->>B: 200 ETag "r8"
  else another device wrote first
    D-->>W: no row
    W-->>B: 412 ETag current
    B->>W: GET document, decrypt, merge, retry
  end
```

### 5.2 Storage schema

A single table, one row per signed-in user (matching the one-document product):

```sql
CREATE TABLE IF NOT EXISTS vg_documents (
  owner BLOB PRIMARY KEY NOT NULL REFERENCES _user(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision > 0),
  payload BLOB NOT NULL CHECK (length(payload) >= 56),
  updated_at INTEGER NOT NULL
) STRICT;
```

- `owner` is the 16-byte UUID decoded from the verified request user, not a client-supplied field.
  The `_user` foreign key gives account deletion a cascade backstop. The endpoint still clears the
  row explicitly in the existing deletion sequence before deleting the account.
- `payload` is the opaque VGB1 envelope (§5.3). The server stores it as a BLOB and never parses or
  decrypts it beyond checking the magic/version and size cap at the request boundary.
- `revision` is server-owned, starts at 1, and increments only on a successful conditional write.
  `updated_at` is server time (`unixepoch()`/milliseconds) for diagnostics, never used as a change
  token. The revision is the change token.
- Per-account document caps currently live in Supabase's `outline_plans` table. If paid/raised caps
  are still a product requirement, add a TrailBase-side plan table (or a fixed server default plus
  an admin override) and enforce it in the handler. The absolute backstop stays enforced on
  `length(payload)`. Because the binary wire has no base64 expansion, decide explicitly whether the
  published cap is measured on binary payload bytes or on the old base64-string length (see open
  decision 3 in §10).
- Migrations belong in the TrailBase depot migrations (`scripts/trailbase/traildepot/migrations/`).
  `supabase/schemas/outlines.sql` and its Supabase migration disappear only at cutover, not in the
  prototype phase.

### 5.3 Binary wire envelope (`VGB1`)

Phase 1 keeps the current plaintext codec and cryptographic primitives: the plaintext is still
`jsonCodec` output, gzip-compressed, encrypted with AES-GCM-256 using a PBKDF2-HMAC-SHA256 key.
Only the representation between the browser and the server changes from ASCII/base64 to bytes.
That keeps decryption compatible and makes the change reviewable.

Proposed layout (all integers big-endian):

| Offset | Size | Field |
| --- | --- | --- |
| 0 | 4 | magic `VGB1` |
| 4 | 1 | envelope version (`1`) |
| 5 | 1 | flags: bit 0 = plaintext gzip-compressed; other bits must be zero |
| 6 | 1 | KDF id (`1` = PBKDF2-HMAC-SHA256) |
| 7 | 1 | reserved (`0`) |
| 8 | 4 | PBKDF2 iteration count (current default 600000) |
| 12 | 16 | salt |
| 28 | 12 | AES-GCM IV |
| 40 | N | AES-GCM ciphertext followed by the 16-byte tag (Web Crypto output) |

The header is 40 bytes; the minimum payload is therefore 56 bytes. The bytes `40..` are exactly
what Web Crypto produces, so encryption/decryption stays in `crypto2.ts` and the binary converter
does no cryptography.

- `crypto2.ts` gains byte-oriented encrypt/decrypt entry points that return/consume this envelope.
  The existing `v2:<iterations>:<base64(iv||ct)>` text functions remain for Local mode, File
  import/export, existing `vmd_data_enc` slots, and legacy remote rows. Round-trip compatibility is
  a unit test requirement.
- The server validates magic, version, reserved/flags, minimum length and the size cap; unknown
  versions are rejected as `invalid-input` (or `unsupported` when a future client understands a new
  version). It never reads the plaintext.
- A future envelope `v3` can extend this header (e.g. bind owner, revision and header fields as
  AES-GCM additional authenticated data, as `docs/SECURITY.md` and `sec-06`/`sec-12` discuss).
  Because the revision is the precondition the client writes against, the client can predict the
  next revision (`expected + 1`) before encrypting. That is the right hook for anti-rollback, but
  it is a separate SPEC/crypto decision and is **not** part of the first endpoint cutover.

### 5.4 HTTP contract

Base path: `/api/virgulas/v1`. All routes require a valid TrailBase Bearer token and return
`401` with a small JSON error for an unauthenticated request. A non-owner/nonexistent document
returns `404` without revealing another user's data. Successful document responses set
`Cache-Control: no-store`; the opaque revision is exposed as `ETag: "r<revision>"` and
`X-VG-Revision: <revision>`.

| Method and path | Request | Success | Errors / notes |
| --- | --- | --- | --- |
| `GET /document/meta` | — | `200`, empty body, `ETag`, `X-VG-Revision`, `X-VG-Bytes` (payload length) | `404` when no document. Used by `exists()` and polling; independent of document size. |
| `GET /document` | optional `If-None-Match` | `200`, `Content-Type: application/vnd.virgulas.document`, body = VGB1; or `304` when ETag matches | `404` no document; `401`; read never mutates. |
| `PUT /document` | `If-None-Match: *` for first write, otherwise `If-Match: "r<expected>"`; body = VGB1 | `200`, empty body, new `ETag`/`X-VG-Revision` | `412` precondition failed with current `ETag` (client pulls, merges, retries); `413` size cap; `400`/`415` malformed or wrong magic/version; `401`. Never decrypts or merges. |
| `DELETE /document` | — | `204` (idempotent; `204` if already absent) | `401`. Used by purge/reset; account deletion also cascades. |

The CAS write is one atomic SQLite statement (or a short transaction if the exact UPSERT variant
needs it):

```sql
INSERT INTO vg_documents (owner, revision, payload, updated_at)
VALUES (?, 1, ?, ?)
ON CONFLICT(owner) DO UPDATE SET
  revision = vg_documents.revision + 1,
  payload = excluded.payload,
  updated_at = excluded.updated_at
WHERE vg_documents.revision = ?
RETURNING revision;
```

With an expected revision of `0` for a first create, no row returned means the precondition failed
(the row already exists); for an existing row, no row means another device wrote first. The
handler returns `412` with the current revision, and the existing sync engine's pull-before-push
step supplies the merge/retry; a same-field conflict still goes to the existing blocking conflict
dialog. No server-side merge is introduced, so the server still never sees a document.

The existing `RawStore`/`DocStore` seam needs one small contract extension for this to be honest:

- a write accepts the expected head token (or a typed precondition) and a stale write throws a
  new typed `StoreError` code (e.g. `stale-write`/`conflict`);
- `syncEngine` catches that code, pulls and merges, and retries once within its existing retry
  policy; it must never blindly repeat the same PUT;
- `head()` returns the server revision token; `read()` caches nothing across an `If-None-Match`
  check that returned `304` unless the client already has the matching cached document;
- `exists()` uses `/meta`, not a full GET;
- `write()` resolves with the new revision, matching the existing "the token a subsequent head()
  reports" invariant.

### 5.5 What gets simpler on the client

When the prototype is adopted and Supabase is removed:

- delete `source/js/supabaseBackend.ts`, the `@supabase/supabase-js` dependency, the dynamic
  Supabase chunk (and its special handling in the service-worker/build docs), the `window.supabase`
  test seam, `HOSTED_BACKEND`, Supabase schema/migrations, and backend-kind branches in
  `sync.ts`, `lockScreen.ts`, `options.ts` and tests;
- replace the TrailBase raw adapter's row-id cache, list-before-write, full-row `exists()` cache
  and client timestamp with one small binary endpoint adapter plus the auth API adapter;
- keep `syncEngine.ts`'s merge, clocks and conflict modal; delete the record-API migration
  knowledge from orchestration as it moves into the adapter;
- the storage seam still hides ciphertext and model serialization from UI. The adapter speaks
  opaque bytes; `crypto2.ts` is still the only crypto module (Rule 7);
- Remote-only modes become same-origin TrailBase (plus the dev/test override if retained);
  Memory/Local/File remain serverless static-app modes.

This is a real simplification, but the first implementation phase should keep both adapters until
the new one passes the gates, so the change is reversible.

## 6. Migration and compatibility

1. **New table, old table untouched.** The prototype adds `vg_documents` and the endpoint while
   leaving the existing `outlines` row alone.
2. **Read-through compatibility.** If a user has an old `outlines` row and no `vg_documents` row,
   the endpoint (or adapter) can serve the legacy v2 text once. The client decrypts it as today;
   the next successful save writes VGB1 to `vg_documents`. After that write is confirmed and
   verified, the old row can be deleted in a follow-up cleanup. This gives a one-release rollback
   path to the old build without losing data.
3. **No server-side re-encryption.** The server cannot convert a v2 row to VGB1 because it has no
   key. The conversion is always client-side on an unlocked save.
4. **Supabase account migration.** Password hashes cannot be exported from Supabase auth. Existing
   Supabase Remote users need a documented path: export/backup, sign up on TrailBase, import the
   document, and set a passphrase (or reuse the same passphrase via the normal import flow). A
   temporary migration page/build or a grace period is a product decision; silent removal of the
   fallback without one would strand users.
5. **Hosted deployment.** `virgulas.com` currently relies on the static GitHub Pages/Supabase
   shape for Remote mode. TrailBase-only Remote requires serving the site from a TrailBase
   instance (the existing Docker image or hosted deployment) or accepting that the static build
   only offers Memory/Local/File. Decide this before cutover.

## 7. Safety, stability and reliability effects

**Safety**

- Server never sees plaintext, passphrases or keys; no change to the crypto boundary.
- Ownership comes from the verified auth context, never from a client field. Raw SQL in the WASM
  handler means the handler must be reviewed and tested like an auth boundary; it is a small,
  auditable surface compared with exposing the generic record API.
- Server-owned revision + CAS removes the lost-update race on concurrent writes. It is also the
  substrate for anti-rollback (reject a remote revision lower than the last accepted one) and for
  v3 AAD. Those protections are not complete until the envelope binds the revision; the endpoint
  makes them practical without a second protocol rewrite.
- Size validation is server-side and maps to the existing `too-large` UI state; malformed/future
  envelope versions are distinguishable from wrong keys because the server never mistakes opaque
  ciphertext for an auth failure.

**Stability and reliability**

- Constant-size polls remove a large-document transfer on every open tab's 60-second timer.
- Saves do not download the remote document just to compare a timestamp, and CAS makes a race a
  retryable `412` rather than a silent overwrite.
- The document endpoint is isolated from TrailBase auth and from static serving; a guest trap
  returns `5xx` and leaves the local encrypted cache intact, so the client reports a sync error and
  retries/survives. It must not be allowed to take down auth or the static shell.
- Risks to verify: WASM component loading failure on boot, TrailBase upgrades changing WIT/ABI
  (pin the server and guest crate together; rebuild the guest in the image), SQLite write
  contention (single-writer, keep the transaction to one statement; the host has a 2 s lock wait
  and 60 s stuck-transaction watchdog), and the 20-second guest call timeout for slow 5 MiB
  uploads (the host buffers the request before the guest timer, but response streaming still
  counts).
- TrailBase 0.36.3 is the current pinned image; 0.37.0 has a known boot regression in this repo.
  Pin the endpoint's build toolchain and rerun the real-backend smoke suite on every TrailBase
  upgrade.

## 8. Cost and impact on tests/CI

Because this is a protocol change, the test work is larger than the endpoint itself:

- **Unit:** binary envelope layout/round-trip/corruption/unknown-version tests; crypto2 v2/v3
  compatibility; endpoint client mapping of 200/304/404/412/413/401; CAS retry path in
  `syncEngine`; real SQLite tests for the single-statement CAS, ownership and cascade; property
  tests that two concurrent writers never overwrite without a conflict.
- **Integration:** replace the Supabase `window.supabase` mock seam with one gated factory/test
  seam for the new backend (keep failure injection: offline, 500, 412, session refresh, quota);
  add real-TrailBase tests for register/verify/login/upload/poll/pull/merge/delete.
- **E2E:** existing browser journeys stay as they are; add a large-document journey (5 MiB pass,
  413 above cap, reload, two-context concurrent save), a poll-byte budget check (unchanged poll
  response is tiny and document-independent), and a legacy `outlines` row upgrade journey.
- **CI:** after cutover, remove the Supabase local stack, `supabase` CLI/config/migrations and
  `publish-db`; add a mandatory real-TrailBase job (or phase `tests/e2e/trailbase-live.spec.ts`
  into CI) so the actual WASM endpoint is never mock-only. The production-bundle job and daily
  production run still apply. The all-in-one image smoke test covers the guest/boot path.

## 9. Prototype phases and decision gates

Do not start by deleting Supabase. Build and measure the endpoint first.

| Phase | Scope | Exit criterion |
| --- | --- | --- |
| 0. Decide and baseline | Approve toolchain (Rust guest in Docker) and hosting/migration direction. Record current TrailBase timings/bytes for 1k/5k/20k nodes: poll response bytes, save bytes and p50/p95 latency, unlock/load time, render/keystroke, memory. | Baseline committed; design/Spec impact reviewed. |
| 1. Web-endpoint prototype (feature isolated) | Add Rust guest under `scripts/trailbase/guest/`, `vg_documents` migration, endpoint routes, binary VGB1 codec in `crypto2`, adapter with CAS, legacy fallback. Keep Supabase path and existing tests green. | Real TrailBase stack passes endpoint contract tests; 5 MiB upload/download and 1-5 MiB envelope round-trip; CAS concurrent-writer test produces zero lost updates; legacy v2 row upgrades. |
| 2. Measure and gate | Run the same benchmark fixtures against old TrailBase row API and new endpoint on the test build. Compare bytes and latency; confirm render/keystroke is unchanged by the backend. | Proposed gates: unchanged poll response independent of document size and ≤ ~512 bytes; wire transfer ≥ 20% smaller for the same document (base64 removal); save path removes the pre-save full download; no regression in render/keystroke; all unit/e2e green. If transfer/latency gates fail, stop and keep the old adapter. |
| 3. TrailBase-only cutover | Remove Supabase adapter/dependency/schema/migrations/fallback, update `docs/SPEC.vmd`, `README.md`, AGENTS module map, `storage-interface.md`, CI and docs; add hosted/self-host migration guide and legacy cleanup. | Remote-only journeys, image smoke, production-bundle specs and daily run pass with TrailBase only; no Supabase references in runtime/build. |
| 4. Optional client speed-up | Separate work: worker offload for snapshot/compress/encrypt, virtualized outline/markdown, compact binary model codec; optionally envelope v3 with AAD/revision and anti-rollback after SPEC approval. | Measured improvement on the baseline, not assumed. |

### SPEC and documentation changes required if adopted (not made here)

At minimum: Remote backend resolution/fallback wording and account-deletion wording
(`docs/SPEC.vmd` lines ~131-133, 161-164, 310-313, 390-393), sync change-detection/CAS and error
behaviour (~334-376), the database schema section (~377-386), technical considerations (~612-625)
and CI/CD (~626-637), plus `README.md` Remote/self-host/static ZIP sections and the AGENTS module
map/storage-interface test-seam descriptions. The exact binary envelope and cap semantics need a
SPEC decision before implementation; this document does not change `SPEC.vmd`.

## 10. Open decisions for the user

1. **Approve the direction?** Custom TrailBase WASM document endpoint as the only Remote backend,
   with SSR rejected for document rendering.
2. **Toolchain.** Rust guest built in a multi-stage Docker image (recommended for production,
   avoids the TypeScript runtime limits); TypeScript guest only for a throwaway prototype; or
   defer until Rule 6 approval. This adds a Rust/WASM build dependency (or `trailbase-wasm` + jco
   for TS), which the proposal cannot add on its own.
3. **Cap semantics.** Keep the current 1 MiB default / 5 MiB absolute numbers as binary payload
   bytes, or preserve the old effective capacity by raising the numeric check to account for the
   removed base64 overhead; and how to carry `outline_plans`-style per-account caps to TrailBase.
4. **Hosting and Supabase migration.** Where hosted Remote users go (TrailBase serving
   `virgulas.com`), what migration window/build they get, and whether the static ZIP stays as a
   Memory/Local/File-only distribution.
5. **Scope of the first endpoint.** Wire-only VGB1 + CAS first, with v3 AAD/anti-rollback and
   binary model codec in separate sessions (recommended), or bundle envelope v3 with the cutover.

With the direction approved and the Rust-guest backend slice started, the next step is to finish
Phase 1 (client codec/adapter, legacy upgrade, benchmark baseline) with the current Supabase
fallback untouched and every test green.

## 11. Prototype status (2026-12-31)

Phase 1 has started with the Rust guest isolated from the app's shipped Remote path:

- `scripts/trailbase/guest/` is a standalone Rust `cdylib` built for `wasm32-wasip2` against
  `trailbase-wasm 0.6.1` (the crates.io release matching the pinned 0.36.3 server WIT). Its pure
  protocol module has 6 host tests; the WASM-only endpoint module owns the HTTP routes, auth-user
  binding, SQLite statements and headers.
- `scripts/trailbase/traildepot/migrations/V110__vg_documents.sql` creates `vg_documents`.
- `scripts/trailbase/Dockerfile` has a pinned `rust:1.101-slim-bookworm` builder stage and copies
  `virgulas_document.wasm` into the image's `/app/traildepot/wasm/`. The image is not built by the
  local test environment (no Docker daemon); the existing `validate-image` CI job exercises it.
- `scripts/trailbase/smoke-endpoint.ts` is the real-HTTP smoke test for a test depot with
  anonymous sign-in enabled. Against a downloaded TrailBase 0.36.3 binary on Windows ARM64 it
  passed 21 checks: 401/404/400/415/413/304/412/204 status mapping, exact 1 KB and 5,000,000-byte
  PUT/GET round trips, server revision/ETag transitions, stale `If-Match` and duplicate create
  returning 412 with the current ETag, two-user isolation, exact byte caps and idempotent DELETE.
  The release guest is about 570 KB and loaded in tens of milliseconds after its first compile
  on that machine (indicative only, not a production benchmark).
- The client half is started too: `crypto2.ts` has byte-oriented `encryptVGB1` / `decryptVGB1` /
  `getVGB1Salt` (same gzip + AES-GCM-256 + PBKDF2 parameters as v2, 40-byte VGB1 header, salt
  embedded); `encryptedStore.ts` has the matching `encryptedVGB1(raw, session)` decorator;
  `trailbaseDocument.ts` is the `BinaryRawStore` adapter for the endpoint with conditional
  create/update (`If-None-Match: *` / `If-Match`) and a typed `StoreError('stale-write')` on 412
  that deliberately leaves the observed head unchanged; `trailbaseSession.ts` holds the shared
  TrailBase session/refresh plumbing. Unit coverage: VGB1 codec cases in `crypto2.test.ts`, the
  decorator against the contract suite, and `trailbaseDocument.test.ts` (binary transport, CAS,
  412 recovery, refresh/retry, error mapping, encrypted document round-trip, remote-rekey
  detection). The app still uses the existing `outlines` adapter; no cutover has happened.
- The endpoint is wired into the TrailBase Remote path: `sync.ts` resolves the endpoint adapter
  (with the legacy `trailbaseRaw` as read fallback) and `persistence.ts` composes
  `encryptedVGB1(...)` as the Remote primary while the offline cache stays v2 text; Supabase keeps
  its existing path. `trailbaseDocument.ts` reads and repackages a legacy `outlines` v2 row when
  the endpoint has no document and clears that row after the first successful endpoint write
  (best-effort). `syncEngine.ts` treats `StoreError('stale-write')` as a lost revision race: it
  re-enters the pull-before-push step (bounded to two retries), so the next head probe observes
  the winning revision and the standard merge/conflict path runs before another upload. The
  integration TrailBase mock and browser journeys now drive the binary endpoint, including a
  simulated stale-write race; unit suites cover the codec, fallback and retry paths.
- Still to do before this is a candidate for complete cutover: production Cargo/Docker CI
  validation, SPEC/README/CI changes, the Supabase-removal/migration phase, and cleanup of stale
  legacy rows beyond the best-effort post-save clear. The protocol cap in this prototype uses the
  existing strict `< 5 MiB` payload limit pending open decision 3.

### Phase 2 benchmark gate (measured 2026-12-31)

`scripts/trailbase/benchmark-endpoint.ts` runs the same generated 1k/5k/20k-node fixtures through
the app's real adapters (`trailbaseRaw` + `encrypted` v2 vs `trailbaseDocumentRaw` +
`encryptedVGB1`) against a real TrailBase **0.36.3** server with both the legacy `outlines`
record API and the VGB1 document endpoint enabled (test depot, anonymous sign-in, loopback HTTP).
Byte counts cover HTTP request/response lines, headers and bodies at the fetch boundary; latency
is measured in a separate pass without byte-reading instrumentation. The fixture is a
deterministic outline with sections, tasks, descriptions and timestamps; gzip keeps the stored
VGB1 payloads at ~45 KiB / ~219 KiB / ~876 KiB for the 1k / 5k / 20k nodes (JSON 207 KiB /
1.03 MiB / 4.14 MiB).

| Nodes | Poll response bytes (legacy → endpoint) | Full load response body (legacy → endpoint) | Save transfer total (legacy → endpoint) | Save p50/p95 ms (legacy → endpoint) | Warm load p50/p95 ms (legacy → endpoint) | Cold unlock p50/p95 ms (legacy → endpoint) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 59,731 → 163 B (0 B body) | 59,638 → 44,596 B (-25.2%) | 120,254 → 45,804 B (-61.9%) | 16.71/28.22 → 12.84/20.61 | 9.08/16.46 → 4.89/15.13 | 178.33/221.25 → 170.59/178.86 |
| 5,000 | 292,628 → 164 B (0 B body) | 292,526 → 219,262 B (-25.0%) | 586,023 → 220,471 B (-62.4%) | 64.80/97.47 → 39.86/48.17 | 33.62/50.67 → 15.85/26.95 | 204.36/207.00 → 190.42/197.43 |
| 20,000 | 1,168,985 → 164 B (0 B body) | 1,168,878 → 876,524 B (-25.0%) | 2,338,732 → 877,733 B (-62.5%) | 244.01/362.78 → 168.70/204.40 | 132.98/170.47 → 52.89/62.51 | 292.57/315.09 → 230.88/241.28 |

The save path breakdown confirms the mechanism: legacy performs `GET
/api/records/v1/outlines?_limit=1` (full row) before `PATCH /outlines/:id` (JSON/base64 body),
while the endpoint performs `GET /api/virgulas/v1/document/meta` (empty body, 164 B response
including headers) before a conditional binary `PUT /api/virgulas/v1/document`. Client baseline
on the 20k fixture: outline model load 204 ms, snapshot+serialize 10.9 ms, edit 0.013 ms per
keystroke, retained heap delta ~65.6 MiB (backend-independent; DOM render and keyboard journeys
remain covered by the Playwright e2e suite). Samples: 20 saves, 25 polls, 15 warm loads, 5 cold
unlocks (600k PBKDF2); single Windows ARM64 host on loopback, so absolute timings are indicative
while byte counts and size independence are exact.

All five Phase 2 gates pass: the unchanged poll response is document-independent and ≤ 512 bytes
(164 B incl. headers, 0 B body); full-document wire payload is ≥ 20% smaller (25.0–25.2%);
save transfer is 61.9–62.5% smaller; the save path removes the pre-save full download; and the
render/keystroke client path is unchanged with no regression. The unit and e2e suites remain
green.
