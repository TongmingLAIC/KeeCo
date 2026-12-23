import Fastify from 'fastify';
import { expect, it, onTestFinished, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  registerDeviceResources,
  type DeviceResourceOptions
} from '../apps/api/src/device-resources.js';

function deviceCatalog(kind: 'organization' | 'team' = 'organization') {
  const accountId = newEntityId();
  const deviceId = newEntityId();
  const memberId = newEntityId();
  const tenantId = newEntityId();
  const deniedTenant = newEntityId();
  const groupId = newEntityId();
  const grantedAgent = newEntityId();
  const privateAgent = newEntityId();
  const releaseId = newEntityId();
  const skillId = newEntityId();
  const mcpId = newEntityId();
  const members = [
    { id: memberId, tenant_id: tenantId, kind, name: 'Organization' },
    { id: newEntityId(), tenant_id: deniedTenant, kind: 'organization', name: 'Restricted' }
  ];
  let proved = true;
  let generation = 1;
  let allowed = true;
  let groupsUnavailable = false;
  let releaseGranted = true;
  let resourceGranted = true;
  let revokeReleaseWhileReading = false;
  const query = vi.fn(async (sql: string, parameters: string[]) => {
    if (sql.includes('identity_device_credential_generations'))
      return { rows: proved ? [{ account_id: accountId }] : [] };
    if (sql.includes('JOIN enterprise_resource_grants'))
      return {
        rows: [
          { kind: 'Skill', id: skillId, grant_id: newEntityId() },
          { kind: 'Mcp', id: mcpId, grant_id: newEntityId() },
          ...(resourceGranted ? [{ kind: 'Agent', id: grantedAgent, grant_id: newEntityId() }] : [])
        ]
      };
    if (sql.includes('FROM identity_accounts a')) return { rows: [{ account_id: accountId }] };
    if (sql.includes('FROM identity_account_memberships')) return { rows: members };
    if (sql.includes('JOIN agent_center_grants'))
      return {
        rows:
          releaseGranted &&
          parameters[0] === tenantId &&
          parameters[1]?.includes(releaseId) &&
          parameters[2] === memberId &&
          parameters[3]?.includes(grantedAgent)
            ? [{ id: releaseId }]
            : []
      };
    if (sql.includes('FROM usage_events')) return { rows: [] };
    throw Error('Unexpected catalog query');
  });
  const skills = vi.fn(async () => [{ id: skillId, name: 'Approved skill' }]);
  const mcp = vi.fn(async () => [{ id: mcpId, name: 'Approved MCP catalog' }]);
  const plugins = vi.fn(async () => {
    throw Error('Plugin service unavailable');
  });
  const createSession = vi.fn();
  const offered: object[] = [];
  const modelCall = vi.fn();
  const app = Fastify();
  onTestFinished(() => app.close());
  registerDeviceResources(app, {
    pool: { query } as unknown as DeviceResourceOptions['pool'],
    devices: {
      resolveDevicePrincipal: async ({ deviceKey }) =>
        deviceKey === 'isolated-device'
          ? { accountId, deviceId, ownerUserId: memberId, generation }
          : null
    } as DeviceResourceOptions['devices'],
    lifecycle: {
      listInstallations: async () =>
        [grantedAgent, privateAgent].map((agentId) => ({ agentId, status: 'installed' })),
      resolveInstalledConfig: async ({ agentId }: { agentId: string }) => ({
        canonicalSpec: {
          metadata: { name: agentId === grantedAgent ? 'Granted agent' : 'Private agent' }
        },
        release: {
          id: agentId === grantedAgent ? releaseId : newEntityId(),
          tenantId,
          agentId,
          audience: 'store'
        }
      })
    } as unknown as DeviceResourceOptions['lifecycle'],
    agents: {
      listAgents: async () =>
        kind === 'team' ? [{ id: grantedAgent }] : [{ id: grantedAgent }, { id: privateAgent }]
    } as unknown as DeviceResourceOptions['agents'],
    agentGroups: {
      async list(scope, candidates) {
        if (groupsUnavailable) throw new Error('Group store unavailable');
        if (revokeReleaseWhileReading) releaseGranted = false;
        expect(scope).toEqual({ tenantId, ownerId: 'tenant:' + tenantId });
        expect(candidates).toEqual([{ id: 'agent:' + grantedAgent, name: 'Granted agent' }]);
        return [
          { id: groupId, name: 'Planning', version: 1, members: [...candidates] },
          { id: newEntityId(), name: 'No visible members', version: 2, members: [] }
        ];
      }
    },
    models: {
      listModelsForUser: async () => offered,
      defaultPreferenceView: async () => ({ available: false })
    } as unknown as DeviceResourceOptions['models'],
    catalog: {
      getModel: async () => ({}),
      getProvider: async () => null
    } as unknown as DeviceResourceOptions['catalog'],
    modelCall,
    sessions: { create: createSession } as unknown as DeviceResourceOptions['sessions'],
    trigger: {} as DeviceResourceOptions['trigger'],
    ledger: {} as DeviceResourceOptions['ledger'],
    runs: { cancel: vi.fn() },
    canUse: async (actor) => allowed && actor.tenantId === tenantId && actor.userId === memberId,
    enterpriseCapabilities: { skills, plugins, mcp }
  });
  const request = (action: 'agent' | 'catalog', payload: object, deviceKey = 'isolated-device') =>
    app.inject({
      method: 'POST',
      url: '/api/v1/device-resources/' + action,
      payload,
      headers: { authorization: 'Bearer ' + deviceKey }
    });
  return {
    app,
    offered,
    modelCall,
    request,
    groupId,
    revokeResource: () => {
      resourceGranted = false;
    },
    revokeReleaseDuringGroupRead: () => {
      revokeReleaseWhileReading = true;
    },
    disconnectGroups: () => {
      groupsUnavailable = true;
    },
    skills,
    plugins,
    tenantId,
    deniedTenant,
    memberId,
    grantedAgent,
    privateAgent,
    skillId,
    mcpId,
    mcp,
    createSession,
    withdraw: () => {
      allowed = false;
    },
    rotate: () => {
      generation++;
    },
    revoke: () => {
      proved = false;
    }
  };
}

