import { accountAuthority } from './helpers/account-world.js';
import { openIdentityDirectory } from './helpers/identity-directory.js';
import Fastify from 'fastify';
import { agentCardPath } from '@keeco/contracts';
import {
  createMemorySessionCore,
  InMemorySessionStore,
  InMemorySessionAdmission
} from '@keeco/session';
import { registerPublicAgentCards } from '../apps/api/src/a2a-cards.js';
import { SessionA2AProjection } from '../apps/api/src/a2a-session.js';
import type { createSessionGuard } from '../apps/api/src/session-auth.js';
import { recordApprovalFixture } from './helpers/approved-agent-fixture.js';
import { afterEach, describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Context, type Fiber } from '@keeco/cordis';
import { AgentCard, Role, TaskState } from '@a2a-js/sdk';
import type { Task } from '@a2a-js/sdk';
import {
  DefaultRequestHandler,
  InMemoryTaskStore,
  JsonRpcTransportHandler,
  ServerCallContext,
  type AgentExecutor
} from '@a2a-js/sdk/server';
import { ClientFactory, JsonRpcTransportFactory } from '@a2a-js/sdk/client';
import type { Client } from '@a2a-js/sdk/client';
import {
  type SqlServiceAccountStore,
  type ServiceAccountRecord,
  type ServiceAccountWriteInput
} from '@keeco/identity';
import {
  AgentAuthoringService,
  AgentLifecycleService,
  InMemoryAgentPlatformStore
} from '@keeco/agent-platform';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  GatewayKeyService,
  InMemoryGatewayApiKeyStore,
  InMemoryModelCatalogStore,
  ModelCatalogService,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  createDispatchModelClient,
  type CatalogActor
} from '@keeco/model-gateway';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  builtinTestCapabilities
} from '@keeco/agent-runtime';
import {
  A2AOutboundCredentialError,
  A2AOutboundRefusedError,
  A2AUnknownPeerError,
  InMemoryA2APeerApprovalStore,
  InMemoryA2APeerCredentialVault,
  InMemoryA2AProtocolStore,
  peerCredentialBinding,
  type A2ATransportPrincipal
} from '@keeco/protocol-a2a';
import {
  accountAuthorityOf,
  agentPinAuthorityOf,
  executionBindingPlugin,
  modelAuthorityOf,
  serviceAccountLivenessAuthorityOf
} from '../apps/api/src/execution-binding.js';
import { createMachineCredentialAuthority } from '../apps/api/src/protocol-authentication.js';
import {
  defineA2AProductionPlugin,
  defineSecretsBoxPeerCredentials,
  deploymentA2AAuthorization,
  installedAgentCardSource,
  scopeAwarePeerCredentials
} from '../apps/api/src/a2a.js';

/**
 * P25b production wiring: the thin API adapter (apps/api/src/a2a.ts) over
 * REAL domain services — no port doubles on the A2A-facing path:
 *   session cookie → IdentityService → user transport principal →
 *   per-operation authorize (live installation chain, live peer approvals) →
 *   official protocol plugin → AgentRunService with the REAL E01
 *   ExecutionBindingService (identity account + agent-platform release pins +
 *   model-gateway authorized resolution) → dispatch through
 *   createDispatchModelClient to a LOCAL loopback provider.
 *
 * The loopback HTTP provider and the loopback SDK peer are deterministic
 * fixtures (clearly labeled); they stand in for the remote parties only —
 * every KeeCo-side service in between is the production object.
 */

const SCOPE = { tenantId: newEntityId(), workspaceId: 'default' };
const SCOPE_KEY = `${SCOPE.tenantId}/${SCOPE.workspaceId}`;
const ADMIN: CatalogActor = {
  tenantId: SCOPE.tenantId,
  userId: 'admin-1',
  admin: true,
  managementScope: 'platform'
};
const COOKIE_NAME = 'a2a_test_session';

// The spec is a REAL platform spec with an EMPTY graph (graph semantics are
// refused by the resolve chain; the generic loop is what this runtime runs).
// deploymentTarget 'platform' is the honest pin for this deployment profile:
// the trusted in-process target (same as app.ts targets[0]).
const SPEC = {
  apiVersion: 'agent.tlaic.io/v1alpha1',
  kind: 'Agent',
  protocolPolicy: { a2a: true },
  metadata: { key: 'support-bot', name: 'Support Bot', description: 'Production chain probe' },
  instructions: { system: 'You help users.' },
  graph: { nodes: [], controlEdges: [] },
  triggerContract: { triggers: [{ id: 't1', kind: 'conversation' }] },
  executionRequirements: {
    networkPolicy: 'isolated',
    deploymentTarget: 'platform',
    sandboxProvider: ''
  }
};

const DECISION = {
  evidenceSetDigest: `sha256:${'e'.repeat(64)}`,
  waiverSetDigest: `sha256:${'0'.repeat(64)}`,
  policyRevision: 'policy/2026-09',
  attestationKeyId: 'key-2026-09',
  attestation: 'ATTESTED-BY-OPERATOR',
  actor: 'approver-1'
};

interface Captured {
  url: string;
  auth: string | null;
  body: Record<string, unknown>;
}

const openServers: Server[] = [];

function listen(
  handler: (
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse
  ) => void
): Promise<string> {
  const server = createServer(handler);
  openServers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });
  });
}

/** Deterministic loopback openai.chat provider — the model fixture, real HTTP. */
async function loopbackModelProvider(
  reply: string,
  delayMs = 0
): Promise<{ baseUrl: string; requests: Captured[] }> {
  const requests: Captured[] = [];
  const url = await listen((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      requests.push({
        url: request.url ?? '',
        auth: request.headers.authorization ?? null,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
      });
      const answer = (): void => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: reply },
                finish_reason: 'stop'
              }
            ],
            usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
          })
        );
      };
      if (delayMs > 0) setTimeout(answer, delayMs);
      else answer();
    });
  });
  return { baseUrl: `${url}/v1`, requests };
}

/**
 * Official-SDK loopback A2A peer (destination fixture, like the recovery
 * suite). MUTUAL side of the credential contract (review1): the peer enforces
 * the bearer it currently expects and answers anything else with the protocol
 * auth error envelope — a request without the current credential is rejected,
 * never executed.
 */
async function startSdkPeer(expectedAuth: { value: string | null }): Promise<{
  url: string;
  seenAuth: { value: string | null };
  sendMessageCount: { value: number };
  rejected: { value: number };
}> {
  const url = await listen(() => undefined); // reserve the port for the card URLs
  const card = {
    name: 'Peer Agent',
    description: 'Official SDK peer for the production outbound probe',
    version: '1.0.0',
    provider: undefined,
    supportedInterfaces: [
      { url: `${url}/jsonrpc`, protocolBinding: 'JSONRPC', tenant: '', protocolVersion: '1.0' }
    ],
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extendedAgentCard: false,
      extensions: []
    },
    securitySchemes: {},
    securityRequirements: [],
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [],
    signatures: []
  };
  const seenAuth = { value: null as string | null };
  const sendMessageCount = { value: 0 };
  const rejected = { value: 0 };
  const executor: AgentExecutor = {
    async execute(requestContext, bus) {
      sendMessageCount.value += 1;
      const taskId = requestContext.taskId;
      const contextId = requestContext.contextId;
      const timestamp = new Date().toISOString();
      bus.publish({
        kind: 'task',
        data: {
          id: taskId,
          contextId,
          status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp },
          artifacts: [],
          metadata: {},
          history: [requestContext.userMessage]
        }
      });
      const reply = {
        messageId: `peermsg_${taskId}`,
        contextId,
        taskId,
        role: Role.ROLE_AGENT,
        parts: [
          {
            content: { $case: 'text' as const, value: 'peer completed the task' },
            metadata: undefined,
            filename: '',
            mediaType: ''
          }
        ],
        metadata: {},
        extensions: [],
        referenceTaskIds: []
      };
      bus.publish({
        kind: 'statusUpdate',
        data: {
          taskId,
          contextId,
          status: { state: TaskState.TASK_STATE_COMPLETED, message: reply, timestamp },
          metadata: undefined
        }
      });
      bus.finished();
    },
    // SDK 1.2.0 executor contract: cancelTask(taskId, bus). This executor
    // completes instantly; cancelling it is a no-op.
    cancelTask: async () => {}
  };
  const handler = new DefaultRequestHandler(
    AgentCard.fromJSON(card),
    new InMemoryTaskStore(),
    executor
  );
  const transport = new JsonRpcTransportHandler(handler);
  const server = openServers.pop();
  if (!server) throw new Error('peer port reservation lost');
  openServers.push(server);
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    void (async () => {
      seenAuth.value = req.headers.authorization ?? null;
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const bodyText = Buffer.concat(chunks).toString('utf8');
      // The peer enforces its CURRENT expectation — the same auth envelope the
      // KeeCo bridge itself uses for unauthenticated callers.
      if ((req.headers.authorization ?? null) !== expectedAuth.value) {
        rejected.value += 1;
        let id: unknown = null;
        try {
          id = (JSON.parse(bodyText) as { id?: unknown })['id'] ?? null;
        } catch {
          // keep the null id — the envelope still carries the auth code
        }
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            error: { code: -32091, message: 'authentication required' }
          })
        );
        return;
      }
      const reply = await transport.handle(bodyText, new ServerCallContext({ state: new Map() }));
      if (reply && typeof (reply as { next?: unknown })['next'] === 'function') {
        res.writeHead(500).end('streaming not expected on this peer');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
    })().catch((error) => {
      res.writeHead(500).end(String(error));
    });
  });
  return { url, seenAuth, sendMessageCount, rejected };
}

