import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import {
  openSqliteModelCatalogStore,
  type ProviderRecord,
  type SqlModelCatalogStore
} from '@keeco/model-gateway';
import { providerConnectionDigest } from '../packages/model-gateway/src/catalog/types.js';

const legacySourceSchema = [
  {
    sql: `CREATE TABLE model_source_evidence(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,kind TEXT NOT NULL,resource_id TEXT NOT NULL,model_id TEXT,predecessor_id TEXT,body TEXT NOT NULL CHECK(json_valid(body)))`
  },
  {
    sql: `CREATE TABLE model_source_heads(tenant_id TEXT NOT NULL,kind TEXT NOT NULL,resource_id TEXT NOT NULL,evidence_id TEXT NOT NULL REFERENCES model_source_evidence(id),PRIMARY KEY(tenant_id,kind,resource_id))`
  },
  {
    sql: `CREATE INDEX model_source_route_inventory ON model_source_evidence(tenant_id,model_id,resource_id)`
  },
  {
    sql: `CREATE TABLE model_descriptor_revisions(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,model_id TEXT NOT NULL,digest TEXT NOT NULL,body TEXT NOT NULL CHECK(json_valid(body)))`
  },
  ...['model_source_evidence', 'model_descriptor_revisions'].flatMap((table) =>
    ['UPDATE', 'DELETE'].map((op) => ({
      sql: `CREATE TRIGGER ${table}_${op.toLowerCase()}_immutable BEFORE ${op} ON ${table} BEGIN SELECT RAISE(ABORT,'model_source_immutable'); END`
    }))
  )
];

/** The desktop catalog tables before they became relational, exactly as that release created them. */
async function createLegacyCatalog(db: SqliteDatabase) {
  await db.migrate('model-catalog-source', 1, legacySourceSchema);
  await db.migrate('model-catalog', 1, [
    {
      sql: `CREATE TABLE IF NOT EXISTS model_catalog_entries (
          id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          entity TEXT NOT NULL CHECK(entity IN ('provider','model','route','grant','protocol_check')),
          owner_user_id TEXT,
          provider_id TEXT,
          model_id TEXT,
          model_catalog_id TEXT,
          provider_key TEXT,
          status TEXT,
          route_kind TEXT,
          priority INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1)),
          record TEXT NOT NULL CHECK(json_valid(record))
        )`
    },
    {
      sql: `CREATE INDEX IF NOT EXISTS model_catalog_tenant_entity
          ON model_catalog_entries(tenant_id,entity,deleted,created_at,id)`
    },
    {
      sql: `CREATE UNIQUE INDEX IF NOT EXISTS model_catalog_provider_identity
          ON model_catalog_entries(tenant_id,provider_key,ifnull(owner_user_id,''))
          WHERE entity='provider' AND deleted=0`
    },
    {
      sql: `CREATE UNIQUE INDEX IF NOT EXISTS model_catalog_model_identity
          ON model_catalog_entries(tenant_id,model_id,ifnull(owner_user_id,''))
          WHERE entity='model' AND deleted=0`
    },
    {
      sql: `CREATE INDEX IF NOT EXISTS model_catalog_route_identity
          ON model_catalog_entries(tenant_id,model_catalog_id,route_kind,deleted,priority)`
    },
    {
      sql: `CREATE UNIQUE INDEX IF NOT EXISTS model_catalog_grant_identity
          ON model_catalog_entries(
            tenant_id,model_catalog_id,
            json_extract(record,'$.scope'),json_extract(record,'$.subjectId'))
          WHERE entity='grant' AND deleted=0`
    },
    {
      sql: `CREATE INDEX IF NOT EXISTS model_catalog_checks
          ON model_catalog_entries(tenant_id,provider_id,created_at)
          WHERE entity='protocol_check'`
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS model_catalog_account_preferences (
          account_id TEXT PRIMARY KEY,
          default_model_id TEXT NOT NULL,
          default_model_name TEXT,
          updated_at INTEGER NOT NULL
        )`
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS model_catalog_defaults (
          tenant_id TEXT PRIMARY KEY,
          model_catalog_id TEXT NOT NULL,
          updated_by TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        )`
    }
  ]);
  await db.migrate('model-localized-text-i18n', 1, [
    {
      sql: 'CREATE TABLE IF NOT EXISTS model_i18n_backup (id TEXT PRIMARY KEY, record TEXT NOT NULL)'
    }
  ]);
  await db.migrate('model-security-policy', 1, [
    {
      sql: 'CREATE TABLE IF NOT EXISTS gateway_security_policies (tenant_id TEXT PRIMARY KEY, policy TEXT NOT NULL)'
    }
  ]);
  await db.migrate('model-protocol-graphs', 1, [
    {
      sql: `CREATE TABLE model_protocol_graphs (
      model_id TEXT PRIMARY KEY REFERENCES model_catalog_entries(id),
      graph TEXT NOT NULL CHECK(json_valid(graph))
    )`
    }
  ]);
  await db.migrate('provider-model-capabilities', 1, [
    {
      sql: `CREATE TABLE provider_model_capabilities (
          tenant_id TEXT NOT NULL,
          provider_id TEXT NOT NULL REFERENCES model_catalog_entries(id) ON DELETE CASCADE,
          protocol TEXT NOT NULL,
          connection_digest TEXT NOT NULL,
          models TEXT NOT NULL CHECK(json_valid(models)),
          PRIMARY KEY (tenant_id,provider_id,protocol)
        )`
    }
  ]);
}

