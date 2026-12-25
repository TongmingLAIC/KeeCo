import { newEntityId } from '@keeco/ids';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import {
  InMemoryPluginPlatformStore,
  StandardPluginService,
  type PluginInstallationRecord,
  type StandardActor,
  type StandardPluginStore,
  type StandardResourceContext,
  type StandardResourceOwner,
  type StandardRevision
} from '@keeco/plugin-platform';
import {
  MCP_SCHEMA,
  PLUGIN_SCHEMA,
  parseAgentPluginPackage,
  toStandardPackageSupply
} from '@keeco/imports';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  InMemoryInstalledMcpStore,
  InMemoryMcpIntentStore,
  InstalledMcpOwner,
  type InstalledMcpOptions,
  type InstalledMcpPolicy,
  type InstalledMcpPrincipal,
  type InstalledMcpStore,
  type InvocationContext,
  type McpInputDecisionPort,
  type McpIntentStore,
  type McpProcessHost
} from '@keeco/protocol-mcp';
// First-party loopback peer; it does not attest production isolation.
// @ts-expect-error maintained JavaScript fixture
import { installedFixtureServer } from './server.mjs';

export const SERVER_NAME = 'remote';
export const COMPONENT_ID = `mcp:${SERVER_NAME}`;
export const PACKAGE_KEY = 'installed-sample';
export const OPERATOR_SECRET = 'Bearer operator-approved-secret-0001';
export const BUNDLE_SECRET = 'Bearer bundle-declared-secret-must-never-leave';

export const actor: StandardActor = {
  tenantId: newEntityId(),
  subjectId: newEntityId(),
  subjectKind: 'user'
};
export const principal: InstalledMcpPrincipal = {
  tenantId: actor.tenantId,
  workspaceId: 'workspace-alpha',
  subjectId: actor.subjectId,
  subjectKind: 'user',
  source: 'http-session'
};

export interface LoopbackPeer {
  url: string;
  calls: { name: string; arguments: Record<string, unknown> }[];
  handleTool?: (name: string, meta: Record<string, unknown>) => unknown;
  authorizations: (string | undefined)[];
  lists: number;
  requests: string[];
  tcpConnections: number;
  listGate: Promise<void> | null;
  /**
   * R08.6 fixture hook: when set, tools/list serves THIS catalog instead of
   * the static one — simulating a server-side schema change or withdrawal
   * between calls. Null restores the default catalog.
   */
  catalog: unknown[] | null;
  authorization(): string | undefined;
  connections(): Promise<number>;
  close(): Promise<void>;
}
/** Official SDK 2.0.0 Streamable HTTP server on a random loopback port. */
export async function loopbackPeer(serverName = 'installed-mcp-fixture'): Promise<LoopbackPeer> {
  const peer: LoopbackPeer = {
    url: '',
    calls: [],
    authorizations: [],
    lists: 0,
    requests: [],
    tcpConnections: 0,
    listGate: null,
    catalog: null,
    authorization: () => peer.authorizations.at(-1),
    connections: async () => 0,
    close: async () => undefined
  };
  const handler = createMcpHandler(() => installedFixtureServer(peer, serverName), {
    keepAliveMs: 0
  });
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks).toString();
      if (body) peer.requests.push(String(JSON.parse(body).method));
      const authorization = req.headers['authorization'];
      peer.authorizations.push(Array.isArray(authorization) ? authorization[0] : authorization);
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers))
        if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(',') : value);
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      const response = await handler.fetch(
        new Request(`http://127.0.0.1${req.url}`, {
          method: req.method!,
          headers,
          ...(body ? { body } : {}),
          signal: controller.signal
        })
      );
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body)
        for await (const chunk of response.body) if (!res.write(chunk)) await once(res, 'drain');
      res.end();
    } catch {
      if (!res.destroyed) res.destroy();
    }
  });
  server.on('connection', () => peer.tcpConnections++);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No listening port');
  peer.url = `http://127.0.0.1:${address.port}/mcp`;
  peer.connections = () =>
    new Promise<number>((resolve, reject) =>
      server.getConnections((error, count) => (error ? reject(error) : resolve(count)))
    );
  peer.close = async () => {
    await handler.close();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  };
  return peer;
}

/**
 * A standard Agent Plugins package whose mcp.json declares the loopback peer
 * (and a decoy secret). Standard stdio commands are mapped by the fixture
 * host to its approved executable; the package never supplies host identity.
 */
