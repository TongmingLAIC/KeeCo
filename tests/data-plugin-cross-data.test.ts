import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteDocumentStore, documentDigest } from '@keeco/document';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  ModelCatalogService,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy
} from '@keeco/model-gateway';
import { openSqliteModelCatalogStore } from '../packages/model-gateway/src/catalog/sqlite.js';
import {
  UnifiedDataStore,
  queryData,
  documentResources,
  createDataModels,
  type DataInvocation,
  type VersionRef,
  queryInputSchema,
  versionRefSchema,
  evidenceBundleSchema
} from '../packages/plugins/src/modules/data/index.js';
import { openSqliteDataModelBudget } from './helpers/local-stores.js';
let db: SqliteDatabase,
  root: string,
  server: Server,
  data: UnifiedDataStore,
  documents: SqliteDocumentStore;
const subjectId = newEntityId(),
  actor = {
    tenantId: newEntityId(),
    userId: subjectId,
    admin: false,
    managementScope: 'own' as const
  };
const inv: DataInvocation = {
  subjectId,
  installationId: newEntityId(),
  operationId: newEntityId(),
  releaseDigest: 'sha256:' + 'a'.repeat(64),
  signal: new AbortController().signal
};
let authorized: boolean,
  missingUsage: boolean,
  overridePlan: ((plan: unknown) => unknown) | null,
  calls: number;
