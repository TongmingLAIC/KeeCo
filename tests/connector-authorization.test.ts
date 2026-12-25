// T6 连接器授权与首个服务 — unit coverage of the whole connector lane against
// the REAL credential seam, binding authority, run ledger and dispatch target
// (in-memory store): the ConnectionsService lifecycle (账号选择/
// 授权状态/刷新/撤销传播/跨账号误用/退出企业), the AgentSpec strictness guard
// (credentials never ride a spec), the sealed-pin guard in buildExecutionBinding,
// admission refusals through ExecutionBindingAuthority, the end-to-end dispatch
// chain through ConnectorToolTarget (happy echo, revoke propagation, one
// refresh-retry, terminal expiry, §151 cancel), and the http-request adapter's
// parse-level safety envelope. No network and no PostgreSQL here; the Pg
// credential store is exercised by the existing credential seam suites.
import { newEntityId } from '@keeco/ids';
import { randomBytes } from 'node:crypto';
import { Context } from '@keeco/cordis';
import { describe, expect, it } from 'vitest';
import { parseAgentSpec } from '@keeco/agent-platform';
import {
  AgentRunService,
  ExecutionBindingAuthority,
  InMemoryRunStore,
  LocalTrustedTarget,
  buildExecutionBinding,
  type ExecutionBinding,
  type BoundTool,
  type ExecutionTarget,
  type ModelClient
} from '@keeco/agent-runtime';
import {
  ConnectionError,
  ConnectionInvocationService,
  ConnectorRegistry,
  EgressService,
  type ConnectionCoreStore,
  HTTP_REQUEST_CONNECTOR_ID,
  createHttpRequestConnector,
  ConnectionsService,
  TEST_CONNECTOR_ID,
  createInMemoryTestConnector
} from '@keeco/connections';
import { credentialKey, InMemoryCredentialStore } from '@keeco/credentials';
import { AuthorizationPortService, DELEGATION_RESOURCE_TYPE } from '@keeco/identity';
import {
  ConnectorToolTarget,
  createConnectorRunAuthority,
  connectionToolPins,
  parseConnectorCapability,
  resolveSessionConnectors
} from '@keeco/execution-plane';
import { type HostFacts, sessionSubmissionRequestSchema } from '@keeco/contracts';
import { graphDigest, graphPrincipal } from './helpers/graph-bound-fixture.js';
import { runApproval } from './helpers/permission-policy.js';

const TENANT = graphPrincipal.tenantId;
const USER = graphPrincipal.subject.id;
const ACCOUNT = newEntityId();
const accountIds = new Map([[USER, ACCOUNT]]);
const resolveAccountId = async (_tenantId: string, userId: string) => {
  if (!accountIds.has(userId)) accountIds.set(userId, newEntityId());
  return accountIds.get(userId)!;
};
const OTHER_USER = 'colleague-fixture';
const OTHER_TENANT = 'other-tenant-fixture';

