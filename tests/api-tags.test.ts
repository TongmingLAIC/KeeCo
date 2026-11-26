import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isEntityId } from '@keeco/ids';
import Fastify, { type FastifyInstance } from 'fastify';
import { SqliteDatabase } from '@keeco/storage/local';
import {
  InMemoryTagStore,
  InMemoryTagsAuditLog,
  MemoryTagsTransactor,
  TagsService,
  type Tag,
  type TagUsageReader,
  type TagUsageSnapshot,
  type TagsPermissionPort,
  type TagsServiceDeps
} from '@keeco/tags';
import { registerTagsRoutes } from '../apps/api/src/tags.js';
import { SqliteTags } from '../apps/api/src/storage/tag-store-sqlite.js';

/**
 * P21a HTTP adapters: the four legacy POST tag endpoints on a standalone
 * Fastify instance with the in-memory domain fixture — the legacy
 * {data, pagination} envelope (plus the additive usageUnavailable
 * disclosure), camelCase DTOs, partial updates, and the problem envelope.
 */

const FIXED_NOW = new Date('2026-01-01T00:00:00Z');
const PRINCIPAL = 'tenant-1|user-1';

const allowPort: TagsPermissionPort = { authorize: async () => 'allow' };
const denyPort: TagsPermissionPort = { authorize: async () => 'deny' };
const brokenPort: TagsPermissionPort = {
  authorize: async () => {
    throw new Error('permission backend down');
  }
};

const tag = (id: string, label: string, over: Partial<Tag> = {}): Tag => ({
  id,
  label: label,
  iconKey: '',
  avatarUrl: '',
  badge: '',
  colorTheme: 'system',
  colorHex: '',
  type: 'general',
  description: '',
  status: 'active',
  sortOrder: 1,
  usageCount: 0,
  createdAt: FIXED_NOW,
  updatedAt: FIXED_NOW,
  ...over,
  i18n: { defaultLocale: 'zh-CN', translations: { 'zh-CN': { label: label, description: '' } } }
});

const SEEDS: readonly Tag[] = [
  tag('aaaaaaaaaaaa', 'Alpha', { sortOrder: 1 }),
  tag('bbbbbbbbbbbb', 'Beta', { sortOrder: 2, status: 'disabled' }),
  tag('cccccccccccc', 'Gamma', { sortOrder: 3, type: 'feature' })
];

interface Harness {
  app: FastifyInstance;
  service: TagsService;
}

const cleanup: FastifyInstance[] = [];
afterEach(async () => {
  for (const app of cleanup.splice(0).reverse()) await app.close();
});

function makeHarness(depsOver: Partial<TagsServiceDeps> = {}): Harness {
  const deps: TagsServiceDeps = {
    store: new InMemoryTagStore(
      SEEDS,
      () => FIXED_NOW,
      (length) => new Uint8Array(length)
    ),
    audit: new InMemoryTagsAuditLog(),
    transactor: new MemoryTagsTransactor(),
    permission: allowPort,
    usage: null,
    now: () => FIXED_NOW,
    ...depsOver
  };
  const service = new TagsService(deps);
  const app = Fastify({ logger: false });
  cleanup.push(app);
  registerTagsRoutes(app, {
    service,
    resolveActor: (request) => {
      const principal = request.headers['x-test-principal'];
      if (typeof principal !== 'string' || principal === '') return null;
      const [tenantId, userId] = principal.split('|');
      return { tenantId: tenantId ?? '', userId: userId ?? '' };
    }
  });
  return { app, service };
}

