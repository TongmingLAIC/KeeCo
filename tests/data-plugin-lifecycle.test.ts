import { validateDataMethodResult } from '@keeco/plugins/data/host/method-sources';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
// Isolated actual storage and files. These tests make no model calls.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, readFile, readdir, writeFile, rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { PersonalSkillOwner, SkillService, openSqliteSkillStore } from '@keeco/skills';
import {
  textDigest,
  syncDataDirectory,
  dataCollections,
  resolveDataCollection,
  dataMethods,
  parseDataTables,
  decodeDataArchive,
  encodeDataArchive,
  canonicalDataJson,
  type DataInvocation,
  type VersionRef
} from '@keeco/plugins/data';
import {
  dataAnswerDeliveryError,
  dataAnswerReferences
} from '../packages/plugins/src/modules/data/delivery.js';
import {
  openUnifiedDataStore,
  openDataPublications,
  openDataAnswerLedger
} from './helpers/local-stores.js';
let root: string, db: SqliteDatabase;
const inv: DataInvocation = {
  subjectId: newEntityId(),
  installationId: newEntityId(),
  operationId: newEntityId(),
  sessionId: newEntityId(),
  releaseDigest: 'sha256:' + 'c'.repeat(64),
  signal: new AbortController().signal
};
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-data-lifecycle-'));
  db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  await ensureTestLocalOwner(db);
});
afterEach(async () => {
  await db?.close();
  await rm(root, { recursive: true, force: true });
});
it('lists account-owned ingestion receipts and withdraws all session memberships without deleting originals', async () => {
  const file = join(root, 'managed.md');
  await writeFile(file, 'Retained original.');
  const text = await readFile(file, 'utf8');
  const source: VersionRef = {
    resource: { kind: 'keeco', owner: 'document', entityId: newEntityId() },
    revision: '1',
    digest: textDigest(text),
    readMode: 'conditional'
  };
  const data = await openUnifiedDataStore(
    db,
    { read: async () => readFile(file, 'utf8') },
    {},
    { authorize: async () => {} }
  );
  const saved = await data.store(inv, source, 'document', null, 'managed.md');
  const owner: DataInvocation = {
    subjectId: inv.subjectId,
    installationId: inv.installationId,
    operationId: inv.operationId,
    releaseDigest: inv.releaseDigest,
    signal: inv.signal
  };
  expect((await data.ownedSources(owner)).items).toEqual([
    expect.objectContaining({
      id: saved.generationId,
      name: 'managed.md',
      sessionIds: [inv.sessionId],
      status: 'partial'
    })
  ]);
  expect((await data.ownedSources({ ...owner, subjectId: newEntityId() })).items).toEqual([]);
  expect((await data.ownedSources(owner, undefined, 'absent')).items).toEqual([]);
  await expect(
    data.forgetSource({ ...owner, subjectId: newEntityId() }, saved.generationId)
  ).rejects.toThrow('data_source_unavailable');
  await data.forgetSource(owner, saved.generationId);
  expect((await data.ownedSources(owner)).items).toEqual([]);
  expect(await readFile(file, 'utf8')).toBe(text);
  await data.store({ ...inv, sessionId: newEntityId() }, source, 'document', null, 'managed.md');
  expect(await data.catalog(inv)).toEqual([]);
});
it('keeps source scope across reopen and refuses guessed generations from another session', async () => {
  const file = join(root, 'source.md');
  await writeFile(file, 'Only for the selected conversation.');
  const text = await readFile(file, 'utf8');
  const source: VersionRef = {
    resource: { kind: 'keeco', owner: 'document', entityId: newEntityId() },
    revision: '1',
    digest: textDigest(text),
    readMode: 'conditional'
  };
  const resources = { read: async () => readFile(file, 'utf8') };
  const authority = { authorize: async () => {} };
  const first = await openUnifiedDataStore(db, resources, {}, authority);
  const saved = await first.store(inv, source, 'document', null, 'source.md');
  const other = { ...inv, sessionId: newEntityId() };
  expect(await first.catalog(other)).toEqual([]);
  expect(await first.list(other, [saved.generationId])).toEqual([]);
  await expect(first.forgetSource(other, saved.generationId)).rejects.toThrow(
    'data_source_unavailable'
  );
  await db.close();
  db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  const reopened = await openUnifiedDataStore(db, resources, {}, authority);
  expect(await reopened.list(inv)).toHaveLength(1);
  expect(await reopened.list(other)).toEqual([]);
  // Explicit ingestion rechecks the source owner and binds only that source.
  expect(await reopened.forResource(other, source)).toHaveLength(1);
  expect(await reopened.list(other)).toHaveLength(1);
});
it('syncs only the selected directory, reuses unchanged generations and publishes removal separately', async () => {
  await mkdir(join(root, 'selected'));
  await writeFile(join(root, 'selected', 'a.md'), 'old');
  await writeFile(join(root, 'outside.md'), 'not selected');
  const projectId = newEntityId(),
    ids = new Map<string, string>();
  const read = async (path: string) => {
    const text = await readFile(join(root, path), 'utf8');
    const id = ids.get(path) ?? newEntityId();
    ids.set(path, id);
    const source: VersionRef = {
      resource: { kind: 'keeco', owner: 'project-file', entityId: id },
      revision: textDigest(text),
      digest: textDigest(text),
      readMode: 'conditional'
    };
    return { name: path, text, source };
  };
  const port = {
    target: async () => ({ projectId }),
    read,
    list: async (path: string) => ({
      truncated: false,
      entries: (await readdir(join(root, path), { withFileTypes: true })).map((r) => ({
        name: r.name,
        kind: r.isDirectory() ? 'directory' : 'file'
      }))
    })
  };
  const authority = { authorize: async () => {} };
  const store = await openUnifiedDataStore(
    db,
    {
      read: async (_inv, source) => {
        const path = [...ids].find(
          ([, id]) => source.resource.kind === 'keeco' && id === source.resource.entityId
        )?.[0];
        if (!path) throw Error('source_missing');
        return (await read(path)).text;
      },
      authorizeRead: async () => {}
    },
    {},
    authority
  );
  const collection = (await dataCollections(db, authority, inv, 'data.collection.create', {
    name: '资料'
  })) as { collectionId: string };
  const scoped = await resolveDataCollection(db, inv, collection.collectionId);
  const args = { projectPath: 'selected', dryRun: false };
  const preview = await syncDataDirectory(db, store, port, scoped, { projectPath: 'selected' });
  expect(preview).toMatchObject({ dryRun: true, changes: { added: ['selected/a.md'] } });
  expect(await store.list(inv)).toEqual([]);
  const first = (await syncDataDirectory(db, store, port, scoped, args)) as { buildId: string };
  const publications = await openDataPublications(db, store);
  const one = (await publications.call(scoped, 'data.workspace.publish', {
    buildId: first.buildId
  })) as { id: string };
  const original = (await store.list(inv))[0]!.id;
  const next = await syncDataDirectory(
    db,
    store,
    port,
    { ...scoped, operationId: newEntityId() },
    args
  );
  expect(next).toMatchObject({ changes: { unchanged: ['selected/a.md'] } });
  expect((await store.list(inv))[0]!.id).toBe(original);
  await writeFile(join(root, 'selected', 'a.md'), 'new');
  await writeFile(join(root, 'selected', 'b.json'), '[{"key":"value"}]');
  expect(await syncDataDirectory(db, store, port, scoped, args)).toMatchObject({
    changes: { modified: ['selected/a.md'], added: ['selected/b.json'] }
  });
  expect(await publications.call(scoped, 'data.workspace.history', {})).toMatchObject({
    revisionId: one.id
  });
  await rm(join(root, 'selected', 'a.md'));
  const removed = (await syncDataDirectory(db, store, port, scoped, args)) as { buildId: string };
  expect(removed).toMatchObject({ changes: { removed: ['selected/a.md'] } });
  await publications.call(scoped, 'data.workspace.publish', { buildId: removed.buildId });
  expect((await store.list(inv)).map((r) => r.name)).toEqual(
    expect.arrayContaining(['selected/b.json', 'selected/b.json / records'])
  );
  expect(
    (await store.list(inv)).some((r) => r.name?.includes('outside') || r.name?.includes('a.md'))
  ).toBe(false);
  await expect(
    resolveDataCollection(db, { ...inv, subjectId: newEntityId() }, collection.collectionId)
  ).rejects.toThrow('data_collection_unavailable');
});
it('reads and searches the shared versioned skill owner without changing executable bindings', async () => {
  const service = new SkillService(await openSqliteSkillStore(db));
  let allowed = true;
  const owner = new PersonalSkillOwner<DataInvocation>(service, async (request) =>
    allowed ? { subjectId: request.subjectId, tenantId: inv.subjectId } : null
  );
  const created = await owner.create(inv, {
    name: '金额核验',
    instruction: '先读取原文，然后精确计算金额。'
  });
  const found = (await dataMethods(owner, inv, 'data.methods.search', { query: '金额' })) as {
    items: { skillId: string }[];
  };
  expect(found.items).toHaveLength(1);
  const id = found.items[0]!.skillId;
  expect(
    JSON.stringify(await dataMethods(owner, inv, 'data.methods.read', { skillId: id }))
  ).toContain('先读取原文');
  expect(
    await dataMethods(owner, { ...inv, subjectId: newEntityId() }, 'data.methods.search', {})
  ).toMatchObject({ total: 0 });
  await expect(
    dataMethods(owner, { ...inv, subjectId: newEntityId() }, 'data.methods.read', { skillId: id })
  ).rejects.toThrow();
  expect(created).toBeTruthy();
  allowed = false;
  await expect(dataMethods(owner, inv, 'data.methods.read', { skillId: id })).rejects.toThrow();
});
it('keeps nested JSON numbers exact and validates derived archive tables against source text', () => {
  const text =
    '[{"payload":{"amount":9007199254740993.10},"items":[1,9007199254740995],"name":"甲"}]';
  const table = parseDataTables('data.json', text)[0]!;
  expect(table.rows[0]?.payload).toBe('{"amount":9007199254740993.10}');
  expect(table.rows[0]?.items).toBe('[1,9007199254740995]');
  const records = [
    {
      id: newEntityId(),
      name: 'data.json / records',
      kind: 'table' as const,
      source: {
        resource: { kind: 'keeco' as const, owner: 'test', entityId: newEntityId() },
        revision: '1',
        digest: textDigest(text),
        readMode: 'immutable' as const
      },
      text,
      columns: table.columns,
      rows: table.rows,
      vector: [],
      table: {
        key: table.key,
        format: table.format,
        rowLocators: table.rowLocators,
        cellTypes: table.cellTypes
      }
    }
  ];
  const archive = encodeDataArchive(records);
  expect(decodeDataArchive(archive)[0]?.rows).toEqual(table.rows);
  const altered = JSON.parse(archive);
  altered.sources[0].representation.rows[0].name = '伪造';
  altered.sources[0].digest = textDigest(canonicalDataJson(altered.sources[0].representation));
  expect(() => decodeDataArchive(JSON.stringify(altered))).toThrow(
    'data_archive_representation_mismatch'
  );
});
it('requires source references only after a supported data answer, preserving blocked and unrelated finishes', () => {
  const references = dataAnswerReferences({
    status: 'supported',
    sources: [{ reference: 'rules.md [text:0]' }]
  });
  expect(
    dataAnswerDeliveryError(references, { status: 'completed', summary: '已完成，以下是结论。' })
  ).toContain('data_answer_not_delivered');
  expect(
    dataAnswerDeliveryError(references, {
      status: 'completed',
      summary: '金额为 0.30 CNY，依据 rules.md [text:0]。'
    })
  ).toBeUndefined();
  expect(
    dataAnswerDeliveryError(references, { status: 'blocked', summary: '仍缺必要文件。' })
  ).toBeUndefined();
  expect(
    dataAnswerDeliveryError([], { status: 'completed', summary: '设置已保存。' })
  ).toBeUndefined();
});
it('restores delivery constraints from the run ledger and keeps accounts and execution bindings isolated', async () => {
  await db.query('CREATE TABLE agent_runs(id TEXT PRIMARY KEY,status TEXT,binding TEXT)');
  const runId = newEntityId(),
    bindingId = newEntityId();
  await db.query('INSERT INTO agent_runs VALUES(?,?,?)', [
    runId,
    'running',
    JSON.stringify({ bindingId })
  ]);
  let ledger = await openDataAnswerLedger(db);
  // Structural delivery evidence only; no model or inference is supplied by this test.
  await ledger.record(inv.subjectId, runId, bindingId, {
    status: 'supported',
    sources: [{ reference: 'source.md [text:0]' }]
  });
  await db.close();
  db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  ledger = await openDataAnswerLedger(db);
  const references = await ledger.references(inv.subjectId, bindingId);
  expect(references).toEqual(['source.md [text:0]']);
  expect(dataAnswerDeliveryError(references, { status: 'completed', summary: '已处理' })).toContain(
    'data_answer_not_delivered'
  );
  expect(await ledger.references(newEntityId(), bindingId)).toEqual([]);
  expect(await ledger.references(inv.subjectId, newEntityId())).toEqual([]);
  await expect(
    ledger.record(inv.subjectId, runId, newEntityId(), {
      status: 'supported',
      sources: [{ reference: 'other' }]
    })
  ).rejects.toThrow();
});
it('extracts actual multi-sheet XLSX bytes through the Office engine without rounding original numeric cells', async () => {
  const { zipFromParts } = await import('@keeco/office-kernel');
  const { XlsxFormatEngine } =
    await import('../packages/plugins/src/modules/office/service/src/xlsx-format.js');
  const { attachmentTextFromInspection } =
    await import('../packages/plugins/src/modules/office/service/src/attachment-text.js');
  const { dataSheetSnapshot } = await import('../packages/plugins/src/modules/data/tables.js');
  const bytes = (s: string) => new TextEncoder().encode(s);
  const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
    rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const sheet = (value: string) =>
    bytes(
      `<worksheet xmlns="${ns}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>amount</t></is></c></row><row r="3"><c r="A3"><v>${value}</v></c></row></sheetData></worksheet>`
    );
  const document = zipFromParts({
    '[Content_Types].xml': bytes(
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>'
    ),
    'xl/workbook.xml': bytes(
      `<workbook xmlns="${ns}" xmlns:r="${rel}"><sheets><sheet name="预算" sheetId="1" r:id="r1"/><sheet name="实际" sheetId="2" r:id="r2"/></sheets></workbook>`
    ),
    'xl/_rels/workbook.xml.rels': bytes(
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="${rel}/worksheet" Target="worksheets/s1.xml"/><Relationship Id="r2" Type="${rel}/worksheet" Target="worksheets/s2.xml"/></Relationships>`
    ),
    'xl/worksheets/s1.xml': sheet('9007199254740993.10'),
    'xl/worksheets/s2.xml': sheet('0.20')
  });
  await writeFile(join(root, 'actual.xlsx'), document);
  const inspected = new XlsxFormatEngine().inspect(await readFile(join(root, 'actual.xlsx')));
  const parsed = attachmentTextFromInspection('xlsx', inspected.metadata);
  expect(parsed.truncated).toBe(false);
  const tables = parseDataTables('actual.xlsx', dataSheetSnapshot(parsed.sheets));
  expect(tables.map((t) => t.rows[0]?.amount)).toEqual(['9007199254740993.10', '0.20']);
  expect(tables.map((t) => t.cellTypes[0]?.amount)).toEqual(['n', 'n']);
});

it.each(['data.methods.read', 'data.methods.search'] as const)(
  'revalidates original personal method results for %s through their real owner',
  async (tool) => {
    const service = new SkillService(await openSqliteSkillStore(db));
    let allowed = true;
    const owner = new PersonalSkillOwner<DataInvocation>(service, async (request) =>
      allowed ? { subjectId: request.subjectId, tenantId: inv.subjectId } : null
    );
    await owner.create(inv, { name: '原方法', instruction: '按原始材料验证。' });
    const item = (await owner.search(inv, { query: '原方法', offset: 0, limit: 20 })).items[0]!;
    const args =
      tool === 'data.methods.read'
        ? { skillId: item.skillId }
        : { query: '原方法', offset: 0, limit: 20 };
    const original: unknown = JSON.parse(JSON.stringify(await dataMethods(owner, inv, tool, args)));
    await expect(
      validateDataMethodResult(owner, inv, tool, args, original)
    ).resolves.toBeUndefined();
    await expect(
      validateDataMethodResult(owner, { ...inv, subjectId: newEntityId() }, tool, args, original)
    ).rejects.toThrow();
    allowed = false;
    await expect(validateDataMethodResult(owner, inv, tool, args, original)).rejects.toThrow();
    allowed = true;
    await owner.update(inv, {
      id: item.skillId,
      expectedRevisionId: item.revisionId!,
      instruction: '已修改的方法。'
    });
    await expect(validateDataMethodResult(owner, inv, tool, args, original)).rejects.toThrow(
      'data_method_source_changed'
    );
    const current = JSON.parse(JSON.stringify(await dataMethods(owner, inv, tool, args)));
    await expect(
      validateDataMethodResult(owner, inv, tool, args, current)
    ).resolves.toBeUndefined();
  }
);
