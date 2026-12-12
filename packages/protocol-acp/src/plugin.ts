import { Service, type Context, type Plugin } from '@keeco/cordis';
import type { AgentRunService, RunHistoryReader, RunStore } from '@keeco/agent-runtime';
import type { AcpAdmissionAuthority } from './admission.js';
import type { AcpAuthorizationPort } from './authz.js';
import {
  AcpAgentRole,
  type AcpAgentProfile,
  type AcpAgentRoleConfig,
  type AcpSessionProjection
} from './agent.js';
import {
  AcpClientRole,
  type AcpAgentHostPort,
  type AcpClientRoleConfig,
  type AcpExternalAgentRegistry,
  type AcpWorkspaceGrantProvider
} from './client.js';
import type { AcpPermissionPort } from './permissions.js';
import type { AcpProtocolStore } from './store.js';
import type { AcpObservationSink } from './types.js';

/**
 * Official Cordis plugin for the ACP v1 adapter. BOTH roles live in
 * ONE service; the app bootstrap (not this plugin) creates the Context,
 * process and entrypoints — there is no second Cordis runtime here.
 *
 * Dependency / resource matrix:
 *   BORROWED (owned elsewhere, never closed here):
 *     - ctx (root Context: bootstrap)          - AcpAuthorizationPort (auth ports)
 *     - AcpProtocolStore (memory or PG owner)  - AcpExternalAgentRegistry
 *     - AgentRunService / RunStore       - AcpAgentHostPort (P07 / trusted host)
 *   OWNED (created and released here):
 *     - AcpAgentRole  (admission, per-connection handlers, recovery)
 *     - AcpClientRole (approved-peer host connections)
 *
 * The SDK owns NO execution ledger here: every turn binds to the real
 * agent-runtime run ledger supplied by the composition root.
 */

export interface AcpProtocolPluginConfig {
  readonly agent: Omit<AcpAgentRoleConfig, 'profile' | 'kickExecution'>;
  readonly profile: AcpAgentProfile;
  readonly client: Omit<AcpClientRoleConfig, 'clientInfo'>;
  readonly clientInfo: { readonly name: string; readonly version: string };
  readonly kickExecution?: () => void;
}

export interface AcpProtocolPluginDeps {
  /** REQUIRED: trusted auth port (both roles). */
  readonly authorization: AcpAuthorizationPort;
  /** REQUIRED: protocol fact store (InMemoryAcpProtocolStore or SqlAcpProtocolStore). */
  readonly protocolStore: AcpProtocolStore;
  /** REQUIRED: the real run ledger service. */
  readonly runService: AgentRunService;
  /** REQUIRED: run store for reads/events. */
  readonly runStore: RunStore;
  /**
   * E01 H1 history authority (`createRunHistoryReader(runStore)`): enables
   * multi-turn run-history references and ledger-projected session/load.
   * Absent = single-turn sessions only, loadSession not advertised.
   */
  readonly history?: RunHistoryReader | null;
  /**
   * The runService's tenant/workspace (bootstrap fact, plan §2.4): principals
   * from another scope are refused at the connection door.
   */
  readonly executionScope?: { readonly tenantId: string; readonly workspaceId: string } | null;
  /** Approved external agents for the client role; missing ⇒ client role off. */
  readonly registry?: AcpExternalAgentRegistry;
  /** Host port owning spawned agent processes (P07 isolation or trusted). */
  readonly host?: AcpAgentHostPort;
  /** Business permission decision port; absent ⇒ request_permission denies. */
  readonly permissions?: AcpPermissionPort | null;
  /** C4 admission authority for stdio connections (agent role). */
  readonly admission?: { authority: AcpAdmissionAuthority; required?: boolean } | null;
  /** Per-turn workspace grant provider (client role fs/terminal, P07-L). */
  readonly workspace?: AcpWorkspaceGrantProvider | null;
  /**
   * US11 unified-Session projection (agent role): forwarded into the
   * AcpAgentRole deps — the exact field the A2A plugin's deps interface was
   * missing when its routeRun was silently dropped by a TS excess-property
   * spread bypass, so every new deps field here MUST be forwarded explicitly
   * below and asserted by a plugin-boundary test.
   */
  readonly sessionProjection?: AcpSessionProjection | null;
  readonly observe?: AcpObservationSink | null;
}