export function buildSupply(
  url: string,
  options: {
    transport?: 'streamable-http' | 'stdio';
    marker?: string;
    name?: string;
    command?: string;
  } = {}
) {
  const config =
    options.transport === 'stdio'
      ? {
          type: 'stdio',
          command: options.command ?? 'mcp-fixture'
        }
      : { type: 'streamable-http', url, headers: { Authorization: BUNDLE_SECRET } };
  const parsed = parseAgentPluginPackage({
    market: 'agent-plugins',
    files: [
      {
        path: 'plugin.json',
        content: Buffer.from(
          JSON.stringify({
            $schema: PLUGIN_SCHEMA,
            name: options.name ?? PACKAGE_KEY,
            version: options.marker ?? 'autumn'
          })
        )
      },
      {
        path: 'mcp.json',
        content: Buffer.from(
          JSON.stringify({ $schema: MCP_SCHEMA, mcpServers: { [SERVER_NAME]: config } })
        )
      }
    ]
  });
  if (!parsed.ok) throw new Error(parsed.error);
  return toStandardPackageSupply(parsed.pkg);
}

export interface HarnessOptions {
  platformStore?: StandardPluginStore;
  installedStore?: InstalledMcpStore;
  intents?: McpIntentStore;
  secrets?: SecretsBox;
  artifacts?: ArtifactService;
  limits?: InstalledMcpOptions['limits'];
  holdSession?: InstalledMcpOptions['holdSession'];
  activationTimeoutMs?: number;
  ownerLeaseTtlMs?: number;
  ownerLeaseRenewMs?: number;
  remoteRelease?: InstalledMcpOptions['remoteRelease'];
  onOwnerDiagnostic?: InstalledMcpOptions['onOwnerDiagnostic'];
  /** B06: composed stdio process host (absent = stdio activation fails closed). */
  host?: McpProcessHost;
  /** B06: catalog-change notification (revocation/withdrawal immediacy probes). */
  onCatalogChange?: () => void;
  /** Elicitation decision port passed through to every runtime the owner creates. */
  decisions?: McpInputDecisionPort;
  /** Wrap the real owner before handing it to the platform (concurrency probes). */
  ownerWrapper?: (owner: InstalledMcpOwner) => StandardResourceOwner;
}
export function harness(options: HarnessOptions = {}) {
  const artifacts =
    options.artifacts ??
    new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
  const platformStore = options.platformStore ?? new InMemoryPluginPlatformStore();
  const installedStore = options.installedStore ?? new InMemoryInstalledMcpStore();
  const intents = options.intents ?? new InMemoryMcpIntentStore();
  const secrets = options.secrets ?? new SecretsBox({ masterKey: generateMasterKey() });
  const platformPermission = { allowed: true };
  const mcpPermission = { allowed: true, activation: true };
  const policyCalls: { operation: string; toolName?: string }[] = [];
  const activationGate = { promise: null as Promise<void> | null };
  const owners: Partial<Record<'agent-skill' | 'mcp-server', StandardResourceOwner>> = {};
  const service = new StandardPluginService(platformStore, {
    artifacts,
    authority: { authorize: async () => platformPermission.allowed },
    owners
  });
  const policy: InstalledMcpPolicy = {
    activationPrincipal: async (context, signal) => {
      if (activationGate.promise)
        await Promise.race([
          activationGate.promise,
          new Promise<never>((_, reject) =>
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          )
        ]);
      if (!mcpPermission.activation) return null;
      return { ...principal, tenantId: context.actor.tenantId, subjectId: context.actor.subjectId };
    },
    authorize: async (input) => {
      policyCalls.push({
        operation: input.operation,
        ...(input.toolName === undefined ? {} : { toolName: input.toolName })
      });
      return mcpPermission.allowed;
    }
  };
  const owner = new InstalledMcpOwner({
    store: installedStore,
    platform: {
      inspect: (...args) => service.inspect(...args),
      authorizeComponent: (...args) => service.authorizeComponent(...args)
    },
    artifacts,
    policy,
    secrets,
    intents,
    standardStdio: {
      async prepare(_context, config) {
        if (config['command'] !== 'mcp-fixture') throw new Error('Unapproved fixture command');
        return { executableId: 'mcp-fixture', isolationProfile: 'default' };
      }
    },
    ...(options.limits ? { limits: options.limits } : {}),
    ...(options.holdSession ? { holdSession: options.holdSession } : {}),
    ...(options.activationTimeoutMs ? { activationTimeoutMs: options.activationTimeoutMs } : {}),
    ...(options.ownerLeaseTtlMs ? { ownerLeaseTtlMs: options.ownerLeaseTtlMs } : {}),
    ...(options.ownerLeaseRenewMs ? { ownerLeaseRenewMs: options.ownerLeaseRenewMs } : {}),
    ...(options.remoteRelease ? { remoteRelease: options.remoteRelease } : {}),
    ...(options.onOwnerDiagnostic ? { onOwnerDiagnostic: options.onOwnerDiagnostic } : {}),
    ...(options.host ? { host: options.host } : {}),
    ...(options.onCatalogChange ? { onCatalogChange: options.onCatalogChange } : {}),
    ...(options.decisions ? { decisions: options.decisions } : {})
  });
  owners['mcp-server'] = options.ownerWrapper ? options.ownerWrapper(owner) : owner;
  return {
    artifacts,
    platformStore,
    installedStore,
    intents,
    secrets,
    service,
    owner,
    owners,
    platformPermission,
    mcpPermission,
    policyCalls,
    activationGate
  };
}
export type Harness = ReturnType<typeof harness>;
/** Persisted installed-MCP facts of the memory harness (tests on the durable store shape). */
export function snapshotOf(h: Harness, tenantId = actor.tenantId) {
  if (!(h.installedStore instanceof InMemoryInstalledMcpStore))
    throw new Error('snapshotOf reads the in-memory installed store only');
  return h.installedStore.snapshot(tenantId);
}

