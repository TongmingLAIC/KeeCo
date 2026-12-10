import Fastify from 'fastify';
import { expect, it, onTestFinished, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  registerDeviceResources,
  type DeviceResourceOptions
} from '../apps/api/src/device-resources.js';

function deviceCatalog() {
  const accountId = newEntityId();
  const deviceId = newEntityId();
  const memberId = newEntityId();
  const tenantId = newEntityId();
  const deniedTenant = newEntityId();
  const grantedAgent = newEntityId();
  const privateAgent = newEntityId();
  const releaseId = newEntityId();
  const skillId = newEntityId();
  const mcpId = newEntityId();
  const members = [
    { id: memberId, tenant_id: tenantId, kind: 'organization', name: 'Organization' },
    { id: newEntityId(), tenant_id: deniedTenant, kind: 'organization', name: 'Restricted' }
  ];
  let proved = true;
  let allowed = true;
  const query = vi.fn(async (sql: string, parameters: string[]) => {
    if (sql.includes('identity_device_credential_generations'))
      return { rows: proved ? [{ account_id: accountId }] : [] };
    if (sql.includes('FROM identity_account_memberships')) return { rows: members };
    if (sql.includes('JOIN agent_center_grants'))
      return {
        rowCount: Number(
          parameters[0] === tenantId &&
            parameters[1] === releaseId &&
            parameters[2] === memberId &&
            parameters[3] === grantedAgent
        )
      };
    throw Error('Unexpected catalog query');
  });
  const skills = vi.fn(async () => [{ id: skillId, name: 'Approved skill' }]);
  const mcp = vi.fn(async () => [{ id: mcpId, name: 'Approved MCP catalog' }]);
  const plugins = vi.fn(async () => {
    throw Error('Plugin service unavailable');
  });
  const createSession = vi.fn();
  const app = Fastify();
  onTestFinished(() => app.close());
  registerDeviceResources(app, {
    pool: { query } as unknown as DeviceResourceOptions['pool'],
    devices: {
      resolveDevicePrincipal: async ({ deviceKey }) =>
        deviceKey === 'isolated-device'
          ? { accountId, deviceId, ownerUserId: memberId, generation: 1 }
          : null
    } as DeviceResourceOptions['devices'],
    lifecycle: {
      listInstallations: async () =>
        [grantedAgent, privateAgent].map((agentId) => ({ agentId, status: 'installed' })),
      resolveInstalledConfig: async ({ agentId }: { agentId: string }) => ({
        canonicalSpec: {
          metadata: { name: agentId === grantedAgent ? 'Granted agent' : 'Private agent' }
        },
        release: { id: releaseId, agentId, audience: 'store' }
      })
    } as unknown as DeviceResourceOptions['lifecycle'],
    agents: {
      listAgents: async () => [{ id: grantedAgent }, { id: privateAgent }]
    } as unknown as DeviceResourceOptions['agents'],
    models: {
      listModelsForUser: async () => [],
      defaultPreferenceView: async () => ({ available: false })
    } as unknown as DeviceResourceOptions['models'],
    catalog: {} as DeviceResourceOptions['catalog'],
    modelCall: vi.fn(),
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
    request,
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
    skills: [],
    mcp: [],
    enterpriseCatalog: { mcp: { denied: expect.arrayContaining([world.tenantId]) } }
  });
});

it('refuses a private agent before launching and discards catalog data after device revocation', async () => {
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
    world.revoke();
    return [{ id: world.skillId, name: 'No longer visible' }];
  });
  const response = await world.request('catalog', { includeEnterpriseCapabilities: true });
  expect(response.statusCode).toBe(401);
  expect(response.json()).not.toHaveProperty('skills');
});
