# KeeCo Trusted Engine ABI 1.0 (candidate)

Phase 3, 2026-10-22. **Status: CANDIDATE** — this document and its
implementation are frozen on the Android side of the seam only after the
supervisor's unified verification passes; until then treat every name here as
a proposal under review. Normative single definition site of the vocabulary:
`apps/mobile/src/trusted-abi.ts`. Artifact:
`apps/mobile/dist-trusted/trusted-identity.js`, produced by
`npm run build:trusted -w @keeco/mobile` (graph-verified in the same step: no
Node builtins, no `pg`, no dynamic module loader; shared portable Cordis/Loader and pinned `uuid` with its browser-condition
secure-random path). The global's shape is proven at RUNTIME by the bare-VM
test evaluating this exact artifact — the build itself makes no source-shape
claims.

The initial phase status above is historical. The 2026-10-25 native adapters
and their tested boundaries are recorded in section 6; native adapters consume
this ABI and do not define another identity or session protocol.

## 1. Evaluation and the single global

The native shell evaluates ONLY the closed bundle file — never UI code, never
dev-server URLs, never strings from UI inputs. The bundle is an IIFE with NO
module exports: its single top-level side effect assigns
`globalThis.keecoTrusted` to the bundle object itself. The build sets no
`globalName` wrapper (esbuild's default-export wrapper would publish a
namespace `{ default: … }`, not the bundle), and the host does NO unwrapping —
the evaluated global IS this object:

```js
keecoTrusted = {
  abiVersion: '1.0',          // STRICTLY '<uint>.<uint>', safe-integer components
  install(host): Engine,      // host = { settle(callId, envelope) } — the ONLY member
  utf8: { encode(text): number[] }  // facility-free WHATWG UTF-8 probe (byte values)
}
```

Adoption order: parse `abiVersion` strictly; a major mismatch (either
direction) or any non-conforming string refuses with
`trusted_abi_incompatible` BEFORE `install` runs. After install the host
checks the WHOLE engine surface (abi/state/initialize/invoke/cancel/drain/
suspend/resume/close) — a half-conforming engine is refused outright. Only
then does native drive the engine.

`utf8.encode` exists so any host (even one without typed-array bridging) can
verify the encoding boundary: it must equal WHATWG UTF-8, including lone
surrogates → `EF BF BD` (U+FFFD). The bundle's internal `TextEncoder`
(the shared implementation) also converts non-string inputs exactly like the
WHATWG encoder (`null` → `"null"`, numbers → string form); `encodeInto` is
not claimed.

## 2. Facilities (initialize payload)

`engine.initialize(payload)` is **once-only** — including after a REFUSED
initialize, so a facilities-rejected engine can never be half-initialized by
retry. Payload:

```ts
{
  facilities: {
    crypto: {
      getRandomValues(bytes: Uint8Array): Uint8Array  // WebCrypto-shaped CSPRNG
      sha256Hex(text: string): string                 // lowercase hex
      randomUrlSafeToken(): string                    // 32 bytes, unpadded base64url (43 chars)
    },
    sqlite: {                                          // EXACTLY MobileSqliteBinding
      path: string                                     // read-only, informational
      exclusive: true                                  // must be true or initialize refuses
      execute(sql, params): { read, rows, changes }    // synchronous, single statement
      executeScript(sql): void                         // synchronous, multi-statement
      close(): void
    },
    clock: { now(): number },                          // epoch ms — DRIVES identity expiry
    secrets?: {                                        // phase 5b, optional: provider-key sealing
      seal(plaintext: string): string                  // opaque OS-keystore ref
      open(ref: string): string | null                 // null ONLY for a ref that names nothing
      // phase 5d enterprise, optional: AAD-authenticated face (identity's
      // OutboundCredentialSealer). aad is a UTF-8 string whose BYTES are
      // GCM-authenticated — the ciphertext is bound to its row and cannot be
      // copied between rows. Envelopes are versioned keyring slots (v2,
      // alias-routed: rotation keeps old ciphertexts readable); activeKeyId
      // is a stable slot identifier (sha256 prefix), never key material.
      // Absent face ⇒ enterprise credential storage honestly unavailable.
      sealAad?(plaintext: string, aad: string): string
      openAad?(ref: string, aad: string): string
      activeKeyId?(): string
      sealedByActiveKey?(ref: string, aad: string): boolean
    },
    http?: {                                           // phase 5d, optional: bounded HTTPS transport
      open(request: { url, method, headers, body, timeoutMs }): { jobId }
      read(jobId): void                                // ask for the NEXT chunk (answered by event)
      cancel(jobId): void                              // abort (disconnect) — also the Run-stop path
    },
    timers?: {                                         // phase 5d, optional: native-scheduled timers
      start(kind: 'timeout' | 'interval', delayMs): number
      clear(id): void
    },
    async?: {                                          // REQUIRED with http/timers: the event pump
      setSink(sink: (events: TrustedAsyncEvent[]) => void): void
    }
  },
  settings: {
    sessionTtlMs: number      // positive safe integer
    rememberMeTtlMs: number   // >= sessionTtlMs
  }
}
```