const tenant = 'tenant-a';
const at = (seconds: number) => Date.parse('2026-01-02T03:04:05.678Z') + seconds * 1000;
const iso = (seconds: number) => new Date(at(seconds)).toISOString();

const provider = {
  id: 'p1',
  tenantId: tenant,
  providerKey: 'acme',
  name: 'Acme',
  alias: 'Primary',
  baseUrl: 'https://api.acme.test/v1',
  credentialRef: 'sealed-ref',
  rpmLimit: 60,
  tpmLimit: null,
  spendLimitMicros: 5000,
  status: 'active',
  ownerUserId: null,
  createdAt: iso(0),
  updatedAt: iso(1)
};
const model = {
  id: 'm1',
  tenantId: tenant,
  providerId: 'p1',
  ownerUserId: null,
  modelId: 'acme/large',
  legacyModelIds: ['acme-legacy', 'Old-Id'],
  upstreamModelId: 'acme-large',
  upstreamModelName: 'Acme Large Upstream',
  baseModelName: null,
  name: 'general-model',
  description: 'Handle common tasks',
  i18n: {
    defaultLocale: 'zh-CN',
    translations: {
      'zh-CN': { name: '通用模型', description: '处理常见任务' },
      en: { name: 'General model', description: 'Handle common tasks' }
    }
  },
  modelVendor: 'acme',
  modelTypes: ['chat', 'tag-1'],
  modelFeatures: ['vision'],
  protocolCapabilities: { 'openai.chat': { streaming: true } },
  webSearchEnabled: true,
  contextLength: 128000,
  maxOutputTokens: 8192,
  modelSource: 'manual',
  pricing: { currency: 'USD', inputPer1k: '0.1' },
  status: 'enabled',
  createdAt: iso(2),
  updatedAt: iso(3)
};
const legacyTextModel = {
  ...model,
  id: 'm2',
  modelId: 'acme/old',
  legacyModelIds: [],
  modelTypes: [],
  modelFeatures: [],
  name: undefined,
  description: undefined,
  i18n: undefined,
  displayName: '旧模型',
  nameEn: 'Legacy model',
  descriptionZh: '旧描述',
  webSearchEnabled: false,
  pricing: null,
  protocolCapabilities: null,
  createdAt: iso(4),
  updatedAt: iso(4)
};
const route = (id: string, routeKind: string, priority: number, seconds: number) => ({
  id,
  tenantId: tenant,
  modelCatalogId: 'm1',
  providerId: 'p1',
  upstreamModelId: `acme-large-${id}`,
  priority,
  weight: 100,
  complianceTags: ['internal', 'pii'],
  protocolCapabilities: { 'openai.chat': {} },
  protocol: 'openai.chat' as const,
  status: 'enabled' as const,
  routeKind,
  createdAt: iso(seconds),
  updatedAt: iso(seconds)
});
const graph = { modelId: 'm1', protocols: ['openai.chat'], edges: [] };