describe('POST /api/v1/tags/list', () => {
  it('returns the exact disabled edit target and reports write permission independently of list access', async () => {
    const { app } = makeHarness({
      permission: {
        authorize: async (q) => (q.permission === 'workspace.access' ? 'allow' : 'deny')
      }
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/tags/list?id=bbbbbbbbbbbb&includePermissions=true',
      headers: { 'x-test-principal': PRINCIPAL }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      canManage: false,
      data: [{ id: 'bbbbbbbbbbbb', status: 'disabled' }]
    });
    const write = await app.inject({
      method: 'POST',
      url: '/api/v1/tags/update?id=bbbbbbbbbbbb',
      headers: { 'x-test-principal': PRINCIPAL },
      payload: { label: 'changed' }
    });
    expect(write.statusCode).toBe(403);
  });

  it('rejects anonymous callers with the problem envelope', async () => {
    const { app } = makeHarness();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/tags/list',
      payload: {}
    });
    expect(response.statusCode).toBe(401);
    const body = response.json();
    expect(body).toMatchObject({
      type: 'about:blank',
      status: 401,
      code: 'authentication_required'
    });
    expect(body.error).toBe(body.detail);
    expect(typeof body.requestId).toBe('string');
  });

  it('maps permission deny to 403 and a broken port to 503', async () => {
    const denied = await makeHarness({ permission: denyPort }).app.inject({
      method: 'POST',
      url: '/api/v1/tags/list',
      headers: { 'x-test-principal': PRINCIPAL },
      payload: {}
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().code).toBe('platform_catalog_permission_required');
    const broken = await makeHarness({ permission: brokenPort }).app.inject({
      method: 'POST',
      url: '/api/v1/tags/list',
      headers: { 'x-test-principal': PRINCIPAL },
      payload: {}
    });
    expect(broken.statusCode).toBe(503);
    expect(broken.json().code).toBe('tags_permission_unavailable');
  });

  it('returns the legacy envelope with normalized pagination and sorting', async () => {
    const { app } = makeHarness();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/tags/list?page=0&pageSize=500&sort=sortOrder&order=descending',
      headers: { 'x-test-principal': PRINCIPAL },
      payload: {}
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.pagination).toEqual({ current: 1, pageSize: 100, total: 3 });
    expect(body.data.map((entry: { label: string }) => entry.label)).toEqual([
      'Gamma',
      'Beta',
      'Alpha'
    ]);
    expect(body.data[0]).toMatchObject({
      id: 'cccccccccccc',
      label: 'Gamma',
      type: 'feature',
      status: 'active',
      sortOrder: 3,
      usageCount: 0,
      createdAt: FIXED_NOW.toISOString(),
      updatedAt: FIXED_NOW.toISOString(),
      i18n: { defaultLocale: 'zh-CN', translations: { 'zh-CN': { label: 'Gamma' } } }
    });
    // No usage reader wired: the envelope discloses it instead of faking zeros.
    expect(body.usageUnavailable).toEqual(['models', 'agents']);
  });

  it('serves computed usage counts without an availability marker', async () => {
    const reader: TagUsageReader = {
      usageByIds: async (labels): Promise<TagUsageSnapshot> => {
        const counts = new Map<string, number>();
        for (const label of labels) if (label === 'aaaaaaaaaaaa') counts.set(label, 5);
        return { counts, sources: ['models'], unavailable: [] };
      }
    };
    const { app } = makeHarness({ usage: reader });
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/tags/list',
      headers: { 'x-test-principal': PRINCIPAL },
      payload: {}
    });
    const body = response.json();
    expect(body.usageUnavailable).toBeUndefined();
    expect(
      body.data.map((entry: { label: string; usageCount: number }) => [
        entry.label,
        entry.usageCount
      ])
    ).toEqual([
      ['Alpha', 5],
      ['Beta', 0],
      ['Gamma', 0]
    ]);
  });

  it('passes search/type/status filters through the query string', async () => {
    const { app } = makeHarness();
    const filtered = await app.inject({
      method: 'POST',
      url: '/api/v1/tags/list?type=feature',
      headers: { 'x-test-principal': PRINCIPAL },
      payload: {}
    });
    expect(filtered.json().data.map((entry: { label: string }) => entry.label)).toEqual(['Gamma']);
    const disabled = await app.inject({
      method: 'POST',
      url: '/api/v1/tags/list?status=disabled',
      headers: { 'x-test-principal': PRINCIPAL },
      payload: {}
    });
    expect(disabled.json().pagination.total).toBe(1);
  });
});

