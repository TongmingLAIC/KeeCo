import { describe, expect, it, vi } from 'vitest';
import type { TrustedLocalOwnerView } from '../apps/mobile/host/trusted-entries.js';
import { buildTrustedNavigationEntries } from '../apps/mobile/host/trusted-navigation-entries.js';
import type { TrustedSessionStores } from '../apps/mobile/host/trusted-session-entries.js';

const actor = { tenantId: 'tenant', userId: 'member' };
const owner: TrustedLocalOwnerView = {
  kind: 'local-owner',
  ownerId: 'owner',
  deviceId: 'device',
  deviceName: 'phone',
  accountLinks: [],
  scope: { ...actor, status: 'active' }
};

function fixture(permits: (permission: string) => boolean = () => true) {
  const resolve = vi.fn<() => Promise<TrustedLocalOwnerView | null>>().mockResolvedValue(owner);
  const updatedAt = '2026-01-01T00:00:00.000Z';
  const ownership = vi.fn().mockResolvedValue({ column: 'owner_account_id', id: 'owner' });
  const query = vi.fn(async (sql: string, _params: unknown[]) => ({
    rows: sql.includes('FROM sessions s')
      ? [
          {
            id: 's',
            title: 'ABC',
            updated_at: updatedAt,
            policy_revision: 1,
            role: 'owner',
            history_grant: 1,
            next_input_seq: 1,
            history_from_input_seq: null,
            location: sql.includes('JOIN projects') ? '项目' : null
          }
        ]
      : []
  }));
  const projects = vi
    .fn()
    .mockResolvedValue([
      { id: 'p', name: '项目', description: 'abc', localFolder: 'private', updatedAt }
    ]);
  const file = { name: 'abc', updatedAt, matchedField: 'title', excerpt: '' };
  const files = vi.fn().mockResolvedValue([
    { ...file, id: 'f&1', kind: 'folder' },
    { ...file, id: 'd', kind: 'document', parentId: 'f&1', artifactId: 'private' },
    { ...file, id: 'a', kind: 'attachment' }
  ]);
  const stores = () =>
    ({
      projects: { search: projects, ownership, engine: { query } }
    }) as unknown as TrustedSessionStores;
  const check = vi.fn(async (_domain: string) => {});
  const retain = vi.fn(async (domain: string) => ({
    run: <T>(read: () => Promise<T>) => read(),
    check: () => check(domain)
  }));
  const policy = {
    async withApplicationPolicy<T>(user: unknown, capability: string, work: () => Promise<T>) {
      expect(user).toBe(actor.userId);
      if (!permits(capability))
        throw Object.assign(new Error('revoked'), {
          applicationCapability: capability,
          applicationPublicMessage: '权限已撤销。'
        });
      return work();
    }
  };
  const search = buildTrustedNavigationEntries(
    stores,
    resolve,
    { retain },
    files,
    undefined,
    policy
  ).get('session.search')!;
  return { search, resolve, ownership, query, projects, files, retain, check, stores, policy };
}