it('returns only granted agents and reports denied and failed capability reads separately', async () => {
  const world = deviceCatalog();
  const legacy = await world.request('catalog', {});
  expect(legacy.statusCode).toBe(200);
  expect(legacy.json()).not.toHaveProperty('skills');
  expect(world.skills).not.toHaveBeenCalled();
  expect(legacy.json()).not.toHaveProperty('agentGroups');

  const response = await world.request('catalog', { includeEnterpriseCapabilities: true });
  expect(response.statusCode).toBe(200);
  expect(response.headers['cache-control']).toBe('private, no-store');
  const catalog = response.json();
  expect(catalog.agents).toEqual([
    {
      id: world.grantedAgent,
      name: 'Granted agent',
      source: expect.objectContaining({ id: world.tenantId })
    }
  ]);
  expect(catalog.agentGroups).toEqual([
    {
      id: world.groupId,
      name: 'Planning',
      version: 1,
      members: [{ id: 'agent:' + world.grantedAgent, name: 'Granted agent' }],
      source: expect.objectContaining({ id: world.tenantId })
    }
  ]);
  expect(catalog.skills).toEqual([
    {
      id: world.skillId,
      name: 'Approved skill',
      source: expect.objectContaining({ id: world.tenantId })
    }
  ]);
  expect(catalog.plugins).toEqual([]);
  expect(catalog.mcp).toEqual([
    {
      id: world.mcpId,
      name: 'Approved MCP catalog',
      source: expect.objectContaining({ id: world.tenantId })
    }
  ]);
  expect(catalog.enterpriseCatalog).toEqual({
    agents: { denied: [world.deniedTenant] },
    agentGroups: { denied: [world.deniedTenant], unavailable: [] },
    skills: { denied: [world.deniedTenant], unavailable: [] },
    plugins: { denied: [world.deniedTenant], unavailable: [world.tenantId] },
    mcp: { denied: [world.deniedTenant], unavailable: [] }
  });
  expect(world.skills).toHaveBeenCalledExactlyOnceWith({
    tenantId: world.tenantId,
    userId: world.memberId
  });
  expect(world.plugins).toHaveBeenCalledTimes(1);
});