At initialize the bundle:

- installs the facility CSPRNG as the realm's `crypto.getRandomValues`
  (only when the realm has none) — `uuid`'s id minting resolves it lazily on
  first use, so every entity id is minted with NATIVE random;
- passes `clock.now` into the identity authority as its clock, so session
  expiry/revocation decisions are deterministic and native-controlled;
- takes over resources fail-closed: if the driver or the identity authority
  fails to open, everything already acquired is released before the error
  crosses — a failed initialize leaks nothing. The raw binding's lifecycle is
  the bundle's responsibility only until the driver takes it over: an OPEN
  failure is redacted the same way (fixed reason, honest release disposition),
  and if the driver could not release the binding either, one native retry is
  made before the redacted error crosses — a still-retained binding is stated
  as retained for the host to retry, never reported released.

Shape violations refuse initialization typed
(`trusted_facility_invalid`, fixed reason string — never facility data).
Secure randomness comes ONLY from the crypto facility; the bundle contains no
other entropy source, no filesystem beyond the injected SQLite binding, and
assumes NO browser or Node globals (the realm provides only ECMAScript
intrinsics plus what install/initialize inject).

**Async event pump (phase 5d).** The three optional facilities above arrive
TOGETHER or not at all (http/timers without `async` is refused at
composition — events are their only delivery lane). When present, the bundle
installs the realm standard surface over them at initialize — BEFORE any
store or service opens — and registers exactly ONE sink through
`async.setSink`. Native then pushes event batches by evaluating the FIXED
`__keecoPumpAsync()` expression (constants only; payloads never touch
evaluated source): the dispatch script drains `__keecoTakeAsyncEvents()` and
forwards the batch to the sink. Event grammar (closed):

```ts
{
  kind: ('timer', id);
}
{
  kind: ('http_headers', jobId, status, headers);
} // exactly once, first
{
  kind: ('http_chunk', jobId, b);
} // answers exactly one read()
{
  kind: ('http_end', jobId);
} // exactly one terminal event
{
  kind: ('http_error', jobId, code);
} //   (end XOR error)
```

`b` is a BYTE STRING (code unit `i` IS byte `i`) so a 16 KiB chunk stays
inside the wire's 4096-node JSON budget; `code` is a closed vocabulary
(`cancelled`, `timeout`, `connect`, `network`, `tls`, `protocol`,
`too_large`, `invalid`, `busy` — `busy` reports a facility-bound refusal of
in-flight work, never a fabricated stream outcome). The synchronous
`open()`/`start()` calls refuse the SAME way through a closed `__error__`
vocabulary (`invalid`, `too_large`, `busy`); a refusal throws before any
socket is opened or handle is retained. The standard surface built on top is
honest about
its shape: `fetch` is https-ONLY and NEVER follows redirects (`redirect:
'follow'` is refused outright — no option relaxes the fail-closed boundary);
backpressure is structural (native reads ahead of the realm by nothing); the
stream surface is the pull/cancel subset the model transport consumes;
`structuredClone` preserves the supported value domain (including cycles, shared references, dates, maps, sets and typed arrays), with node/depth bounds; unsupported values throw. This pure value operation is installed independently of network facilities. A host that
omits these facilities gets a realm with no fetch and no timers — model
execution is then reported UNAVAILABLE (`agent.catalog` names
`model_transport`), never polyfilled.