describe('mobile workspace search', () => {
  it('does not search project names without project read access or sessions without session read access', async () => {
    const { search, ownership, projects } = fixture((permission) => permission !== 'projects.read');
    expect(await search({ query: 'abc', category: 'all' })).toMatchObject({
      unavailable: ['projects']
    });
    expect(ownership).not.toHaveBeenCalled();
    expect(projects).not.toHaveBeenCalled();
    const denied = fixture((permission) => permission !== 'sessions.read');
    expect(await denied.search({ query: 'abc' })).toMatchObject({
      items: [],
      unavailable: ['sessions']
    });
    expect(denied.query).not.toHaveBeenCalled();
  });

  it('queries each owner-scoped source and publishes only navigable results', async () => {
    const { search, ownership, query, projects, files, retain } = fixture();
    const result = await search({ category: 'all', query: ' ABC ' });
    expect(retain.mock.calls).toEqual([['sessions'], ['projects'], ['documents']]);
    expect(ownership).toHaveBeenCalledWith(actor);
    expect(query.mock.calls[0]?.[1]).toEqual(['member', 'owner', 'tenant', 'personal', 100]);
    expect(projects).toHaveBeenCalledWith(actor, 'abc', 6);
    expect(files).toHaveBeenCalledWith(actor, { query: 'abc', take: 6 });
    expect(result).toMatchObject({
      categories: ['sessions', 'projects', 'files'],
      items: [
        { href: '/session/s', location: '项目' },
        { href: '/files?fileKind=attachment&fileId=a' },
        { href: '/files?folderId=f%261&fileKind=document&fileId=d' },
        { href: '/files?folderId=f%261' },
        { href: '/projects?project=p', matchedField: 'content' }
      ],
      unavailable: [],
      hasMore: false
    });
    expect(JSON.stringify(result)).not.toContain('private');
  });

  it('pages the selected category without reading other sources', async () => {
    const { search, files, retain } = fixture();
    expect(await search({ category: 'files', query: '', offset: 1, limit: 1 })).toMatchObject({
      items: [{ id: 'd' }],
      hasMore: true
    });
    expect(files).toHaveBeenCalledWith(actor, { query: '', take: 3, titlesOnly: true });
    expect(retain).not.toHaveBeenCalled();
  });

  it('keeps catalog names searchable without exposing document content or bypassing file permissions', async () => {
    const { search, files } = fixture((id) => id !== 'documents.read');
    const input = { category: 'files', query: 'abc' };
    expect(await search(input)).toMatchObject({
      unavailable: [],
      items: expect.arrayContaining([expect.objectContaining({ id: 'a' })])
    });
    expect(files).toHaveBeenCalledWith(actor, { query: 'abc', take: 21, titlesOnly: true });
    const denied = fixture((id) => id !== 'files.read');
    expect(await denied.search(input)).toMatchObject({ unavailable: ['files'], items: [] });
    expect(denied.files).not.toHaveBeenCalled();
  });

  it('isolates failed admissions and discards sources revoked while waiting', async () => {
    const { search, projects, retain, check, ownership } = fixture();
    retain.mockImplementation(async (domain) => {
      if (domain === 'projects') throw new Error('unavailable');
      return { run: (read) => read(), check: () => check(domain) };
    });
    check.mockImplementation(async (domain) => {
      if (domain === 'documents') throw new Error('revoked');
    });
    expect(await search({ category: 'all', query: 'abc' })).toMatchObject({
      items: [{ id: 's' }],
      unavailable: ['projects', 'files']
    });
    expect(projects).not.toHaveBeenCalled();
    expect(ownership).not.toHaveBeenCalled();
    expect(await search({ query: '项目' })).toMatchObject({ items: [] });
  });

  it('withholds project context in a session result when its grant ends', async () => {
    const { search, check } = fixture();
    check.mockImplementation(async (domain) => {
      if (domain === 'projects') throw new Error('revoked');
    });
    expect(await search({ query: '项目' })).toMatchObject({ items: [], unavailable: ['sessions'] });
  });

  it('rejects caller identity and withholds results after a device change', async () => {
    const { search, resolve, retain } = fixture();
    await expect(search({ query: '', ownerId: 'other' })).rejects.toMatchObject({
      code: 'trusted_payload_invalid'
    });
    resolve.mockResolvedValueOnce(null);
    expect(await search({ query: '' })).toMatchObject({ status: 401 });
    expect(retain).not.toHaveBeenCalled();
    resolve.mockResolvedValueOnce(owner).mockResolvedValueOnce({ ...owner, deviceId: 'new' });
    expect(await search({ query: '' })).toMatchObject({
      status: 403,
      code: 'search_access_revoked'
    });
    expect(retain.mock.calls).toEqual([['sessions'], ['projects']]);
  });

  it('keeps identity-only hosts scoped to sessions', async () => {
    const { stores, resolve, files, projects } = fixture();
    const search = buildTrustedNavigationEntries(stores, resolve, undefined, files).get(
      'session.search'
    )!;
    expect(await search({ category: 'projects', query: '' })).toMatchObject({
      categories: ['sessions'],
      items: [],
      unavailable: ['projects']
    });
    expect(projects).not.toHaveBeenCalled();
    expect(files).not.toHaveBeenCalled();
  });
});

