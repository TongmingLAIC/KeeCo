# Local identity portability slice (2026-10-22)

Status: **shared portability slice, not a native runtime.** The local-default
identity authority now closes without Node builtins, `pg` or Cordis at the
_source_ level, and the mobile host seam consumes it with explicit native
crypto. Nothing here executes on a device yet — packaging and the full
trusted engine ABI are the next phase.

## What changed

- `@keeco/identity/portable` — new verified subpath exporting the SQLite
  account store (`SqlAccountIdentityStore`), the neutral account and
  login-device contracts, the injectable `IdentityCryptoPort`, and the
  identity SQLite migrations. The Node barrel (`@keeco/identity`) keeps
  exporting the SAME objects (class identity preserved — asserted by
  `tests/identity-portable.test.ts`).
- `packages/identity/src/account-store-sqlite.ts` is Node-free: token
  hashing/minting go through `IdentityCryptoPort` (option `crypto`;
  Node consumers keep node:crypto behavior via the barrel-installed process
  default, non-Node hosts pass their bridge explicitly — no Node fallback on
  the portable path).
- `apps/mobile/host/local-identity.ts` consumes the portable subpath and
  **requires** the explicit crypto capability; `openMobileLocalHost` forwards
  its already-required `crypto` bridge into identity.
- The `localDefault` singleton-winner retry now runs OUTSIDE the
  `identity-local-default` coordination scope (the old recursive call
  re-acquired the non-reentrant mutex while still holding it and deadlocked
  the bounded cross-process retry). Regression:
  `tests/mobile-local-identity.test.ts`.
- Capacitor dependencies pinned exactly 8.5.3 (`core`/`android`/`ios` in
  dependencies, `cli` in devDependencies). No Capacitor config, no native
  directories, no `server.url` — next slice owns packaging.

## Closure verification

```
npm run verify:identity-closure -w @keeco/mobile
```

Bundles `apps/mobile/host/local-identity.ts` with esbuild's real module
graph (workspace specifiers aliased to committed TypeScript sources) and
fails on any Node builtin (`node:` imports cannot resolve — nothing is
external or shimmed), on `pg`/Cordis entering the graph under any resolved
spelling (workspace source, workspace dist or node_modules), or if the pinned
`uuid` package and its `crypto.getRandomValues` path are absent from the
output. esbuild is declared directly (`0.28.2`, devDependency) so the check
never leans on an accidental transitive install. This is a source portability
proof, not an execution proof.

## Host facilities this narrow bundle actually requires

1. **`crypto.getRandomValues`** — uuid v7 (`@keeco/ids`) entity ids. Minted
   in the trusted context only; the UI never gains an id-minting surface
   through this bundle.
2. **`IdentityCryptoPort`** — `sha256Hex` (session/device-key hashing) and
   `randomUrlSafeToken` (32-byte base64url token material) over the native
   bridge. Conformance vectors: `identityCryptoConformanceChecks()`.
3. **Synchronous SQLite** through the existing `SqliteDriverPort`
   (`MobileSqliteDriver` over the native binding) — the higher domain APIs
   stay async; there is no Promise-as-sync cast anywhere.
4. **ES2022 language + `Promise`** — async functions, `TextEncoder` is used
   only by the driver bridge for byte-length checks.

Explicitly NOT provided by this bundle: timers, `fetch`, `AbortController`,
`TextEncoder`-based hashing, file paths, network. The full trusted-engine ABI
(install facilities, entrypoint invocation, completion/cancel/drain) is now
pinned in [`TRUSTED-ABI.md`](./TRUSTED-ABI.md) with a closed bundle
(`npm run build:trusted` → `dist-trusted/trusted-identity.js`) whose
`account.bootstrap` / `account.current` entries run this exact portable
identity inside the native trusted context.

## Honest boundaries

- `apps/mobile/host/local-host.ts` as a whole is still NOT portable: it also
  mounts the authorization cache, drafts, pending queue and other host seams
  with their own dependencies. Only the identity seam switched to the
  portable subpath.
- Desktop/Node behavior is unchanged (same classes, same default crypto, same
  SQL); iOS adopts via its own coordination file, untouched here.