async function until(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('condition not reached before timeout');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function isRefusal(value: unknown): value is { reason: string } {
  return typeof value === 'object' && value !== null && 'reason' in value;
}

/** Minimal valid AgentSpec (the lifecycle suite's shape) for strictness tests. */
const SPEC = {
  apiVersion: 'agent.tlaic.io/v1alpha1',
  kind: 'Agent',
  metadata: { key: 'support-bot', name: 'Support Bot' },
  instructions: { system: 'You help users.' },
  graph: { nodes: [{ id: 'start', kind: 'llm', name: 'Start' }], controlEdges: [] },
  triggerContract: { triggers: [{ id: 't1', kind: 'conversation' }] }
};

function domainFixture() {
  const handle = createInMemoryTestConnector();
  const store = new InMemoryCredentialStore();
  const service = new ConnectionsService({
    resolveAccountId,
    store,
    adapters: [handle.adapter]
  });
  const connect = (overrides?: {
    userId?: string;
    tenantId?: string;
    visibility?: 'personal' | 'organization';
    account?: Record<string, unknown>;
  }) =>
    service.connect({
      tenantId: overrides?.tenantId ?? TENANT,
      userId: overrides?.userId ?? USER,
      connectorId: TEST_CONNECTOR_ID,
      visibility: overrides?.visibility ?? 'personal',
      account: { consentCode: 'pair', ...(overrides?.account ?? {}) }
    });
  return { service, handle, connect, store };
}

// ---- Domain lifecycle ----------------------------------------------------------------

describe('connector authorization domain (T6)', () => {
  it('rechecks the legacy operation after awaiting the credential authority', async () => {
    const f = domainFixture();
    const connection = await f.connect();
    const read = f.store.readRecord.bind(f.store);
    f.store.readRecord = async (tenantId, key) => {
      const value = await read(tenantId, key);
      Object.assign(f.handle.adapter, {
        operations: f.handle.adapter.operations.map((operation) =>
          operation.id === 'echo' ? { ...operation, version: '2.0.0' } : operation
        )
      });
      return value;
    };
    await expect(
      f.service.invoke(
        TENANT,
        USER,
        {
          connectorId: TEST_CONNECTOR_ID,
          connectionId: connection.connectionId,
          operations: ['echo']
        },
        'echo',
        { message: 'version race' },
        { operationVersion: '1.0.0' }
      )
    ).rejects.toMatchObject({ code: 'connector_operation_updated' });
    expect(f.handle.controller.invokeCount()).toBe(0);
    f.service.close();
  });

  it('rechecks the sealed organization owner inside the credential refresh lock', async () => {
    const f = domainFixture();
    const auth = await f.connect({ visibility: 'organization' });
    f.handle.controller.rotateTokens();
    const modify = f.store.modifyRecord.bind(f.store);
    f.store.modifyRecord = async (tenant, key, mutate) => {
      await modify(tenant, key, (current) => ({
        ...(current as Record<string, unknown>),
        ownerAccountId: newEntityId()
      }));
      return modify(tenant, key, mutate);
    };
    await expect(
      f.service.invoke(
        TENANT,
        USER,
        {
          connectorId: TEST_CONNECTOR_ID,
          connectionId: auth.connectionId,
          operations: ['echo'],
          expectedOwner: { accountId: ACCOUNT }
        },
        'echo',
        {}
      )
    ).rejects.toMatchObject({ code: 'connector_unauthorized' });
    expect(f.handle.controller.refreshCount()).toBe(0);
    expect(f.handle.controller.invokeCount()).toBe(1);
  });

  it('accepts only a verified local owner mapping for a pre-migration account pin', async () => {
    const f = domainFixture();
    const auth = await f.connect({ visibility: 'organization' });
    const ownerId = newEntityId();
    const device = new ConnectionsService({
      store: f.store,
      adapters: [f.handle.adapter],
      resolveOwnerId: async () => ownerId,
      legacyOwner: (id) => (id === ACCOUNT ? ownerId : null)
    });
    const selection = {
      connectorId: TEST_CONNECTOR_ID,
      connectionId: auth.connectionId,
      operations: ['echo']
    };
    await expect(
      device.authorizeUse(TENANT, USER, { ...selection, expectedOwner: { accountId: ACCOUNT } })
    ).resolves.toMatchObject({ ownerId });
    await expect(
      device.authorizeUse(TENANT, USER, { ...selection, expectedOwner: { accountId: ownerId } })
    ).rejects.toMatchObject({ code: 'connector_unauthorized' });
    await expect(
      f.service.authorizeUse(TENANT, USER, { ...selection, expectedOwner: { ownerId: ACCOUNT } })
    ).rejects.toMatchObject({ code: 'connector_unauthorized' });
  });

  it('rejects nonstandard prefixed connection IDs', async () => {
    const f = domainFixture();
    const view = await f.connect();
    await expect(
      f.service.authorizeUse(TENANT, USER, {
        connectorId: TEST_CONNECTOR_ID,
        connectionId: `ca-${view.connectionId}`,
        operations: ['echo']
      })
    ).rejects.toMatchObject({ code: 'connector_invalid_input' });
  });

  it('connect stores one sealed authorization and returns presence facts only', async () => {
    const f = domainFixture();
    const view = await f.connect();
    expect(view.connectionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(view.connectorId).toBe(TEST_CONNECTOR_ID);
    expect(view.ownerAccountId).toBe(ACCOUNT);
    expect(view.visibility).toBe('personal');
    expect(view.status).toBe('active');
    // Default consent grants the full catalog, bounded by it.
    expect([...view.grantedOperations].sort()).toEqual(['echo', 'submit', 'wait']);
    // The view shape has no credential channel at all.
    expect(Object.keys(view).some((key) => /token|credential|secret/i.test(key))).toBe(false);
    const listed = await f.service.list(TENANT, USER);
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain('test-token');
  });

  it('bounds explicit operation consent by the catalog and refuses unknown operations', async () => {
    const f = domainFixture();
    const narrowed = await f.connect({ account: { operations: ['echo'] } });
    expect(narrowed.grantedOperations).toEqual(['echo']);
    await expect(
      f.connect({ account: { operations: ['echo', 'not-an-operation'] } })
    ).rejects.toMatchObject({ code: 'connector_scope_insufficient' });
    // An empty consent grants nothing and is refused, not defaulted.
    await expect(f.connect({ account: { operations: [] } })).rejects.toMatchObject({
      code: 'connector_scope_insufficient'
    });
  });

  it('refuses consent denial and unknown connectors at connect time', async () => {
    const f = domainFixture();
    await expect(f.connect({ account: { consentCode: 'deny' } })).rejects.toMatchObject({
      code: 'test_consent_denied'
    });
    await expect(
      f.service.connect({
        tenantId: TENANT,
        userId: USER,
        connectorId: 'no-such-connector',
        visibility: 'personal',
        account: {}
      })
    ).rejects.toMatchObject({ code: 'connector_unknown' });
  });

  it('keeps personal connections owner-locked and organization ones tenant-shared', async () => {
    const f = domainFixture();
    const personal = await f.connect();
    const shared = await f.connect({ visibility: 'organization' });
    // 跨账号误用: another member may not resolve the personal row...
    await expect(
      f.service.authorizeUse(TENANT, OTHER_USER, {
        connectorId: TEST_CONNECTOR_ID,
        connectionId: personal.connectionId,
        operations: ['echo']
      })
    ).rejects.toMatchObject({ code: 'connector_unauthorized' });
    // ...but resolves the organization row with facts only.
    const facts = await f.service.authorizeUse(TENANT, OTHER_USER, {
      connectorId: TEST_CONNECTOR_ID,
      connectionId: shared.connectionId,
      operations: ['echo']
    });
    expect(facts.ownerAccountId).toBe(ACCOUNT);
    expect(Object.keys(facts).some((key) => /token|credential/i.test(key))).toBe(false);
    // list(): own rows plus organization rows, presence facts only.
    const mine = await f.service.list(TENANT, USER);
    expect(mine.map((entry) => entry.connectionId).sort()).toEqual(
      [personal.connectionId, shared.connectionId].sort()
    );
    const theirs = await f.service.list(TENANT, OTHER_USER);
    expect(theirs.map((entry) => entry.connectionId)).toEqual([shared.connectionId]);
  });

  it('退出企业: rows never cross tenants and are never deleted or taken over', async () => {
    const f = domainFixture();
    const personal = await f.connect();
    const shared = await f.connect({ visibility: 'organization' });
    // A different tenant sees nothing — the record is tenant-scoped, so a
    // departed member's new principal has no resolution path at all.
    await expect(
      f.service.authorizeUse(OTHER_TENANT, USER, {
        connectorId: TEST_CONNECTOR_ID,
        connectionId: personal.connectionId,
        operations: ['echo']
      })
    ).rejects.toMatchObject({ code: 'connector_not_found' });
    await expect(
      f.service.authorizeUse(OTHER_TENANT, USER, {
        connectorId: TEST_CONNECTOR_ID,
        connectionId: shared.connectionId,
        operations: ['echo']
      })
    ).rejects.toMatchObject({ code: 'connector_not_found' });
    // The owner still resolves both rows — uncallable is not deleted/taken-over.
    await expect(
      f.service.authorizeUse(TENANT, USER, {
        connectorId: TEST_CONNECTOR_ID,
        connectionId: personal.connectionId,
        operations: ['echo']
      })
    ).resolves.toMatchObject({ connectionId: personal.connectionId });
  });

  it('revoke is owner-only, idempotent, and propagates to every later use', async () => {
    const f = domainFixture();
    const view = await f.connect();
    await expect(f.service.disconnect(TENANT, OTHER_USER, view.connectionId)).rejects.toMatchObject(
      {
        code: 'connector_unauthorized'
      }
    );
    const revoked = await f.service.disconnect(TENANT, USER, view.connectionId);
    expect(revoked.status).toBe('revoked');
    // Idempotent re-revoke keeps answering the same terminal fact.
    const again = await f.service.disconnect(TENANT, USER, view.connectionId);
    expect(again.status).toBe('revoked');
    await expect(
      f.service.authorizeUse(TENANT, USER, {
        connectorId: TEST_CONNECTOR_ID,
        connectionId: view.connectionId,
        operations: ['echo']
      })
    ).rejects.toMatchObject({ code: 'connector_revoked' });
    // A revoked authorization never refreshes back to life.
    const refreshed = await f.service.refresh(TENANT, USER, view.connectionId);
    expect(refreshed.status).toBe('revoked');
    expect(f.handle.controller.refreshCount()).toBe(0);
  });

  it('refresh rotates the sealed material under the store lock', async () => {
    const f = domainFixture();
    const view = await f.connect();
    const refreshed = await f.service.refresh(TENANT, USER, view.connectionId);
    expect(refreshed.status).toBe('active');
    expect(f.handle.controller.refreshCount()).toBe(1);
    // Still authorized after the rotation, with facts only.
    await expect(
      f.service.authorizeUse(TENANT, USER, {
        connectorId: TEST_CONNECTOR_ID,
        connectionId: view.connectionId,
        operations: ['echo']
      })
    ).resolves.toMatchObject({
      connectionId: view.connectionId,
      connectorId: TEST_CONNECTOR_ID
    });
  });

  it('a terminal expired refresh ends the authorization for good', async () => {
    const f = domainFixture();
    const view = await f.connect();
    f.handle.controller.expireOnNextRefresh();
    const refreshed = await f.service.refresh(TENANT, USER, view.connectionId);
    expect(refreshed.status).toBe('expired');
    await expect(
      f.service.authorizeUse(TENANT, USER, {
        connectorId: TEST_CONNECTOR_ID,
        connectionId: view.connectionId,
        operations: ['echo']
      })
    ).rejects.toMatchObject({ code: 'connector_expired' });
  });

  it('authorizeUse refuses unknown rows, mismatched pairs, and ungranted operations', async () => {
    const f = domainFixture();
    const view = await f.connect({ account: { operations: ['echo'] } });
    await expect(
      f.service.authorizeUse(TENANT, USER, {
        connectorId: TEST_CONNECTOR_ID,
        connectionId: '019a1234-1234-7123-8123-123456789abc',
        operations: ['echo']
      })
    ).rejects.toMatchObject({ code: 'connector_not_found' });
    // The authorization exists but belongs to another connector id.
    await expect(
      f.service.authorizeUse(TENANT, USER, {
        connectorId: 'http-request',
        connectionId: view.connectionId,
        operations: ['get']
      })
    ).rejects.toMatchObject({ code: 'connector_unknown' });
    // 范围不足: the consent set is the whole truth.
    await expect(
      f.service.authorizeUse(TENANT, USER, {
        connectorId: TEST_CONNECTOR_ID,
        connectionId: view.connectionId,
        operations: ['submit']
      })
    ).rejects.toMatchObject({ code: 'connector_scope_insufficient' });
  });

  it('the service constructor refuses malformed adapter catalogs', () => {
    const dotted = { ...createInMemoryTestConnector().adapter, id: 'not.allowed' };
    expect(
      () =>
        new ConnectionsService({
          resolveAccountId,
          store: new InMemoryCredentialStore(),
          adapters: [dotted]
        })
    ).toThrow(ConnectionError);
    const base = createInMemoryTestConnector().adapter;
    const duplicated = {
      ...base,
      operations: [...base.operations, base.operations[0]!]
    };
    expect(
      () =>
        new ConnectionsService({
          resolveAccountId,
          store: new InMemoryCredentialStore(),
          adapters: [duplicated]
        })
    ).toThrow(ConnectionError);
  });
});

// ---- AgentSpec strictness (credentials never enter a spec) ----------------------------

describe('AgentSpec strictness: connector credentials cannot ride a spec', () => {
  it('parses the minimal spec and rejects token-shaped extra fields', () => {
    expect(() => parseAgentSpec(SPEC)).not.toThrow();
    expect(() => parseAgentSpec({ ...SPEC, accessToken: 'sk-live-token' })).toThrow();
    expect(() => parseAgentSpec({ ...SPEC, refreshToken: 'rt-1' })).toThrow();
    expect(() =>
      parseAgentSpec({
        ...SPEC,
        connectors: [
          {
            connectorId: TEST_CONNECTOR_ID,
            connectionId: '019a1234-1234-7123-8123-123456789abc',
            operations: ['echo']
          }
        ]
      })
    ).toThrow();
  });
});

// ---- Session submission contract -------------------------------------------------------

describe('session submission contract: connector selections', () => {
  const baseBody = {
    submissionToken: 'token-0123456789abcdef',
    kind: 'advance' as const,
    text: 'use my connected account'
  };
  it('defaults connectors to an empty list on an ordinary submission', () => {
    const parsed = sessionSubmissionRequestSchema.parse(baseBody);
    expect(parsed.connectors).toEqual([]);
  });
  it('accepts a reference-shaped selection and rejects token-shaped junk', () => {
    const parsed = sessionSubmissionRequestSchema.parse({
      ...baseBody,
      connectors: [
        {
          connectorId: TEST_CONNECTOR_ID,
          connectionId: '019a1234-1234-7123-8123-123456789abc',
          operations: ['echo']
        }
      ]
    });
    expect(parsed.connectors).toHaveLength(1);
    expect(() =>
      sessionSubmissionRequestSchema.parse({
        ...baseBody,
        connectors: [
          {
            connectorId: TEST_CONNECTOR_ID,
            connectionId: '019a1234-1234-7123-8123-123456789abc',
            operations: ['echo'],
            accessToken: 'sk-live'
          }
        ]
      })
    ).toThrow();
  });
  it('keeps the debug snapshot exclusive: agentDebug + connectors refuses', () => {
    expect(() =>
      sessionSubmissionRequestSchema.parse({
        ...baseBody,
        agentDebug: {
          agentId: '0b6a8dd8-4bfe-4bd8-a1d7-1d4e3ad1c111',
          snapshotId: '0b6a8dd8-4bfe-4bd8-a1d7-1d4e3ad1c222',
          behaviorDigest: graphDigest('a')
        },
        connectors: [
          {
            connectorId: TEST_CONNECTOR_ID,
            connectionId: '019a1234-1234-7123-8123-123456789abc',
            operations: ['echo']
          }
        ]
      })
    ).toThrow(/调试快照只能独立用于调试会话/);
  });
});

// ---- Capability parsing ----------------------------------------------------------------

describe('parseConnectorCapability', () => {
  it('parses connector.<connectorId>.<operationId> strictly', () => {
    expect(parseConnectorCapability(`connector.${TEST_CONNECTOR_ID}.echo`)).toEqual({
      connectorId: TEST_CONNECTOR_ID,
      operationId: 'echo'
    });
    expect(parseConnectorCapability(`connector.${HTTP_REQUEST_CONNECTOR_ID}.get`)).toEqual({
      connectorId: HTTP_REQUEST_CONNECTOR_ID,
      operationId: 'get'
    });
    expect(parseConnectorCapability('connector.test-service')).toBeNull();
    expect(parseConnectorCapability('connector.test-service.echo.extra')).toBeNull();
    expect(parseConnectorCapability('connector..echo')).toBeNull();
    expect(parseConnectorCapability('connector.test-service.')).toBeNull();
    expect(parseConnectorCapability('model.generate')).toBeNull();
    expect(parseConnectorCapability('plugin.tool.call')).toBeNull();
  });
});

// ---- Admission through the binding authority -------------------------------------------

/**
 * Light fixture for direct resolveForSubmission calls: a real authority over
 * the test connector's authorization service and the connector target, with
 * only the deps the free-run branch touches.
 */
function admissionFixture(withConnectorDep: boolean) {
  const f = domainFixture();
  const model: ModelClient = {
    id: 'connector-admission-model',
    async generate() {
      return { content: 'unused', toolCalls: [] };
    }
  };
  const store = new InMemoryRunStore();
  const target = new ConnectorToolTarget({ store, connections: () => f.service });
  const targets = [new LocalTrustedTarget(model, []), target];
  const authority = new ExecutionBindingAuthority({
    scope: graphPrincipal,
    account: { userById: async () => ({ status: 'active' }) },
    agents: null,
    model: {
      defaultIdentifier: async () => 'fixture-model',
      resolveAuthorized: async () => ({
        modelCatalogId: 'catalog-fixture',
        routeId: 'route-fixture',
        providerId: 'provider-fixture',
        routeProtocol: 'openai.chat',
        upstreamModelId: 'model-fixture',
        providerBaseUrl: 'https://fixture.example.invalid/v1'
      })
    },
    services: null,
    skills: null,
    plugins: null,
    targets,
    ...(withConnectorDep
      ? {
          sessionConnectors: (
            principal: Parameters<typeof resolveSessionConnectors>[1],
            selections: Parameters<typeof resolveSessionConnectors>[2]
          ) => resolveSessionConnectors(() => f.service, principal, selections)
        }
      : {})
  });
  return { f, authority };
}

const submissionOf = (idempotencyKey: string) => ({
  idempotencyKey,
  prompt: 'use the connector',
  budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 },
  approvalMode: 'full_access' as const
});

describe('admission: connector selections through ExecutionBindingAuthority', () => {
  it.each([TEST_CONNECTOR_ID, 'other-provider'])(
    'allows a second account only on a separate provider (%s)',
    async (provider) => {
      const { f, authority } = admissionFixture(true);
      const first = await f.connect();
      f.service.registerAdapter({ ...f.handle.adapter, id: 'sibling', provider });
      const second = await f.service.connect({
        tenantId: TENANT,
        userId: USER,
        connectorId: 'sibling',
        visibility: 'personal',
        account: { consentCode: 'pair' }
      });
      const resolution = await authority.resolveForSubmission({
        submission: submissionOf('connector-conflict'),
        principal: graphPrincipal,
        scope: { tenantId: TENANT, workspaceId: graphPrincipal.workspaceId },
        agent: null,
        existing: null,
        connectors: [
          {
            connectorId: TEST_CONNECTOR_ID,
            connectionId: first.connectionId,
            operations: ['echo']
          },
          { connectorId: 'sibling', connectionId: second.connectionId, operations: ['wait'] }
        ]
      });
      if (provider === TEST_CONNECTOR_ID)
        expect(isRefusal(resolution) && resolution.reason).toBe('connector_unauthorized');
      else expect(resolution.ok).toBe(true);
    }
  );

  it('seals connector pins on a free-run submission (references, never credentials)', async () => {
    const { f, authority } = admissionFixture(true);
    const view = await f.connect({ account: { operations: ['echo'] } });
    const resolution = await authority.resolveForSubmission({
      submission: submissionOf('connector-admit-happy'),
      principal: graphPrincipal,
      scope: { tenantId: TENANT, workspaceId: graphPrincipal.workspaceId },
      agent: null,
      existing: null,
      connectors: [
        {
          connectorId: TEST_CONNECTOR_ID,
          connectionId: view.connectionId,
          operations: ['echo']
        }
      ]
    });
    if (!resolution.ok) throw new Error(`expected sealed binding, refused: ${resolution.reason}`);
    const tool = resolution.binding.tools.find((entry) => entry.connector);
    if (!tool?.connector) throw new Error('expected a sealed connector tool');
    expect(tool.capability).toBe(`connector.${TEST_CONNECTOR_ID}.echo`);
    expect(tool.plugin).toBeNull();
    expect(tool.connector).toMatchObject({
      connectorId: TEST_CONNECTOR_ID,
      connectionId: view.connectionId,
      ownerAccountId: ACCOUNT,
      visibility: 'personal',
      grantedOperations: ['echo']
    });
    expect(JSON.stringify(resolution.binding)).not.toContain('test-token');
  });

  it('refuses fail-closed when no connector resolver is composed', async () => {
    const { f, authority } = admissionFixture(false);
    const view = await f.connect();
    const resolution = await authority.resolveForSubmission({
      submission: submissionOf('connector-admit-nodep'),
      principal: graphPrincipal,
      scope: { tenantId: TENANT, workspaceId: graphPrincipal.workspaceId },
      agent: null,
      existing: null,
      connectors: [
        {
          connectorId: TEST_CONNECTOR_ID,
          connectionId: view.connectionId,
          operations: ['echo']
        }
      ]
    });
    expect(isRefusal(resolution) && resolution.reason).toBe('missing_service');
  });

  it('refuses a revoked or cross-account authorization at admission', async () => {
    const { f, authority } = admissionFixture(true);
    const revoked = await f.connect();
    await f.service.disconnect(TENANT, USER, revoked.connectionId);
    const refused = await authority.resolveForSubmission({
      submission: submissionOf('connector-admit-revoked'),
      principal: graphPrincipal,
      scope: { tenantId: TENANT, workspaceId: graphPrincipal.workspaceId },
      agent: null,
      existing: null,
      connectors: [
        {
          connectorId: TEST_CONNECTOR_ID,
          connectionId: revoked.connectionId,
          operations: ['echo']
        }
      ]
    });
    expect(isRefusal(refused) && refused.reason).toBe('connector_unauthorized');

    // Another member selecting the owner's personal row — 跨账号误用.
    const personal = await f.connect();
    const otherPrincipal = {
      ...graphPrincipal,
      subject: { kind: 'user' as const, id: OTHER_USER }
    };
    const crossed = await authority.resolveForSubmission({
      submission: submissionOf('connector-admit-cross'),
      principal: otherPrincipal,
      scope: { tenantId: TENANT, workspaceId: graphPrincipal.workspaceId },
      agent: null,
      existing: null,
      connectors: [
        {
          connectorId: TEST_CONNECTOR_ID,
          connectionId: personal.connectionId,
          operations: ['echo']
        }
      ]
    });
    expect(isRefusal(crossed) && crossed.reason).toBe('connector_unauthorized');
  });

  it('refuses duplicate connector selections', async () => {
    const { f, authority } = admissionFixture(true);
    const view = await f.connect();
    const selection = {
      connectorId: TEST_CONNECTOR_ID,
      connectionId: view.connectionId,
      operations: ['echo']
    };
    const resolution = await authority.resolveForSubmission({
      submission: submissionOf('connector-admit-dup'),
      principal: graphPrincipal,
      scope: { tenantId: TENANT, workspaceId: graphPrincipal.workspaceId },
      agent: null,
      existing: null,
      connectors: [selection, selection]
    });
    expect(isRefusal(resolution) && resolution.reason).toBe('unknown_capability');
  });

  it('an installed agent publication owns its configuration: connectors bolted on refuse', async () => {
    const { f } = admissionFixture(true);
    const view = await f.connect();
    const spec = parseAgentSpec(SPEC);
    const releaseView = {
      installation: { id: 'installation-connector-agent', version: 1, releaseId: 'release-x' },
      release: { id: 'release-x', revisionId: 'revision-x', revisionDigest: graphDigest('7') },
      revision: { id: 'revision-x', revisionDigest: graphDigest('7'), candidateId: 'candidate-x' },
      candidate: {
        id: 'candidate-x',
        candidateDigest: graphDigest('8'),
        behaviorDigest: graphDigest('9'),
        compilerVersion: 'fixture/v1'
      },
      decision: { id: 'decision-x' },
      spec,
      graph: null,
      configuration: { models: [], skills: [], plugins: [] }
    };
    const model: ModelClient = {
      id: 'connector-admission-model',
      async generate() {
        return { content: 'unused', toolCalls: [] };
      }
    };
    // The agent lane composes the same mandatory deps as the free-run lane;
    // only the agent-pin source is stubbed with a minimal installed release.
    const authority = new ExecutionBindingAuthority({
      scope: graphPrincipal,
      account: { userById: async () => ({ status: 'active' }) },
      agents: { resolveInstalledRelease: async () => releaseView } as never,
      model: {
        defaultIdentifier: async () => 'fixture-model',
        resolveAuthorized: async () => ({
          modelCatalogId: 'catalog-fixture',
          routeId: 'route-fixture',
          providerId: 'provider-fixture',
          routeProtocol: 'openai.chat',
          upstreamModelId: 'model-fixture',
          providerBaseUrl: 'https://fixture.example.invalid/v1'
        })
      },
      services: null,
      skills: null,
      plugins: null,
      targets: [new LocalTrustedTarget(model, [])],
      sessionConnectors: (
        principal: Parameters<typeof resolveSessionConnectors>[1],
        selections: Parameters<typeof resolveSessionConnectors>[2]
      ) => resolveSessionConnectors(() => f.service, principal, selections)
    });
    const resolution = await authority.resolveForSubmission({
      submission: submissionOf('connector-admit-agent'),
      principal: graphPrincipal,
      scope: { tenantId: TENANT, workspaceId: graphPrincipal.workspaceId },
      agent: { agentId: 'agent-fixture', installationId: 'installation-connector-agent' },
      existing: null,
      connectors: [
        {
          connectorId: TEST_CONNECTOR_ID,
          connectionId: view.connectionId,
          operations: ['echo']
        }
      ]
    });
    expect(isRefusal(resolution) && resolution.reason).toBe('connector_unauthorized');
  });
});

// ---- End-to-end dispatch chain ----------------------------------------------------------

/**
 * Full free-run chain: AgentRunService + ExecutionBindingAuthority + the real
 * ConnectorToolTarget over the in-memory ledger, with a recording wrapper so
 * dispatch envelopes and receipts are observable (workflow-target suite shape).
 */
function e2eFixture(overrides?: {
  toolName?: string;
  toolArguments?: string;
  beforeDispatch?: (adapter: ReturnType<typeof domainFixture>['handle']['adapter']) => void;
  native?: { lane: ConnectionInvocationService; pins: readonly BoundTool[] };
  signal?: AbortSignal;
}) {
  const f = domainFixture();
  const store = new InMemoryRunStore();
  const runAuthority = createConnectorRunAuthority({
    store,
    hostAuthority: 'account',
    proofActive: async () => true,
    operationOf: (connectorId, operationId) =>
      overrides?.native?.lane.operationOf(connectorId, operationId) ?? null
  });
  const executionPrincipal = overrides?.native
    ? {
        ...graphPrincipal,
        accountAuthentication: {
          kind: 'account-session' as const,
          accountId: ACCOUNT,
          sessionId: newEntityId()
        }
      }
    : graphPrincipal;
  const target = new ConnectorToolTarget({
    store,
    connections: () => (overrides?.native ? null : f.service),
    ...(overrides?.native
      ? {
          connectionInvocation: () => overrides.native!.lane,
          connectionPrincipalOf: (facts) => runAuthority.principalOf(facts.runId)
        }
      : {})
  });
  const toolName = overrides?.toolName ?? `connector.${TEST_CONNECTOR_ID}.echo`;
  const toolArguments = overrides?.toolArguments ?? JSON.stringify({ message: 'ping' });
  const modelRequests: { tools: { id: string }[] }[] = [];
  const model: ModelClient = {
    id: 'connector-e2e-model',
    async generate(request) {
      modelRequests.push({ tools: request.tools.map((tool) => ({ id: tool.id })) });
      const receipt = request.transcript.find((entry) => entry.role === 'tool');
      return receipt
        ? { content: 'connector final', toolCalls: [] }
        : {
            content: 'preparation',
            toolCalls: [{ id: 'model-tool-1', name: toolName, arguments: toolArguments }]
          };
    }
  };
  const receipts: Promise<{ outcome: string }>[] = [];
  const dispatching: ExecutionTarget = {
    id: target.id,
    kind: 'local-trusted',
    trusted: true,
    canExecute: (capabilityId) => target.canExecute(capabilityId),
    describeCapability: (capabilityId) => target.describeCapability(capabilityId),
    execute: (command, runtime) => {
      overrides?.beforeDispatch?.(f.handle.adapter);
      const job = target.execute(
        command,
        overrides?.signal ? { ...runtime, signal: overrides.signal } : runtime
      );
      receipts.push(job as Promise<{ outcome: string }>);
      return job;
    }
  };
  const targets = [new LocalTrustedTarget(model, []), dispatching];
  const authority = new ExecutionBindingAuthority({
    scope: executionPrincipal,
    account: { userById: async () => ({ status: 'active' }) },
    agents: null,
    model: {
      defaultIdentifier: async () => 'fixture-model',
      resolveAuthorized: async () => ({
        modelCatalogId: 'catalog-fixture',
        routeId: 'route-fixture',
        providerId: 'provider-fixture',
        routeProtocol: 'openai.chat',
        upstreamModelId: 'model-fixture',
        providerBaseUrl: 'https://fixture.example.invalid/v1'
      })
    },
    services: null,
    skills: null,
    plugins: null,
    targets,
    sessionConnectors: (
      principal: Parameters<typeof resolveSessionConnectors>[1],
      selections: Parameters<typeof resolveSessionConnectors>[2]
    ) =>
      overrides?.native
        ? Promise.resolve(overrides.native.pins)
        : resolveSessionConnectors(() => f.service, principal, selections)
  });
  const service = new AgentRunService({
    approvalPolicy: runApproval(store),
    store,
    scope: { tenantId: TENANT, workspaceId: graphPrincipal.workspaceId },
    authority: 'unit-connector',
    workerId: randomBytes(5).toString('hex'),
    resolver: authority,
    targets,
    maxConcurrentAttempts: 2
  });
  const submit = (idempotencyKey: string, connectionId: string, operations: string[] = ['echo']) =>
    service.submit(
      {
        idempotencyKey,
        prompt: 'use the connector',
        budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 },
        approvalMode: 'full_access'
      },
      {
        principal: executionPrincipal,
        connectors: [{ connectorId: TEST_CONNECTOR_ID, connectionId, operations }]
      }
    );
  return {
    f,
    service,
    store,
    target,
    runAuthority,
    modelRequests,
    receipts,
    submit,
    key: (label: string) => `${label}-${randomBytes(4).toString('hex')}`
  };
}