type Entry = [entity: string, record: Record<string, unknown>, columns: Record<string, unknown>];
const entries: Entry[] = [
  ['provider', provider, { provider_key: 'acme', status: 'active' }],
  [
    'provider',
    { ...provider, id: 'p2', providerKey: 'gone', credentialRef: '' },
    { provider_key: 'gone', status: 'active', deleted: 1 }
  ],
  ['model', model, { provider_id: 'p1', model_id: 'acme/large', status: 'enabled' }],
  ['model', legacyTextModel, { provider_id: 'p1', model_id: 'acme/old', status: 'enabled' }],
  ...(
    [
      ['r1', 'catalog_default', 10, 5],
      ['r2', 'catalog_default', 5, 6],
      ['r3', 'manual', 20, 7]
    ] as const
  ).map(([id, kind, priority, seconds]): Entry => [
    'route',
    route(id, kind, priority, seconds),
    { provider_id: 'p1', model_catalog_id: 'm1', status: 'enabled', route_kind: kind, priority }
  ]),
  [
    'grant',
    {
      id: 'g1',
      tenantId: tenant,
      modelCatalogId: 'm1',
      scope: 'team',
      subjectId: 'team-1',
      status: 'active',
      createdAt: iso(8)
    },
    { model_catalog_id: 'm1', status: 'active' }
  ],
  [
    'protocol_check',
    {
      id: 'c1',
      tenantId: tenant,
      providerId: 'p1',
      actorUserId: 'user-1',
      protocol: 'probe',
      status: 'passed',
      endpointPath: '/models',
      endpointExists: true,
      statusCode: 200,
      latencyMs: 12,
      upstreamRequestId: 'req-1',
      failureKind: null,
      createdAt: iso(9)
    },
    { provider_id: 'p1', status: 'passed' }
  ]
];

