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
import { openSqliteTags } from '../apps/api/src/storage/tag-store.js';
import { migrateSqliteModelCatalog } from '@keeco/model-gateway';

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
    await migrateSqliteModelCatalog(db);
    const tags = await openSqliteTags(db);
    const { app } = makeHarness({ store: tags, audit: tags, transactor: tags, usage: tags.usage });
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

  it('moves released tag records into columns, keeps their audit and reopens', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-tags-legacy-'));
    const path = join(directory, 'tags.sqlite');
    let db = await SqliteDatabase.open(path);
    try {
      await db.migrate('global-tags', 1, [
        {
          sql: `CREATE TABLE global_tags (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, record TEXT NOT NULL CHECK(json_valid(record)))`
        },
        {
          sql: `CREATE TABLE tags_audit_log(seq INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL,actor_user_id TEXT NOT NULL,action TEXT NOT NULL,resource_id TEXT NOT NULL,
        payload TEXT NOT NULL,created_at TEXT NOT NULL)`
        }
      ]);
      await db.transaction([
        {
          sql: `INSERT INTO tags_audit_log(tenant_id,actor_user_id,action,resource_id,payload,created_at)
            VALUES('t1','u1','tag.create','legacy','{}','2026-01-02T03:04:05.000Z')`
        }
      ]);
      await db.migrate('global-tags', 2, [
        { sql: 'ALTER TABLE tags_audit_log ADD COLUMN id TEXT' },
        {
          sql: 'CREATE UNIQUE INDEX tags_audit_log_identity ON tags_audit_log(id) WHERE id IS NOT NULL'
        }
      ]);
      const legacy = (id: string, label: string, sortOrder: number, extra = {}) => ({
        sql: 'INSERT INTO global_tags(id,revision,record) VALUES(?,3,?)',
        params: [
          id,
          JSON.stringify({
            id,
            label,
            iconKey: 'i',
            avatarUrl: '',
            badge: '',
            colorTheme: 'system',
            colorHex: '',
            type: 'feature',
            description: '她说"你好"',
            status: 'active',
            sortOrder,
            usageCount: 0,
            createdAt: '2026-01-02T03:04:05.000Z',
            updatedAt: '2026-01-02T03:04:05.000Z',
            ...extra
          })
        ]
      });
      await migrateSqliteModelCatalog(db);
      await db.transaction([
        legacy('legacy', '视觉', 2, {
          i18n: { defaultLocale: 'zh-CN', translations: { en: { label: 'Vision' } } }
        }),
        legacy('legacy-2', '音频', 1),
        {
          sql: `INSERT INTO tags_audit_log(id,tenant_id,actor_user_id,action,resource_id,payload,created_at)
            VALUES('kept','t1','u1','tag.update','legacy','{}','2026-01-02T03:04:05.000Z')`
        },
        {
          sql: `INSERT INTO models (id,tenant_id,provider_id,model_id,upstream_model_id,status,created_at,updated_at)
            VALUES('m1','t1','p1','m1','m1','enabled','2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z')`
        },
        {
          sql: `INSERT INTO model_list_values (model_id,field,position,value)
            VALUES('m1','model_type',0,'legacy'),('m1','model_feature',0,'legacy')`
        }
      ]);

      const tags = await openSqliteTags(db);
      const { service } = makeHarness({
        store: tags,
        audit: tags,
        transactor: tags,
        usage: tags.usage
      });
      const query = {
        page: 1,
        pageSize: 10,
        offset: 0,
        search: '',
        type: '',
        status: '',
        sort: 'sort_order' as const,
        order: 'asc' as const
      };
      const listed = await service.list({ tenantId: 't1', userId: 'u1' }, query);
      expect(listed.items.map((item) => [item.id, item.label, item.usageCount])).toEqual([
        ['legacy-2', '音频', 0],
        ['legacy', '视觉', 1]
      ]);
      expect(listed.items[1]).toMatchObject({
        description: '她说"你好"',
        iconKey: 'i',
        i18n: { defaultLocale: 'zh-CN', translations: { en: { label: 'Vision' } } },
        createdAt: new Date('2026-01-02T03:04:05.000Z')
      });
      expect(
        (
          await service.list(
            { tenantId: 't1', userId: 'u1' },
            { ...query, sort: 'usage_count', order: 'desc' }
          )
        ).items.map((item) => item.id)
      ).toEqual(['legacy', 'legacy-2']);
      const audit = (await db.query('SELECT id FROM tags_audit_log ORDER BY created_at, id')).rows;
      expect(audit).toHaveLength(2);
      expect(audit.map((row) => row.id)).toContain('kept');
      expect(audit.every((row) => isEntityId(String(row.id)) || row.id === 'kept')).toBe(true);

      const updated = await service.update({ tenantId: 't1', userId: 'u1' }, 'legacy', {
        badge: 'B',
        i18n: { defaultLocale: 'zh-CN', translations: { 'zh-CN': { description: '细节' } } }
      });
      expect(updated).toMatchObject({ label: '视觉', badge: 'B' });
      expect(updated.i18n?.translations).toEqual({
        en: { label: 'Vision' },
        'zh-CN': { description: '细节' }
      });

      await db.close();
      db = await SqliteDatabase.open(path);
      const reopened = await openSqliteTags(db);
      expect((await reopened.listByIds(['legacy', 'missing'])).map((item) => item.badge)).toEqual([
        'B'
      ]);
      expect((await db.query('SELECT count(*) AS n FROM tags_audit_log')).rows).toEqual([{ n: 3 }]);
    } finally {
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