it.each(['team', 'organization'] as const)(
  'requires current Agent resource access in a %s',
  async (kind) => {
    const world = deviceCatalog(kind);
    world.revokeResource();
    const response = await world.request('catalog', {});
    expect(response.statusCode).toBe(200);
    expect(response.json().agents).toEqual([]);
    const denied = await world.request('agent', {
      tenantId: world.tenantId,
      resourceId: world.grantedAgent,
      prompt: 'No longer granted'
    });
    expect(denied.statusCode).toBe(403);
    expect(world.createSession).not.toHaveBeenCalled();
  }
);

it('includes visible groups from a team hosted on the same KeeCo service', async () => {
  const world = deviceCatalog('team');
  const response = await world.request('catalog', { includeEnterpriseCapabilities: true });
  expect(response.statusCode).toBe(200);
  expect(response.json().agentGroups).toMatchObject([
    {
      id: world.groupId,
      source: { id: world.tenantId, kind: 'team' },
      members: [{ id: 'agent:' + world.grantedAgent }]
    }
  ]);
});

it('hides the group and its sole member when release access ends during the directory read', async () => {
  const world = deviceCatalog();
  world.revokeReleaseDuringGroupRead();
  const response = await world.request('catalog', { includeEnterpriseCapabilities: true });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({ agents: [], agentGroups: [] });
  expect(response.body).not.toContain(world.groupId);
  expect(response.body).not.toContain(world.grantedAgent);
  expect(response.body).not.toContain('Planning');
});

it('keeps other authorized catalog resources visible when the group directory is unavailable', async () => {
  const world = deviceCatalog();
  world.disconnectGroups();
  const response = await world.request('catalog', { includeEnterpriseCapabilities: true });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({
    agents: [{ id: world.grantedAgent }],
    agentGroups: [],
    enterpriseCatalog: { agentGroups: { unavailable: [world.tenantId] } }
  });
});

it('withholds catalog entries after the upstream withdraws access during the read', async () => {
  const world = deviceCatalog();
  world.mcp.mockImplementationOnce(async () => {
    world.withdraw();
    return [{ id: world.mcpId, name: 'Withdrawn MCP catalog' }];
  });
  const response = await world.request('catalog', { includeEnterpriseCapabilities: true });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({
    agents: [],
    agentGroups: [],
    skills: [],
    mcp: [],
    enterpriseCatalog: { mcp: { denied: expect.arrayContaining([world.tenantId]) } }
  });
});

it.each(['revoke', 'rotate'] as const)(
  'refuses private launches and discards the directory when device credentials %s',
  async (transition) => {
    const world = deviceCatalog();
    const agent = await world.request('agent', {
      tenantId: world.tenantId,
      resourceId: world.privateAgent,
      prompt: 'Isolated input'
    });
    expect(agent.statusCode).toBe(403);
    expect(world.createSession).not.toHaveBeenCalled();
    expect((await world.request('catalog', {}, 'another-device')).statusCode).toBe(401);
    world.skills.mockImplementationOnce(async () => {
      world[transition]();
      return [{ id: world.skillId, name: 'No longer visible' }];
    });
    const response = await world.request('catalog', { includeEnterpriseCapabilities: true });
    expect(response.statusCode).toBe(401);
    expect(response.json()).not.toHaveProperty('skills');
    expect(response.json()).not.toHaveProperty('agentGroups');
  }
);

it('keeps a streamed model call alive with blank lines while the model is silent', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => void vi.useRealTimers());
  const world = deviceCatalog();
  world.offered.push({ id: 'model', modelId: 'model', displayName: 'Model' });
  world.modelCall.mockImplementation(async () => {
    vi.advanceTimersByTime(25_000);
    return { content: '答案' };
  });
  const response = await world.app.inject({
    method: 'POST',
    url: '/api/v1/device-resources/conversation',
    headers: { authorization: 'Bearer isolated-device', accept: 'application/x-ndjson' },
    payload: {
      tenantId: world.tenantId,
      resourceId: 'model',
      transcript: [{ role: 'user', content: 'hi' }],
      tools: []
    }
  });
  const lines = response.body.split('\n');
  expect(lines.slice(0, 2)).toEqual(['', '']);
  expect(JSON.parse(lines[2]!)).toMatchObject({
    type: 'result',
    data: { response: { content: '答案' } }
  });
  expect(vi.getTimerCount()).toBe(0);
});
