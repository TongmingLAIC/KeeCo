import { describe, expect, it, vi } from 'vitest';
import { createFeishuDirectoryLoader } from '../packages/plugins/src/modules/feishu/directory.js';

const proof = {
  version: 'keeco-org-source-v1' as const,
  tenantId: 'tenant-key-1',
  provider: 'feishu' as const,
  externalOrgId: 'tenant-key-1',
  loginHostname: '',
  authority: 'personal-local',
  reference: 'proof-reference',
  bindingDigest: 'binding-digest',
  observedAt: '2026-11-27T00:00:00.000Z',
  expiresAt: '2026-11-28T00:00:00.000Z'
};

function member(openId: string, email?: string, enterpriseEmail?: string) {
  return {
    open_id: openId,
    name: `Member ${openId}`,
    ...(email === undefined ? {} : { email }),
    ...(enterpriseEmail === undefined ? {} : { enterprise_email: enterpriseEmail })
  };
}

/** A loader over a one-department tenant whose member listing is `users`. */
function fixture(
  users: unknown[],
  departments?: { items: unknown[]; has_more?: boolean },
  page?: (url: URL) => unknown
) {
  const sent: string[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    sent.push(url);
    if (url.includes('auth/v3/tenant_access_token/internal'))
      return Response.json({ tenant_access_token: 'tenant-token', expire: 7200 });
    if (url.includes('tenant/v2/tenant/query'))
      return Response.json({ code: 0, data: { tenant: { tenant_key: 'tenant-key-1' } } });
    const override = page?.(new URL(url));
    if (override) return Response.json({ code: 0, data: override });
    if (url.includes('/departments/0/children'))
      return Response.json({
        code: 0,
        data: departments ?? {
          items: [{ open_department_id: 'od-1', parent_department_id: '0', name: 'HQ' }],
          has_more: false
        }
      });
    if (url.includes('find_by_department'))
      return Response.json({ code: 0, data: { items: users, has_more: false } });
    throw new Error(`unexpected request: ${url}`);
  });
  const load = createFeishuDirectoryLoader(
    async () => ({
      externalOrgId: 'tenant-key-1',
      tenantName: 'KeeCo Test',
      clientId: 'cli_test',
      clientSecret: 'test-secret',
      complete: () => proof
    }),
    { fetchImpl: fetchImpl as typeof fetch }
  );
  return { sent, fetchImpl, load };
}

describe('Feishu directory loading', () => {
  it.each(['departments/0/children', 'users/find_by_department'])(
    'rejects truncated and cycling %s pages before issuing a snapshot',
    async (endpoint) => {
      for (const invalid of [
        { items: [] },
        { items: [], has_more: null },
        { items: [], has_more: true, page_token: '   ' },
        { items: [], has_more: true, page_token: 12 }
      ]) {
        const f = fixture([], undefined, (url) => url.pathname.endsWith(endpoint) && invalid);
        await expect(f.load('tenant-key-1')).rejects.toMatchObject({ code: 'invalid_snapshot' });
      }
      let requests = 0;
      const loop = fixture([], undefined, (url) => {
        if (!url.pathname.endsWith(endpoint)) return;
        return { items: [], has_more: true, page_token: ++requests % 2 ? 'a' : 'b' };
      });
      await expect(loop.load('tenant-key-1')).rejects.toMatchObject({ code: 'invalid_snapshot' });
      expect(requests).toBe(3);
    }
  );

  it('tracks member cursors independently for each department', async () => {
    const f = fixture([], undefined, (url) => {
      if (!url.pathname.endsWith('find_by_department')) return;
      return url.searchParams.has('page_token')
        ? { items: [member('ou-1', 'alice@example.com')], has_more: false }
        : { items: [], has_more: true, page_token: 'offset+1' };
    });
    expect((await f.load('tenant-key-1')).users).toMatchObject([
      { id: 'ou-1', departmentIds: ['0', 'od-1'] }
    ]);
  });

  it('does not skip an unidentifiable member as an email warning', async () => {
    const f = fixture([{ name: 'Member without ID' }]);
    await expect(f.load('tenant-key-1')).rejects.toMatchObject({ code: 'invalid_snapshot' });
  });

  it('syncs members with emails and skips members without one, reporting them as warnings', async () => {
    const f = fixture([member('ou-1', 'alice@example.com'), member('ou-2')]);
    const snapshot = await f.load('tenant-key-1');
    expect(snapshot.users).toEqual([
      {
        id: 'ou-1',
        email: 'alice@example.com',
        name: 'Member ou-1',
        departmentIds: ['0', 'od-1']
      }
    ]);
    expect(snapshot.warnings).toEqual([
      { kind: 'member_without_email', id: 'ou-2', name: 'Member ou-2' }
    ]);
  });

  it('keeps the first member of a duplicated email and reports the later one', async () => {
    const f = fixture([member('ou-1', 'Alice@Example.com '), member('ou-2', 'alice@example.com')]);
    const snapshot = await f.load('tenant-key-1');
    expect(snapshot.users.map((user) => user.id)).toEqual(['ou-1']);
    expect(snapshot.warnings).toEqual([
      { kind: 'duplicate_email', id: 'ou-2', name: 'Member ou-2' }
    ]);
  });

  it('still fails the whole run when a department name is missing', async () => {
    const f = fixture([member('ou-1', 'alice@example.com')], {
      items: [{ open_department_id: 'od-1', parent_department_id: '0', name: '  ' }],
      has_more: false
    });
    await expect(f.load('tenant-key-1')).rejects.toMatchObject({
      code: 'org_directory_fields_missing'
    });
  });

  it('fails with the budget error when the member listing never ends', async () => {
    let page = 0;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('auth/v3/tenant_access_token/internal'))
        return Response.json({ tenant_access_token: 'tenant-token', expire: 7200 });
      if (url.includes('tenant/v2/tenant/query'))
        return Response.json({ code: 0, data: { tenant: { tenant_key: 'tenant-key-1' } } });
      if (url.includes('/departments/0/children'))
        return Response.json({
          code: 0,
          data: {
            items: [{ open_department_id: 'od-1', parent_department_id: '0', name: 'HQ' }],
            has_more: false
          }
        });
      if (url.includes('find_by_department'))
        return Response.json({
          code: 0,
          data: {
            items: [member(`ou-${++page}`, `m${page}@example.com`)],
            has_more: true,
            page_token: String(page)
          }
        });
      throw new Error(`unexpected request: ${url}`);
    });
    const load = createFeishuDirectoryLoader(
      async () => ({
        externalOrgId: 'tenant-key-1',
        tenantName: 'KeeCo Test',
        clientId: 'cli_test',
        clientSecret: 'test-secret',
        complete: () => proof
      }),
      { fetchImpl: fetchImpl as typeof fetch }
    );
    await expect(load('tenant-key-1')).rejects.toMatchObject({
      code: 'org_snapshot_too_large'
    });
    expect(fetchImpl.mock.calls.length).toBeLessThanOrEqual(501);
  });
});
