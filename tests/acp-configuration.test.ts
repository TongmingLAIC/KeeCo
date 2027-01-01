import { afterEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { newEntityId } from '@keeco/ids';
import {
  AcpClientRole,
  InMemoryAcpProtocolStore,
  executionPrincipalFromTransport,
  type AcpOperation
} from '@keeco/protocol-acp';

const roles: AcpClientRole[] = [];
afterEach(async () => {
  await Promise.all(roles.splice(0).map((role) => role.close()));
});
async function setup(mode = 'normal', timeout = 1000) {
  const store = new InMemoryAcpProtocolStore();
  const principal = {
    kind: 'user' as const,
    id: newEntityId(),
    tenantId: newEntityId(),
    workspaceId: newEntityId()
  };
  const denied = new Set<AcpOperation['kind']>();
  const deps = {
    protocolStore: store,
    authorization: {
      authenticate: async () => principal,
      authorize: async (_p: unknown, op: AcpOperation) =>
        denied.has(op.kind)
          ? { allowed: false as const, code: 'denied', message: 'denied' }
          : { allowed: true as const },
      executionPrincipalOf: executionPrincipalFromTransport
    },
    registry: {
      get: async () => ({
        peerId: 'fixture',
        name: 'controlled peer',
        command: process.execPath,
        args: [
          fileURLToPath(new URL('./fixtures/acp-host/config-agent.mjs', import.meta.url)),
          mode
        ],
        trust: 'first-party' as const
      }),
      list: async () => []
    },
    config: {
      clientInfo: { name: 'acceptance', version: '1' },
      allowFirstPartyTrustedHost: true,
      requestTimeoutMs: timeout
    }
  };
  const role = new AcpClientRole(deps);
  roles.push(role);
  const connection = await role.connect({ peerId: 'fixture', principal });
  const { sessionId } = await connection.newSession('/tmp');
  return { store, principal, role, connection, sessionId, denied, deps };
}
describe('ACP configuration across real peer stdio', () => {
  it('records observed values and confirmed response, and owner-scoped history survives a new role', async () => {
    const h = await setup();
    expect((await h.connection.configuration(h.sessionId)).options[0]?.currentValue).toBe('fast');
    const receipt = await h.connection.setConfiguration(h.sessionId, 'model', 'careful');
    expect(receipt).toMatchObject({ kind: 'confirmed', matchesRequest: true });
    expect((await h.connection.configuration(h.sessionId)).options[0]?.currentValue).toBe(
      'careful'
    );
    await h.connection.close('acceptance');
    expect((await h.connection.configuration(h.sessionId)).available).toBe(false);
    const restored = new AcpClientRole(h.deps);
    roles.push(restored);
    const history = await restored.configurationHistory({
      principal: h.principal,
      peerId: 'fixture',
      sessionId: h.sessionId
    });
    expect(history).toMatchObject({ historical: true, available: false, unconfirmedRequests: [] });
    expect(history.events.filter((e) => e.kind === 'requested')).toHaveLength(1);
    expect(history.events.at(-1)?.id).toMatch(/^[a-f0-9-]{14}7/);
    await expect(
      restored.configurationHistory({
        principal: { ...h.principal, id: newEntityId() },
        peerId: 'fixture',
        sessionId: h.sessionId
      })
    ).rejects.toThrow('未知');
  });
  it.each(['reject', 'timeout', 'exit'])(
    'keeps %s distinct from confirmation and never replays the request',
    async (mode) => {
      const h = await setup(mode, 60);
      const receipt = await h.connection.setConfiguration(h.sessionId, 'model', 'careful');
      expect(receipt.kind).toBe(mode === 'reject' ? 'rejected' : 'unknown');
      expect(JSON.stringify(receipt)).not.toContain('private peer error');
      await h.role.recover();
      const state = await h.connection.configuration(h.sessionId);
      expect(state.events.filter((e) => e.kind === 'requested')).toHaveLength(1);
      expect(state.options[0]?.currentValue).toBe('fast');
      if (mode !== 'reject') expect(state.available).toBe(false);
    }
  );
  it('reports the actual different value without pretending the request took effect', async () => {
    const h = await setup('different');
    expect(await h.connection.setConfiguration(h.sessionId, 'model', 'careful')).toMatchObject({
      kind: 'confirmed',
      matchesRequest: false
    });
    expect((await h.connection.configuration(h.sessionId)).options[0]?.currentValue).toBe('fast');
  });
  it('never overwrites a newer notification with an older set response', async () => {
    const h = await setup('race');
    await h.connection.setConfiguration(h.sessionId, 'model', 'careful');
    const state = await h.connection.configuration(h.sessionId);
    expect(state.options[0]?.currentValue).toBe('notified');
    expect(state.events.some((e) => e.source === 'notification')).toBe(true);
  });
  it('does not mask an invalid newer notification with an older successful response', async () => {
    const h = await setup('invalid-notification');
    await h.connection.setConfiguration(h.sessionId, 'model', 'careful');
    const state = await h.connection.configuration(h.sessionId);
    expect(state.available).toBe(false);
    expect(state.events.some((e) => e.reason === 'invalid_configuration_observation')).toBe(true);
  });
  it('refuses unsupported/invalid selections, concurrent changes and revoked access', async () => {
    const unsupported = await setup('unsupported');
    expect((await unsupported.connection.configuration(unsupported.sessionId)).available).toBe(
      false
    );
    await expect(
      unsupported.connection.setConfiguration(unsupported.sessionId, 'model', 'fast')
    ).rejects.toThrow('不支持');
    const h = await setup('race');
    await expect(h.connection.setConfiguration(h.sessionId, 'model', 'invented')).rejects.toThrow(
      '不支持'
    );
    const first = h.connection.setConfiguration(h.sessionId, 'model', 'careful');
    await expect(h.connection.setConfiguration(h.sessionId, 'model', 'fast')).rejects.toThrow(
      '正在进行中'
    );
    await first;
    h.denied.add('outbound-config-write');
    await expect(h.connection.setConfiguration(h.sessionId, 'model', 'fast')).rejects.toThrow(
      '被拒绝'
    );
    h.denied.add('outbound-config-read');
    await expect(h.connection.configuration(h.sessionId)).rejects.toThrow('被拒绝');
  });
});