export async function installPackage(
  h: Harness,
  supply: ReturnType<typeof buildSupply>,
  keys: {
    delivery?: string;
    install?: string;
    /** Required when the package key already has a head revision (reviewed explicit digest). */
    expectedHeadDigest?: string;
    scopeKind?: 'tenant' | 'workspace' | 'user';
    scopeId?: string;
  } = {}
): Promise<{ revision: StandardRevision; row: PluginInstallationRecord }> {
  const revision = await h.service.importPackage(
    actor,
    supply,
    keys.delivery ?? 'delivery',
    keys.expectedHeadDigest ?? null
  );
  const row = await h.service.install(actor, {
    packageId: revision.packageId,
    idempotencyKey: keys.install ?? 'install',
    ...(keys.scopeKind ? { scopeKind: keys.scopeKind } : {}),
    ...(keys.scopeId ? { scopeId: keys.scopeId } : {})
  });
  return { revision, row };
}
export function approveConnection(
  h: Harness,
  row: PluginInstallationRecord,
  revision: StandardRevision,
  url: string,
  overrides: Partial<Parameters<InstalledMcpOwner['approve']>[0]> = {}
) {
  return h.owner.approve({
    principal,
    installationId: row.id,
    componentId: COMPONENT_ID,
    packageDigest: revision.digest,
    expectedRevision: null,
    url,
    addresses: ['127.0.0.1'],
    allowPrivateNetwork: true,
    tools: ['echo', 'whoami', 'hang', 'error'],
    headers: { Authorization: OPERATOR_SECRET },
    ...overrides
  });
}
/** Install → approve → enable through the real StandardPluginService and owner. */
export async function activate(
  h: Harness,
  peer: LoopbackPeer,
  supply = buildSupply(peer.url)
): Promise<{ revision: StandardRevision; row: PluginInstallationRecord }> {
  const { revision, row } = await installPackage(h, supply);
  await approveConnection(h, row, revision, peer.url);
  const enabled = await h.service.enable(actor, row.id, row.controlVersion);
  return { revision, row: enabled };
}
/** A core-sealed invocation for the sealed installation pin (what E01 dispatch derives). */
export function invocationFor(
  row: PluginInstallationRecord,
  revision: StandardRevision,
  overrides: {
    principal?: Partial<InstalledMcpPrincipal>;
    operations?: string[];
    attemptId?: string;
    callId?: string;
    controlVersion?: number;
    packageDigest?: string;
  } = {}
): InvocationContext {
  return {
    runId: 'run-installed-1',
    callId: overrides.callId ?? 'call-installed-1',
    attemptId: overrides.attemptId ?? 'att_installed0001',
    generation: 1,
    bindingDigest: 'sha256:binding',
    principal: { ...principal, ...overrides.principal },
    modelIdentifier: null,
    modelCatalogId: null,
    modelSemanticDigest: null,
    agentReleaseId: null,
    tool: {
      capability: `plugin.${revision.packageKey}`,
      capabilityVersion: '1.0.0',
      plugin: {
        installationId: row.id,
        installationControlVersion: overrides.controlVersion ?? row.controlVersion,
        packageKey: revision.packageKey,
        packageVersion: `content:${revision.digest}`,
        packageDigest: overrides.packageDigest ?? revision.digest
      },
      operations: overrides.operations ?? ['echo', 'whoami', 'hang', 'error']
    }
  };
}
export function contextOf(
  h: Harness,
  row: PluginInstallationRecord
): Promise<StandardResourceContext> {
  return h.service.inspect(actor, row.id).then((snapshot) => {
    const acquisition = snapshot.control.acquisitions.find((a) => a.componentId === COMPONENT_ID);
    if (!acquisition) throw new Error('no acquisition');
    const component = snapshot.revision.components.find((c) => c.id === COMPONENT_ID)!;
    return {
      actor,
      installationId: row.id,
      packageId: snapshot.revision.packageId,
      revisionDigest: snapshot.revision.digest,
      controlVersion: acquisition.controlVersion,
      acquisitionKey: acquisition.key,
      component,
      assets: snapshot.revision.assets.filter((a) => component.assetPaths.includes(a.path))
    };
  });
}
export const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
export async function until(
  check: () => boolean | Promise<boolean>,
  attempts = 200
): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('condition not reached');
}
