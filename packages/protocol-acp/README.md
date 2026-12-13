# ACP adapter boundary

KeeCo speaks ACP v1 (P25c) through this package using the official
`@agentclientprotocol/sdk`. Runtime SDK imports, protocol negotiation and the
stdio transport live here. The app bootstrap owns the Cordis Context, the
process and the entrypoints; the plugin does not start a second runtime.

## Integration entry points

- `@keeco/protocol-acp` is the single package export.
  `defineAcpProtocolPlugin` / `AcpProtocolService` install BOTH roles in one
  service: `AcpAgentRole` serves inbound stdio connections to local agents, and
  `AcpClientRole` opens host connections to APPROVED external agents.
- `AcpAuthorizationPort`, `AcpPermissionPort` and `AcpAdmissionAuthority` are
  ports the composition root supplies. The adapter never authenticates on its
  own and never trusts identity fields carried by protocol payloads
  (`cwd`, `clientInfo`, `_meta`, body).
- `AcpProtocolStore` has an in-memory implementation and one on the host's
  storage engine (`InMemoryAcpProtocolStore`, `SqlAcpProtocolStore`).

The composition root also supplies the real `AgentRunService` / `RunStore` and,
optionally, the E01 history reader. These are BORROWED resources: this package
never closes them and never owns the process. Only the two role objects are
created and released here.

## Invariants

- **Fail closed.** A stdio connection does not become a trusted-local principal
  merely by being a local process. The trusted host mints an opaque admission
  handle out of band and hands it to the agent role with the connection; the
  handle never travels the protocol. A missing port, missing authentication or
  a dependency failure is an explicit refusal, and permission decisions default
  to deny.
- **One ledger.** `src/types.ts` defines the protocol facts this package
  persists: connections, sessions, turns and permission decisions. Attempts,
  generations and receipts stay in `@keeco/agent-runtime`. A turn record only
  BINDS a turn to the real `RunStore` run that served it; it is not a second
  execution ledger.
- **Transport is not isolation.** `src/transport.ts` is the node-to-web bridge
  for the SDK `ndJsonStream` (root entry only), with byte and line bounds. The
  first-party trusted child host is for tests. Production untrusted peers must
  go through the P07-backed host port in `src/host.ts` and `src/client.ts`.
- **Bounded shapes.** Wire text is chunked, digests are stable
  (`src/mapping.ts`), and prompt and output-chunk sizes have explicit limits.

Do not add identity, authorization, approval, workspace grants or audit here.
Business modules own those controls; this package only translates protocol
operations to the official SDK.

## Updating the SDK

1. Review upstream release notes. The ACP protocol version
   (`ACP_PROTOCOL_VERSION`) and the SDK package version are separate; keep
   version negotiation inside the SDK.
2. Update the exact `@agentclientprotocol/sdk` version in this package and
   regenerate `package-lock.json` with npm 11.
3. Adapt SDK calls inside this package. Preserve the host integration ports,
   admission, approval, transport ownership and cancellation behaviour. A new
   SDK capability needs a deliberate adapter contract and an integration test
   before KeeCo business code can use it.
4. Build with `npm run build:server`, run the focused checks below, then run
   `npm run check` using the isolated test resources in `CONTRIBUTING.md`.

```sh
node scripts/check-boundaries.mjs
npx vitest run tests/acp-protocol.test.ts tests/acp-admission.test.ts \
  tests/acp-host-lifecycle.test.ts tests/acp-isolated-host.test.ts \
  tests/acp-recovery.test.ts tests/acp-configuration.test.ts \
  tests/acp-workspace-access.test.ts tests/native-acp-connection.test.ts \
  tests/boundaries.test.ts
```

`scripts/check-boundaries.mjs` is the executable counterpart of this contract:
official SDK imports and workspace dependencies stay inside the owning adapter
package. Tests may use the SDK to exercise independent peers.