// ---- production harness ------------------------------------------------------

interface ProductionHarness {
  readonly base: string;
  readonly identity: { resolveSession: ReturnType<typeof createSessionGuard>['resolve'] };
  readonly lifecycle: AgentLifecycleService;
  readonly runStore: InMemoryRunStore;
  readonly protocolStore: InMemoryA2AProtocolStore;
  readonly peerApprovals: InMemoryA2APeerApprovalStore;
  readonly peerCredentials: ReturnType<typeof defineSecretsBoxPeerCredentials>;
  readonly peerCredentialVault: InMemoryA2APeerCredentialVault;
  readonly peerCredentialBox: SecretsBox;
  readonly managementGrants: Set<string>;
  readonly provider: { baseUrl: string; requests: Captured[] };
  readonly owner: { id: string; email: string };
  readonly peerUser: { id: string; email: string };
  readonly agentId: string;
  readonly releaseId: string;
  readonly cordis: Context;
  /** REAL service-account store + authority (identity C1) behind machine auth. */
  readonly serviceAccounts: SqlServiceAccountStore;
  /** REAL gateway key authority (model-gateway C2) behind machine auth. */
  readonly gatewayKeys: GatewayKeyService;
  readonly gatewayKeyStore: InMemoryGatewayApiKeyStore;
  login(email: string, password: string): Promise<string>;
  /** Creates an ACTIVE service account owned by the owner user (≠ service). */
  createServiceAccount(
    input: Partial<ServiceAccountWriteInput> & { readonly name: string }
  ): Promise<ServiceAccountRecord>;
  /** Full-facts update through the real store transaction (e.g. disable). */
  updateServiceAccount(id: string, input: ServiceAccountWriteInput): Promise<ServiceAccountRecord>;
  close(): Promise<void>;
}