describe('connector dispatch E2E (T6)', () => {
  it.each(['same', 'updated', 'canceled-after-write'] as const)(
    'dispatches a native-only sealed operation with %s semantics through the ledger',
    async (change) => {
      const registry = new ConnectorRegistry();
      registry.provider({
        id: 'native-fixture',
        title: 'Native',
        appTypes: ['product'],
        clientTypes: ['public'],
        authMethods: ['secret-input'],
        scopes: {},
        endpoints: { origins: ['https://fixture.invalid'] },
        hooks: {}
      });
      const abort = new AbortController();
      const operation = {
        id: 'echo',
        title: 'Echo',
        version: '1.0.0',
        effect:
          change === 'canceled-after-write' ? ('external-unknown' as const) : ('none' as const),
        requiredScopes: [],
        dataClasses: [],
        resourceType: 'fixture.read',
        inputSchema: {
          type: 'object',
          properties: { message: { type: 'string' } }
        },
        timeoutMs: 1000
      };
      let executions = 0;
      registry.connector({
        id: TEST_CONNECTOR_ID,
        provider: 'native-fixture',
        version: '1.0.0',
        operations: [operation],
        invoke: async (_op, _input, exec) => {
          executions++;
          if (change === 'canceled-after-write') {
            exec.markEffectStarted();
            abort.abort();
            throw new Error('unknown remote result');
          }
          return { native: true };
        }
      });
      const id = newEntityId();
      const record = {
        connectionId: id,
        tenantId: TENANT,
        userId: USER,
        providerId: 'native-fixture',
        providerAppId: null,
        externalAccountId: null,
        authMethod: 'secret-input',
        grantedScopes: [],
        enabledOperations: [],
        status: 'active',
        credentialRevision: 1,
        expiresAt: null,
        createdAt: '',
        updatedAt: ''
      };
      const core = {
        connectionOf: async () => record,
        listConnections: async () => [record],
        preferenceOf: async () => null
      } as unknown as ConnectionCoreStore;
      const host: HostFacts = {
        profile: 'desktop',
        platform: 'darwin',
        arch: 'arm64',
        clis: {},
        publicIngress: false,
        loopbackCallback: true,
        keystore: 'keychain'
      };
      const authorizationPort = new AuthorizationPortService(new Context(), {
        hostAuthority: 'account'
      });
      authorizationPort.evaluator('fixture.read', {
        authority: 'account',
        evaluate: async () => ({
          effect: 'allow',
          decisionId: newEntityId(),
          policyVersion: 'fixture-owner',
          expiresAt: null,
          obligations: []
        })
      });
      const lane = new ConnectionInvocationService({
        registry,
        store: core,
        credentials: new InMemoryCredentialStore(),
        egress: new EgressService(new Context()),
        hostFacts: host,
        authorization: authorizationPort
      });
      const f = e2eFixture({
        native: { lane, pins: connectionToolPins(registry, host) },
        signal: abort.signal,
        beforeDispatch: () => {
          if (change === 'updated') operation.version = '2.0.0';
        }
      });
      authorizationPort.evaluator(DELEGATION_RESOURCE_TYPE, f.runAuthority.evaluator);
      try {
        const submitted = await f.submit(f.key('native-version'), id);
        if (submitted.outcome !== 'created') throw new Error('expected created');
        await f.service.dispatchAll();
        const call = (await f.store.listCalls(submitted.run.id)).find(
          (entry) => entry.kind === 'tool'
        );
        expect(call?.status).toBe(
          change === 'same' ? 'succeeded' : change === 'updated' ? 'failed' : 'unknown'
        );
        expect(call?.capabilityVersion).toBe('1.0.0');
        expect(executions).toBe(change === 'updated' ? 0 : 1);
        if (change === 'updated') expect(call?.error?.code).toBe('connector_operation_updated');
        if (change === 'canceled-after-write')
          expect((await Promise.all(f.receipts))[0]).toMatchObject({ outcome: 'external-unknown' });
      } finally {
        await f.service.quiesce();
        await f.target.close();
      }
    }
  );

  it('rejects a changed operation version after admission without invoking the adapter', async () => {
    const f = e2eFixture({
      beforeDispatch: (adapter) => {
        const operation = adapter.operations.find((entry) => entry.id === 'echo')!;
        Object.assign(operation, { version: '2.0.0' });
      }
    });
    try {
      const auth = await f.f.connect({ account: { operations: ['echo'] } });
      const submitted = await f.submit(f.key('version-change'), auth.connectionId);
      if (submitted.outcome !== 'created') throw new Error('expected created');
      await f.service.dispatchAll();
      const call = (await f.store.listCalls(submitted.run.id)).find((call) => call.kind === 'tool');
      expect(call?.error).toMatchObject({ code: 'connector_operation_updated' });
      expect(f.f.handle.controller.invokeCount()).toBe(0);
    } finally {
      await f.service.quiesce();
      await f.target.close();
    }
  });

  it('preserves an unconfirmed adapter receipt without reporting a completed effect', async () => {
    const f = e2eFixture();
    f.f.handle.adapter.resultFailure = () => ({
      code: 'submission_unconfirmed',
      message: 'Query the original submission; do not issue another write.'
    });
    try {
      const auth = await f.f.connect({ account: { operations: ['echo'] } });
      const submitted = await f.submit(f.key('e2e-unconfirmed'), auth.connectionId);
      if (submitted.outcome !== 'created') throw new Error('expected created');
      await f.service.dispatchAll();
      const calls = await f.store.listCalls(submitted.run.id);
      expect(calls.find((call) => call.kind === 'tool')).toMatchObject({
        status: 'failed',
        error: { code: 'submission_unconfirmed' }
      });
      const [receipt] = await Promise.all(f.receipts);
      expect(receipt).toMatchObject({
        outcome: 'failed',
        output: { echo: { message: 'ping' } },
        error: { code: 'submission_unconfirmed' },
        effectReport: { completed: false }
      });
      expect(f.f.handle.controller.invokeCount()).toBe(1);
    } finally {
      await f.service.quiesce();
      await f.target.close();
    }
  });

  it('executes the sealed echo operation end to end through the run ledger', async () => {
    const f = e2eFixture();
    try {
      const auth = await f.f.connect({ account: { operations: ['echo'] } });
      const submitted = await f.submit(f.key('e2e-happy'), auth.connectionId);
      if (submitted.outcome !== 'created')
        throw new Error(`expected created, got ${submitted.outcome}`);
      await f.service.dispatchAll();
      const run = await f.store.getRun(submitted.run.id);
      expect(run?.status).toBe('succeeded');
      const calls = await f.store.listCalls(submitted.run.id);
      expect(calls.map((call) => call.kind)).toEqual(['model', 'tool', 'model']);
      const tool = calls.find((call) => call.kind === 'tool');
      if (!tool) throw new Error('tool call expected');
      expect(tool.capabilityId).toBe(`connector.${TEST_CONNECTOR_ID}.echo`);
      expect(tool.status).toBe('succeeded');
      expect(tool.result).toEqual({ echo: { message: 'ping' } });
      expect(f.f.handle.controller.invokeCount()).toBe(1);
      expect(f.f.handle.controller.lastInput()).toEqual({ message: 'ping' });
      // The sealed pin reached the model as a callable tool (§164 tool mapping).
      const tooled = f.modelRequests.find((request) => request.tools.length > 0);
      expect(tooled?.tools[0]?.id).toBe(`connector.${TEST_CONNECTOR_ID}.echo`);
      const [receipt] = await Promise.all(f.receipts);
      expect(receipt?.outcome).toBe('succeeded');
    } finally {
      await f.service.quiesce();
      await f.target.close();
    }
  }, 20_000);

  it('keeps the free-run tools channel and the connector channel exclusive', async () => {
    const f = e2eFixture();
    try {
      const auth = await f.f.connect();
      // Naming the connector capability in `tools` would double-seal it; the
      // submission must refuse rather than widen (unknown native capability).
      const submitted = await f.service.submit(
        {
          idempotencyKey: f.key('e2e-tools-channel'),
          prompt: 'use the connector',
          tools: [`connector.${TEST_CONNECTOR_ID}.echo`],
          budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 },
          approvalMode: 'full_access'
        },
        {
          principal: graphPrincipal,
          connectors: [
            {
              connectorId: TEST_CONNECTOR_ID,
              connectionId: auth.connectionId,
              operations: ['echo']
            }
          ]
        }
      );
      expect(submitted.outcome).toBe('refused');
    } finally {
      await f.service.quiesce();
      await f.target.close();
    }
  }, 20_000);

  it('撤销传播: revoking between admission and dispatch fails the call honestly', async () => {
    const f = e2eFixture();
    try {
      const auth = await f.f.connect({ account: { operations: ['echo'] } });
      const submitted = await f.submit(f.key('e2e-revoke'), auth.connectionId);
      if (submitted.outcome !== 'created') throw new Error('run expected');
      await f.f.service.disconnect(TENANT, USER, auth.connectionId);
      await f.service.dispatchAll();
      const tool = (await f.store.listCalls(submitted.run.id)).find((call) => call.kind === 'tool');
      if (!tool) throw new Error('tool call expected');
      expect(tool.status).toBe('failed');
      expect(tool.error?.code).toBe('connector_revoked');
      expect(f.f.handle.controller.invokeCount()).toBe(0);
      const run = await f.store.getRun(submitted.run.id);
      // Tool refusal is recorded above; the model may explain it and finish the turn.
      expect(run?.status).toBe('succeeded');
    } finally {
      await f.service.quiesce();
      await f.target.close();
    }
  }, 20_000);

  it('refuses a sealed organization connection after its credential moves to another owner', async () => {
    const f = e2eFixture();
    try {
      const auth = await f.f.connect({
        visibility: 'organization',
        account: { operations: ['echo'] }
      });
      const submitted = await f.submit(f.key('sealed-owner'), auth.connectionId);
      if (submitted.outcome !== 'created') throw new Error('run expected');
      await f.f.store.modifyRecord(
        TENANT,
        credentialKey('connection', auth.connectionId),
        (current) => ({
          ...(current as Record<string, unknown>),
          ownerAccountId: newEntityId()
        })
      );
      await f.service.dispatchAll();
      const tool = (await f.store.listCalls(submitted.run.id)).find((call) => call.kind === 'tool');
      expect(tool).toMatchObject({ status: 'failed', error: { code: 'connector_unauthorized' } });
      expect(f.f.handle.controller.invokeCount()).toBe(0);
    } finally {
      await f.service.quiesce();
      await f.target.close();
    }
  });

  it('a rotated token retries exactly once through the store-locked refresh', async () => {
    const f = e2eFixture();
    try {
      const auth = await f.f.connect({ account: { operations: ['echo'] } });
      f.f.handle.controller.rotateTokens();
      const submitted = await f.submit(f.key('e2e-refresh'), auth.connectionId);
      if (submitted.outcome !== 'created') throw new Error('run expected');
      await f.service.dispatchAll();
      const run = await f.store.getRun(submitted.run.id);
      expect(run?.status).toBe('succeeded');
      // First invoke hit the rotated-out token; the refresh minted a new one;
      // the retry succeeded. Exactly one refresh, exactly two invokes.
      expect(f.f.handle.controller.invokeCount()).toBe(2);
      expect(f.f.handle.controller.refreshCount()).toBe(1);
      const tool = (await f.store.listCalls(submitted.run.id)).find((call) => call.kind === 'tool');
      expect(tool?.status).toBe('succeeded');
    } finally {
      await f.service.quiesce();
      await f.target.close();
    }
  }, 20_000);

  it('a terminal expired refresh settles the call as connector_expired', async () => {
    const f = e2eFixture();
    try {
      const auth = await f.f.connect({ account: { operations: ['echo'] } });
      f.f.handle.controller.rotateTokens();
      f.f.handle.controller.expireOnNextRefresh();
      const submitted = await f.submit(f.key('e2e-expired'), auth.connectionId);
      if (submitted.outcome !== 'created') throw new Error('run expected');
      await f.service.dispatchAll();
      const tool = (await f.store.listCalls(submitted.run.id)).find((call) => call.kind === 'tool');
      if (!tool) throw new Error('tool call expected');
      expect(tool.status).toBe('failed');
      expect(tool.error?.code).toBe('connector_expired');
      expect(f.f.handle.controller.refreshCount()).toBe(1);
      const run = await f.store.getRun(submitted.run.id);
      // Tool refusal is recorded above; the model may explain it and finish the turn.
      expect(run?.status).toBe('succeeded');
    } finally {
      await f.service.quiesce();
      await f.target.close();
    }
  }, 20_000);

  it('admission refuses a revoked authorization before any run is created', async () => {
    const f = e2eFixture();
    try {
      const auth = await f.f.connect({ account: { operations: ['echo'] } });
      await f.f.service.disconnect(TENANT, USER, auth.connectionId);
      const submitted = await f.submit(f.key('e2e-refused'), auth.connectionId);
      expect(submitted.outcome).toBe('refused');
      if (submitted.outcome === 'refused') expect(submitted.reason).toBe('connector_unauthorized');
    } finally {
      await f.service.quiesce();
      await f.target.close();
    }
  }, 20_000);

  it('§151 cancel: aborting the run settles the in-flight call canceled', async () => {
    const f = e2eFixture({
      toolName: `connector.${TEST_CONNECTOR_ID}.wait`,
      toolArguments: JSON.stringify({ label: 'hold' })
    });
    try {
      const auth = await f.f.connect({ account: { operations: ['wait'] } });
      const submitted = await f.submit(f.key('e2e-cancel'), auth.connectionId, ['wait']);
      if (submitted.outcome !== 'created') throw new Error('run expected');
      const dispatching = f.service.dispatchAll();
      await until(() => f.f.handle.controller.invokeCount() >= 1);
      await f.service.cancel(submitted.run.id);
      await dispatching;
      const tool = (await f.store.listCalls(submitted.run.id)).find((call) => call.kind === 'tool');
      if (!tool) throw new Error('tool call expected');
      expect(tool.status).toBe('canceled');
      await until(async () => (await f.store.getRun(submitted.run.id))?.status === 'canceled');
    } finally {
      await f.service.quiesce();
      await f.target.close();
    }
  }, 20_000);
});