**Business composition (2026-10-29).** Memory and meetings are created inside the same
trusted Loader composition used by Node hosts, selected by the native profile.
`runtime.ui.snapshot` revalidates the current account and projects only the actual
registered service owners; no renderer-supplied identity, plugin list or generation
is accepted. One service instance keeps its generation; reopening the trusted
engine changes the process incarnation. The entry grants no execution authority.
A host without standard lifecycle timers retains account/session access but does
not mount these business owners or report their UI as available. There is no
unmanaged fallback. Production native adapters supply the bounded facilities.
Shutdown fences and drains chat work, closes peer activity, then drains the
business composition before releasing speech, files, realm facilities and SQLite.
A failed release keeps the owner reachable for the existing close retry.

Encoding boundary: SQL text, parameters and digest inputs are ECMAScript
strings inside the bundle; `Uint8Array` values cross the execute seam as
typed arrays where the platform supports it. Hosts bridging into SQLite must
preserve UTF-8 byte-for-byte (the `utf8` probe is the conformance check).

## 3. Calls, settlements, lifecycle

**Lifecycle Promise handling (stated once, consistently):**
`initialize`, `suspend`, `resume`, `drain` and `close` return Promises to the
NATIVE caller directly — their outcomes do NOT travel the settlement sink.
ONLY entry invocations (`invoke`) produce settlements through
`host.settle`. Native serializes BOTH calls and lifecycle on one queue (the
reference host does exactly this); a queued invoke submitted before a close
therefore always executes before it.

```ts
engine.initialize(payload): Promise<void>   // once-only, serialized
engine.invoke(entry: string, payload: unknown, callId: string): void  // void; answer via settle
engine.cancel(callId: string): 'cancelled' | 'already_settled' | 'outcome_unknown' | 'unknown'
engine.drain(): Promise<void>               // barrier snapshot; awaits REAL task chains
engine.suspend(): Promise<void>             // gates admission SYNCHRONOUSLY, then drains
engine.resume(): Promise<void>              // serialized behind the drain; revalidates
engine.close(): Promise<void>               // gates admission NOW; concurrent callers JOIN one attempt
engine.state(): 'constructed' | 'ready' | 'suspended' | 'closing' | 'closed' | 'close_failed'
engine.sinkFailures(): readonly string[]    // callIds whose settlement the sink refused
```

`closing` = a close attempt is in flight (already closed to admission,
release outcome pending); `close_failed` asserts an actual FAILED release
(nothing new admitted, explicit `close()` retries); `closed` = released.

- **callId** is native-minted, opaque: `^[A-Za-z0-9._:-]{1,128}$`. Never an
  entity id. Pending correlation is ephemeral in-memory state bounded by 64
  concurrent calls (`trusted_call_overflow` beyond); it is not a run ledger.
  A callId already pending is a typed HOST-MISUSE error thrown
  SYNCHRONOUSLY by `invoke` (checked BEFORE the admission errors, so a
  duplicate cannot cross-settle under cover of suspension or closing) —
  `invoke` never delivers a settlement for a reused pending callId, and the
  original call keeps its waiter, its handler run and its completion.
- **Settlement envelope** (the only invoke-derived value crossing the seam):

```ts
{ kind: 'completion', callId, ok: true, result }       // result: bounded plain JSON
{ kind: 'completion', callId, ok: false, failure: { code, detail } }  // detail 1..256
```

