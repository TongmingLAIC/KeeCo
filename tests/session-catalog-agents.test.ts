import { expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import {
  allowedEnterpriseResources,
  readResourceIdentity,
  visibleAgentCardReleaseIds
} from '@keeco/identity';
import type { Pool } from 'pg';
import {
  AgentLifecycleService,
  InMemoryAgentPlatformStore,
  SessionAgentProviders
} from '@keeco/plugins/agents';
import type { AppStoreManagementService } from '@keeco/plugin-platform/resources';
import {
  createSessionCatalog,
  registeredSessionDelegates
} from '../apps/api/src/session-catalog.js';
import { recordApprovalFixture } from './helpers/approved-agent-fixture.js';
import { seedAgentSource } from './helpers/agent-source-evidence.js';
import {
  grantedAgentReleaseIds,
  ungrantedAgentCardReleaseIds
} from '../apps/api/src/agent-release-grants.js';

vi.mock('@keeco/identity', async (original) => ({
  ...(await original<typeof import('@keeco/identity')>()),
  readResourceIdentity: vi.fn(),
  allowedEnterpriseResources: vi.fn(),
  visibleAgentCardReleaseIds: vi.fn()
}));

const sources = {
  allowed: async () => true,
  plugins: vi.fn(),
  skills: vi.fn(),
  agents: () => null,
  community: async () => null
};
const query = { kind: 'agent', source: 'host', limit: 10 } as const;

it('only offers a visible, installed native release for delegation', async () => {
  const store = new InMemoryAgentPlatformStore();
  const { scope, agent, author } = await seedAgentSource(store);
  const lifecycle = new AgentLifecycleService(store);
  const input = { tenantId: scope.tenantId, agentId: agent.id, actor: scope.userId };
  const { candidate } = await lifecycle.createCandidate({ ...input, requiredSuites: ['fixture'] });
  const { revision } = await recordApprovalFixture(store, lifecycle, {
    ...input,
    candidateId: candidate.id,
    outcome: 'approved',
    evidenceSetDigest: candidate.candidateDigest,
    waiverSetDigest: candidate.candidateDigest,
    policyRevision: 'fixture',
    attestationKeyId: 'fixture',
    attestation: 'fixture'
  });
  const pin = { ...input, revisionId: revision!.id };
  await lifecycle.activateForPersonalUse(pin);
  const member = { tenant_id: scope.tenantId, id: scope.userId, kind: 'organization', name: 'Org' };
  const identity = { accountId: newEntityId(), personal: false, members: [member] };
  vi.mocked(readResourceIdentity).mockResolvedValue(identity);
  vi.mocked(allowedEnterpriseResources).mockResolvedValue(new Set());
  vi.mocked(visibleAgentCardReleaseIds).mockResolvedValue(new Set());
  const pool = {} as Pool;
  const agents = () => ({
    authoring: author,
    lifecycle,
    grantedReleases: grantedAgentReleaseIds.bind(null, pool),
    ungrantedCards: ungrantedAgentCardReleaseIds.bind(null, pool)
  });
  const catalog = createSessionCatalog({ ...sources, agents });
  const root = new Context();
  try {
    const read = registeredSessionDelegates(
      new SessionAgentProviders(root),
      sources.skills,
      agents,
      {
        store: async () => null,
        pins: () => null
      }
    );
    const candidates = () =>
      read(
        {
          tenantId: scope.tenantId,
          subject: { kind: 'user', id: scope.userId },
          workspaceId: newEntityId(),
          source: 'trusted-local',
          delegatedBy: null
        },
        { kind: 'agent', id: agent.id }
      );
    expect((await catalog(scope, query)).items).toMatchObject([{ id: agent.id, status: 'ready' }]);
    expect(await candidates()).toHaveLength(1);
    await lifecycle.uninstall(input);
    expect((await catalog(scope, query)).items).toMatchObject([
      { id: agent.id, status: 'not-installed' }
    ]);
    expect(await candidates()).toEqual([]);
    expect((await catalog({ ...scope, userId: newEntityId() }, query)).items).toEqual([]);
    const { release } = await lifecycle.publishRelease({ ...pin, channel: 'stable' });
    await lifecycle.install({ ...input, releaseId: release.id });
    const target = [{ kind: 'agent', id: agent.id }] as const;
    const applicant = {
      ...scope,
      authentication: {
        kind: 'account-session' as const,
        accountId: identity.accountId,
        sessionId: newEntityId()
      }
    };
    expect((await catalog(scope, query)).items).toEqual([]);
    expect(await catalog.requestable(applicant, target)).toEqual([]);
    vi.mocked(visibleAgentCardReleaseIds).mockImplementation(
      async (_pool, _actor, rows) => new Set(rows.map((row) => row.id))
    );
    expect((await catalog(scope, query)).items).toMatchObject([
      { id: agent.id, status: 'unauthorized', admissionReason: 'enterprise_grant_required' }
    ]);
    expect(await catalog.requestable(applicant, target)).toEqual([{ kind: 'Agent', id: agent.id }]);
    expect(await candidates()).toEqual([]);
    vi.mocked(readResourceIdentity).mockResolvedValue(null);
    expect((await catalog(scope, query)).items).toEqual([]);
    vi.mocked(readResourceIdentity).mockResolvedValue(identity);
    vi.mocked(allowedEnterpriseResources).mockResolvedValue(new Set(['Agent:' + agent.id]));
    expect((await catalog(scope, query)).items).toMatchObject([{ id: agent.id, status: 'ready' }]);
    expect(await catalog.requestable(applicant, target)).toEqual([]);
    expect(await candidates()).toHaveLength(1);
  } finally {
    await root.fiber.dispose();
  }
});

it('only reports market installation state confirmed by the owner inventory', async () => {
  const listInstallations = vi.fn().mockResolvedValue([
    { itemId: 'disabled', realizationState: 'disabled', desiredState: 'disabled' },
    { itemId: 'mixed', realizationState: 'disabled', desiredState: 'disabled' },
    { itemId: 'mixed', realizationState: 'ready', desiredState: 'enabled' }
  ]);
  const service = {
    listInstallations,
    browse: async () =>
      ['disabled', 'mixed', 'new'].map((id) => ({
        item: { id, name: id, summary: '' },
        version: { id: 'published' }
      }))
  };
  const catalog = createSessionCatalog({
    ...sources,
    store: async () => ({
      owner: { kind: 'account', id: 'owner' },
      service: service as unknown as AppStoreManagementService
    })
  });
  const market = () =>
    catalog({ tenantId: 'tenant', userId: 'member' }, { ...query, source: 'market' });
  expect((await market()).items.map((item) => item.status)).toEqual([
    'disabled',
    'listed',
    'not-installed'
  ]);
  listInstallations.mockRejectedValue(new Error('unavailable'));
  const unavailable = await market();
  expect(unavailable.unavailableSources).toContain('store-installations');
  expect(unavailable.items.map((item) => item.status)).toEqual(['listed', 'listed', 'listed']);
});

it('checks current catalog visibility before describing removed account installations', async () => {
  const rows = ['disabled', 'pending', 'uninstalled', 'ready'].map((state) => ({
    id: state,
    itemId: state,
    realizationState: state,
    desiredState: state === 'pending' || state === 'ready' ? 'enabled' : state,
    admissionOpen: false
  }));
  const service = {
    listInstallations: async () => rows,
    installation: async (_owner: unknown, id: string) => ({
      installation: rows.find((row) => row.id === id),
      resource: { item: { id, kind: 'agent', name: 'Historical', summary: '' } },
      actions: { useInSessionAvailable: false }
    }),
    detail: vi.fn().mockResolvedValue({
      item: { id: 'uninstalled', kind: 'agent', name: 'Public', summary: '' }
    })
  };
  const catalog = createSessionCatalog({
    ...sources,
    store: async () => ({
      owner: { kind: 'account', id: 'owner' },
      service: service as unknown as AppStoreManagementService
    })
  });
  const actor = { tenantId: 'tenant', userId: 'member' };
  const { items } = await catalog(actor, query);
  expect(Object.fromEntries(items.map((item) => [item.id, item.status]))).toEqual({
    disabled: 'disabled',
    pending: 'setup-required',
    uninstalled: 'not-installed',
    ready: 'unavailable'
  });
  expect(items.find((item) => item.id === 'uninstalled')?.name).toBe('Public');
  service.detail.mockRejectedValue(new Error('hidden'));
  expect((await catalog(actor, query)).items.map((item) => item.id)).not.toContain('uninstalled');
});

it.each([
  ['not-installed', undefined, 'not-installed'],
  ['disabled', undefined, 'disabled'],
  ['authorization-required', undefined, 'unauthorized'],
  ['login-required', undefined, 'setup-required'],
  ['unsupported', undefined, 'unavailable'],
  ['available', false, 'unauthorized'],
  ['available', undefined, 'unavailable'],
  ['available', true, 'ready']
] as const)(
  'distinguishes external agent state %s with authorization %s',
  async (state, allowed, status) => {
    const externalAgentAuthorized = vi.fn(async () => allowed);
    const catalog = createSessionCatalog({
      ...sources,
      externalAgentAuthorized,
      externalAgents: async () => [
        {
          provider: 'codex',
          name: 'Codex',
          aliases: [],
          installed: state !== 'not-installed',
          available: state === 'available',
          state,
          message: '',
          installationUrl: '',
          authentication: 'not-checked'
        }
      ]
    });
    const { items } = await catalog({ tenantId: 'tenant', userId: 'member' }, query);
    expect(items).toMatchObject([{ id: 'codex', status }]);
    expect(items[0]?.admissionReason).toBeUndefined();
    expect(externalAgentAuthorized).toHaveBeenCalledTimes(state === 'available' ? 1 : 0);
  }
);
