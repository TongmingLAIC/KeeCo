import { expect, it } from 'vitest';
import { OfficeServiceError } from '@keeco/plugins/documents';
import {
  assertOfficeControlEnabled,
  followOfficeHost
} from '../../packages/plugins/src/modules/office/host-follow.js';

it('follows the office service that is mounted now', async () => {
  const first = { released: false, label: 'first', invoke: () => 'first' };
  const second = { released: false, label: 'second', invoke: () => 'second' };
  let current: typeof first | null = first;
  const host = followOfficeHost(() => current as never);
  expect(host.released).toBe(false);
  expect(host.invoke({ tenantId: 'tenant', userId: 'user' }, 'capabilities', '{}', '')).toBe(
    'first'
  );
  current = null;
  expect(host.released).toBe(true);
  expect(() =>
    host.invoke({ tenantId: 'tenant', userId: 'user' }, 'capabilities', '{}', '')
  ).toThrow(OfficeServiceError);
  current = second;
  expect(host.released).toBe(false);
  expect(host.invoke({ tenantId: 'tenant', userId: 'user' }, 'capabilities', '{}', '')).toBe(
    'second'
  );
  await expect(
    assertOfficeControlEnabled({ authorizationSnapshot: async () => null })
  ).rejects.toThrow(OfficeServiceError);
  await expect(
    assertOfficeControlEnabled({ authorizationSnapshot: async () => ({ revision: 0 }) })
  ).resolves.toBeUndefined();
  await expect(assertOfficeControlEnabled(null)).resolves.toBeUndefined();
});