The host MUST validate every envelope with the shared validator before
trusting it: closed failure-code vocabulary, bounded plain-JSON results, and
bounded details (1..256 chars). The plain-JSON rule is REALM-AGNOSTIC (plain
objects AND ordinary arrays — of any realm — validate; an array's prototype
is its realm's `Array.prototype`, whose own prototype is that realm's
`Object.prototype`, not `null`; null-prototype objects validate too) and
rejects functions, BigInt, NaN/Infinity, `undefined`, symbols, cycles,
Date/class/foreign-prototype instances (including subclass-of-Array),
sparse arrays, non-index array properties and ACCESSOR properties — a getter
is refused WITHOUT being executed (the WHOLE envelope is checked before any
of `kind`/`callId`/`ok` is read), so validation never runs untrusted code; a
value that throws under hostile reflection is refused with a fixed reason.
Bounds apply to the WHOLE envelope: structural depth ≤ 16, ≤ 4096 nodes
(leaves charged like containers, so enormous primitive arrays cannot outrun
the budget), and serialized size ≤ 256 KiB measured in ACTUAL UTF-8 BYTES of
the JSON serialization (a UTF-16 code-unit count would under-count multibyte
text), computed only after the structural pass has ruled out accessors and
inherited `toJSON`. The engine validates every envelope with the same helper
BEFORE it crosses the sink; an entry result outside the vocabulary settles a
bounded fixed `trusted_entry_failed` instead of vanishing. The reference host
TERMINATES the known waiter of a malformed settlement with an
outcome-unknown refusal (never a silent drop); the engine never duplicates a
settlement and never claims delivery — if the sink THROWS, the call is
recorded `outcome_unknown` and surfaced in `sinkFailures()`.

- **Failure codes** (closed set): `trusted_abi_incompatible`,
  `trusted_payload_invalid`, `trusted_not_initialized`,
  `trusted_entry_unknown`, `trusted_admission_suspended`,
  `trusted_call_overflow`, `trusted_cancelled`, `trusted_entry_failed`,
  `trusted_facility_invalid`, `trusted_already_closed`,
  `trusted_engine_fatal` (the host's finite internal fatal signal: a realm
  quarantine — async-lane abort or lifecycle deadline — resolves every
  admitted waiter as outcome-unknown immediately and revokes readiness).
  Non-typed entry
  errors degrade to `trusted_entry_failed` with a fixed detail — raw error
  text, paths and tokens never cross. Failure details are constants, never
  entry names or native error text.
- **Cancellation is LOCAL DELIVERY SUPPRESSION** — not undo, not a task
  engine. Cancelling an unsettled call marks it; its late result is
  superseded by `trusted_cancelled`; committed database work stands and is
  never claimed undone; the in-flight task stays tracked until it drains.
  Cancelling a settled call records `already_settled`. History is bounded
  FIFO; unknown ids answer `unknown` honestly.
- **Deadlines are a NATIVE obligation** (the core has no timers): native
  applies per-call deadlines and may `abandon` a waiter (the reference host
  resolves it with a host-refusal envelope and records the abandonment —
  never a fabricated entry result). A deadline exists only against an
  injected clock: adopting through the reference host REQUIRES a timer (the
  Node test harness supplies real timers OUTSIDE the bare VM; native
  supplies its native timer), and `deadlineMs` must be a positive safe
  integer. A call whose deadline elapses while still QUEUED is skipped
  before it executes — never abandoned and then run anyway. The reference
  host bounds concurrent waiters — queued calls included — at the same 64
  (`trusted_call_overflow` beyond, refused before queueing), and a call
  still waiting when close completes resolves truthfully as outcome-unknown
  (the engine settled nothing for it). On forced teardown WITHOUT drain, the
  outcome of in-flight calls is unknown.
- **Ordering guarantees**: `invoke` checks duplicate (synchronous throw) →
  closed → suspended → not-initialized → unknown-entry → overflow. Admission
  gates are SYNCHRONOUS at request time: `suspend()` and `close()` mark
  admission suspended/closed before any async work is queued, so an invoke
  issued immediately after either call is refused — there is no transient
  ready window while a close is pending. Lifecycle async work (initialize
  hook, suspend drain, resume revalidation, resource release) is serialized
  on one chain behind those gates. `resume` is serialized behind the
  suspend drain, so admission cannot reopen mid-drain, and reopens only
  after revalidation succeeds (a failed resume leaves the engine suspended,
  recoverable). Concurrent `close` callers JOIN the same attempt (including
  its failure); while the attempt runs the state is `closing` (already
  closed to admission), and a FAILED release keeps admission closed (state
  `close_failed` — nothing new is admitted, no restore-to-ready) with a
  LATER explicit `close()` retrying the release.