async function seedLegacyCatalog(db: SqliteDatabase) {
  await createLegacyCatalog(db);
  for (const [entity, record, columns] of entries) {
    const created = Date.parse(String(record['createdAt']));
    const updated = Date.parse(String(record['updatedAt'] ?? record['createdAt']));
    await db.query(
      `INSERT INTO model_catalog_entries (id, tenant_id, entity, owner_user_id, provider_id, model_id,
         model_catalog_id, provider_key, status, route_kind, priority, created_at, updated_at, deleted, record)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        String(record['id']),
        tenant,
        entity,
        null,
        (columns['provider_id'] as string | undefined) ?? null,
        (columns['model_id'] as string | undefined) ?? null,
        (columns['model_catalog_id'] as string | undefined) ?? null,
        (columns['provider_key'] as string | undefined) ?? null,
        (columns['status'] as string | undefined) ?? null,
        (columns['route_kind'] as string | undefined) ?? null,
        (columns['priority'] as number | undefined) ?? null,
        created,
        updated,
        (columns['deleted'] as number | undefined) ?? 0,
        JSON.stringify(record)
      ]
    );
  }
  await db.query('INSERT INTO model_protocol_graphs (model_id, graph) VALUES (?,?)', [
    'm1',
    JSON.stringify(graph)
  ]);
  await db.query(
    `INSERT INTO provider_model_capabilities (tenant_id, provider_id, protocol, connection_digest, models)
     VALUES (?,?,?,?,?)`,
    [
      tenant,
      'p1',
      'openai.chat',
      providerConnectionDigest(provider as unknown as ProviderRecord),
      JSON.stringify({ 'acme-large': ['image-input'] })
    ]
  );
  await db.query(
    'INSERT INTO model_catalog_defaults (tenant_id, model_catalog_id, updated_by, updated_at) VALUES (?,?,?,?)',
    [tenant, 'm1', 'admin-1', at(10)]
  );
}

async function view(store: SqlModelCatalogStore) {
  const p1 = await store.getProvider(tenant, 'p1');
  return {
    providers: await store.listProviders(tenant),
    deletedProvider: await store.getProvider(tenant, 'p2'),
    models: await store.listModels(tenant),
    byLegacyId: (await store.findModelsByIdentifier(tenant, 'old-id')).map((row) => row.id),
    routes: await store.listRoutes(tenant, 'm1'),
    grants: await store.listGrants(tenant),
    checks: await store.listProtocolChecks(tenant, 'p1', 10),
    graph: await store.getProtocolRouteGraph(tenant, 'm1'),
    capabilities: p1 ? await store.listProviderCapabilities(p1) : null,
    catalogDefault: await store.getCatalogDefault(tenant)
  };
}

let directory: string;
let database: SqliteDatabase;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'keeco-model-catalog-upgrade-'));
  database = await SqliteDatabase.open(join(directory, 'catalog.db'));
});

afterEach(async () => {
  await database.close();
  await rm(directory, { recursive: true, force: true });
});

const dated = <T extends { createdAt: string; updatedAt?: string }>(record: T) => ({
  ...record,
  createdAt: new Date(record.createdAt),
  ...(record.updatedAt === undefined ? {} : { updatedAt: new Date(record.updatedAt) })
});
const routeView = (id: string, routeKind: string, priority: number, seconds: number) => {
  const { createdAt, updatedAt, ...rest } = route(id, routeKind, priority, seconds);
  return { ...rest, createdAt: new Date(createdAt), updatedAt: new Date(updatedAt) };
};

it('turns legacy catalog records into rows with the same catalog view, and reopens unchanged', async () => {
  await seedLegacyCatalog(database);
  const upgraded = await view(await openSqliteModelCatalogStore(database));
  expect(upgraded).toEqual({
    providers: [{ ...dated(provider), modelService: null }],
    deletedProvider: null,
    models: [
      dated(model),
      {
        ...dated({ ...model, createdAt: iso(4), updatedAt: iso(4) }),
        id: 'm2',
        modelId: 'acme/old',
        legacyModelIds: [],
        name: '旧模型',
        description: '旧描述',
        i18n: {
          defaultLocale: 'zh-CN',
          translations: { en: { name: 'Legacy model' }, 'zh-CN': { description: '旧描述' } }
        },
        modelTypes: [],
        modelFeatures: [],
        protocolCapabilities: null,
        webSearchEnabled: false,
        pricing: null
      }
    ],
    byLegacyId: ['m1'],
    // A second live default route of one model stays as a manual route.
    routes: [
      routeView('r3', 'manual', 20, 7),
      routeView('r1', 'catalog_default', 10, 5),
      routeView('r2', 'manual', 5, 6)
    ],
    grants: [dated(entries[7]![1] as { createdAt: string })],
    checks: [dated(entries[8]![1] as { createdAt: string })],
    graph: { graph },
    capabilities: [{ protocol: 'openai.chat', models: { 'acme-large': ['image-input'] } }],
    catalogDefault: 'm1'
  });
  for (let reopen = 0; reopen < 2; reopen += 1) {
    await database.close();
    database = await SqliteDatabase.open(join(directory, 'catalog.db'));
    expect(await view(await openSqliteModelCatalogStore(database))).toEqual(upgraded);
  }
  const tables = (
    await database.query(
      "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'model_%'"
    )
  ).rows.map((row) => row['name']);
  expect(tables).not.toContain('model_catalog_entries');
  expect(tables).not.toContain('model_protocol_graphs');
  expect(
    (
      await database.query(
        "SELECT json_extract(record, '$.credentialRef') AS ref FROM model_catalog_legacy_records WHERE id='p1'"
      )
    ).rows[0]?.['ref']
  ).toBe('');
  expect(
    (await database.query("SELECT record FROM model_i18n_backup WHERE id='m2'")).rows[0]?.['record']
  ).toBe(JSON.stringify(legacyTextModel));
});

it('keeps writing one default route per model after the upgrade', async () => {
  await seedLegacyCatalog(database);
  const store = await openSqliteModelCatalogStore(database);
  const {
    id: _id,
    routeKind: _kind,
    createdAt: _c,
    updatedAt: _u,
    ...input
  } = route('r1', 'catalog_default', 7, 5);
  const updated = await store.syncDefaultRoute({ ...input, complianceTags: ['public'] });
  expect(updated).toMatchObject({ id: 'r1', priority: 7, complianceTags: ['public'] });
  expect((await store.getRoute(tenant, 'r1'))?.complianceTags).toEqual(['public']);
  expect(
    (await store.listRoutes(tenant, 'm1')).filter((row) => row.routeKind === 'catalog_default')
  ).toHaveLength(1);
});
