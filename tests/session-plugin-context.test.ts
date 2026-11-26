import { expect, it, vi } from 'vitest';
import {
  SessionPluginContextCache,
  sessionPluginContextIdentity
} from '../apps/api/src/session-plugin-context.js';
import type { ExecutionPrincipal } from '@keeco/agent-runtime';

it('reuses metadata across fresh possession proofs while separating devices', () => {
  const principal: ExecutionPrincipal = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    subject: { kind: 'user', id: 'user' },
    source: 'trusted-local',
    delegatedBy: null,
    localOwnerAuthentication: {
      kind: 'local-owner',
      ownerId: 'owner',
      deviceId: 'device',
      proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: new Date(0).toISOString() }
    }
  };
  const renewed = {
    ...principal,
    localOwnerAuthentication: {
      ...principal.localOwnerAuthentication!,
      proof: { ...principal.localOwnerAuthentication!.proof, verifiedAt: new Date(1).toISOString() }
    }
  };
  expect(sessionPluginContextIdentity(renewed)).toEqual(sessionPluginContextIdentity(principal));
  expect(renewed.localOwnerAuthentication.proof.verifiedAt).not.toEqual(
    principal.localOwnerAuthentication!.proof.verifiedAt
  );
  renewed.localOwnerAuthentication.deviceId = 'other-device';
  expect(sessionPluginContextIdentity(renewed)).not.toEqual(
    sessionPluginContextIdentity(principal)
  );
});

it('shares concurrent metadata reads without sharing mutable results or owner/revision entries', async () => {
  const cache = new SessionPluginContextCache();
  const load = vi.fn(async () => ({ tools: ['files.read'] }));
  const [first, second] = await Promise.all([
    cache.read('owner-a:revision-1', load),
    cache.read('owner-a:revision-1', load)
  ]);
  first.tools.length = 0;
  expect(second.tools).toEqual(['files.read']);
  expect(await cache.read('owner-a:revision-1', load)).toEqual(second);
  expect(load).toHaveBeenCalledTimes(1);
  await cache.read('owner-b:revision-1', load);
  await cache.read('owner-a:revision-2', load);
  expect(load).toHaveBeenCalledTimes(3);
});

it('retries failed context loads and refreshes expired runtime metadata', async () => {
  const cache = new SessionPluginContextCache();
  const load = vi.fn().mockRejectedValueOnce(new Error('changed')).mockResolvedValue({ tools: [] });
  await expect(cache.read('owner:1', load)).rejects.toThrow('changed');
  expect(await cache.read('owner:1', load, 0)).toEqual({ tools: [] });
  await cache.read('owner:1', load);
  expect(load).toHaveBeenCalledTimes(3);
});

it('discards an in-flight old catalog and shares the replacement after invalidation', async () => {
  const cache = new SessionPluginContextCache();
  let complete!: (value: string[]) => void;
  const load = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<string[]>((resolve) => {
          complete = resolve;
        })
    )
    .mockResolvedValue(['updated-tool']);
  const pending = cache.read('same-installation', load);
  await Promise.resolve();
  cache.invalidate();
  const updated = cache.read('same-installation', load);
  complete(['removed-tool']);
  expect(await pending).toEqual(['updated-tool']);
  expect(await updated).toEqual(['updated-tool']);
  expect(load).toHaveBeenCalledTimes(2);
});