// ---- Sealed-pin guard (buildExecutionBinding revalidation) -----------------------------

describe('sealed connector pin guard: buildExecutionBinding', () => {
  it('re-seals a real sealed binding and refuses every malformed pin mutation', async () => {
    const f = e2eFixture();
    try {
      const auth = await f.f.connect({ account: { operations: ['echo'] } });
      const submitted = await f.submit(f.key('guard-base'), auth.connectionId);
      if (submitted.outcome !== 'created') throw new Error('run expected');
      await f.service.dispatchAll();
      const sealed = (await f.store.getRun(submitted.run.id))?.binding;
      if (!sealed) throw new Error('sealed binding expected');
      const {
        schemaVersion: _s,
        bindingId: _b,
        createdAt: _c,
        closureDigest: _d,
        ...base
      } = sealed;
      // Sanity: the untampered binding re-seals.
      expect(() => buildExecutionBinding(base)).not.toThrow();
      const indexOfConnector = sealed.tools.findIndex((tool) => tool.connector !== undefined);
      if (indexOfConnector === -1) throw new Error('connector tool expected in sealed binding');

      type Mutable<T> = { -readonly [K in keyof T]: T[K] };
      type MutableBinding = Omit<ExecutionBinding, 'tools'> & {
        tools: Array<
          Omit<Mutable<ExecutionBinding['tools'][number]>, 'connector'> & {
            connector?: Mutable<NonNullable<ExecutionBinding['tools'][number]['connector']>>;
          }
        >;
      };
      const tampered = (mutate: (binding: MutableBinding) => void): void => {
        const clone = structuredClone(sealed) as MutableBinding;
        mutate(clone);
        const {
          schemaVersion: _ss,
          bindingId: _bb,
          createdAt: _cc,
          closureDigest: _dd,
          ...rest
        } = clone;
        buildExecutionBinding(rest);
      };
      // plugin facts and a connector pin are exclusive.
      expect(() =>
        tampered((binding) => {
          binding.tools[indexOfConnector]!.plugin = {
            installationId: 'installation-x',
            capabilityId: 'plugin-x'
          } as never;
        })
      ).toThrow(/connector cannot carry plugin facts/);
      // workflow pin and connector pin are exclusive.
      expect(() =>
        tampered((binding) => {
          binding.tools[indexOfConnector]!.workflow = {
            workflowId: 'wf_x',
            runtimeRevisionId: 'rel_x',
            runtimeRevisionDigest: graphDigest('1'),
            workflowPlanDigest: graphDigest('2')
          } as never;
        })
      ).toThrow(/workflow cannot carry connector facts/);
      // the capability must live under the pinned connector namespace.
      expect(() =>
        tampered((binding) => {
          binding.tools[indexOfConnector]!.capability = 'model.generate';
        })
      ).toThrow(/must start with/);
      // the operation must be inside the consent set (范围不足 refuses structurally).
      expect(() =>
        tampered((binding) => {
          const tool = binding.tools[indexOfConnector]!;
          tool.capability = `connector.${TEST_CONNECTOR_ID}.submit`;
          tool.connector!.grantedOperations = ['echo', 'submit'];
        })
      ).not.toThrow();
      expect(() =>
        tampered((binding) => {
          binding.tools[indexOfConnector]!.capability = `connector.${TEST_CONNECTOR_ID}.submit`;
          // grantedOperations stays ['echo'] — the pin does not cover 'submit'.
        })
      ).toThrow(/does not grant operation/);
      // visibility vocabulary is closed.
      expect(() =>
        tampered((binding) => {
          binding.tools[indexOfConnector]!.connector!.visibility = 'team' as never;
        })
      ).toThrow(/visibility/);
      // an empty consent set is structurally invalid.
      expect(() =>
        tampered((binding) => {
          binding.tools[indexOfConnector]!.connector!.grantedOperations = [];
        })
      ).toThrow(/grantedOperations/);
    } finally {
      await f.service.quiesce();
      await f.target.close();
    }
  }, 20_000);
});