describe('mobile project navigation', () => {
  const projectId = '0192abba-0000-7000-8000-000000000010';
  const sessionId = '0192abba-0000-7000-8000-000000000011';
  const assignment = { sessionId, projectId, expectedRevision: 1 };
  const batch = { queries: [{ projectIds: [projectId] }] };
  function projectFixture() {
    const denied = new Set<string>();
    const { resolve, retain, stores, files, policy } = fixture((key) => !denied.has(key));
    const update = vi.fn().mockResolvedValue({ id: projectId });
    const assign = vi.fn().mockResolvedValue(undefined);
    const materials = vi.fn().mockResolvedValue([{ id: 'ref' }]);
    const current = stores();
    const methods = {
      list: vi.fn(),
      get: vi.fn(),
      create: vi.fn(),
      sessions: vi.fn(),
      sessionPages: vi.fn(),
      update,
      assign
    };
    Object.assign(current.projects, methods);
    const entries = buildTrustedNavigationEntries(
      () => current,
      resolve,
      { retain },
      files,
      materials,
      policy
    );
    return { entries, resolve, retain, ...methods, materials, denied };
  }

  it.each([
    ['list', null, 'projects.read'],
    ['get', { projectId }, 'projects.read'],
    ['materials', { projectId }, 'projects.read'],
    ['create', { name: '项目', commandKey: 'create' }, 'projects.create'],
    [
      'update',
      { projectId, name: '项目', description: '', lifecycle: 'active', expectedRevision: 1 },
      'projects.manage'
    ],
    ['assign', assignment, 'projects.manage'],
    ['assign', assignment, 'sessions.manage'],
    ['sessions', { projectId }, 'projects.read'],
    ['sessions', { projectId }, 'sessions.read'],
    ['sessionPages', batch, 'projects.read'],
    ['sessionPages', batch, 'sessions.read']
  ] as const)(
    'blocks project.%s before storage when %j lacks %s',
    async (key, input, capability) => {
      const target = projectFixture();
      target.denied.add(capability);
      expect(await target.entries.get('project.' + key)!(input)).toMatchObject({
        ok: false,
        status: 403,
        code: capability.startsWith('sessions.')
          ? 'session_application_denied'
          : 'project_application_denied'
      });
      expect(target[key]).not.toHaveBeenCalled();
    }
  );

  it('withholds data on a late project or session policy revocation', async () => {
    const { entries, denied, sessions, materials } = projectFixture();
    sessions.mockImplementationOnce(async () => {
      denied.add('sessions.read');
      return [{ title: 'private' }];
    });
    expect(await entries.get('project.sessions')!({ projectId })).toMatchObject({
      status: 403,
      code: 'session_application_denied'
    });
    materials.mockImplementationOnce(async () => {
      denied.add('projects.read');
      return [{ id: 'ref' }];
    });
    expect(await entries.get('project.materials')!({ projectId })).toMatchObject({
      status: 403,
      code: 'project_application_denied'
    });
  });

  it('refuses a runtime with no project authority', async () => {
    const { stores, resolve, retain } = fixture();
    const entries = buildTrustedNavigationEntries(stores, resolve, { retain }, undefined);
    expect(await entries.get('project.list')!(null)).toMatchObject({
      status: 503,
      code: 'project_application_unavailable'
    });
  });

  it('uses the active local owner and the caller’s revision when updating and assigning', async () => {
    const { entries, retain, update, assign } = projectFixture();
    const input = { name: '项目', description: '计划', lifecycle: 'active', expectedRevision: 3 };
    expect(
      await entries.get('project.update')!({ projectId, ...input, userId: 'other' })
    ).toMatchObject({ status: 400 });
    expect(update).not.toHaveBeenCalled();
    expect(await entries.get('project.update')!({ projectId, ...input })).toEqual({
      project: { id: projectId }
    });
    expect(update).toHaveBeenCalledWith(actor, projectId, input);
    for (const [id, revision] of [
      [projectId, 0],
      [null, 1]
    ] as const) {
      expect(
        await entries.get('project.assign')!({
          sessionId,
          projectId: id,
          expectedRevision: revision
        })
      ).toEqual({ updated: true });
      expect(assign).toHaveBeenLastCalledWith(actor, sessionId, id, revision);
    }
    expect(retain.mock.calls).toEqual([['sessions'], ['sessions']]);
  });

  it('declines project changes without the installed plugin runtime', async () => {
    const { stores, resolve } = fixture();
    const entries = buildTrustedNavigationEntries(stores, resolve, undefined, undefined);
    const input = {
      projectId,
      name: '计划',
      description: '',
      lifecycle: 'active',
      expectedRevision: 1
    };
    expect(await entries.get('project.update')!(input)).toMatchObject({ ok: false, status: 503 });
    expect(
      await entries.get('project.assign')!({ sessionId, projectId, expectedRevision: 1 })
    ).toMatchObject({ ok: false, status: 503 });
  });

  it('withholds project references when the owner changes during a document read', async () => {
    const { entries, materials, retain, resolve } = projectFixture();
    const read = entries.get('project.materials')!;
    expect(await read({ projectId })).toEqual({ materials: [{ id: 'ref' }] });
    expect(retain).toHaveBeenCalledWith('documents');
    expect(materials).toHaveBeenCalledWith(actor, projectId);
    resolve.mockResolvedValueOnce(owner).mockResolvedValueOnce(null);
    expect(await read({ projectId })).toMatchObject({
      ok: false,
      status: 403,
      code: 'project_denied'
    });
    resolve.mockResolvedValueOnce(null);
    expect(await read({ projectId })).toMatchObject({ ok: false, status: 401 });
    expect(materials).toHaveBeenCalledTimes(2);
  });
});
