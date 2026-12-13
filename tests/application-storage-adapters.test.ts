import { describe, expect, it, vi } from 'vitest';
import type { StorageEngine } from '@keeco/storage';
import {
  createSkillHubCredentialReader,
  createSkillHubCredentialWriter
} from '../apps/api/src/storage/skill-hub-credentials.js';
import {
  createChannelBindingUserReader,
  createChannelBindingAuditWriter
} from '../apps/api/src/storage/channel-binding-store.js';

function database() {
  const query = vi.fn().mockResolvedValue({ rows: [], changes: 0 });
  return { query, pool: { query } as unknown as StorageEngine };
}
const secrets = {
  encrypt: (value: string) => `sealed:${value}`,
  decrypt: (value: string) => {
    if (!value.startsWith('sealed:')) throw new Error('invalid sealed value');
    return value.slice(7);
  }
};

describe('extracted application storage adapters', () => {
  it('seals credentials and qualifies every read and write by tenant and source', async () => {
    const { query, pool } = database();
    const writer = createSkillHubCredentialWriter(pool, secrets);
    await writer.save('tenant-a', 'community', 'test-key');
    expect(query.mock.calls[0]?.[1]?.slice(0, 3)).toEqual([
      'tenant-a',
      'community',
      'sealed:test-key'
    ]);
    query.mockResolvedValue({ rows: [{ credential_ref: 'sealed:test-key' }], changes: 1 });
    expect(
      await createSkillHubCredentialReader(pool, secrets, 'tenant-b').resolveApiKey('community')
    ).toBe('test-key');
    expect(query.mock.lastCall?.[1]).toEqual(['tenant-b', 'community']);
    expect(await writer.preview('tenant-a', 'community')).toBe('te***ey');
    expect(query.mock.lastCall?.[1]).toEqual(['tenant-a', 'community']);
    query.mockResolvedValue({ rows: [], changes: 1 });
    expect(await writer.remove('tenant-a', 'community')).toBe(true);
    expect(query.mock.lastCall?.[1]).toEqual(['tenant-a', 'community']);
  });
  it('keeps missing credentials distinct from unavailable decryption', async () => {
    const { query, pool } = database();
    const reader = createSkillHubCredentialReader(pool, null, 'tenant');
    expect(await reader.resolveApiKey('source')).toBeNull();
    query.mockResolvedValue({ rows: [{ credential_ref: 'corrupt' }] });
    await expect(reader.resolveApiKey('source')).rejects.toMatchObject({
      code: 'hub_credential_unavailable'
    });
    expect(await createSkillHubCredentialWriter(pool, secrets).preview('tenant', 'source')).toBe(
      '***'
    );
    await expect(
      createSkillHubCredentialReader(pool, secrets, 'tenant').resolveApiKey('source')
    ).rejects.toThrow('invalid sealed value');
  });
  it('masks short Unicode keys by code point and reports absent deletions', async () => {
    const { query, pool } = database();
    const writer = createSkillHubCredentialWriter(pool, secrets);
    expect(await writer.preview('tenant', 'source')).toBeNull();
    expect(await writer.remove('tenant', 'source')).toBe(false);
    query.mockResolvedValue({ rows: [{ credential_ref: 'sealed:字😀文' }] });
    expect(await writer.preview('tenant', 'source')).toBe('***');
  });
  it('reads binding users within the requested tenant and preserves missing storage', async () => {
    expect(await createChannelBindingUserReader(null).credentialById('tenant', 'user')).toBeNull();
    const { query, pool } = database();
    expect(await createChannelBindingUserReader(pool).credentialById('tenant', 'user')).toBeNull();
    expect(query.mock.lastCall?.[1]).toEqual(['user', 'tenant']);
    query.mockResolvedValue({ rows: [{ id: 'user', tenant_id: 'tenant', status: 'disabled' }] });
    expect(await createChannelBindingUserReader(pool).credentialById('tenant', 'user')).toEqual({
      userId: 'user',
      tenantId: 'tenant',
      status: 'disabled'
    });
  });
  it('preserves the audit envelope and lets the existing service own failure handling', async () => {
    const { query, pool } = database();
    const audit = createChannelBindingAuditWriter(pool);
    const entry = {
      action: 'identity.channel_binding.fail' as const,
      resourceType: 'channel_binding' as const,
      resourceId: 'binding',
      payload: { provider: 'feishu', externalUserId: 'external' }
    };
    await audit.record(entry);
    expect(query.mock.lastCall?.[1]?.slice(0, 6)).toEqual([
      '',
      '',
      'identity.channel_binding.fail',
      'channel_binding',
      'binding',
      JSON.stringify(entry.payload)
    ]);
    query.mockRejectedValue(new Error('storage unavailable'));
    await expect(audit.record(entry)).rejects.toThrow('storage unavailable');
  });
});
