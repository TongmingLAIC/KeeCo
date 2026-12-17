import { harnessAliases } from './harness-aliases.mjs';
import { resolve } from 'node:path';
/** Both native hosts bundle the same portable owners. */
export function trustedAliases(repoRoot) {
  return {
    '@keeco/plugins/catalog/portable': resolve(repoRoot, 'packages/plugins/src/modules/catalog.ts'),
    '@keeco/plugins/starmap/store': resolve(
      repoRoot,
      'packages/plugins/src/modules/starmap/store.ts'
    ),
    '@keeco/plugins/todos/remote': resolve(
      repoRoot,
      'packages/plugins/src/modules/personal-todos/remote.ts'
    ),
    '@keeco/plugins/notifications/portable': resolve(
      repoRoot,
      'packages/notifications/src/portable.ts'
    ),
    '@keeco/notification-service/portable': resolve(
      repoRoot,
      'packages/notifications/src/portable.ts'
    ),
    '@keeco/notification-service': resolve(repoRoot, 'packages/notifications/src/portable.ts'),
    '@keeco/plugins/directory/personal-repository': resolve(
      repoRoot,
      'packages/plugins/src/modules/directory/personal-repository.ts'
    ),
    '@keeco/plugins/directory/personal-routes': resolve(
      repoRoot,
      'packages/plugins/src/modules/directory/personal-routes.ts'
    ),
    '@keeco/plugins/todos/routes': resolve(
      repoRoot,
      'packages/plugins/src/modules/personal-todos/routes.ts'
    ),
    '@keeco/plugins/agenda/personal': resolve(
      repoRoot,
      'packages/plugins/src/modules/meeting-agenda/personal.ts'
    ),
    '@keeco/plugins/agenda/store': resolve(
      repoRoot,
      'packages/plugins/src/modules/meeting-agenda/sql-store.ts'
    ),
    '@keeco/local-schema': resolve(repoRoot, 'packages/local-schema/src/index.ts'),

    '@keeco/contracts/interaction-provider': resolve(
      repoRoot,
      'packages/contracts/src/interaction-provider.ts'
    ),
    '@keeco/contracts/interaction': resolve(
      repoRoot,
      'packages/contracts/src/interaction/index.ts'
    ),
    '@keeco/contracts/interaction/identity': resolve(
      repoRoot,
      'packages/contracts/src/interaction/identity.ts'
    ),
    '@keeco/contracts/interaction/node': resolve(
      repoRoot,
      'packages/contracts/src/interaction/node.ts'
    ),
    '@keeco/contracts/interaction/errors': resolve(
      repoRoot,
      'packages/contracts/src/interaction/errors.ts'
    ),
    '@keeco/contracts/interaction/capabilities': resolve(
      repoRoot,
      'packages/contracts/src/interaction/capabilities.ts'
    ),
    '@keeco/contracts/interaction/actions': resolve(
      repoRoot,
      'packages/contracts/src/interaction/actions.ts'
    ),
    '@keeco/contracts/interaction/protocol': resolve(
      repoRoot,
      'packages/contracts/src/interaction/protocol.ts'
    ),
    '@keeco/contracts/interaction/observations': resolve(
      repoRoot,
      'packages/contracts/src/interaction/observations.ts'
    ),
    '@keeco/contracts/interaction/version': resolve(
      repoRoot,
      'packages/contracts/src/interaction/version.ts'
    ),
    '@keeco/contracts/interaction/receipts': resolve(
      repoRoot,
      'packages/contracts/src/interaction/receipts.ts'
    ),
    '@keeco/contracts/mobile-device-execution': resolve(
      repoRoot,
      'packages/contracts/src/mobile-device-execution.ts'
    ),
    '@keeco/interaction-view/control': resolve(
      repoRoot,
      'packages/interaction-view/src/control-core.ts'
    ),
    '@keeco/plugins/todos/portable': resolve(
      repoRoot,
      'packages/plugins/src/modules/personal-todos/repository.ts'
    ),
    '@keeco/interaction-runtime/portable': resolve(
      repoRoot,
      'packages/interaction-runtime/src/portable.ts'
    ),
    '@keeco/interaction-runtime/provider': resolve(
      repoRoot,
      'packages/interaction-runtime/src/provider.ts'
    ),
    '@keeco/interaction-contracts': resolve(
      repoRoot,
      'packages/interaction-contracts/src/index.ts'
    ),
    '@keeco/office/portable': resolve(
      repoRoot,
      'packages/plugins/src/modules/office/service/src/portable.ts'
    ),
    '@keeco/office-kernel': resolve(
      repoRoot,
      'packages/plugins/src/modules/office/kernel/src/index.ts'
    ),
    '@keeco/contracts/mobile-device': resolve(repoRoot, 'packages/contracts/src/mobile-device.ts'),
    '@keeco/contracts/mobile-transfer': resolve(
      repoRoot,
      'packages/contracts/src/mobile-transfer.ts'
    ),
    '@keeco/contracts/plain-transport-json': resolve(
      repoRoot,
      'packages/contracts/src/plain-transport-json.ts'
    ),
    '@keeco/plugins/composition/portable': resolve(
      repoRoot,
      'packages/plugins/src/composition/portable.ts'
    ),
    '@keeco/plugins/composition/ui-state': resolve(
      repoRoot,
      'packages/plugins/src/composition/ui-state.ts'
    ),
    '@keeco/memory/portable': resolve(
      repoRoot,
      'packages/plugins/src/modules/memory/engine/src/portable.ts'
    ),
    '@keeco/plugins/memory/portable': resolve(
      repoRoot,
      'packages/plugins/src/modules/memory/portable.ts'
    ),
    '@keeco/execution-plane/memory-portable': resolve(
      repoRoot,
      'packages/execution-plane/src/memory-portable.ts'
    ),
    '@keeco/contracts/mobile-memory': resolve(repoRoot, 'packages/contracts/src/mobile-memory.ts'),
    '@keeco/asr/portable': resolve(repoRoot, 'packages/asr/src/portable.ts'),
    '@keeco/artifacts/portable': resolve(repoRoot, 'packages/artifacts/src/portable.ts'),
    '@keeco/plugins/memory/materials': resolve(
      repoRoot,
      'packages/plugins/src/modules/memory/materials/index.ts'
    ),
    '@keeco/memory/materials': resolve(
      repoRoot,
      'packages/plugins/src/modules/memory/engine/src/materials.ts'
    ),
    '@keeco/plugins/meeting/portable': resolve(
      repoRoot,
      'packages/plugins/src/modules/meeting/portable.ts'
    ),
    '@keeco/contracts/mobile-peer': resolve(repoRoot, 'packages/contracts/src/mobile-peer.ts'),
    '@keeco/connections/portable': resolve(repoRoot, 'packages/connections/src/portable.ts'),
    '@keeco/identity/portable': resolve(repoRoot, 'packages/identity/src/portable.ts'),
    '@keeco/storage/driver': resolve(repoRoot, 'packages/storage/src/driver.ts'),
    '@keeco/ids': resolve(repoRoot, 'packages/ids/src/index.ts'),
    // Phase 5b durable conversation slice: the SAME owner sources, aliased so
    // the bundle never depends on a stale dist build.
    '@keeco/agent-runtime/portable': resolve(repoRoot, 'packages/agent-runtime/src/portable.ts'),
    '@keeco/agent-protocol/platform-facilities': resolve(
      repoRoot,
      'packages/agent-protocol/src/platform-facilities.ts'
    ),
    '@keeco/agent-protocol/tool-media': resolve(
      repoRoot,
      'packages/agent-protocol/src/tool-media.ts'
    ),
    // agent-runtime's context-evidence re-export uses this subpath (NOT the
    // full barrel, which installs the Node platform facilities); pinned to src
    // like every other workspace specifier the bundle reaches.
    '@keeco/agent-protocol/context-evidence': resolve(
      repoRoot,
      'packages/agent-protocol/src/context-evidence.ts'
    ),
    '@keeco/session/portable': resolve(
      repoRoot,
      'packages/plugins/src/modules/sessions/service/src/portable.ts'
    ),
    '@keeco/model-gateway/portable': resolve(repoRoot, 'packages/model-gateway/src/portable.ts'),
    // Phase 5d execution slice: the lane's BARREL specifiers alias to the
    // portable barrels/subset entries too — the Node barrels install Node
    // facility defaults and export the pg/OS-isolated islands the chat closure
    // must never reach. Every mapping below is the SAME owner source Node
    // resolves, minus exactly the Node-only modules (see each portable.ts
    // header for the exclusion proof).
    '@keeco/agent-runtime': resolve(repoRoot, 'packages/agent-runtime/src/portable.ts'),
    '@keeco/agent-protocol': resolve(repoRoot, 'packages/agent-protocol/src/portable.ts'),
    '@keeco/model-gateway': resolve(repoRoot, 'packages/model-gateway/src/portable.ts'),
    // Deep agent-protocol subpaths the portable agent-runtime closure reaches
    // (context/model domain modules — all Node-free). The bare-barrel aliases
    // above PREFIX-match subpaths, so every real subpath import must be pinned
    // here explicitly or it would be rewritten to `<barrel>/<subpath>`.
    '@keeco/agent-protocol/context': resolve(repoRoot, 'packages/agent-protocol/src/context.ts'),
    '@keeco/agent-protocol/context-budget': resolve(
      repoRoot,
      'packages/agent-protocol/src/context-budget.ts'
    ),
    '@keeco/agent-protocol/context-history': resolve(
      repoRoot,
      'packages/agent-protocol/src/context-history.ts'
    ),
    '@keeco/agent-protocol/context-input': resolve(
      repoRoot,
      'packages/agent-protocol/src/context-input.ts'
    ),
    '@keeco/agent-protocol/context-pack': resolve(
      repoRoot,
      'packages/agent-protocol/src/context-pack.ts'
    ),
    '@keeco/agent-protocol/context-references': resolve(
      repoRoot,
      'packages/agent-protocol/src/context-references.ts'
    ),
    '@keeco/agent-protocol/model': resolve(repoRoot, 'packages/agent-protocol/src/model.ts'),
    '@keeco/agent-protocol/model-call-budget': resolve(
      repoRoot,
      'packages/agent-protocol/src/model-call-budget.ts'
    ),
    '@keeco/agent-protocol/model-input-size': resolve(
      repoRoot,
      'packages/agent-protocol/src/model-input-size.ts'
    ),
    '@keeco/model-adapters': resolve(repoRoot, 'packages/model-adapters/src/index.ts'),
    // Deep subpaths the portable agent-runtime closure reaches (exact-match
    // alias semantics — pinned to src like the registry entry above).
    '@keeco/model-adapters/providers/adapter-exchange': resolve(
      repoRoot,
      'packages/model-adapters/src/providers/adapter-exchange.ts'
    ),
    '@keeco/model-adapters/providers/adapter-sandbox': resolve(
      repoRoot,
      'packages/model-adapters/src/providers/adapter-sandbox.ts'
    ),
    '@keeco/model-adapters/providers/generation-parameters': resolve(
      repoRoot,
      'packages/model-adapters/src/providers/generation-parameters.ts'
    ),
    '@keeco/model-adapters/providers/http': resolve(
      repoRoot,
      'packages/model-adapters/src/providers/http.ts'
    ),
    '@keeco/contracts/omniroute/match-setup-provider': resolve(
      repoRoot,
      'packages/contracts/src/omniroute/match-setup-provider.ts'
    ),
    '@keeco/model-adapters/providers/endpoint-base': resolve(
      repoRoot,
      'packages/model-adapters/src/providers/endpoint-base.ts'
    ),
    '@keeco/model-adapters/model-services/compile': resolve(
      repoRoot,
      'packages/model-adapters/src/model-services/compile.ts'
    ),
    '@keeco/model-adapters/providers/parameters': resolve(
      repoRoot,
      'packages/model-adapters/src/providers/parameters.ts'
    ),
    '@keeco/plugins/sessions/mobile': resolve(
      repoRoot,
      'packages/plugins/dist/releases/sessions/dist/mobile.mjs'
    ),
    '@keeco/plugins/documents/portable': resolve(
      repoRoot,
      'packages/plugins/dist/releases/documents/dist/portable.mjs'
    ),
    '@keeco/plugins/documents/mobile': resolve(
      repoRoot,
      'packages/plugins/dist/releases/documents/dist/mobile.mjs'
    ),
    '@keeco/plugins/sessions': resolve(
      repoRoot,
      'packages/plugins/dist/releases/sessions/dist/portable.mjs'
    ),
    '@keeco/plugins/documents': resolve(
      repoRoot,
      'packages/plugins/dist/releases/documents/dist/portable.mjs'
    ),
    '@keeco/plugins/agents': resolve(
      repoRoot,
      'packages/plugins/src/modules/agents/platform/src/portable.ts'
    ),
    '@keeco/plugins/authoring': resolve(
      repoRoot,
      'packages/plugins/src/modules/authoring/creator-receipt.ts'
    ),
    // The document lane needs only the domain types module (DocumentError value
    // + store/attachment TYPES); the full barrel adds the pg store and the
    // Node-crypto host-token module.
    '@keeco/document/portable': resolve(repoRoot, 'packages/document/src/portable.ts'),
    '@keeco/document': resolve(repoRoot, 'packages/document/src/portable.ts'),
    '@keeco/contracts/file-catalog': resolve(repoRoot, 'packages/contracts/src/file-catalog.ts'),
    '@keeco/files': resolve(repoRoot, 'packages/files/src/index.ts'),
    '@keeco/contracts/language-protocol': resolve(
      repoRoot,
      'packages/contracts/src/language-protocol.ts'
    ),
    '@keeco/contracts/base64': resolve(repoRoot, 'packages/contracts/src/base64.ts'),
    // The device-authorization core's pairing-consume schema (zod-only module).
    '@keeco/contracts/connection-transport': resolve(
      repoRoot,
      'packages/contracts/src/connection-transport.ts'
    ),
    '@keeco/execution-plane/portable': resolve(
      repoRoot,
      'packages/execution-plane/src/portable.ts'
    ),
    '@keeco/agent-runtime/graph': resolve(repoRoot, 'packages/agent-runtime/src/graph/portable.ts'),
    // Phase 5d execution lane, same exact-match pinning: the harness's R04
    // ownership/fence vocabulary (portable barrel — the full barrel is the
    // Cordis/v8 harness runtime) and the SQLite RunLedgerPort twin over the
    // same owner file the desktop personal-local host composes.
    '@keeco/harness/portable': resolve(repoRoot, 'packages/harness/src/portable.ts'),
    '@keeco/harness': resolve(repoRoot, 'packages/harness/src/portable.ts'),
    '@keeco/plugin-platform/portable': resolve(
      repoRoot,
      'packages/plugin-platform/src/portable.ts'
    ),
    // The service closure's remaining workspace specifiers, also pinned to src:
    // the pure protocol registry (deep import, NOT the adapter barrel) and the
    // portable contracts/secrets subpaths (workspace exports otherwise resolve
    // to possibly-stale dist builds). The registry specifier is the EXTENSION-
    // LESS subpath the package's "./*" exports map actually defines ("./*" →
    // "./dist/*.js"; a ".js"-suffixed subpath would look for catalog.js.js).
    '@keeco/model-adapters/providers/catalog': resolve(
      repoRoot,
      'packages/model-adapters/src/providers/catalog.ts'
    ),
    '@keeco/contracts/sha256': resolve(repoRoot, 'packages/contracts/src/sha256.ts'),
    '@keeco/contracts/json-domain': resolve(repoRoot, 'packages/contracts/src/json-domain.ts'),
    '@keeco/contracts/utf8': resolve(repoRoot, 'packages/contracts/src/utf8.ts'),
    // Phase 5d canonical submission parser: the chat entry validates inputs
    // against the SAME zod contract the desktop API route uses. Its closure is
    // zod + relative contracts modules (external-agents/projects/session-document/
    // execution-options/session-plugins/session-connectors/session) — all
    // Node-free, resolved from the pinned source below.
    '@keeco/contracts/session-inputs': resolve(
      repoRoot,
      'packages/contracts/src/session-inputs.ts'
    ),
    '@keeco/secrets/portable': resolve(repoRoot, 'packages/secrets/src/portable.ts'),
    ...harnessAliases(repoRoot)
  };
}