export class AcpProtocolService extends Service {
  readonly agentRole: AcpAgentRole;
  readonly clientRole: AcpClientRole | null;
  private closing: Promise<void> | null = null;

  constructor(
    ctx: Context,
    readonly config: AcpProtocolPluginConfig,
    deps: AcpProtocolPluginDeps
  ) {
    super(ctx, 'acpProtocol');
    this.agentRole = new AcpAgentRole({
      authorization: deps.authorization,
      runService: deps.runService,
      runStore: deps.runStore,
      protocolStore: deps.protocolStore,
      ...(deps.history !== undefined ? { history: deps.history } : {}),
      ...(deps.executionScope !== undefined ? { executionScope: deps.executionScope } : {}),
      ...(deps.admission !== undefined ? { admission: deps.admission } : {}),
      ...(deps.sessionProjection !== undefined
        ? { sessionProjection: deps.sessionProjection }
        : {}),
      config: {
        ...config.agent,
        profile: config.profile,
        ...(config.kickExecution !== undefined ? { kickExecution: config.kickExecution } : {})
      },
      ...(deps.observe !== undefined ? { observe: deps.observe } : {})
    });
    this.clientRole = deps.registry
      ? new AcpClientRole({
          authorization: deps.authorization,
          registry: deps.registry,
          protocolStore: deps.protocolStore,
          ...(deps.host !== undefined ? { host: deps.host } : {}),
          ...(deps.permissions !== undefined ? { permissions: deps.permissions } : {}),
          ...(deps.workspace !== undefined ? { workspace: deps.workspace } : {}),
          config: { ...config.client, clientInfo: config.clientInfo },
          ...(deps.observe !== undefined ? { observe: deps.observe } : {})
        })
      : null;
  }

  /** Client half; throws explicitly when the registry was not provided. */
  get client(): AcpClientRole {
    if (!this.clientRole)
      throw new Error('acp protocol plugin: client role is inactive (no external agent registry)');
    return this.clientRole;
  }

  hasClient(): boolean {
    return this.clientRole !== null;
  }

  /**
   * Restart recovery for both roles: settles ledger-bound turns, re-submits
   * crash-window agent turns under their deterministic keys and marks lost
   * client turns unknown. Called by the bootstrap AFTER the stores are ready.
   */
  async recover(): Promise<{
    agent: { resubmitted: number; settled: number; refused: number };
    client: { markedUnknown: number } | null;
  }> {
    const agent = await this.agentRole.recover();
    const client = this.clientRole ? await this.clientRole.recover() : null;
    return { agent, client };
  }

  /**
   * Dispose per the plugin contract: stop admission on both roles, settle
   * in-flight handlers and permission waits, abort OWNED IO (client child
   * trees) and confirm exit — and close NOTHING that is borrowed (run
   * service, stores, pools). Persisted runs are NOT cancelled by dispose.
   * Idempotent.
   */
  async close(): Promise<void> {
    this.closing ??= (async () => {
      await this.agentRole.close();
      if (this.clientRole) await this.clientRole.close();
    })();
    return this.closing;
  }
}

declare module '@keeco/cordis' {
  interface Context {
    acpProtocol: AcpProtocolService;
  }
}

/**
 * Factory: the plugin closes over deployment-provided ports. A missing
 * REQUIRED dependency throws here, refusing activation before anything
 * starts — there is no degraded or anonymous mode.
 */
export function defineAcpProtocolPlugin(
  deps: AcpProtocolPluginDeps,
  config: AcpProtocolPluginConfig
): Plugin.Object<void> {
  const missing: string[] = [];
  if (!deps.authorization) missing.push('authorization');
  if (!deps.protocolStore) missing.push('protocolStore');
  if (!deps.runService) missing.push('runService');
  if (!deps.runStore) missing.push('runStore');
  if (missing.length > 0)
    throw new Error(
      `acp protocol plugin: refusing activation, missing deps: ${missing.join(', ')}`
    );
  return {
    name: 'keeco-protocol-acp',
    apply(ctx) {
      const service = new AcpProtocolService(ctx, config, deps);
      // The teardown RETURNS the close promise: Cordis disposal waits for
      // the owned resources (in-flight turns, child trees, streams) to
      // actually settle — a voided promise would let dispose finish early.
      ctx.effect(() => () => service.close(), 'acp-protocol-cleanup');
    }
  };
}