async function startProductionHarness(
  options: {
    modelDelayMs?: number;
    a2a?: boolean;
    sharedSessions?: InMemorySessionStore;
    sessionAdmission?: InMemorySessionAdmission;
  } = {}
): Promise<ProductionHarness> {
  // 1. REAL identity: users + sessions of this deployment's tenant, plus the
  //    REAL service-account domain (identity C1) machine callers resolve to.
  const authCleanup: (() => Promise<unknown>)[] = [];
  pendingAuthCleanup.push(authCleanup);
  const {
    identity: directory,
    accounts,
    guard
  } = await accountAuthority(authCleanup, SCOPE.tenantId);
  const identity = { resolveSession: guard.resolve };
  const identityDirectory = await openIdentityDirectory();
  authCleanup.push(() => identityDirectory.close());
  const owner = await directory.createUser({
    email: 'owner@example.com',
    displayName: 'Owner',
    password: 'owner-password-1'
  });
  const peerUser = await directory.createUser({
    email: 'peer-user@example.com',
    displayName: 'Peer User',
    password: 'peer-user-password-1'
  });
  for (const user of [owner, peerUser])
    await identityDirectory.seedUser({ id: user.id, tenantId: SCOPE.tenantId, email: user.email });
  const serviceAccounts = identityDirectory.serviceAccounts;
  const serviceAccountAuthority = {
    read: (query: {
      readonly tenantId: string;
      readonly subjectId: string;
      readonly workspaceId?: string;
    }) => serviceAccounts.readPrincipal(query)
  };
  // REAL gateway key authority (model-gateway C2) with the account-liveness
  // reader wired: a bound key whose account dies fails the NEXT verification.
  const gatewayKeyStore = new InMemoryGatewayApiKeyStore();
  const gatewayKeys = new GatewayKeyService(gatewayKeyStore, {
    accounts: {
      isAccountActive: async (tenantId, serviceAccountId) => {
        const account = await serviceAccountAuthority.read({
          tenantId,
          subjectId: serviceAccountId
        });
        return account !== null && account.status === 'active';
      }
    }
  });

  // 2. REAL publication chain: author → candidate → attested approval →
  //    revision → release → installation (the exact lifecycle services the
  //    production card source and E01 pins read).
  const platformStore = new InMemoryAgentPlatformStore();
  const authoring = new AgentAuthoringService(platformStore);
  const lifecycle = new AgentLifecycleService(platformStore);
  const { agent } = await authoring.createAgent({
    tenantId: SCOPE.tenantId,
    name: 'Support Bot',
    actor: 'author-1',
    spec: {
      ...SPEC,
      protocolPolicy: {
        a2a: options.a2a ?? true,
        ...(options.sharedSessions ? { publicCard: true } : {})
      }
    }
  });
  const { candidate } = await lifecycle.createCandidate({
    tenantId: SCOPE.tenantId,
    agentId: agent.id,
    requiredSuites: ['suite-smoke'],
    actor: 'author-1'
  });
  const { revision } = await recordApprovalFixture(platformStore, lifecycle, {
    tenantId: SCOPE.tenantId,
    candidateId: candidate.id,
    outcome: 'approved',
    ...DECISION
  });
  if (!revision) throw new Error('approval must mint a revision');
  const { release } = await lifecycle.publishRelease({
    tenantId: SCOPE.tenantId,
    agentId: agent.id,
    revisionId: revision.id,
    channel: 'stable',
    releaseNotes: 'production chain probe',
    actor: 'publisher-1'
  });
  await lifecycle.install({
    tenantId: SCOPE.tenantId,
    agentId: agent.id,
    releaseId: release.id,
    actor: 'operator-1'
  });

  // 3. REAL model catalog + credential boundary; the loopback provider is
  //    the deterministic fixture standing in for the remote vendor.
  const provider = await loopbackModelProvider('production-chain-reply', options.modelDelayMs ?? 0);
  const catalogStore = new InMemoryModelCatalogStore();
  const catalogCredentials = new ProviderCredentialResolver(
    new SecretsBox({ masterKey: generateMasterKey() }) // generated TEST key, never a real secret
  );
  const catalog = new ModelCatalogService(
    catalogStore,
    catalogCredentials,
    new ProviderProbe({ store: catalogStore, credentials: catalogCredentials, fetchImpl: fetch }),
    new TenantScopeModelAccessPolicy(catalogStore)
  );
  const createdProvider = await catalog.createProvider(ADMIN, {
    providerKey: 'loopback-a2a',
    name: 'Loopback',
    baseUrl: provider.baseUrl,
    apiKey: 'sk-test-fixture-0001', // fixture key, sealed below
    rpmLimit: null,
    tpmLimit: null
  });
  await catalog.createModel(ADMIN, {
    providerId: createdProvider.id,
    modelId: 'gpt-loopback',
    legacyModelIds: [],
    upstreamModelId: 'gpt-loopback-upstream',
    name: 'Loopback',
    protocol: 'openai.chat'
  });

  // 4. E01 execution binding over the REAL adapters from execution-binding.ts,
  //    mounted on an official Cordis context exactly like app.ts does.
  const dispatchModel = createDispatchModelClient({
    store: catalogStore,
    policy: new TenantScopeModelAccessPolicy(catalogStore),
    credentials: catalogCredentials,
    fallbackPrincipal: { tenantId: SCOPE.tenantId, userId: 'worker-1' },
    resolveDefaultIdentifier: async (store) => {
      const models = await store.listModels(SCOPE.tenantId, {
        ownerUserId: null,
        status: 'enabled'
      });
      const first = models[0];
      if (!first) throw new Error('no enabled platform model in the harness catalog');
      return first.modelId;
    }
  });
  const targets = [new LocalTrustedTarget(dispatchModel, builtinTestCapabilities())];
  const cordis = new Context();
  const bindingFiber: Fiber = cordis.plugin(executionBindingPlugin, {
    account: accountAuthorityOf(directory),
    agents: agentPinAuthorityOf(lifecycle, null),
    model: modelAuthorityOf(
      catalogStore,
      new TenantScopeModelAccessPolicy(catalogStore),
      catalogCredentials
    ),
    skills: null,
    plugins: null,
    // E01 round-9 landed the C3 services port: REAL service-account
    // liveness from identity + the gateway key store (same composition the
    // root wires in app.ts once P01c services are assembled at bootstrap).
    services: serviceAccountLivenessAuthorityOf(serviceAccountAuthority, gatewayKeyStore),
    targets,
    scope: SCOPE
  });
  await bindingFiber;
  const runStore = new InMemoryRunStore();
  const runService = new AgentRunService({
    store: runStore,
    targets,
    authority: 'a2a-api-production-test',
    scope: SCOPE,
    workerId: 'w1',
    leaseTtlMs: 60_000,
    resolver: cordis.executionBinding,
    revalidator: cordis.executionBinding
  });

  // 5. HTTP listener first (the card base URL embeds the real port), then
  //    the production plugin, then the bridge.
  let bridge:
    | ((req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void)
    | null = null;
  const server = createServer((req, res) => {
    if (bridge) bridge(req, res);
    else {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end('{"jsonrpc":"2.0","id":null,"error":{"code":-32053,"message":"starting"}}');
    }
  });
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/a2a`;

  const protocolStore = new InMemoryA2AProtocolStore();
  const peerApprovals = new InMemoryA2APeerApprovalStore();
  // review1 REAL outbound credential path: the encrypted, scope-owned peer
  // configuration over the EXISTING secrets package (SecretsBox, generated
  // TEST master key — explicit management input fixture, never env/YAML/real
  // secret), managed through a narrow grant-list authority. The grant list is
  // the fixture of the production authority port: per subject, revocable.
  const peerCredentialBox = new SecretsBox({ masterKey: generateMasterKey() });
  const peerCredentialVault = new InMemoryA2APeerCredentialVault();
  const managementGrants = new Set<string>([owner.id]);
  const peerCredentials = defineSecretsBoxPeerCredentials({
    vault: peerCredentialVault,
    box: peerCredentialBox,
    peerApprovals,
    authority: {
      async authorizeCredentialManagement({ subject }) {
        return subject.kind === 'user' && managementGrants.has(subject.id)
          ? { allowed: true }
          : {
              allowed: false,
              reason: 'no credential-management grant for this subject and peer'
            };
      }
    },
    scope: SCOPE
  });
  const a2aFiber: Fiber = cordis.plugin(
    defineA2AProductionPlugin(
      {
        identity,
        lifecycle,
        runService,
        runStore,
        protocolStore,
        peerApprovals,
        scope: SCOPE,
        ...(options.sharedSessions && options.sessionAdmission
          ? {
              sessionProjection: new SessionA2AProjection({
                store: options.sharedSessions,
                admission: options.sessionAdmission
              }),
              mayUseRelease: async (userId, agentId, releaseId) =>
                userId === owner.id && agentId === agent.id && releaseId === release.id
            }
          : {}),
        // REAL machine authentication: the authority re-reads the
        // key store AND the account on every call; the execution-principal
        // mint is the adapter's DEFAULT (E01 http-api-key, no override).
        machine: {
          authority: createMachineCredentialAuthority({
            keys: gatewayKeys,
            accounts: serviceAccountAuthority
          })
        },
        // The REAL unseal port (review1): sealed configuration re-verified
        // against the current approval, opened under the AAD binding. A
        // missing/revoked configuration fails closed BEFORE the ledger.
        unsealPeerCredential: peerCredentials.unseal
      },
      {
        baseUrl: base,
        cookieName: COOKIE_NAME,
        kickExecution: () => void runService.drain(50)
      }
    )
  );
  await a2aFiber;
  await cordis.a2aProtocol.ready(); // published agents loaded before serving
  bridge = cordis.a2aProtocol.httpHandler();

  return {
    base,
    identity,
    lifecycle,
    runStore,
    protocolStore,
    peerApprovals,
    peerCredentials,
    peerCredentialVault,
    peerCredentialBox,
    managementGrants,
    provider,
    owner: { id: owner.id, email: 'owner@example.com' },
    peerUser: { id: peerUser.id, email: 'peer-user@example.com' },
    agentId: agent.id,
    releaseId: release.id,
    cordis,
    serviceAccounts,
    gatewayKeys,
    gatewayKeyStore,
    createServiceAccount(input) {
      return identityDirectory.transactor.within((tx) =>
        serviceAccounts.create({ tenantId: SCOPE.tenantId, ownerUserId: owner.id, ...input }, tx)
      );
    },
    updateServiceAccount(id, input) {
      return identityDirectory.transactor.within((tx) => serviceAccounts.update(id, input, tx));
    },
    async login(email, password) {
      const login = await accounts.login({ email, password, ip: null, userAgent: null });
      if (!login) throw new Error(`test login failed for ${email}`);
      return `${COOKIE_NAME}=${login.token}`;
    },
    async close() {
      await cordis.a2aProtocol.close();
      await runService.drain(10).catch(() => undefined);
      gatewayKeys.close();
      await a2aFiber.dispose();
      await bindingFiber.dispose();
      for (const close of authCleanup.splice(0).reverse()) await close();
    }
  };
}

async function officialClient(
  base: string,
  agentKey: string,
  cookie: string
): Promise<{ client: Client; serviceParameters: Record<string, string> }> {
  const cardRes = await fetch(`${base}/${agentKey}/card.json`, { headers: { cookie } });
  expect(cardRes.status).toBe(200);
  const card = AgentCard.fromJSON(await cardRes.json());
  const factory = new ClientFactory({ transports: [new JsonRpcTransportFactory()] });
  return {
    client: await factory.createFromAgentCard(card),
    serviceParameters: { cookie }
  };
}

/** SDK-client shape (the official client serializes this onto the wire). */
function sendParams(messageId: string, text: string) {
  return {
    tenant: '',
    message: {
      messageId,
      contextId: '',
      taskId: '',
      role: Role.ROLE_USER,
      parts: [
        {
          content: { $case: 'text' as const, value: text },
          metadata: undefined,
          filename: '',
          mediaType: ''
        }
      ],
      metadata: {},
      extensions: [],
      referenceTaskIds: []
    },
    metadata: {},
    configuration: {
      acceptedOutputModes: ['text/plain'],
      taskPushNotificationConfig: undefined,
      returnImmediately: false
    }
  };
}

/**
 * WIRE shape for raw JSON-RPC bodies: the A2A 1.0 proto oneof serializes a
 * text part as {"text": "..."} (same finding as the recovery suite — the
 * internal {content:{$case}} form is the SDK's in-memory shape, not wire).
 */
function wireSendParams(messageId: string, text: string) {
  return {
    tenant: '',
    message: {
      messageId,
      contextId: '',
      taskId: '',
      role: Role.ROLE_USER,
      parts: [{ text }],
      metadata: {},
      extensions: [],
      referenceTaskIds: []
    },
    metadata: {},
    configuration: {
      acceptedOutputModes: ['text/plain'],
      returnImmediately: false
    }
  };
}

/**
 * Raw JSON-RPC call against the bridge. cookie = the session credential;
 * extraHeaders carry the machine bearer (and hostile probe headers) — a
 * bearer call passes cookie as '' so no session rides along.
 */
async function rawRpc(
  base: string,
  agentId: string,
  cookie: string,
  method: string,
  params: unknown,
  extraHeaders: Record<string, string> = {}
): Promise<{ status: number; body: { result?: unknown; error?: { code: number } } }> {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...extraHeaders };
  if (cookie !== '') headers['cookie'] = cookie;
  const res = await fetch(`${base}/${agentId}/jsonrpc`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  });
  return {
    status: res.status,
    body: (await res.json()) as { result?: unknown; error?: { code: number } }
  };
}

const pendingAuthCleanup: Array<Array<() => Promise<unknown>>> = [];
afterEach(async () => {
  for (const group of pendingAuthCleanup.splice(0))
    for (const close of group.splice(0).reverse()) await close();
  await Promise.all(
    openServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        })
    )
  );
});

describe('P25b production A2A adapter: real identity → published agent → E01 run chain', () => {
  it('gates public cards on the installed release and checks the recipient grant on every send', async () => {
    const platform = new InMemoryAgentPlatformStore();
    const lifecycle = new AgentLifecycleService(platform);
    const authoring = new AgentAuthoringService(platform);
    const { agent } = await authoring.createAgent({
      tenantId: SCOPE.tenantId,
      actor: 'publisher',
      name: 'Support Bot',
      spec: { ...SPEC, protocolPolicy: { a2a: true, publicCard: true } }
    });
    const source = installedAgentCardSource({ lifecycle, scope: SCOPE });
    const discover = () => source.findPublishedAgent!(agent.id, null);
    expect(await discover()).toBeNull();
    const { candidate } = await lifecycle.createCandidate({
      tenantId: SCOPE.tenantId,
      agentId: agent.id,
      requiredSuites: ['suite-smoke'],
      actor: 'publisher'
    });
    const { revision } = await recordApprovalFixture(platform, lifecycle, {
      tenantId: SCOPE.tenantId,
      candidateId: candidate.id,
      outcome: 'approved',
      ...DECISION
    });
    if (!revision) throw new Error('expected approved revision');
    const personal = await lifecycle.publishRelease({
      tenantId: SCOPE.tenantId,
      agentId: agent.id,
      revisionId: revision.id,
      channel: 'stable',
      audience: 'personal',
      actor: 'publisher'
    });
    await lifecycle.install({
      tenantId: SCOPE.tenantId,
      agentId: agent.id,
      releaseId: personal.release.id,
      actor: 'publisher'
    });
    expect(await discover()).toMatchObject({ publicCard: false });
    const { release } = await lifecycle.publishRelease({
      tenantId: SCOPE.tenantId,
      agentId: agent.id,
      revisionId: revision.id,
      channel: 'stable',
      releaseNotes: '',
      actor: 'publisher'
    });
    expect(await discover()).toMatchObject({ publicCard: false });
    await lifecycle.install({
      tenantId: SCOPE.tenantId,
      agentId: agent.id,
      releaseId: release.id,
      actor: 'publisher'
    });
    expect(await discover()).toMatchObject({ publicCard: true, name: 'Support Bot' });
    const authorized = new Set<string>();
    const policy = deploymentA2AAuthorization({
      scope: SCOPE,
      lifecycle,
      identity: { resolveSession: async () => null },
      peerApprovals: new InMemoryA2APeerApprovalStore(),
      cookieName: COOKIE_NAME,
      trustedOrigins: [],
      mayUseRelease: async (userId, agentId, releaseId) =>
        agentId === agent.id && releaseId === release.id && authorized.has(userId)
    });
    const check = () =>
      policy.authorize(
        { ...SCOPE, kind: 'user', id: 'recipient', authenticatedBy: 'http-session' },
        { kind: 'submit', agentKey: agent.id }
      );
    expect((await check()).allowed).toBe(false);
    authorized.add('recipient');
    expect((await check()).allowed).toBe(true);
    authorized.clear();
    expect((await check()).allowed).toBe(false);
    await lifecycle.setA2ADisabled({
      tenantId: SCOPE.tenantId,
      agentId: agent.id,
      actor: 'publisher',
      disabled: true
    });
    expect(await discover()).toBeNull();
  });
  it('shares one public Agent Card, denies forwarded-link calls, and opens the authorized task in its own Session once', async () => {
    const core = createMemorySessionCore();
    const sessions = new InMemorySessionStore(core);
    const host = await startProductionHarness({
      sharedSessions: sessions,
      sessionAdmission: new InMemorySessionAdmission(core)
    });
    const discovery = Fastify();
    try {
      registerPublicAgentCards(discovery, host.cordis.a2aProtocol.inbound);
      const discover = () => discovery.inject({ url: agentCardPath(host.agentId) });
      const published = await discover();
      expect(published.statusCode).toBe(200);
      expect(published.json()).toMatchObject({
        name: 'Support Bot',
        supportedInterfaces: [{ url: host.base + '/' + host.agentId + '/jsonrpc' }],
        securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } }
      });
      const params = {
        ...wireSendParams('card-first-message', 'Hello from my card'),
        metadata: { 'keeco.openSession': true }
      };
      const send = (cookie: string) =>
        rawRpc(host.base, host.agentId, cookie, 'SendMessage', params);
      expect((await send('')).status).toBe(401);
      expect(
        (await send(await host.login(host.peerUser.email, 'peer-user-password-1'))).status
      ).toBe(403);
      expect(await host.runStore.listRuns(SCOPE, { limit: 10 })).toHaveLength(0);
      const cookie = await host.login(host.owner.email, 'owner-password-1');
      const response = await send(cookie);
      expect(response.body.result).toMatchObject({
        task: { status: { state: 'TASK_STATE_COMPLETED' } }
      });
      const { task } = response.body.result as {
        task: { id: string; metadata: { 'keeco.sessionId': string } };
      };
      expect(await sessions.getSession(SCOPE, task.metadata['keeco.sessionId'])).toMatchObject({
        ownerId: host.owner.id
      });
      expect((await send(cookie)).body.result).toMatchObject({
        task: { id: task.id, metadata: task.metadata }
      });
      expect(await host.runStore.listRuns(SCOPE, { limit: 10 })).toHaveLength(1);
      expect(host.provider.requests).toHaveLength(1);
      await host.lifecycle.setA2ADisabled({
        ...SCOPE,
        agentId: host.agentId,
        actor: host.owner.id,
        disabled: true
      });
      expect((await discover()).statusCode).toBe(404);
      expect((await send(cookie)).status).toBe(403);
    } finally {
      await discovery.close();
      await host.close();
    }
  });

  it('authenticates ONLY real sessions: no cookie, a foreign Origin, or an api key all fail closed', async () => {
    const h = await startProductionHarness();
    try {
      // No cookie at all.
      expect(await h.cordis.a2aProtocol.inbound.cardFor(h.agentId, null, true)).toMatchObject({
        ok: false
      });
      expect((await fetch(`${h.base}/${h.agentId}/card.json`)).status).toBe(401);
      // A session cookie + a FOREIGN Origin never rides onto the bridge.
      const cookie = await h.login(h.owner.email, 'owner-password-1');
      const foreignOrigin = await fetch(`${h.base}/${h.agentId}/card.json`, {
        headers: { cookie, origin: 'http://evil.example' }
      });
      expect(foreignOrigin.status).toBe(401);
      // P01c honesty: a bearer that verifies against NOTHING is not a
      // principal. Machine auth IS wired in this harness (real authority);
      // a fabricated token still fails closed — no session, no service.
      const apiKey = await fetch(`${h.base}/${h.agentId}/card.json`, {
        headers: { authorization: 'Bearer lk_a2a_service_key_0001' }
      });
      expect(apiKey.status).toBe(401);
      // The same cookie with the deployment's own origin passes.
      const own = await fetch(`${h.base}/${h.agentId}/card.json`, {
        headers: { cookie, origin: new URL(h.base).origin }
      });
      expect(own.status).toBe(200);
    } finally {
      await h.close();
    }
  });

  it('a published, INSTALLED agent serves its card and runs a REAL run bound to the session user', async () => {
    const h = await startProductionHarness();
    try {
      const cookie = await h.login(h.owner.email, 'owner-password-1');
      // Card from the real publication chain (no static fixture).
      const cardRes = await fetch(`${h.base}/${h.agentId}/card.json`, { headers: { cookie } });
      expect(cardRes.status).toBe(200);
      const card = (await cardRes.json()) as Record<string, unknown>;
      expect(card['name']).toBe('Support Bot');
      const iface = (card['supportedInterfaces'] as { url: string; protocolBinding: string }[])[0];
      if (!iface) throw new Error('card must project a JSONRPC interface');
      expect(iface.url).toBe(`${h.base}/${h.agentId}/jsonrpc`);

      // Authenticated submit → the REAL E01 chain → the loopback model wire.
      const { client, serviceParameters } = await officialClient(h.base, h.agentId, cookie);
      const task = (await client.sendMessage(sendParams('prod-msg-1', 'run me'), {
        serviceParameters
      })) as Task;
      expect(task.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);

      // The run ledger proves the binding, not just the reply: exactly one
      // run, sealed to the SESSION USER, pinned to the installed release.
      const runs = await h.runStore.listRuns(SCOPE, { limit: 10 });
      expect(runs).toHaveLength(1);
      const run = runs[0];
      expect(run?.status).toBe('succeeded');
      expect(run?.binding?.principal.subject).toEqual({
        kind: 'user',
        id: h.owner.id
      });
      expect(run?.binding?.principal.source).toBe('http-session');
      expect(run?.binding?.agent?.agentId).toBe(h.agentId);
      expect(run?.binding?.agent?.releaseId).toBe(h.releaseId);
      // The model wire really carried the dispatch: one request, on the
      // fixture loopback, with the SEALED provider key.
      expect(h.provider.requests).toHaveLength(1);
      expect(h.provider.requests[0]?.auth).toBe('Bearer sk-test-fixture-0001');

      // Another ACTIVE user of the same tenant never reads the owner's task
      // (production port: subject ownership; the denial is a JSON-RPC error
      // envelope — FORBIDDEN — not an HTTP status, because task-scoped checks
      // live inside the transport handler).
      const otherCookie = await h.login(h.peerUser.email, 'peer-user-password-1');
      const read = await rawRpc(h.base, h.agentId, otherCookie, 'GetTask', {
        tenant: '',
        id: task.id
      });
      expect(read.body.error?.code).toBe(-32091);

      // The OWNER still reads their own task through the same path.
      const ownRead = await rawRpc(h.base, h.agentId, cookie, 'GetTask', {
        tenant: '',
        id: task.id
      });
      expect(ownRead.body.error).toBeUndefined();

      // A second task on a slow provider cancels for real through the bridge.
      const slow = await startProductionHarness({ modelDelayMs: 400 });
      try {
        const slowCookie = await slow.login(slow.owner.email, 'owner-password-1');
        const submitted = await rawRpc(slow.base, slow.agentId, slowCookie, 'SendMessage', {
          ...wireSendParams('prod-msg-cancel', 'cancel me'),
          configuration: {
            acceptedOutputModes: ['text/plain'],
            returnImmediately: true
          }
        });
        const pending = submitted.body.result as { task?: { id?: string } } | undefined;
        const pendingId = pending?.task?.id;
        if (!pendingId) throw new Error('non-blocking submit must return the task');
        const cancel = await rawRpc(slow.base, slow.agentId, slowCookie, 'CancelTask', {
          tenant: '',
          id: pendingId
        });
        expect(cancel.body.error).toBeUndefined();
        const canceledTask = cancel.body.result as { status?: { state?: string } };
        // In-flight cancel observes CANCELED or the honest WORKING snapshot.
        expect(['TASK_STATE_CANCELED', 'TASK_STATE_WORKING']).toContain(canceledTask.status?.state);
      } finally {
        await slow.close();
      }
    } finally {
      await h.close();
    }
  }, 25_000);

  it('revoking the release removes the agent from cards and refuses submissions IMMEDIATELY', async () => {
    const h = await startProductionHarness();
    try {
      const cookie = await h.login(h.owner.email, 'owner-password-1');
      expect(
        (await fetch(`${h.base}/${h.agentId}/card.json`, { headers: { cookie } })).status
      ).toBe(200);
      await h.lifecycle.revokeRelease({
        tenantId: SCOPE.tenantId,
        releaseId: h.releaseId,
        reasonCode: 'production-chain-test',
        actor: 'operator-1'
      });
      // Card: refused by the authorization gate before lookup (no cached publication survives).
      const revokedCard = await fetch(`${h.base}/${h.agentId}/card.json`, { headers: { cookie } });
      expect(revokedCard.status).toBe(403);
      expect(((await revokedCard.json()) as { error?: { message?: string } }).error?.message).toBe(
        'card read forbidden'
      );
      // Submit: refused by the port BEFORE any intent or run exists.
      const res = await rawRpc(
        h.base,
        h.agentId,
        cookie,
        'SendMessage',
        wireSendParams('prod-msg-after-revoke', 'too late')
      );
      expect(res.status).toBe(403);
      expect(res.body.error?.code).toBe(-32091);
      const intents = await h.protocolStore.listInboundIntents({
        peerKey: `${SCOPE_KEY}/user/${h.owner.id}`,
        limit: 10
      });
      expect(intents.filter((i) => i.messageId === 'prod-msg-after-revoke')).toHaveLength(0);
      const runs = await h.runStore.listRuns(SCOPE, { limit: 10 });
      expect(runs).toHaveLength(0);
    } finally {
      await h.close();
    }
  });
});

describe('P25b round-3 machine credentials: REAL service chain over http-api-key', () => {
  it('bearer → card → REAL run (source http-api-key, subject = service) → read → kind isolation → revoke → 401', async () => {
    const h = await startProductionHarness();
    try {
      // The service account: owned by the owner USER for attribution, and the
      // acting subject is the ACCOUNT itself (owner ≠ service, P01c §4).
      const account = await h.createServiceAccount({ name: 'Integration Bot' });
      expect(account.status).toBe('active');
      expect(account.ownerUserId).toBe(h.owner.id);
      expect(account.id).not.toBe(h.owner.id);
      const { key, token } = await h.gatewayKeys.create({
        tenantId: SCOPE.tenantId,
        name: 'a2a integration key',
        scopes: { protocols: ['a2a'] },
        serviceAccountId: account.id
      });
      const bearer = { authorization: `Bearer ${token}` };

      // Card over the machine path: the credential's protocol grant opens it.
      expect((await fetch(`${h.base}/${h.agentId}/card.json`, { headers: bearer })).status).toBe(
        200
      );

      // Submit → the REAL E01 chain, provenance sealed from the auth fact.
      const submitted = await rawRpc(
        h.base,
        h.agentId,
        '',
        'SendMessage',
        wireSendParams('svc-msg-1', 'machine work'),
        bearer
      );
      expect(submitted.status).toBe(200);
      const task = (submitted.body.result as { task?: { id?: string } }).task;
      if (!task?.id) throw new Error('blocking service submit must return the task');
      const serviceTaskId = task.id;

      // The run ledger: exactly one run, sealed to the SERVICE subject with
      // http-api-key provenance (the E01 C3 mint — never the owner, never
      // http-session), pinned to the installed release.
      const runs = await h.runStore.listRuns(SCOPE, { limit: 10 });
      expect(runs).toHaveLength(1);
      expect(runs[0]?.binding?.principal.subject).toEqual({
        kind: 'service',
        id: account.id
      });
      expect(runs[0]?.binding?.principal.source).toBe('http-api-key');
      expect(runs[0]?.binding?.agent?.agentId).toBe(h.agentId);
      // The binding is kind-aware: owner subject = the service account.
      const binding = await h.protocolStore.getTaskBinding(serviceTaskId);
      expect(binding?.ownerSubjectKind).toBe('service');
      expect(binding?.ownerSubjectId).toBe(account.id);
      // The intent's peer key carries the full subject (kind included).
      const intents = await h.protocolStore.listInboundIntents({
        peerKey: `${SCOPE_KEY}/service/${account.id}`,
        limit: 10
      });
      expect(intents.filter((i) => i.messageId === 'svc-msg-1')).toHaveLength(1);
      // The model wire really carried the dispatch with the SEALED provider key.
      expect(h.provider.requests).toHaveLength(1);
      expect(h.provider.requests[0]?.auth).toBe('Bearer sk-test-fixture-0001');

      // The SERVICE reads its own task back (owner by full subject).
      const ownRead = await rawRpc(
        h.base,
        h.agentId,
        '',
        'GetTask',
        { tenant: '', id: serviceTaskId },
        bearer
      );
      expect(ownRead.body.error).toBeUndefined();
      expect(((ownRead.body.result as { status?: { state?: string } }).status ?? {})['state']).toBe(
        'TASK_STATE_COMPLETED'
      );

      // FULL-subject kind isolation over real HTTP: the OWNER USER (same
      // tenant, same workspace) cannot read the service's task, and the
      // service cannot read the owner's task — kind is part of the identity.
      const cookie = await h.login(h.owner.email, 'owner-password-1');
      const userRead = await rawRpc(h.base, h.agentId, cookie, 'GetTask', {
        tenant: '',
        id: serviceTaskId
      });
      expect(userRead.body.error?.code).toBe(-32091);
      const userSubmit = await rawRpc(
        h.base,
        h.agentId,
        cookie,
        'SendMessage',
        wireSendParams('svc-iso-user-1', 'a user task for kind isolation')
      );
      const userTask = (userSubmit.body.result as { task?: { id?: string } }).task;
      if (!userTask?.id) throw new Error('user submit must return the task');
      const serviceReadsUser = await rawRpc(
        h.base,
        h.agentId,
        '',
        'GetTask',
        { tenant: '', id: userTask.id },
        bearer
      );
      expect(serviceReadsUser.body.error?.code).toBe(-32091);

      // KEY REVOCATION: service-bound keys revoke through the governed path
      // (its own production assembly); the durable fact it persists is this
      // row patch, and verify() re-reads the store on every call — so the
      // next request genuinely fails closed through the REAL verifier.
      // Including an idempotent REPLAY of the message that already succeeded
      // (the cached receipt is refused; re-authorization precedes replay).
      const revokedAt = new Date().toISOString();
      await h.gatewayKeyStore.update(SCOPE.tenantId, key.id, {
        status: 'revoked',
        revokedAt,
        updatedAt: revokedAt
      });
      const readAfterRevoke = await rawRpc(
        h.base,
        h.agentId,
        '',
        'GetTask',
        { tenant: '', id: serviceTaskId },
        bearer
      );
      expect(readAfterRevoke.status).toBe(401);
      const replayAfterRevoke = await rawRpc(
        h.base,
        h.agentId,
        '',
        'SendMessage',
        wireSendParams('svc-msg-1', 'machine work'),
        bearer
      );
      expect(replayAfterRevoke.status).toBe(401);

      // ACCOUNT DISABLE: a second key on the same account dies with the
      // account (the authority re-reads it on every call).
      const { token: token2 } = await h.gatewayKeys.create({
        tenantId: SCOPE.tenantId,
        name: 'a2a integration key 2',
        scopes: { protocols: ['a2a'] },
        serviceAccountId: account.id
      });
      expect(
        (
          await fetch(`${h.base}/${h.agentId}/card.json`, {
            headers: { authorization: `Bearer ${token2}` }
          })
        ).status
      ).toBe(200);
      await h.updateServiceAccount(account.id, {
        tenantId: SCOPE.tenantId,
        name: account.name,
        ownerUserId: account.ownerUserId,
        status: 'disabled'
      });
      expect(
        (
          await fetch(`${h.base}/${h.agentId}/card.json`, {
            headers: { authorization: `Bearer ${token2}` }
          })
        ).status
      ).toBe(401);
    } finally {
      await h.close();
    }
  }, 25_000);

  it('service cancel runs through the same authorization on a live task', async () => {
    const slow = await startProductionHarness({ modelDelayMs: 400 });
    try {
      const account = await slow.createServiceAccount({ name: 'Cancel Bot' });
      const { token } = await slow.gatewayKeys.create({
        tenantId: SCOPE.tenantId,
        name: 'cancel key',
        scopes: { protocols: ['a2a'] },
        serviceAccountId: account.id
      });
      const bearer = { authorization: `Bearer ${token}` };
      const submitted = await rawRpc(
        slow.base,
        slow.agentId,
        '',
        'SendMessage',
        {
          ...wireSendParams('svc-cancel-1', 'cancel me'),
          configuration: { acceptedOutputModes: ['text/plain'], returnImmediately: true }
        },
        bearer
      );
      const pending = (submitted.body.result as { task?: { id?: string } }).task;
      if (!pending?.id) throw new Error('non-blocking service submit must return the task');
      const cancel = await rawRpc(
        slow.base,
        slow.agentId,
        '',
        'CancelTask',
        { tenant: '', id: pending.id },
        bearer
      );
      expect(cancel.body.error).toBeUndefined();
      const canceled = cancel.body.result as { status?: { state?: string } };
      expect(['TASK_STATE_CANCELED', 'TASK_STATE_WORKING']).toContain(canceled.status?.state);
      // A session user cannot cancel the service's task either (kind compare).
      const cookie = await slow.login(slow.owner.email, 'owner-password-1');
      const userCancel = await rawRpc(slow.base, slow.agentId, cookie, 'CancelTask', {
        tenant: '',
        id: pending.id
      });
      expect(userCancel.body.error?.code).toBe(-32091);
    } finally {
      await slow.close();
    }
  }, 25_000);

  it('a VALID bearer is not protocol access: no grant → 403, personal key → 401, a2a:true grant shape works', async () => {
    const h = await startProductionHarness();
    try {
      const account = await h.createServiceAccount({ name: 'Gate Bot' });
      // No protocol-use grant: the key verifies, the account is active, the
      // tenant matches — and the A2A endpoint stays CLOSED.
      const { token: noGrant } = await h.gatewayKeys.create({
        tenantId: SCOPE.tenantId,
        name: 'no a2a grant',
        scopes: {},
        serviceAccountId: account.id
      });
      const noGrantCard = await fetch(`${h.base}/${h.agentId}/card.json`, {
        headers: { authorization: `Bearer ${noGrant}` }
      });
      expect(noGrantCard.status).toBe(403);
      const noGrantSubmit = await rawRpc(
        h.base,
        h.agentId,
        '',
        'SendMessage',
        wireSendParams('svc-nogrant-1', 'should not run'),
        { authorization: `Bearer ${noGrant}` }
      );
      expect(noGrantSubmit.status).toBe(403);
      expect(noGrantSubmit.body.error?.code).toBe(-32091);
      const residue = await h.protocolStore.listInboundIntents({
        peerKey: `${SCOPE_KEY}/service/${account.id}`,
        limit: 10
      });
      expect(residue.filter((i) => i.messageId === 'svc-nogrant-1')).toHaveLength(0);
      const runs = await h.runStore.listRuns(SCOPE, { limit: 10 });
      expect(runs).toHaveLength(0);

      // A PERSONAL key (no service account) is a user credential, not a
      // machine credential: refused as unauthenticated.
      const { token: personal } = await h.gatewayKeys.create({
        tenantId: SCOPE.tenantId,
        name: 'personal key',
        userId: h.owner.id
      });
      expect(
        (
          await fetch(`${h.base}/${h.agentId}/card.json`, {
            headers: { authorization: `Bearer ${personal}` }
          })
        ).status
      ).toBe(401);

      // The other accepted grant shape (a2a: true) opens the endpoint.
      const { token: boolGrant } = await h.gatewayKeys.create({
        tenantId: SCOPE.tenantId,
        name: 'boolean grant',
        scopes: { a2a: true },
        serviceAccountId: account.id
      });
      expect(
        (
          await fetch(`${h.base}/${h.agentId}/card.json`, {
            headers: { authorization: `Bearer ${boolGrant}` }
          })
        ).status
      ).toBe(200);
    } finally {
      await h.close();
    }
  });

  it('host context is the SOCKET, never a proxy header: IP allowlist and endpoint scope fail closed', async () => {
    const h = await startProductionHarness();
    try {
      const account = await h.createServiceAccount({ name: 'Pinned Bot' });
      // IP allowlist the loopback socket can never satisfy: a spoofed
      // X-Forwarded-For claiming to satisfy it changes nothing.
      const { token: ipPinned } = await h.gatewayKeys.create({
        tenantId: SCOPE.tenantId,
        name: 'ip pinned',
        scopes: { protocols: ['a2a'], ipAllowlist: ['203.0.113.7'] },
        serviceAccountId: account.id
      });
      const direct = await fetch(`${h.base}/${h.agentId}/card.json`, {
        headers: { authorization: `Bearer ${ipPinned}` }
      });
      expect(direct.status).toBe(401);
      const spoofed = await fetch(`${h.base}/${h.agentId}/card.json`, {
        headers: { authorization: `Bearer ${ipPinned}`, 'x-forwarded-for': '203.0.113.7' }
      });
      expect(spoofed.status).toBe(401); // proxy headers are never facts

      // ENDPOINT scope: a key pinned to other endpoints cannot touch A2A.
      const { token: endpointPinned } = await h.gatewayKeys.create({
        tenantId: SCOPE.tenantId,
        name: 'endpoint pinned',
        scopes: { protocols: ['a2a'], endpoints: ['/api/v1/models'] },
        serviceAccountId: account.id
      });
      expect(
        (
          await fetch(`${h.base}/${h.agentId}/card.json`, {
            headers: { authorization: `Bearer ${endpointPinned}` }
          })
        ).status
      ).toBe(401);

      // Control: the same account with an UNRESTRICTED key still passes —
      // the refusals above came from the narrowings, not the account.
      const { token: open } = await h.gatewayKeys.create({
        tenantId: SCOPE.tenantId,
        name: 'open key',
        scopes: { protocols: ['a2a'] },
        serviceAccountId: account.id
      });
      expect(
        (
          await fetch(`${h.base}/${h.agentId}/card.json`, {
            headers: { authorization: `Bearer ${open}` }
          })
        ).status
      ).toBe(200);
    } finally {
      await h.close();
    }
  });

  it('hides an installed agent and refuses direct invocation when A2A is disabled', async () => {
    const h = await startProductionHarness({ a2a: false });
    try {
      const authorization = deploymentA2AAuthorization({
        identity: h.identity,
        peerApprovals: h.peerApprovals,
        lifecycle: h.lifecycle,
        scope: SCOPE,
        cookieName: COOKIE_NAME,
        trustedOrigins: [new URL(h.base).origin]
      });
      const principal: A2ATransportPrincipal = {
        kind: 'user',
        id: 'author-1',
        ...SCOPE,
        authenticatedBy: 'http-session'
      };
      for (const kind of ['read-card', 'submit'] as const) {
        expect(
          await authorization.authorize(principal, { kind, agentKey: h.agentId })
        ).toMatchObject({ allowed: false, code: 'agent-a2a-disabled' });
      }
      const source = installedAgentCardSource({ lifecycle: h.lifecycle, scope: SCOPE });
      expect(await source.listPublishedAgents(principal)).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it('task ownership compares the FULL subject: same-string id, different kind = two owners', async () => {
    const h = await startProductionHarness();
    try {
      // The deployment port itself (the exact object the bridge consults):
      // a same-string id across kinds is the sharpest probe of the compare.
      const authorization = deploymentA2AAuthorization({
        identity: h.identity,
        peerApprovals: h.peerApprovals,
        lifecycle: h.lifecycle,
        scope: SCOPE,
        cookieName: COOKIE_NAME,
        trustedOrigins: [new URL(h.base).origin]
      });
      const machineFacts = {
        credentialId: 'gwk_fixture_probe',
        scopes: { protocols: ['a2a'] },
        account: {
          id: 'svc-collide',
          status: 'active',
          scopes: [],
          endpointScope: [],
          modelScope: [],
          workspaceScope: [],
          ipAllowlist: []
        }
      };
      const userPrincipal: A2ATransportPrincipal = {
        kind: 'user',
        id: 'svc-collide',
        tenantId: SCOPE.tenantId,
        workspaceId: SCOPE.workspaceId,
        authenticatedBy: 'http-session'
      };
      const servicePrincipal: A2ATransportPrincipal = {
        kind: 'service',
        id: 'svc-collide',
        tenantId: SCOPE.tenantId,
        workspaceId: SCOPE.workspaceId,
        authenticatedBy: 'http-api-key',
        machine: machineFacts
      };
      const userOwned = { kind: 'user' as const, id: 'svc-collide', ...SCOPE };
      const serviceOwned = { kind: 'service' as const, id: 'svc-collide', ...SCOPE };
      // Kind mismatch both ways: not the owner.
      const serviceReadsUserTask = await authorization.authorize(servicePrincipal, {
        kind: 'read-task',
        agentKey: h.agentId,
        owner: userOwned
      });
      expect(serviceReadsUserTask).toMatchObject({ allowed: false, code: 'not-task-owner' });
      const userReadsServiceTask = await authorization.authorize(userPrincipal, {
        kind: 'read-task',
        agentKey: h.agentId,
        owner: serviceOwned
      });
      expect(userReadsServiceTask).toMatchObject({ allowed: false, code: 'not-task-owner' });
      // Same kind: the owner. (id+tenant+workspace all equal here.)
      const ownRead = await authorization.authorize(servicePrincipal, {
        kind: 'read-task',
        agentKey: h.agentId,
        owner: serviceOwned
      });
      expect(ownRead).toEqual({ allowed: true });
      // Tenant/workspace remain parts of the identity too.
      const foreignTenant = await authorization.authorize(servicePrincipal, {
        kind: 'read-task',
        agentKey: h.agentId,
        owner: {
          kind: 'service',
          id: 'svc-collide',
          tenantId: 'other',
          workspaceId: SCOPE.workspaceId
        }
      });
      expect(foreignTenant).toMatchObject({ allowed: false, code: 'not-task-owner' });

      // The execution mapping follows the AUTHENTICATION FACT, and a service
      // kind with a session fact is a contract violation: it throws instead
      // of being relabeled through the session converter.
      expect(() =>
        authorization.executionPrincipalOf({
          ...servicePrincipal,
          authenticatedBy: 'http-session'
        })
      ).toThrow();
    } finally {
      await h.close();
    }
  });
});

describe('P25b production A2A adapter: approved peers as persistent scope facts', () => {
  it('send goes out with the unsealed header; REVOCATION and foreign scopes refuse with zero wire', async () => {
    const h = await startProductionHarness();
    try {
      const expectedAuth = { value: 'Bearer peer-secret-v1' };
      const peer = await startSdkPeer(expectedAuth);
      await h.peerApprovals.approvePeer({
        peerId: 'peer-1',
        tenantId: SCOPE.tenantId,
        workspaceId: SCOPE.workspaceId,
        cardJson: {
          name: 'Peer Agent',
          description: 'loopback SDK peer',
          version: '1.0.0',
          supportedInterfaces: [
            {
              url: `${peer.url}/jsonrpc`,
              protocolBinding: 'JSONRPC',
              tenant: '',
              protocolVersion: '1.0'
            }
          ],
          capabilities: {
            streaming: false,
            pushNotifications: false,
            extendedAgentCard: false,
            extensions: []
          },
          securitySchemes: {},
          securityRequirements: [],
          defaultInputModes: ['text/plain'],
          defaultOutputModes: ['text/plain'],
          skills: [],
          signatures: []
        },
        cardVersion: '1.0.0',
        baseUrl: peer.url,
        // No credential yet: the encrypted configuration below links it.
        credentialRef: null,
        approvedBy: h.owner.id,
        now: new Date()
      });
      // review1 real path: the owner (holding the management grant) seals the
      // outbound header set into the vault; the approval is linked to the
      // configuration's reference.
      const configured = await h.peerCredentials.configure({
        subject: { kind: 'user', id: h.owner.id },
        peerId: 'peer-1',
        headers: { authorization: 'Bearer peer-secret-v1' }
      });
      expect(configured.revision).toBe(1);
      const outbound = h.cordis.a2aProtocol.outbound;
      const ownerPrincipal: A2ATransportPrincipal = {
        kind: 'user',
        id: h.owner.id,
        tenantId: SCOPE.tenantId,
        workspaceId: SCOPE.workspaceId,
        authenticatedBy: 'http-session'
      };
      const foreignPrincipal: A2ATransportPrincipal = {
        kind: 'user',
        id: h.owner.id,
        tenantId: 'another-tenant',
        workspaceId: SCOPE.workspaceId,
        authenticatedBy: 'http-session'
      };

      // A foreign-tenant principal is refused by the PORT at scope-mismatch
      // (before any peer knowledge is even consulted).
      await expect(
        outbound.send({
          peerId: 'peer-1',
          principal: foreignPrincipal,
          messageId: 'prod-out-foreign',
          text: 'not my scope'
        })
      ).rejects.toMatchObject({
        name: 'A2AOutboundRefusedError',
        code: 'outbound-forbidden:scope-mismatch'
      });
      // An in-scope principal naming an UNKNOWN peer is likewise refused by
      // the port — the approval simply does not exist for this scope.
      await expect(
        outbound.send({
          peerId: 'peer-not-approved',
          principal: ownerPrincipal,
          messageId: 'prod-out-unknown',
          text: 'never heard of it'
        })
      ).rejects.toMatchObject({
        name: 'A2AOutboundRefusedError',
        code: 'outbound-forbidden:peer-not-approved'
      });
      expect(peer.sendMessageCount.value).toBe(0); // still zero wire

      // The owner's send goes out with the unsealed header on the wire, and
      // the peer (mutual side) accepts it.
      const sent = await outbound.send({
        peerId: 'peer-1',
        principal: ownerPrincipal,
        messageId: 'prod-out-1',
        text: 'production outbound'
      });
      expect(sent.outcome).toBe('task');
      expect(peer.sendMessageCount.value).toBe(1);
      expect(peer.seenAuth.value).toBe('Bearer peer-secret-v1');
      expect(peer.rejected.value).toBe(0);

      // Revocation is a real-time fact: the very next send is refused by the
      // port with zero new wire requests.
      const revoked = await h.peerApprovals.revokePeer({
        peerId: 'peer-1',
        tenantId: SCOPE.tenantId,
        workspaceId: SCOPE.workspaceId,
        now: new Date()
      });
      expect(revoked).toBe(true);
      await expect(
        outbound.send({
          peerId: 'peer-1',
          principal: ownerPrincipal,
          messageId: 'prod-out-2',
          text: 'after revocation'
        })
      ).rejects.toMatchObject({ name: 'A2AOutboundRefusedError' });
      expect(peer.sendMessageCount.value).toBe(1); // nothing new left the process

      // Per-operation re-authorization covers IDEMPOTENT REPLAYS: resending
      // the SAME messageId that succeeded must be REFUSED, not answered from
      // the earlier accepted intent (an approval revocation must never leave
      // a working replay channel behind).
      await expect(
        outbound.send({
          peerId: 'peer-1',
          principal: ownerPrincipal,
          messageId: 'prod-out-1',
          text: 'production outbound'
        })
      ).rejects.toMatchObject({ name: 'A2AOutboundRefusedError' });
      expect(peer.sendMessageCount.value).toBe(1);
    } finally {
      await h.close();
    }
  });

  it('the scope-aware credential resolver fails closed on drift, revocation and a missing unseal port', async () => {
    const approvals = new InMemoryA2APeerApprovalStore();
    const now = new Date();
    await approvals.approvePeer({
      peerId: 'peer-1',
      tenantId: 'local',
      workspaceId: 'default',
      cardJson: { name: 'P' },
      cardVersion: '1.0.0',
      baseUrl: 'https://approved.example.com',
      credentialRef: 'sealed-ref-1',
      approvedBy: 'user-1',
      now
    });
    const scope = { tenantId: 'local', workspaceId: 'default' };
    const ok = scopeAwarePeerCredentials({
      peerApprovals: approvals,
      unsealPeerCredential: async () => ({ authorization: 'Bearer x' })
    });
    // The happy path resolves through the re-verified record.
    await expect(
      ok.resolveHeaders({
        credentialRef: 'sealed-ref-1',
        peerId: 'peer-1',
        origin: 'https://approved.example.com',
        scope
      })
    ).resolves.toEqual({ authorization: 'Bearer x' });
    // Origin drift: the credential never follows a moved/redirected peer.
    await expect(
      ok.resolveHeaders({
        credentialRef: 'sealed-ref-1',
        peerId: 'peer-1',
        origin: 'https://moved.example.com',
        scope
      })
    ).rejects.toThrow(/pinned to the approved origin/);
    // Reference drift: an approval updated to a new credential invalidates
    // the old decryption path.
    await approvals.updatePeer({
      peerId: 'peer-1',
      tenantId: 'local',
      workspaceId: 'default',
      credentialRef: 'sealed-ref-2',
      now: new Date()
    });
    await expect(
      ok.resolveHeaders({
        credentialRef: 'sealed-ref-1',
        peerId: 'peer-1',
        origin: 'https://approved.example.com',
        scope
      })
    ).rejects.toThrow(/no longer matches/);
    // Foreign scope: no approval, no decryption.
    await expect(
      ok.resolveHeaders({
        credentialRef: 'sealed-ref-2',
        peerId: 'peer-1',
        origin: 'https://approved.example.com',
        scope: { tenantId: 'other', workspaceId: 'default' }
      })
    ).rejects.toThrow(/no live approval/);
    // Missing unseal port (P01c pending): fail closed, never empty headers.
    const sealed = scopeAwarePeerCredentials({
      peerApprovals: approvals,
      unsealPeerCredential: undefined
    });
    await expect(
      sealed.resolveHeaders({
        credentialRef: 'sealed-ref-2',
        peerId: 'peer-1',
        origin: 'https://approved.example.com',
        scope
      })
    ).rejects.toThrow(/fail closed/);
    // Revocation kills the path even with a live unseal port.
    await approvals.revokePeer({
      peerId: 'peer-1',
      tenantId: 'local',
      workspaceId: 'default',
      now: new Date()
    });
    await expect(
      ok.resolveHeaders({
        credentialRef: 'sealed-ref-2',
        peerId: 'peer-1',
        origin: 'https://approved.example.com',
        scope
      })
    ).rejects.toThrow(/no live approval/);
  });

  it('the production factory refuses activation without its required dependencies', () => {
    const runStore = new InMemoryRunStore();
    const protocolStore = new InMemoryA2AProtocolStore();
    const peerApprovals = new InMemoryA2APeerApprovalStore();
    expect(() =>
      defineA2AProductionPlugin(
        {
          identity: undefined as unknown as never,
          lifecycle: undefined as unknown as never,
          runService: undefined as unknown as never,
          runStore,
          protocolStore,
          peerApprovals,
          scope: SCOPE
        },
        { baseUrl: 'http://127.0.0.1:1/a2a', cookieName: COOKIE_NAME }
      )
    ).toThrow(/missing deps: identity, lifecycle, runService/);
    // All dependencies present but no cookie name: still refuses — the
    // session credential source is not optional production config.
    expect(() =>
      defineA2AProductionPlugin(
        {
          identity: { resolveSession: async () => null },
          lifecycle: {} as unknown as AgentLifecycleService,
          runService: {} as unknown as AgentRunService,
          runStore,
          protocolStore,
          peerApprovals,
          scope: SCOPE
        },
        { baseUrl: 'http://127.0.0.1:1/a2a', cookieName: '' }
      )
    ).toThrow(/cookieName is required/);
  });
});

describe('P25b production A2A adapter: encrypted outbound peer credentials (review1)', () => {
  it('configure → seal → rotate → revoke over the real SecretsBox path, with mutual loopback and no plaintext anywhere', async () => {
    const h = await startProductionHarness();
    try {
      const expectedAuth = { value: 'Bearer peer-secret-v1' };
      const peer = await startSdkPeer(expectedAuth);
      await h.peerApprovals.approvePeer({
        peerId: 'peer-cred-1',
        tenantId: SCOPE.tenantId,
        workspaceId: SCOPE.workspaceId,
        cardJson: {
          name: 'Peer Agent',
          description: 'credential lifecycle peer',
          version: '1.0.0',
          supportedInterfaces: [
            {
              url: `${peer.url}/jsonrpc`,
              protocolBinding: 'JSONRPC',
              tenant: '',
              protocolVersion: '1.0'
            }
          ],
          capabilities: {
            streaming: false,
            pushNotifications: false,
            extendedAgentCard: false,
            extensions: []
          },
          securitySchemes: {},
          securityRequirements: [],
          defaultInputModes: ['text/plain'],
          defaultOutputModes: ['text/plain'],
          skills: [],
          signatures: []
        },
        cardVersion: '1.0.0',
        baseUrl: peer.url,
        credentialRef: null,
        approvedBy: h.owner.id,
        now: new Date()
      });
      const ownerSubject = { kind: 'user', id: h.owner.id };
      const ungrantedSubject = { kind: 'user', id: h.peerUser.id };
      const vaultKey = {
        tenantId: SCOPE.tenantId,
        workspaceId: SCOPE.workspaceId,
        peerId: 'peer-cred-1'
      };

      // MANAGEMENT AUTHORIZATION is per subject + approved peer: a user of the
      // SAME deployment tenant without the grant is refused (review1 — tenant
      // membership alone never authorizes credential management).
      await expect(
        h.peerCredentials.configure({
          subject: ungrantedSubject,
          peerId: 'peer-cred-1',
          headers: { authorization: 'Bearer nope' }
        })
      ).rejects.toThrow(/refused for this subject/);
      // A service subject is refused the same way — honest kinds only.
      await expect(
        h.peerCredentials.configure({
          subject: { kind: 'service', id: 'svc-1' },
          peerId: 'peer-cred-1',
          headers: { authorization: 'Bearer nope' }
        })
      ).rejects.toThrow(/refused for this subject/);
      // No live approval for the peer: nothing to configure, fail closed.
      await expect(
        h.peerCredentials.configure({
          subject: ownerSubject,
          peerId: 'peer-never-approved',
          headers: { authorization: 'Bearer nope' }
        })
      ).rejects.toThrow(/no live approval/);

      // CONFIGURE v1: the header set is sealed into the vault under the
      // revision-1 AAD binding and the approval is linked to the reference.
      const v1 = await h.peerCredentials.configure({
        subject: ownerSubject,
        peerId: 'peer-cred-1',
        headers: { authorization: 'Bearer peer-secret-v1' }
      });
      expect(v1.revision).toBe(1);
      const record1 = await h.peerCredentialVault.getCredential(vaultKey);
      if (!record1) throw new Error('credential record must exist after configure');
      // NO PLAINTEXT AT REST: the stored value is ciphertext that only opens
      // under the exact tenant/workspace/peer/origin/ref/revision binding.
      expect(record1.sealedHeaders).not.toContain('peer-secret-v1');
      expect(() => h.peerCredentialBox.decrypt(record1.sealedHeaders)).toThrow();
      expect(() =>
        h.peerCredentialBox.decrypt(
          record1.sealedHeaders,
          peerCredentialBinding({
            ...vaultKey,
            origin: 'https://evil.example',
            credentialRef: record1.credentialRef,
            revision: 1
          })
        )
      ).toThrow();
      expect(() =>
        h.peerCredentialBox.decrypt(
          record1.sealedHeaders,
          peerCredentialBinding({
            ...vaultKey,
            origin: record1.origin,
            credentialRef: record1.credentialRef,
            revision: 2
          })
        )
      ).toThrow();
      expect(
        await h.peerApprovals.getPeerApproval({ peerId: 'peer-cred-1', ...SCOPE })
      ).toMatchObject({ credentialRef: v1.credentialRef });

      // SEND with the sealed credential: the wire carries the unsealed header
      // and the enforcing peer accepts it (mutual agreement on v1).
      const ownerPrincipal: A2ATransportPrincipal = {
        kind: 'user',
        id: h.owner.id,
        tenantId: SCOPE.tenantId,
        workspaceId: SCOPE.workspaceId,
        authenticatedBy: 'http-session'
      };
      const sent1 = await h.cordis.a2aProtocol.outbound.send({
        peerId: 'peer-cred-1',
        principal: ownerPrincipal,
        messageId: 'cred-out-1',
        text: 'sealed credential on the wire'
      });
      expect(sent1.outcome).toBe('task');
      expect(peer.seenAuth.value).toBe('Bearer peer-secret-v1');
      expect(peer.rejected.value).toBe(0);

      // ROTATE to v2 (the peer's admin rotated their expectation too): the
      // next send presents the new header; the old ciphertext is gone AND
      // cannot come back — it was sealed under the revision-1 binding.
      const v2 = await h.peerCredentials.configure({
        subject: ownerSubject,
        peerId: 'peer-cred-1',
        headers: { authorization: 'Bearer peer-secret-v2' }
      });
      expect(v2.revision).toBe(2);
      const record2 = await h.peerCredentialVault.getCredential(vaultKey);
      if (!record2) throw new Error('credential record must exist after rotate');
      expect(record2.sealedHeaders).not.toBe(record1.sealedHeaders);
      expect(record2.sealedHeaders).not.toContain('peer-secret');
      expect(() =>
        h.peerCredentialBox.decrypt(
          record1.sealedHeaders,
          peerCredentialBinding({
            ...vaultKey,
            origin: record2.origin,
            credentialRef: record2.credentialRef,
            revision: record2.revision
          })
        )
      ).toThrow();
      expectedAuth.value = 'Bearer peer-secret-v2';
      const sent2 = await h.cordis.a2aProtocol.outbound.send({
        peerId: 'peer-cred-1',
        principal: ownerPrincipal,
        messageId: 'cred-out-2',
        text: 'after rotation'
      });
      expect(sent2.outcome).toBe('task');
      expect(peer.seenAuth.value).toBe('Bearer peer-secret-v2');

      // MUTUAL enforcement with OUR side stale: the peer moved to v3 while we
      // still present v2 → the peer answers the auth envelope (-32091), the
      // outcome is unknown/auth (never resent), and no token material lands
      // in the ledger's failure detail.
      expectedAuth.value = 'Bearer peer-secret-v3';
      const rejectedSend = await h.cordis.a2aProtocol.outbound.send({
        peerId: 'peer-cred-1',
        principal: ownerPrincipal,
        messageId: 'cred-out-3',
        text: 'peer moved on'
      });
      expect(rejectedSend.outcome).toBe('unknown');
      if (rejectedSend.outcome === 'unknown') expect(rejectedSend.reason).toBe('auth');
      expect(peer.rejected.value).toBe(1);
      const rejectedIntent = await h.protocolStore.getOutboundIntent({
        peerId: 'peer-cred-1',
        messageId: 'cred-out-3',
        scopeKey: `${SCOPE_KEY}/user/${h.owner.id}`
      });
      expect(rejectedIntent).not.toBeNull();
      expect(JSON.stringify(rejectedIntent)).not.toContain('peer-secret');

      // CREDENTIAL REVOCATION: the very next send fails closed BEFORE the
      // ledger (zero new intent rows) and before the wire (zero requests).
      const before = await h.protocolStore.snapshot();
      await h.peerCredentials.revoke({ subject: ownerSubject, peerId: 'peer-cred-1' });
      await expect(
        h.cordis.a2aProtocol.outbound.send({
          peerId: 'peer-cred-1',
          principal: ownerPrincipal,
          messageId: 'cred-out-4',
          text: 'after credential revocation'
        })
      ).rejects.toMatchObject({ name: 'A2AOutboundCredentialError' });
      expect((await h.protocolStore.snapshot()).outboundIntents).toBe(before.outboundIntents);
      expect(peer.sendMessageCount.value).toBe(2); // only the two accepted sends
      expect(peer.rejected.value).toBe(1);

      // With the credential gone, management still requires the CURRENT
      // grant: revoking the grant closes even the owner's management path.
      h.managementGrants.delete(h.owner.id);
      await expect(
        h.peerCredentials.configure({
          subject: ownerSubject,
          peerId: 'peer-cred-1',
          headers: { authorization: 'Bearer peer-secret-v4' }
        })
      ).rejects.toThrow(/refused for this subject/);
    } finally {
      await h.close();
    }
  });

  it('an approval whose credentialRef has NO configuration fails closed pre-wire with zero ledger residue', async () => {
    const h = await startProductionHarness();
    try {
      const peer = await startSdkPeer({ value: 'Bearer expected-but-never-configured' });
      await h.peerApprovals.approvePeer({
        peerId: 'peer-dangling',
        tenantId: SCOPE.tenantId,
        workspaceId: SCOPE.workspaceId,
        cardJson: {
          name: 'Peer Agent',
          description: 'dangling reference peer',
          version: '1.0.0',
          supportedInterfaces: [
            {
              url: `${peer.url}/jsonrpc`,
              protocolBinding: 'JSONRPC',
              tenant: '',
              protocolVersion: '1.0'
            }
          ],
          capabilities: {
            streaming: false,
            pushNotifications: false,
            extendedAgentCard: false,
            extensions: []
          },
          securitySchemes: {},
          securityRequirements: [],
          defaultInputModes: ['text/plain'],
          defaultOutputModes: ['text/plain'],
          skills: [],
          signatures: []
        },
        cardVersion: '1.0.0',
        baseUrl: peer.url,
        // Points at a configuration that was never written (or was dropped):
        // a missing record is a REFUSAL, never an anonymous no-header send.
        credentialRef: 'a2apeercred_missing',
        approvedBy: h.owner.id,
        now: new Date()
      });
      const before = await h.protocolStore.snapshot();
      await expect(
        h.cordis.a2aProtocol.outbound.send({
          peerId: 'peer-dangling',
          principal: {
            kind: 'user',
            id: h.owner.id,
            tenantId: SCOPE.tenantId,
            workspaceId: SCOPE.workspaceId,
            authenticatedBy: 'http-session'
          },
          messageId: 'dangling-1',
          text: 'no configuration behind this reference'
        })
      ).rejects.toMatchObject({ name: 'A2AOutboundCredentialError' });
      expect((await h.protocolStore.snapshot()).outboundIntents).toBe(before.outboundIntents);
      expect(peer.sendMessageCount.value).toBe(0);
      expect(peer.rejected.value).toBe(0); // never even reached the peer
    } finally {
      await h.close();
    }
  });

  it('the SecretsBox credential factory refuses activation without its required dependencies', () => {
    const approvals = new InMemoryA2APeerApprovalStore();
    expect(() =>
      defineSecretsBoxPeerCredentials({
        vault: undefined as unknown as never,
        box: undefined as unknown as never,
        peerApprovals: approvals,
        authority: undefined as unknown as never,
        scope: SCOPE
      })
    ).toThrow(/missing deps: vault, box, authority/);
  });
});

// Keep the imported error classes meaningful for the suite's assertions.
void A2AOutboundRefusedError;
void A2AUnknownPeerError;
void A2AOutboundCredentialError;
