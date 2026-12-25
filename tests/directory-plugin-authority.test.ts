import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { StandardPluginError } from '@keeco/plugin-platform';
import { SqliteOwnerError } from '@keeco/storage';
import type {
  ApplicationInvocation,
  PluginComponentBinding,
  AuthorizationRequest,
  Principal
} from '@keeco/contracts';
import { localDirectoryAuthority } from '../packages/plugins/src/modules/directory/host/authority.js';

// Deterministic authority-port tests; these do not claim model or platform readiness.
function world() {
  const owner = {
    ownerId: newEntityId(),
    deviceId: newEntityId(),
    userId: newEntityId(),
    tenantId: newEntityId()
  };
  const principal: Extract<Principal, { kind: 'local-owner' }> = {
    kind: 'local-owner',
    ownerId: owner.ownerId,
    deviceId: owner.deviceId,
    scope: { userId: owner.userId, tenantId: owner.tenantId },
    proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: new Date().toISOString() }
  };
  const binding: PluginComponentBinding = {
    installationId: newEntityId(),
    packageId: newEntityId(),
    packageKey: '@keeco/plugins/directory',
    packageDigest: 'sha256:' + 'a'.repeat(64),
    componentId: 'host',
    controlVersion: 1,
    resourceId: newEntityId()
  };
  const state = {
    ready: true,
    authorization: true,
    policy: true,
    final: true,
    commits: 0,
    requests: [] as AuthorizationRequest[],
    events: [] as string[],
    atStoreGuard: async () => {}
  };
  const authority = localDirectoryAuthority({
    owner: async () => owner,
    authorization: {
      async authorize(request) {
        state.requests.push(request);
        state.events.push('authorize');
        return state.authorization
          ? {
              effect: 'allow',
              decisionId: newEntityId(),
              policyVersion: 'test',
              expiresAt: null,
              obligations: []
            }
          : { effect: 'deny', decisionId: newEntityId(), reason: 'revoked' };
      }
    },
    plugin: () => ({
      resolve: async () => (state.ready ? binding : null),
      assert: async (_actor, expected) => {
        expect(expected).toEqual(binding);
        if (!state.ready) throw new StandardPluginError('owner_unavailable', 'stopped');
      },
      async withCommit(_actor, expected, action) {
        expect(expected).toEqual(binding);
        state.events.push('store');
        await state.atStoreGuard();
        if (!state.ready) throw new StandardPluginError('owner_unavailable', 'stopped');
        return action();
      }
    }),
    async policy(ownerId, capability, action) {
      expect(ownerId).toBe(owner.ownerId);
      expect(capability).toBe('directory.read');
      state.events.push('policy');
      if (!state.policy) throw new Error('policy_revoked');
      return action();
    }
  });
  const action = async () => {
    state.commits++;
    state.events.push('action');
    return 'contact-result';
  };
  const agent: Extract<ApplicationInvocation, { kind: 'agent' }> = {
    kind: 'agent',
    principal: {
      kind: 'agent-run',
      runId: newEntityId(),
      delegationId: newEntityId(),
      initiator: principal,
      scope: principal.scope
    },
    context: { capabilityId: 'directory.read', callId: 'tool:read', pluginComponent: binding },
    async withCommitGuard(task) {
      state.events.push('invocation');
      if (!state.final) throw new Error('invocation_revoked');
      return task();
    }
  };
  return { authority, owner, principal, state, action, agent };
}

it('limits the device evaluator to the current owner/device/scope and directory resource', async () => {
  const w = world();
  const request: AuthorizationRequest = {
    principal: w.principal,
    action: 'application.invoke',
    resource: { type: 'directory', id: w.owner.ownerId, scope: w.principal.scope }
  };
  expect(await w.authority.evaluator.evaluate(request)).toMatchObject({
    effect: 'allow',
    obligations: [{ kind: 'audit' }]
  });
  for (const changed of [
    { ...request, principal: { ...w.principal, ownerId: newEntityId() } },
    { ...request, principal: { ...w.principal, deviceId: newEntityId() } },
    {
      ...request,
      principal: { ...w.principal, scope: { ...w.principal.scope, userId: newEntityId() } }
    },
    {
      ...request,
      principal: { ...w.principal, scope: { ...w.principal.scope, tenantId: newEntityId() } }
    },
    { ...request, action: 'other.invoke' },
    { ...request, resource: { ...request.resource, type: 'todos' } },
    { ...request, resource: { ...request.resource, id: newEntityId() } }
  ])
    expect(await w.authority.evaluator.evaluate(changed)).toMatchObject({ effect: 'deny' });
});