async function source(name: string, text: string): Promise<VersionRef> {
  const id = newEntityId(),
    content = Buffer.from(text),
    digest = documentDigest(content);
  await documents.commitBatch(actor, id, {
    expectedVersion: 0,
    revision: { id, version: 1, content, digest, format: 'text', sourceName: name },
    proposals: [],
    receipt: { key: 'source-create', digest, response: { id } }
  });
  return {
    resource: { kind: 'keeco', owner: 'document', entityId: id },
    revision: '1',
    digest: `sha256:${digest}`,
    readMode: 'immutable'
  };
}
async function ingest(amounts?: string) {
  for (const [filename, kind] of [
    ['terms.md', 'document'],
    ['relations.csv', 'graph'],
    ['invoices.csv', 'table'],
    ['amounts.csv', 'table']
  ] as const) {
    const text =
      filename === 'amounts.csv' && amounts !== undefined
        ? amounts
        : await readFile(new URL(`./fixtures/data-plugin/${filename}`, import.meta.url), 'utf8');
    await data.store(inv, await source(filename, text), kind, null);
  }
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-cross-data-'));
  db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  await ensureTestLocalOwner(db);
  authorized = true;
  missingUsage = false;
  overridePlan = null;
  calls = 0;
  documents = new SqliteDocumentStore(db);
  await documents.initialize();
  await db.migrate('data-model-test-meter', 1, [
    {
      sql: 'CREATE TABLE test_model_receipts(id TEXT PRIMARY KEY,status TEXT NOT NULL,receipt TEXT)'
    }
  ]);
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      calls++;
      const body = JSON.parse(Buffer.concat(chunks).toString());
      let value: unknown;
      if (req.url?.endsWith('embeddings'))
        value = { model: 'fixture', data: [{ index: 0, embedding: [1, 0] }] };
      else {
        // Deterministic provider fixture, not a semantic-quality benchmark. Uses current catalog IDs and schema, never expected totals.
        const input = JSON.parse(body.messages[1].content),
          catalog = input.catalog as { id: string; kind: string; columns?: string[] }[];
        const plan = {
          documentId: catalog.find((r) => r.kind === 'document')!.id,
          graphId: catalog.find((r) => r.kind === 'graph')!.id,
          leftTableId: catalog.find((r) => r.columns?.includes('project'))!.id,
          rightTableId: catalog.find((r) => r.columns?.includes('amount'))!.id,
          condition: { quote: 'status=accepted', relation: 'status', object: 'accepted' },
          entityColumn: 'project',
          leftKey: 'invoice',
          rightKey: 'invoice',
          amountColumn: 'amount',
          currencyColumn: 'currency'
        };
        value = {
          choices: [
            { message: { content: JSON.stringify(overridePlan ? overridePlan(plan) : plan) } }
          ]
        };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ...(value as object),
          ...(!missingUsage
            ? { usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } }
            : {})
        })
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const store = await openSqliteModelCatalogStore(db);
  const credentials = new ProviderCredentialResolver(
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const policy = new TenantScopeModelAccessPolicy(store),
    catalog = new ModelCatalogService(
      store,
      credentials,
      new ProviderProbe({ store, credentials, fetchImpl: fetch }),
      policy
    );
  const provider = await catalog.createProvider(actor, {
    providerKey: 'test-only',
    name: 'Isolated provider',
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    apiKey: 'synthetic-test-key'
  });
  for (const [modelId, protocol] of [
    ['generation', 'openai.chat'],
    ['embedding', 'openai.embeddings']
  ] as const)
    await catalog.createModel(actor, {
      providerId: provider.id,
      modelId,
      name: modelId,
      upstreamModelId: 'fixture',
      protocol
    });
  const validate = async (context: DataInvocation) => {
    context.signal.throwIfAborted();
    if (!authorized || context.subjectId !== subjectId)
      throw new Error('data_authorization_denied');
  };
  const budget = await openSqliteDataModelBudget(db);
  const models = createDataModels({
    reserve: (context, kind) => budget.reserve(context, kind),
    gateway: {
      store,
      policy,
      credentials,
      onStart: async () => {
        const id = newEntityId();
        // Persistent per-test admission and settlement. Unknown usage keeps a charged reservation instead of recording zero.
        await db.transaction([
          { sql: 'INSERT INTO test_model_receipts VALUES(?,?,NULL)', params: [id, 'reserved'] }
        ]);
        return {
          beforeDispatch: () => validate(inv),
          beforeSend: () => validate(inv),
          settle: async (receipt) => {
            await db.transaction([
              {
                sql: 'UPDATE test_model_receipts SET status=?,receipt=? WHERE id=?',
                params: [
                  receipt.usage ? receipt.status : 'usage_unknown',
                  JSON.stringify(receipt),
                  id
                ]
              }
            ]);
          }
        };
      }
    },
    principal: async () => actor,
    validate,
    models: { generation: 'generation', embedding: 'embedding' }
  });
  data = await UnifiedDataStore.open(
    db,
    documentResources(documents, async (context) => {
      await validate(context);
      return actor;
    }),
    models,
    { authorize: validate }
  );
});
afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
  await db?.close();
  await rm(root, { recursive: true, force: true });
});
it('real gateway and SQLite owners execute the dependent three-surface query and verify precise sources', async () => {
  await ingest();
  const result = evidenceBundleSchema.parse(
    await queryData(data, inv, { question: '已验收项目的应付金额合计是多少？' })
  );
  expect(result.status).toBe('supported');
  expect(result.totals).toEqual([{ currency: 'CNY', value: '0.30' }]);
  expect(result.calculation).toMatchObject({
    matchedRows: 2,
    excludedRows: 1,
    steps: [
      'document-condition',
      'graph-entities',
      'filter-table',
      'join-table',
      'decimal-aggregate',
      'verify-originals'
    ]
  });
  expect(result.sources).toHaveLength(7);
  expect(calls).toBe(3);
  expect(
    (await db.query('SELECT status FROM test_model_receipts')).rows.every(
      (r) => r.status === 'succeeded'
    )
  ).toBe(true);
  const refs = data.resources,
    models = data.models,
    authority = data.authority;
  await db.close();
  db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  documents = new SqliteDocumentStore(db);
  await documents.initialize();
  const reopened = await UnifiedDataStore.open(db, refs, models, authority);
  expect((await reopened.list(inv)).map((r) => r.id).sort()).toEqual(result.generationIds.sort());
});
it.each([
  ['invoice,amount,currency\ninv-a,0.10,CNY\n', 'partial', 'missing_join'],
  [
    'invoice,amount,currency\ninv-a,0.10,CNY\ninv-a,8.00,CNY\ninv-c,0.20,CNY\n',
    'conflicted',
    'ambiguous_join'
  ],
  ['invoice,amount,currency\ninv-a,0.001,CNY\ninv-c,0.20,CNY\n', 'insufficient', 'invalid_amount']
])('returns structured failure without a misleading total: %s', async (text, status, issue) => {
  await ingest(text);
  const result = await queryData(data, inv, { question: '合计？' });
  expect(result.status).toBe(status);
  expect(result.issues).toContain(issue);
  expect(result.totals).toEqual([]);
});
it('does not merge currencies and cannot spend after revocation or cancellation', async () => {
  await ingest('invoice,amount,currency\ninv-a,9007199254740993.01,CNY\ninv-c,0.20,USD\n');
  expect((await queryData(data, inv, { question: '合计？' })).totals).toEqual([
    { currency: 'CNY', value: '9007199254740993.01' },
    { currency: 'USD', value: '0.20' }
  ]);
  const before = calls;
  authorized = false;
  await expect(queryData(data, inv, { question: '合计？' })).rejects.toThrow('denied');
  expect(calls).toBe(before);
  authorized = true;
  await expect(
    queryData(data, { ...inv, signal: AbortSignal.abort() }, { question: '合计？' })
  ).rejects.toThrow();
  expect(calls).toBe(before);
});
it('keeps unknown usage explicit and rejects invented condition / injected identity', async () => {
  await ingest();
  missingUsage = true;
  overridePlan = (plan) => ({
    ...(plan as object),
    condition: { quote: 'any status', relation: 'status', object: 'accepted' }
  });
  expect((await queryData(data, inv, { question: '合计？' })).issues).toContain(
    'unverified_condition'
  );
  expect(
    (await db.query("SELECT * FROM test_model_receipts WHERE status='usage_unknown'")).rows
  ).toHaveLength(2);
  expect(queryInputSchema.safeParse({ question: 'hello', accountId: newEntityId() }).success).toBe(
    false
  );
  expect(
    versionRefSchema.safeParse({
      resource: { kind: 'keeco', owner: 'document', entityId: 'doc_1' },
      revision: '1'
    }).success
  ).toBe(false);
});
it('a failed generation never replaces the previously readable head', async () => {
  const ref = await source('terms.md', 'status=accepted');
  const first = await data.store(inv, ref, 'document', null);
  await expect(data.store(inv, ref, 'graph', first.generationId)).rejects.toThrow('graph_schema');
  expect((await data.list(inv))[0]!.id).toBe(first.generationId);
});

