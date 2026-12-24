// Native Office identity/restart acceptance. No model calls or shared business writes.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Buffer, Blob } from 'node:buffer';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { documentDigest, officeDocumentId } from '@keeco/document';
import { newEntityId, isEntityId } from '@keeco/ids';
import { buildApp } from '../../apps/api/dist/app.js';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { parseInvocation, requestDigest } = await pluginTool('office.invocation');

const { fetch, FormData } = globalThis;
const schema = `office_identity_${randomBytes(8).toString('hex')}`;
const directory = await mkdtemp(resolve(tmpdir(), 'keeco-office-identity-'));
const cookieName = `test_${schema}`;
const reportFile = resolve('.local/office-identity-acceptance.json');
const report = {
  schema,
  directory,
  cookieName,
  startedAt: new Date().toISOString(),
  checks: [],
  passed: false,
  cleaned: false
};
let pool, sourcePool, app, port, config, closing;
const persist = async () => {
  await mkdir(resolve('.local'), { recursive: true });
  await writeFile(reportFile, JSON.stringify(report, null, 2), { mode: 0o600 });
};
async function close() {
  closing ??= (async () => {
    try {
      await app?.close();
    } finally {
      try {
        if (pool) {
          await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
          report.schemaRemoved =
            (await pool.query('SELECT 1 FROM pg_namespace WHERE nspname=$1', [schema])).rowCount ===
            0;
        }
      } finally {
        await pool?.end();
        if (sourcePool) {
          await sourcePool.query('ROLLBACK');
          await sourcePool.end();
        }
        await rm(directory, { recursive: true, force: true });
        report.directoryRemoved = true;
        report.cleaned = report.schemaRemoved === true && report.directoryRemoved;
        await persist();
      }
    }
  })();
  return closing;
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => void close().then(() => process.exit(0)));
async function start() {
  app = (await buildApp(config)).app;
  await app.listen({ host: '127.0.0.1', port: port ?? 0 });
  port = app.server.address().port;
}
async function request(method, path, body, cookie, key) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(key ? { 'idempotency-key': key } : {}),
      ...(body !== undefined && !(body instanceof FormData)
        ? { 'content-type': 'application/json' }
        : {})
    },
    ...(body === undefined ? {} : { body: body instanceof FormData ? body : JSON.stringify(body) })
  });
  return response;
}
async function register(email) {
  const response = await request('POST', '/api/v1/auth/register', {
    email,
    password: 'Office-identity-isolated-20261016',
    displayName: 'Office 身份验证'
  });
  assert.equal(response.status, 201, await response.text());
  const cookie = response.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${cookieName}=`))
    ?.split(';')[0];
  assert.ok(cookie);
  return cookie;
}
async function office(cookie, operation, input, key = newEntityId()) {
  const response = await request(
    'POST',
    `/api/self/v1/plugins/deployment%3Akeeco.office.office/tools/${operation}`,
    { input },
    cookie,
    key
  );
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}
async function download(cookie, id) {
  const response = await request(
    'GET',
    `/api/self/v1/agent-attachments/download?attachmentId=${encodeURIComponent(id)}`,
    undefined,
    cookie
  );
  assert.equal(response.status, 200);
  return Buffer.from(await response.arrayBuffer());
}
async function upload(cookie, bytes) {
  const form = new FormData();
  form.append(
    'file',
    new Blob([bytes], {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    }),
    '同名文档.docx'
  );
  const response = await request('POST', '/api/self/v1/agent-attachments', form, cookie);
  const file = await response.json();
  assert.equal(response.status, 201, JSON.stringify(file));
  assert.ok(isEntityId(file.id));
  return file.id;
}
const view = (receipt) => receipt.result ?? receipt.metadata;
try {
  const source = await loadConfig('config/local.yaml');
  const test = await loadConfig('.local/test-database.yaml');
  assert.ok(source.database && test.database);
  sourcePool = createPool({ ...source.database, maxConnections: 1 }, () => {});
  await sourcePool.query('BEGIN READ ONLY');
  pool = createPool({ ...test.database, schema }, () => {});
  const endpoint = async (database) =>
    (
      await database.query(
        'SELECT current_database() AS db,inet_server_addr()::text AS host,inet_server_port() AS port'
      )
    ).rows[0];
  assert.notDeepEqual(
    await endpoint(sourcePool),
    await endpoint(pool),
    'Dedicated TEST database required'
  );
  await migrate(pool, resolve('migrations'), schema);
  config = configSchema.parse({
    database: { ...test.database, schema },
    artifacts: { directory },
    identity: { cookieName },
    secrets: { masterKey: randomBytes(32).toString('base64') },
    logging: { level: 'silent' }
  });
  await start();
  const cookie = await register('office-identity@example.test');
  const body = {
    format: 'docx',
    title: '身份验证',
    plan: {
      kind: 'docx',
      title: '身份验证',
      blocks: [{ type: 'paragraph', text: '人工与 Agent 共享的原始内容。' }]
    }
  };
  const created = await office(cookie, 'create', body, 'create-word');
  assert.ok(isEntityId(created.documentId));
  const actor = (
    await pool.query(
      'SELECT tenant_id,owner_user_id FROM document_revisions WHERE document_id=$1 LIMIT 1',
      [created.documentId]
    )
  ).rows[0];
  const owner = { tenantId: actor.tenant_id, userId: actor.owner_user_id };
  const canonicalAttachment = async (id) =>
    (
      await pool.query(
        'SELECT id FROM artifacts WHERE tenant_id=$1 AND created_by=$2 AND idempotency_key=$3',
        [owner.tenantId, owner.userId, `document-host:${owner.userId}:${id}`]
      )
    ).rows[0].id;
  assert.deepEqual(await office(cookie, 'create', body, 'create-word'), created);
  const exported = await office(
    cookie,
    'export',
    { documentId: created.documentId },
    'export-word'
  );
  assert.ok(isEntityId(exported.attachmentId));
  const original = await download(cookie, exported.attachmentId);
  const exportAlias = `office-export-${documentDigest(Buffer.from(`${created.documentId}\0${created.digest}`)).slice(0, 40)}`;
  assert.deepEqual(await download(cookie, exportAlias), original);
  const attachmentId = await upload(cookie, original);
  const opened = await office(cookie, 'open', { attachmentId }, 'open-upload');
  assert.ok(isEntityId(opened.documentId));
  assert.notEqual(opened.documentId, created.documentId);
  assert.equal(
    (await office(cookie, 'open', { attachmentId }, 'open-upload-again')).documentId,
    opened.documentId
  );
  assert.equal(
    (
      await office(
        cookie,
        'open',
        { attachmentId: await canonicalAttachment(attachmentId) },
        'open-canonical-upload'
      )
    ).documentId,
    opened.documentId
  );
  const sameNameCopy = await office(
    cookie,
    'open',
    { attachmentId: await upload(cookie, original) },
    'open-copy'
  );
  assert.notEqual(sameNameCopy.documentId, opened.documentId);
  const saved = await office(
    cookie,
    'transact',
    {
      documentId: opened.documentId,
      baseVersion: opened.version,
      baseDigest: opened.digest,
      commands: [{ type: 'insertParagraph', text: '人工保存后，重新打开应保留这一段。' }]
    },
    'human-save'
  );
  const proposed = await office(
    cookie,
    'propose',
    {
      documentId: created.documentId,
      baseVersion: created.version,
      baseDigest: created.digest,
      commands: [{ type: 'insertParagraph', text: '等待采纳的修改。' }]
    },
    'proposal'
  );
  assert.ok(isEntityId(view(proposed).proposalId));
  const deck = await office(
    cookie,
    'create',
    { format: 'pptx', title: '原生演示文稿' },
    'create-deck'
  );
  const generationBody = {
    documentId: deck.documentId,
    outline: {
      title: '逐页生成',
      theme: 'business',
      designMode: 'newTheme',
      pages: [{ title: '第一页', purpose: '封面', layout: 'cover' }]
    }
  };
  const generation = await office(cookie, 'startgeneration', generationBody, 'start-generation');
  assert.ok(isEntityId(view(generation).generation.id));
  const rendered = await office(cookie, 'render', { documentId: deck.documentId });
  const preview = view(rendered).preview;
  assert.ok(isEntityId(preview.attachmentId));
  assert.equal(
    view(await office(cookie, 'render', { documentId: deck.documentId })).preview.attachmentId,
    preview.attachmentId
  );
  const previewBytes = await download(cookie, preview.attachmentId);
  const previewAlias = `document-preview-${documentDigest(Buffer.concat([Buffer.from(`${deck.documentId}\0${generation.digest}\0`), previewBytes])).slice(0, 40)}`;
  assert.deepEqual(await download(cookie, previewAlias), previewBytes);
  report.checks.push({
    newDocumentIds: true,
    newProposalId: true,
    newGenerationId: true,
    canonicalExportAndPreviewIds: true,
    repeatedImportReusesDocument: true,
    canonicalAndLegacyAttachmentEntriesShareDocument: true,
    sameNameCopiesStaySeparate: true
  });

  // Historical compatibility fixtures exist only in this isolated schema.
  const historicalBody = { format: 'docx', title: '历史文件' };
  const historicalId = officeDocumentId(owner, 'historical-create');
  const legacyReceipt = {
    documentId: historicalId,
    version: 1,
    digest: documentDigest(original),
    format: 'docx',
    sourceName: '历史文件.docx'
  };
  await pool.query(
    'INSERT INTO document_revisions (tenant_id,owner_user_id,document_id,version,content,content_digest,format,source_name) VALUES ($1,$2,$3,1,$4,$5,$6,$7)',
    [
      owner.tenantId,
      owner.userId,
      historicalId,
      original,
      legacyReceipt.digest,
      'docx',
      legacyReceipt.sourceName
    ]
  );
  await pool.query(
    'INSERT INTO document_receipts (tenant_id,owner_user_id,document_id,request_key,request_digest,response) VALUES ($1,$2,$3,$4,$5,$6)',
    [
      owner.tenantId,
      owner.userId,
      historicalId,
      'historical-create',
      requestDigest('create', parseInvocation('create', JSON.stringify(historicalBody)).args),
      JSON.stringify(legacyReceipt)
    ]
  );
  const historicalReplay = await office(cookie, 'create', historicalBody, 'historical-create');
  assert.equal(historicalReplay.documentId, historicalId);
  assert.equal(
    (await office(cookie, 'inspect', { documentId: historicalId })).digest,
    legacyReceipt.digest
  );
  report.checks.push({ historicalIdAndReceiptPreserved: true });

  const insertHistory = async (id, content) =>
    pool.query(
      'INSERT INTO document_revisions (tenant_id,owner_user_id,document_id,version,content,content_digest,format,source_name) VALUES ($1,$2,$3,1,$4,$5,$6,$7)',
      [
        owner.tenantId,
        owner.userId,
        id,
        content,
        documentDigest(content),
        'docx',
        '历史同名文档.docx'
      ]
    );
  const legacyAttachmentId = await upload(cookie, original);
  const legacyCanonicalId = await canonicalAttachment(legacyAttachmentId);
  const legacyImportedId = officeDocumentId(owner, `attachment:${legacyAttachmentId}`);
  await insertHistory(legacyImportedId, original);
  assert.equal(
    (await office(cookie, 'open', { attachmentId: legacyCanonicalId }, 'legacy-canonical-first'))
      .documentId,
    legacyImportedId
  );
  assert.equal(
    (await office(cookie, 'open', { attachmentId: legacyAttachmentId }, 'legacy-alias-after'))
      .documentId,
    legacyImportedId
  );

  const conflictingAttachmentId = await upload(cookie, original);
  const conflictingCanonicalId = await canonicalAttachment(conflictingAttachmentId);
  const conflictLeft = officeDocumentId(owner, `attachment:${conflictingAttachmentId}`);
  const conflictRight = officeDocumentId(owner, `attachment:${conflictingCanonicalId}`);
  const changedBytes = (
    await pool.query('SELECT content FROM document_revisions WHERE document_id=$1 AND version=$2', [
      saved.documentId,
      saved.version
    ])
  ).rows[0].content;
  await insertHistory(conflictLeft, original);
  await insertHistory(conflictRight, changedBytes);
  const conflict = await request(
    'POST',
    '/api/self/v1/plugins/deployment%3Akeeco.office.office/tools/open',
    { input: { attachmentId: conflictingCanonicalId } },
    cookie,
    'refuse-ambiguous-history'
  );
  assert.equal(conflict.status, 409);
  const conflictBody = await conflict.json();
  assert.equal(conflictBody.code ?? conflictBody.error?.code, 'identity_conflict');
  assert.equal(
    (await office(cookie, 'inspect', { documentId: conflictLeft })).digest,
    documentDigest(original)
  );
  assert.equal(
    (await office(cookie, 'inspect', { documentId: conflictRight })).digest,
    documentDigest(changedBytes)
  );
  report.checks.push({
    canonicalEntryFindsHistoricalDocument: true,
    ambiguousSavedHistoriesRefusedWithoutOverwriting: true
  });

  const otherCookie = await register('office-other@example.test');
  const otherCreated = await office(otherCookie, 'create', body, 'create-word');
  assert.notEqual(otherCreated.documentId, created.documentId);
  const denied = await request(
    'POST',
    '/api/self/v1/plugins/deployment%3Akeeco.office.office/tools/inspect',
    { input: { documentId: created.documentId } },
    otherCookie
  );
  assert.equal(denied.status, 404);
  assert.equal(
    (
      await request(
        'GET',
        `/api/self/v1/agent-attachments/download?attachmentId=${exported.attachmentId}`,
        undefined,
        otherCookie
      )
    ).status,
    404
  );
  report.checks.push({ crossAccountDocumentsAndCanonicalAttachmentsDenied: true });

  await app.close();
  await start();
  assert.deepEqual(await office(cookie, 'create', body, 'create-word'), created);
  assert.equal(
    (await office(cookie, 'open', { attachmentId }, 'open-after-restart')).documentId,
    opened.documentId
  );
  assert.equal(
    (
      await office(
        cookie,
        'open',
        { attachmentId: await canonicalAttachment(attachmentId) },
        'open-canonical-after-restart'
      )
    ).documentId,
    opened.documentId
  );
  const reopened = await office(cookie, 'inspect', { documentId: opened.documentId });
  assert.equal(reopened.version, saved.version);
  assert.equal(reopened.digest, saved.digest);
  assert.ok(JSON.stringify(reopened).includes('人工保存后'));
  assert.equal(
    (await office(cookie, 'open', { attachmentId }, 'open-after-restart-again')).version,
    saved.version
  );
  assert.equal(
    (await office(cookie, 'startgeneration', generationBody, 'start-generation')).digest,
    generation.digest
  );
  const confirmed = await office(
    cookie,
    'confirm',
    {
      documentId: created.documentId,
      proposalId: view(proposed).proposalId,
      proposalDigest: view(proposed).proposalDigest
    },
    'confirm-after-restart'
  );
  assert.equal(confirmed.version, 2);
  assert.deepEqual(await download(cookie, exported.attachmentId), original);
  assert.deepEqual(
    await office(cookie, 'create', historicalBody, 'historical-create'),
    historicalReplay
  );
  assert.deepEqual(await download(cookie, previewAlias), previewBytes);
  report.checks.push({
    freshApplicationRecoveredBindings: true,
    humanEditPreservedOnReopen: true,
    pendingProposalConfirmedAfterRestart: true,
    generationReceiptReplayed: true,
    oldReceiptAndAttachmentAliasStillReadable: true
  });
  report.passed = true;
  console.log(JSON.stringify({ passed: true, checks: report.checks }));
} catch (error) {
  report.failure = error instanceof Error ? error.message : String(error);
  throw error;
} finally {
  await close();
}