it('keeps the resource, installation and application policy gates on human reads', async () => {
  const w = world();
  expect(
    await w.authority.admission(
      { kind: 'human', principal: w.principal },
      w.owner.ownerId,
      'directory.read',
      w.action
    )
  ).toBe('contact-result');
  expect(w.state.events).toEqual(['authorize', 'store', 'policy', 'action']);
  expect(w.state.requests[0]).toMatchObject({
    action: 'application.invoke',
    resource: { type: 'directory', id: w.owner.ownerId },
    context: { operation: 'directory.read' }
  });
});

it('rejects a foreign resource owner before authorization or effects', async () => {
  const w = world();
  await expect(
    w.authority.admission(
      { kind: 'human', principal: w.principal },
      newEntityId(),
      'directory.read',
      w.action
    )
  ).rejects.toMatchObject({ statusCode: 403 });
  expect(w.state.events).toEqual([]);
  expect(w.state.commits).toBe(0);
});

it('refuses authorization denial and missing host preparation without reading content', async () => {
  const w = world();
  w.state.authorization = false;
  await expect(
    w.authority.admission(
      { kind: 'human', principal: w.principal },
      w.owner.ownerId,
      'directory.read',
      w.action
    )
  ).rejects.toMatchObject({ statusCode: 403 });
  w.state.authorization = true;
  w.state.ready = false;
  await expect(
    w.authority.admission(
      { kind: 'human', principal: w.principal },
      w.owner.ownerId,
      'directory.read',
      w.action
    )
  ).rejects.toMatchObject({ statusCode: 409 });
  expect(w.state.commits).toBe(0);
});

it('rechecks preparation after entering the installation commit guard', async () => {
  const w = world();
  w.state.atStoreGuard = async () => {
    w.state.ready = false;
  };
  await expect(
    w.authority.admission(
      { kind: 'human', principal: w.principal },
      w.owner.ownerId,
      'directory.read',
      w.action
    )
  ).rejects.toMatchObject({ statusCode: 409 });
  expect(w.state.commits).toBe(0);
  expect(w.state.events).toEqual(['authorize', 'store']);
});

it('keeps the declared capability and final agent invocation guard before content use', async () => {
  const w = world();
  await expect(
    w.authority.admission(
      { ...w.agent, context: { capabilityId: 'directory.delete' } },
      w.owner.ownerId,
      'directory.read',
      w.action
    )
  ).rejects.toMatchObject({ statusCode: 403 });
  expect(w.state.events).toEqual([]);
  w.state.final = false;
  await expect(
    w.authority.admission(w.agent, w.owner.ownerId, 'directory.read', w.action)
  ).rejects.toThrow('invocation_revoked');
  expect(w.state.commits).toBe(0);
  w.state.events = [];
  w.state.final = true;
  expect(await w.authority.admission(w.agent, w.owner.ownerId, 'directory.read', w.action)).toBe(
    'contact-result'
  );
  expect(w.state.events).toEqual(['authorize', 'store', 'policy', 'invocation', 'action']);
});

it('does not bypass an application policy revoked after resource authorization', async () => {
  const w = world();
  w.state.atStoreGuard = async () => {
    w.state.policy = false;
  };
  await expect(
    w.authority.admission(w.agent, w.owner.ownerId, 'directory.read', w.action)
  ).rejects.toThrow('policy_revoked');
  expect(w.state.commits).toBe(0);
});

it.each([
  new SqliteOwnerError('sqlite_compare_and_swap_failed'),
  new StandardPluginError('conflict', 'stale')
])('returns a recoverable conflict for the final store fence: %s', async (error) => {
  const w = world();
  w.state.atStoreGuard = async () => {
    throw error;
  };
  await expect(
    w.authority.admission(w.agent, w.owner.ownerId, 'directory.read', w.action)
  ).rejects.toMatchObject({ statusCode: 409, applicationPublicMessage: expect.any(String) });
  expect(w.state.commits).toBe(0);
});