it('retains operation call reservations across restart and refuses an over-budget model call', async () => {
  const budget = await openSqliteDataModelBudget(db, { generation: 1, embedding: 1 });
  await budget.reserve(inv, 'generation');
  await db.close();
  db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  const resumed = await openSqliteDataModelBudget(db, { generation: 1, embedding: 1 });
  await expect(resumed.reserve(inv, 'generation')).rejects.toThrow('budget_exhausted');
  expect(calls).toBe(0);
});
it('withdraws results when original source verification fails', async () => {
  await ingest();
  const original = data.resources;
  let reads = 0;
  const changed = await UnifiedDataStore.open(
    db,
    {
      read: async (context, ref) => {
        const text = await original.read(context, ref);
        return ++reads > 4 ? text + ' changed' : text;
      }
    },
    data.models,
    data.authority
  );
  const result = await queryData(changed, inv, { question: '合计？' });
  expect(result.status).toBe('insufficient');
  expect(result.issues).toContain('source_changed');
  expect(result.totals).toEqual([]);
  expect(result.sources).toEqual([]);
});

it('does not treat an incidental or negated policy mention as a verified document condition', async () => {
  await ingest();
  const doc = (await data.list(inv)).find((r) => r.kind === 'document')!;
  if (doc.source.resource.kind !== 'keeco') throw Error('fixture');
  const content = Buffer.from('Do not use status=accepted as the condition.');
  const old = await documents.readDocument(actor, doc.source.resource.entityId, 1);
  await documents.commitBatch(actor, old.id, {
    expectedVersion: 1,
    revision: { ...old, version: 2, content, digest: documentDigest(content) },
    proposals: [],
    receipt: { key: 'replace-policy', digest: documentDigest(content), response: {} }
  });
  await data.store(
    inv,
    { ...doc.source, revision: '2', digest: 'sha256:' + documentDigest(content) },
    'document',
    doc.id
  );
  expect((await queryData(data, inv, { question: '合计？' })).issues).toContain(
    'unverified_condition'
  );
});