- **drain** is a documented BARRIER over everything admitted or refused
  BEFORE the drain call (a snapshot of the real task chains plus tracked
  refusal deliveries — deliberately not serialized on the lifecycle chain:
  it observes, it never advances). Each call stays correlated until its
  settlement has actually been DELIVERED through the sink, so completion
  means delivered or recorded as a sink failure, never merely computed.

## 4. Entries (1.0)

| name                                      | payload                                                                                                                        | result                                                                                                                                       |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `account.bootstrap`                       | `null`, `undefined`, or `{ userAgent?: string }` — anything else refuses `trusted_payload_invalid`                             | `{ accountId, displayName, email, ownerUser }`                                                                                               |
| `account.current`                         | `null`                                                                                                                         | `{ accountId, displayName, email, ownerUser }` or `null`                                                                                     |
| `account.connection.list` (phase 5d)      | `null`                                                                                                                         | `{ mode: 'local', connections: […] }` (the shared flow's own view) or a typed refusal                                                        |
| `account.connection.authorization.start`  | `{ origin: 1..2048 }` exactly                                                                                                  | `{ state: 'pending', userCode, expiresAt, verificationUrl }` or a typed refusal                                                              |
| `account.connection.authorization.status` | `null`                                                                                                                         | `{ state: 'idle' \| 'pending' \| 'connected' \| … }` or a typed refusal                                                                      |
| `account.connection.authorization.cancel` | `null`                                                                                                                         | `{ state: 'canceled' \| 'idle' \| 'connected' }` or a typed refusal                                                                          |
| `account.connection.preview`              | `{ authorizationCode: 1..4096, confirmAccountId?: 1..256 }`                                                                    | the previewed enterprise facts, or `400 invalid_authorization` / typed refusal                                                               |
| `account.connection.connect`              | same as preview                                                                                                                | `{ connected: true, accountId }` or a typed refusal                                                                                          |
| `account.connection.revoke`               | `{ connectionId: 1..128 }` exactly                                                                                             | `{ state: 'revoked' }`, `{ state: 'revocation_pending' }` or a typed refusal                                                                 |
| `model.catalog` (phase 5d)                | `null` or `{ view?, operation? }` (the desktop models-route query vocabulary; unrecognized/absent defaults to the route's own) | `{ models: […] }` (authorized catalog rows + connected enterprise rows under the route's merge condition) or a typed refusal                 |
| `model.default.get` (phase 5d)            | `null`                                                                                                                         | the UserDefaultModel view (`{ defaultModelId, effectiveModelId, displayName, available }` — the authority's live verdict) or a typed refusal |
| `model.default.save` (phase 5d)           | `{ defaultModelId: 1..256 }` exactly                                                                                           | the RELOADED UserDefaultModel view (what the next dispatch consumes) or a typed refusal                                                      |

`account.bootstrap` is **once per engine instance**: the first call creates
the one default account and its session; CONCURRENT calls join that single
in-flight attempt (both observe the same view — a second login path racing
the singleton cannot mint a second session); later calls only REVALIDATE that
session. Ordinary reads and bootstrap retries require a live session. On
foreground resume, the trusted host can renew its expired local session after
verifying the same active owner and device key. Renewal rotates the token and
preserves the session ID, owner and device. Revoked sessions stay invalid. A
fresh engine over the same database opens the existing installation owner.

`accountId` comes from the authoritative principal
(`principal.authentication.accountId`), not from any UI-supplied value. The
session token (`acs_…`), keys, hashing material and the SQLite path NEVER
cross the ABI — they live only in the bundle's closure. A missing or revoked
identity reads as `null` (no current account); an authority ERROR fails
typed/redacted; there is no fallback identity and no replacement.

**Owner-user view (phase 5a, 2026-10-23).** Since the shared-UI chat slice
the account result additionally carries `ownerUser`: the account's OWNER USER
row read through the identity authority itself
(`SqlAccountIdentityStore.ownerUser` → `identity_accounts.owner_user_id`
→ `identity_users`), i.e. `{ userId, tenantId, email, displayName, status,
roles }` exactly as the bootstrap's own role projection persisted it (for the
local default: `active` and `['tenant_admin']`). This is how the shared UI's
`/me` view is derived from the REAL identity record with no fabricated user,
role or grant: a dangling owner binding reads as `ownerUser: null` (honest
absence the UI renders as typed unavailability), and a corrupt roles
projection reads as an empty `roles` array, never an invented role. ABI 1.0
is unchanged — the extension is additive on the result object, and old
consumers reading only `accountId`/`displayName` keep working.

**Account-connection lane (phase 5d enterprise, 2026-10-23).** The
`account.connection.*` and `account.resources` entries require the AAD
secrets face (§2): these entries are the SAME account-connection owners the
desktop local host composes — `SqliteDeviceTrustStore` (outbound credentials,
sealed AUTHENTICATED against their row) + `AccountConnections` (links,
sealed revocation proofs) + the SHARED device-authorization core
(`createDeviceAuthorizationFlow`), all on the ONE driver identity claimed.
There is deliberately no second connection authority and no plaintext
credential path: without the AAD face the entries stay ABSENT (the transport
answers its typed unavailability), never degraded to a binding-less seal.
Semantics:

- `account.resources` accepts `{ connectionId, action, input }` for `catalog`,
  `summary`, `model`, `agent`, `result`, `cancel`, or `approval`. It returns
  `{ status, body }` from the shared enterprise resource flow. The flow verifies
  the issuer and rechecks the active link and credential before releasing a result.

- Every entry revalidates the LIVE local account first — no live session
  answers the typed `401 unauthenticated` refusal (`{ ok: false, code,
status, message }` as the entry's OWN result, the same envelope the session
  verdicts use, mapped by the transport to the desktop status codes; it is
  never a generic `trusted_entry_failed` throw).
- Mutating actions serialize on the driver's `coordinate('account-connection')`
  mutex — the engine core admits entries CONCURRENTLY, so this module (like
  the desktop HTTP layer's `coordinate`) owns the ordering. `list` is a pure
  read of committed rows and does not coordinate.
- The error ladder is the desktop routes' verbatim: `409
device_authorization_not_completed` for start/status/cancel failures, `400
invalid_authorization` for a body the schema refuses, `409
connection_not_completed` for preview/connect, the `404 not_found` / `409
revocation_proof_unavailable` / pending / revoked revoke ladder. The
  desktop registrar's same-origin (403) check has no mobile counterpart:
  the bridge is same-process, not a browser origin.
- Remote calls run on the realm standard surface's `fetch` (installed at
  initialize BEFORE these services open). Pending handoffs live in the flow's
  in-memory map and die with the engine instance — a restart abandons them
  safely; a device is only created by the DURABLE consume path, and the
  revocation proof is persisted (sealed, row-bound) BEFORE any remote consume,
  so a lost response cannot orphan access.

**Authorized-model lane (phase 5d enterprise, 2026-10-23).** The
`model.catalog` / `model.default.get` / `model.default.save` entries are the
desktop model routes' semantics over the chat composition's OWN owners — the
SAME catalog service/store the personal lane dispatches through and the SAME
shared `LocalConnectedModels` registrar the execution lane composed over the
connection owners. There is no second model authority and no credential or
model copy in the UI: connected enterprise rows appear in `model.catalog`'s
execution view with NO personal provider key, `model.default.save` routes a
`connected/` identifier to the registrar (which re-resolves the LIVE
connection and credential — a revoked authorization is its typed refusal,
never a stale default) and anything else to the personal preference, and the
save RELOADS the same view the composer's next read serves. Availability in
the default view is the authority's computed verdict, never asserted. The
`runtime.modes` and `agent.catalog` entries (same phase) share the live
readiness facts: the desktop readiness rule — a real authorized execution
catalog row OR a live connected model, plus the realm's fetch facility —
never a saved preference plus an arbitrary provider credential, and never a
stricter rule that disables every mode because one preference is dead while
another authorized model remains selectable.

There is intentionally NO SQL, path, secret or arbitrary-method entry: the UI
cannot reach facilities directly; it can only name these entries.

## 5. What the engine does NOT do

No `eval` of UI inputs, no dynamic method lookup, no second identity store or
schema, no Node/DOM globals, no networking or timers BEYOND the optional
bounded facilities of section 2: when the host injects no http/timers
facilities the realm has no fetch and no timers at all, and the absence is
surfaced honestly (model execution unavailable) rather than polyfilled.

## 6. Native adapters (2026-10-25)

Android QuickJS and iOS JavaScriptCore evaluate the shared trusted entries in
their native realm. The iOS carrier is generated by
`ios/App/TrustedCarrier/build-carrier.mjs` and packaged outside the WebView
public directory. Native SQLite, secure random, clock, KeyStore/Keychain,
bounded HTTP and timers remain facilities; account, grant, session and Run
decisions remain in the shared owners. Lifecycle completion awaits shared
Promises before acknowledging suspend or close.

The optional `peer` facility is defined by `src/trusted-peer.ts`. Its only
entry is `call(operation, payloadJson) -> resultJson`, with finite operations:
`addresses`, `certificate-create`, `certificate-read`, `listen`, `request`,
`respond`, `cancel`, `stop`, `poll`, `close`. It is injected into the trusted
realm, never exposed to page JavaScript as a raw socket or key export.
Certificates use host-held P-256 keys; peer connections require TLS 1.3,
mutual certificate possession and the original pinned peer fingerprint.
Ordinary cloud HTTPS retains system certificate validation and refuses
redirects; it does not inherit a LAN certificate exception.

`host/peer-platform.ts` adapts native TLS and discovery to
`PeerConnectionsCore`. `host/trusted-peer-entries.ts` runs mobile as a peer
client. The trusted chat entries serve conversations stored on the phone.
For desktop or Web conversations, the mobile client sends requests to the host
that stores the conversation. Desktop pairing can include permission to use the
local owner's identity. A confirmed Web connection uses the connected account's
sealed device credential and current conversation roles.

Both native adapters support explicit interface selection and invitation pairing
with a desktop host. The desktop or Web host checks each operation with its own
Session authorization and applies device revocation.

Simulator evidence covers original remote-session continuation, independent
accounts, one model invocation, lifecycle recovery and revocation, plus native
TLS / storage / secret / HTTP regressions. It does not cover physical phones,
OS LAN permission denial, complex NAT or installation acceptance. Reproduction
and current results are in [acceptance instructions](../../scripts/acceptance/README.md)
and the interconnection report（本地记录，不随源码分发）.

## 7. Verification

- `npm run build:trusted -w @keeco/mobile` — bundle + graph proof (no
  source-shape claims; the global's shape is runtime-proven below).
- `npm run build:ui -w @keeco/mobile` — shared UI into `dist-ui` (webDir).
- `npm run build:test` then `npx vitest run tests/trusted-engine-vm.test.ts` —
  executes the closed bundle in a bare VM (no Node/DOM globals, TextEncoder
  neutralized) over the synchronous Node SQLite TEST binding on
  mkdtemp-scoped temporary databases, PLUS direct core lifecycle-race tests
  with per-attempt controllable hooks (close-during-initialize, concurrent
  and failed close with explicit retry, duplicate callIds including after
  suspend, sync-throwing handlers, throwing sinks, immediate admission
  gates, suspend-drain-resume ordering), shared-validator unit tests
  (cross-realm objects and arrays, root getters, the UTF-8 byte bound,
  hostile reflection, oversize) and reference-host deadline/bound tests on
  MANUAL timers (queued-deadline skip, malformed-settlement waiter
  termination, the 64-waiter bound counting queued calls with queued-expired
  slots held until processed, truthful close teardown), plus REAL-driver
  release-honesty coverage: a failed native close stays retryable through the
  actual bundle (`close_failed`, work refused, retry releases), and an open
  failure with a failed native cleanup is redacted with the binding stated
  retained for the host to retry. No sleeps; every wait is a drain or an
  awaited completion.
- `npm run build:test` then
  `npx vitest run tests/local-account-connection-shared-flow.test.ts` — the
  extracted shared account-connection flow (§4) on an ISOLATED SQLite file
  behind a SCRIPTED enterprise remote: the real owners + real entries + real
  driver coordination drive the pending-authorization state machine, the
  approved-status consume handshake (exactly once), the `keeco-connect:`
  preview/confirm lane, the DURABLE revocation proof (a refused revoke
  leaves a sealed proof a REOPENED host completes with the ORIGINAL device
  key), the no-proof connecting-row window (finished locally, no remote
  revoke invented), the desktop error/origin ladder and the typed 401s. The
  keystore stand-in BINDS every ref to its row's aad, so the AAD sealer path
  runs with real binding semantics. No PG, no network.

The VM tests above verify shared source and ABI behavior only. Native evidence
is separately listed in section 6; a successful bundle build or skipped native
test is never counted as a native pass.

## 可选 Android 设备执行设施

`TrustedFacilities.deviceExecution` 的独立设施 ABI 为 1。主 ABI 1.0 允许宿主省略该设施。Android 的「设备信息」插件只向设备本人提供 `computer.query`。插件激活时注册查询权限，停用后注销并请求断开。系统授权独立于插件安装。此插件不向 Harness 注册工具。

### 本人查询

- 打开插件后可以查看连接状态。点击「连接 Shizuku」才发起授权。Android WebView 仅派发 `device.execution.status`、`device.execution.permission.request`、`device.execution.query` 和 `device.execution.disconnect`。即使插件停用也允许断开已有连接。
- 查询只接受 `{kind:'system-info'}` 或 `{kind:'package-info',packages:[...]}`。前者返回 Android 版本、SDK 和安全补丁日期，后者只按请求顺序返回最多 16 个不同包名的查找结果、启用状态及版本。禁止传入所有者、授权、命令或路径。未找到应用也可能与系统可见范围有关。
- `describe()` 的 `readQueries` 独立于屏幕能力。只支持 Android SDK ≥ 30、Shizuku API ≥ 13、UID 2000 和 user 0。系统未授权、离开前台、失联或不支持时拒绝读取。每次提交和交付都核对同一所有者、安装实例、控制版本与原生授权。断开、撤权、超时或服务代次变化会使旧结果失效。
- `control(status | request-permission | disconnect | suspend)` 只返回有界缓存状态。Binder 检查在工作线程进行。`suspend` 仅供宿主生命周期使用，保留未完成的显式授权请求。`disconnect` 撤销该请求。旧的系统回调不能重新发起授权。
- `submit({operation:'query',incarnation,timeoutMs,query})` 返回临时递增 handle。事件由独立的 `subscribe()` 通道异步投递，同一 incarnation 内不复用 handle。最多 8 个在途请求，单次限时 5000 ms，请求最大 8 KiB，结果最大 32 KiB。
- 解绑失败时保留 release ledger，`cleanupPending` 为真时禁止新绑定。断开的 `stopConfirmed` 始终为 false，取消请求不能证明 Binder 已停止。

### 原生验收

只有 SDK 31 上带测试标记的指定 Android 验收包可通过原生受信宿主打开、观察和关闭屏幕资源。它复查安装、设备所有者、原始 activation binding、60 秒人类租约和附件归属，暂停后不恢复旧租约。清理超时或缺少匹配回执时拒绝后续派发，直到确认完成。协议保留的界面动作没有执行入口。构建与协议测试未覆盖真机权限弹窗、ROM 包可见性、后台停止及性能。