// ---- http-request adapter (first real service) -----------------------------------------

describe('http-request connector adapter (T6 first service)', () => {
  const adapter = createHttpRequestConnector();
  const credential = {
    kind: 'bearer' as const,
    token: 'Bearer-token-fixture',
    audience: 'https://api.example.com'
  };

  it('exposes the sealed catalog shape', () => {
    expect(adapter.id).toBe(HTTP_REQUEST_CONNECTOR_ID);
    expect(adapter.operations.map((operation) => operation.id).sort()).toEqual(['get', 'post']);
    expect(adapter.operations.map((operation) => operation.effect).sort()).toEqual([
      'external-unknown',
      'none'
    ]);
    expect(adapter.operations.every((operation) => operation.version === '1.0.0')).toBe(true);
  });

  it('connect enforces consent quality and normalizes the audience origin', async () => {
    await expect(adapter.personalGrant.connect({ accessToken: 'short' })).rejects.toMatchObject({
      code: 'http_request_consent_invalid'
    });
    await expect(
      adapter.personalGrant.connect({
        accessToken: 'long-enough-token',
        audience: 'http://api.example.com'
      })
    ).rejects.toMatchObject({ code: 'http_request_https_required' });
    const sealedCredential = await adapter.personalGrant.connect({
      accessToken: 'long-enough-token',
      audience: 'https://api.example.com/some/path?query=1'
    });
    expect(sealedCredential).toEqual({
      kind: 'bearer',
      token: 'long-enough-token',
      audience: 'https://api.example.com'
    });
  });

  it('requires a service origin and refuses credentials without a destination', async () => {
    await expect(
      adapter.personalGrant.connect({ accessToken: 'long-enough-token' })
    ).rejects.toMatchObject({
      code: 'http_request_consent_invalid'
    });
    await expect(
      adapter.personalGrant.invoke(
        'get',
        { kind: 'bearer', token: 'legacy-token' },
        { url: 'https://api.example.com' },
        {}
      )
    ).rejects.toMatchObject({ code: 'http_request_bad_credential' });
  });

  it('refresh is honest: out-of-band bearer tokens never pretend to rotate', async () => {
    await expect(adapter.personalGrant.refresh(credential)).resolves.toEqual({ kind: 'expired' });
    await expect(adapter.personalGrant.refresh(null)).rejects.toMatchObject({
      code: 'http_request_bad_credential'
    });
  });

  it('invoke refuses unsafe targets before any DNS resolution', async () => {
    const invoke = (input: Record<string, unknown>, operation = 'get') =>
      adapter.personalGrant.invoke(operation, credential, input, {});
    await expect(
      adapter.personalGrant.invoke('get', null, { url: 'https://a.example.com' }, {})
    ).rejects.toMatchObject({ code: 'http_request_bad_credential' });
    await expect(invoke({ url: 'not-a-url' })).rejects.toMatchObject({
      code: 'http_request_invalid_url'
    });
    await expect(invoke({ url: 'http://api.example.com/x' })).rejects.toMatchObject({
      code: 'http_request_https_required'
    });
    await expect(invoke({ url: 'https://127.0.0.1/x' })).rejects.toMatchObject({
      code: 'http_request_invalid_url'
    });
    await expect(invoke({ url: 'https://user:pass@api.example.com/x' })).rejects.toMatchObject({
      code: 'http_request_invalid_url'
    });
    await expect(invoke({ url: 'https://api.example.com/x' }, 'delete')).rejects.toMatchObject({
      code: 'http_request_unknown_operation'
    });
  });

  it('invoke enforces the consented audience on every call', async () => {
    const scoped = await adapter.personalGrant.connect({
      accessToken: 'long-enough-token',
      audience: 'https://api.example.com'
    });
    await expect(
      adapter.personalGrant.invoke('get', scoped, { url: 'https://evil.example.com/x' }, {})
    ).rejects.toMatchObject({ code: 'http_request_audience_mismatch' });
  });

  it('resolve-then-dial refuses hostnames that resolve to non-public addresses', async () => {
    const adapter = createHttpRequestConnector({
      resolveAddresses: async (host) => {
        if (host === 'localhost') return [{ address: '127.0.0.1' }];
        throw new Error('fixture DNS failure');
      }
    });
    await expect(
      adapter.personalGrant.invoke(
        'get',
        { ...credential, audience: 'https://localhost' },
        { url: 'https://localhost/x' },
        {}
      )
    ).rejects.toMatchObject({ code: 'http_request_blocked_host' });
    await expect(
      adapter.personalGrant.invoke(
        'get',
        { ...credential, audience: 'https://no-such-host.invalid' },
        { url: 'https://no-such-host.invalid/x' },
        {}
      )
    ).rejects.toMatchObject({ code: 'http_request_dns_failed' });
  });
});
