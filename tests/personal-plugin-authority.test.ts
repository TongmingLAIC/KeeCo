import { expect, it, vi } from 'vitest';
import { localStandardAuthority } from '../apps/api/src/local-plugin-authority.js';

const actor = { tenantId: 'tenant', subjectKind: 'user', subjectId: 'owner' } as const;
const owner = { tenantId: actor.tenantId, userId: actor.subjectId };

it('checks both requested and stored scopes in one live lookup per batch', async () => {
  const currentOwner = vi.fn(async () => owner);
  const installationScopes = vi.fn(
    async () =>
      new Map([
        ['mine', { scopeKind: 'user', scopeId: owner.userId }],
        ['private', { scopeKind: 'user', scopeId: 'other' }],
        ['shared', { scopeKind: 'tenant', scopeId: null }],
        ['here', { scopeKind: 'workspace', scopeId: 'current' }],
        ['elsewhere', { scopeKind: 'workspace', scopeId: 'other' }]
      ])
  );
  const authority = localStandardAuthority({ installationScopes }, currentOwner, 'current');
  const decisions = await authority.authorizeMany(actor, 'read', [
    { installationId: 'private', scopeKind: 'tenant' },
    { installationId: 'here' },
    { installationId: 'missing' },
    { installationId: 'shared' },
    { installationId: 'elsewhere', scopeKind: 'workspace', scopeId: 'current' },
    { installationId: 'mine' },
    { installationId: 'mine', scopeKind: 'user', scopeId: 'other' }
  ]);
  expect(decisions).toEqual([false, true, false, true, false, true, false]);
  expect(currentOwner).toHaveBeenCalledTimes(1);
  expect(installationScopes).toHaveBeenCalledExactlyOnceWith(actor.tenantId, [
    'private',
    'here',
    'missing',
    'shared',
    'elsewhere',
    'mine'
  ]);

  installationScopes.mockResolvedValueOnce(new Map());
  expect(await authority.authorize(actor, 'upgrade', { installationId: 'mine' })).toBe(false);
  expect(currentOwner).toHaveBeenCalledTimes(2);
  expect(installationScopes).toHaveBeenCalledTimes(2);
});

it('rechecks the owner and skips installation reads for unrelated actors or unscoped requests', async () => {
  const currentOwner = vi.fn<() => Promise<typeof owner | null>>().mockResolvedValue(owner);
  const installationScopes = vi.fn(async () => new Map());
  const authority = localStandardAuthority({ installationScopes }, currentOwner, 'current');
  const targets = [{}, { installationId: 'shared' }];
  expect(await authority.authorize(actor, 'read', {})).toBe(true);
  for (const other of [
    { ...actor, subjectKind: 'service' as const },
    { ...actor, subjectId: 'other' },
    { ...actor, tenantId: 'other' }
  ])
    expect(await authority.authorizeMany(other, 'read', targets)).toEqual([false, false]);
  currentOwner.mockResolvedValueOnce(null);
  expect(await authority.authorizeMany(actor, 'read', targets)).toEqual([false, false]);
  expect(installationScopes).not.toHaveBeenCalled();
});