describe('POST /api/v1/tags (create), update, delete', () => {
  it('creates with 201 and answers a camelCase DTO', async () => {
    const { app } = makeHarness();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/tags',
      headers: { 'x-test-principal': PRINCIPAL },
      payload: {
        label: '  Vision ',
        badge: 'HOT',
        type: 'feature',
        i18n: { defaultLocale: 'zh-CN', translations: { 'zh-CN': { label: '  Vision ' } } }
      }
    });
    expect(response.statusCode).toBe(201);
    expect(isEntityId(response.json().id)).toBe(true);
    expect(response.json()).toMatchObject({
      label: 'Vision',
      badge: 'HOT',
      type: 'feature',
      status: 'active',
      i18n: { defaultLocale: 'zh-CN', translations: { 'zh-CN': { label: '  Vision ' } } }
    });
    // The transport DTO never leaks the storage key.
    expect(response.json().labelKey).toBeUndefined();
  });

  it('creates a distinct entity even when display labels match', async () => {
    const { app } = makeHarness();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/tags',
      headers: { 'x-test-principal': PRINCIPAL },
      payload: {
        label: 'alpha',
        badge: 'KEPT?',
        i18n: { defaultLocale: 'zh-CN', translations: { 'zh-CN': { label: 'alpha' } } }
      }
    });
    expect(response.statusCode).toBe(201);
    const body = response.json();
    expect(body.id).not.toBe('aaaaaaaaaaaa');
    expect(body.label).toEqual('alpha'); // display case follows the newest create
    expect(body.badge).toBe('KEPT?'); // non-empty replaces
  });

  it('rejects invalid create bodies with 400', async () => {
    const { app } = makeHarness();
    const missingLabel = await app.inject({
      method: 'POST',
      url: '/api/v1/tags',
      headers: { 'x-test-principal': PRINCIPAL },
      payload: { badge: 'x' }
    });
    expect(missingLabel.statusCode).toBe(400);
    expect(missingLabel.json().code).toBe('invalid_tag_input');
    const badColor = await app.inject({
      method: 'POST',
      url: '/api/v1/tags',
      headers: { 'x-test-principal': PRINCIPAL },
      payload: {
        label: 'ok',
        colorHex: 'purple',
        i18n: { defaultLocale: 'zh-CN', translations: { 'zh-CN': { label: 'ok' } } }
      }
    });
    expect(badColor.statusCode).toBe(400);
  });

  it('applies partial updates, unset-vs-empty included', async () => {
    const { app } = makeHarness();
    const updated = await app.inject({
      method: 'POST',
      url: '/api/v1/tags/update?id=aaaaaaaaaaaa',
      headers: { 'x-test-principal': PRINCIPAL },
      payload: { badge: 'NEW', colorTheme: ' ' }
    });
    expect(updated.statusCode).toBe(200);
    const body = updated.json();
    expect(body.badge).toBe('NEW');
    expect(body.colorTheme).toBe('system'); // explicit blank resets to default
    expect(body.label).toEqual('Alpha'); // untouched field keeps stored value
    const missingId = await app.inject({
      method: 'POST',
      url: '/api/v1/tags/update',
      headers: { 'x-test-principal': PRINCIPAL },
      payload: { badge: 'x' }
    });
    expect(missingId.statusCode).toBe(400);
    const conflict = await app.inject({
      method: 'POST',
      url: '/api/v1/tags/update?id=aaaaaaaaaaaa',
      headers: { 'x-test-principal': PRINCIPAL },
      payload: {
        label: 'beta',
        i18n: { defaultLocale: 'zh-CN', translations: { 'zh-CN': { label: 'beta' } } }
      }
    });
    expect(conflict.statusCode).toBe(200);
    expect(conflict.json()).toMatchObject({
      id: 'aaaaaaaaaaaa',
      label: 'beta',
      i18n: { defaultLocale: 'zh-CN', translations: { 'zh-CN': { label: 'beta' } } }
    });
  });

  it('deletes with 200 {id, status:"deleted"} and 404 for unknown ids', async () => {
    const { app } = makeHarness();
    const deleted = await app.inject({
      method: 'POST',
      url: '/api/v1/tags/delete?id=aaaaaaaaaaaa',
      headers: { 'x-test-principal': PRINCIPAL }
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ id: 'aaaaaaaaaaaa', status: 'deleted' });
    const unknown = await app.inject({
      method: 'POST',
      url: '/api/v1/tags/delete?id=missing00000',
      headers: { 'x-test-principal': PRINCIPAL }
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().code).toBe('tag_not_found');
    const list = await app.inject({
      method: 'POST',
      url: '/api/v1/tags/list',
      headers: { 'x-test-principal': PRINCIPAL },
      payload: {}
    });
    expect(list.json().pagination.total).toBe(2);
  });
});

describe('tags on the SQLite store', () => {
  it('searches the tag text rather than every field of the stored record', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-tags-sqlite-'));
    const db = await SqliteDatabase.open(join(directory, 'tags.sqlite'));
    // The usage count reads the model catalog, which another component migrates.
    await db.transaction([
      {
        sql: 'CREATE TABLE model_catalog_entries(id TEXT PRIMARY KEY, entity TEXT, deleted INTEGER NOT NULL DEFAULT 0, record TEXT NOT NULL)'
      }
    ]);
    const tags = await SqliteTags.open(db);
    const { app } = makeHarness({ store: tags, audit: tags, transactor: tags, usage: tags });
    const headers = { 'x-test-principal': PRINCIPAL };
    const search = async (term: string) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/tags/list',
        headers,
        query: { search: term },
        payload: {}
      });
      expect(response.statusCode).toBe(200);
      return (response.json().data as Array<{ label: string }>).map((tag) => tag.label).sort();
    };
    try {
      const create = async (payload: Record<string, unknown>) => {
        const created = await app.inject({
          method: 'POST',
          url: '/api/v1/tags',
          headers,
          payload
        });
        expect(created.statusCode).toBe(201);
      };
      for (const label of ['报表', '安全', '数据']) await create({ label });
      await create({
        label: '汇总',
        description: '季度数据汇总',
        i18n: { defaultLocale: 'zh-CN', translations: { en: { label: 'Quarterly total' } } }
      });
      expect(await search('报')).toEqual(['报表']);
      expect(await search('汇总')).toEqual(['汇总']);
      expect(await search('quarterly')).toEqual(['汇总']);
      // Every stored record also carries status "active" and colorTheme "system".
      expect(await search('system')).toEqual([]);
      expect(await search('active')).toEqual([]);
    } finally {
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
