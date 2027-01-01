import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { ApplicationInvocation, RunStatus } from '@keeco/contracts';
import { SqliteDocumentStore } from '@keeco/document';
import { newEntityId } from '@keeco/ids';
import { ComputeHost, OfficeService } from '@keeco/office';
import {
  firstPartyOfficeAuthorizer,
  officeUseWritesTable,
  openOfficeUseWrites,
  officeCollaborationRevisionsTable
} from '@keeco/plugins/documents';
import { SqliteDatabase } from '@keeco/storage';
import { schemaMismatches, sqliteEngine } from '@keeco/storage/driver';
import { ensureTestLocalOwner } from '../helpers/local-owner.js';

interface Version {
  documentId: string;
  version: number;
  digest: string;
}

it.each(['original', 'expanded'] as const)(
  'reopens the %s OfficeUse v1 schema without changing its migration history',
  async (schema) => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-office-migration-'));
    const db = await SqliteDatabase.open(join(directory, 'office.sqlite'));
    const domain = 'office-use-writes';
    const readRun = async () => null;
    const documents = new SqliteDocumentStore(db);
    try {
      const previous =
        schema === 'expanded'
          ? `        previous_version INTEGER NOT NULL DEFAULT 0, previous_digest TEXT NOT NULL DEFAULT '',
        previous_name TEXT NOT NULL DEFAULT '',\n`
          : '';
      await db.migrate(domain, 1, [
        {
          sql: `CREATE TABLE office_use_writes (
        tenant_id TEXT NOT NULL, owner_id TEXT NOT NULL, document_id TEXT NOT NULL,
        session_id TEXT NOT NULL, run_id TEXT NOT NULL, started_at INTEGER NOT NULL,
        version INTEGER NOT NULL DEFAULT 0, digest TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '',
${previous}        PRIMARY KEY (tenant_id,owner_id,document_id,run_id))`
        },
        {
          sql: `CREATE INDEX office_use_writes_session ON office_use_writes
        (tenant_id,owner_id,session_id,started_at DESC)`
        }
      ]);
      const versionOne = () =>
        db.query('SELECT checksum FROM keeco_domain_migrations WHERE domain=? AND version=1', [
          domain
        ]);
      const originalChecksum = (await versionOne()).rows;
      await db.query(`INSERT INTO office_use_writes
        (tenant_id,owner_id,document_id,session_id,run_id,started_at,version,name)
        VALUES ('tenant','owner','doc','session','run',1,3,'report.docx')`);

      await openOfficeUseWrites(db, documents, readRun);
      await openOfficeUseWrites(db, documents, readRun);

      expect((await versionOne()).rows).toEqual(originalChecksum);
      expect(
        (await db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [domain])).rows
      ).toEqual([{ version: 2 }]);
      expect(
        (await db.query('SELECT version,name,previous_version FROM office_use_writes')).rows
      ).toEqual([{ version: 3, name: 'report.docx', previous_version: 0 }]);
      expect(await schemaMismatches(sqliteEngine(db), officeUseWritesTable)).toEqual([]);
      expect(await schemaMismatches(sqliteEngine(db), officeCollaborationRevisionsTable)).toEqual(
        []
      );
    } finally {
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it.each(['docx', 'pptx', 'xlsx'] as const)(
  'publishes committed %s edits and groups consecutive saves by run and author',
  async (format) => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-office-use-'));
    const db = await SqliteDatabase.open(join(directory, 'office.sqlite'));
    const compute = new ComputeHost();
    let office: OfficeService | undefined;
    try {
      const owner = await ensureTestLocalOwner(db);
      const actor = { tenantId: owner.tenantId, userId: owner.userId };
      const runId = newEntityId();
      const otherRunId = newEntityId();
      const sessionId = newEntityId();
      const application: ApplicationInvocation = {
        kind: 'agent',
        principal: {
          kind: 'agent-run',
          runId,
          delegationId: newEntityId(),
          scope: actor,
          initiator: {
            kind: 'local-owner',
            ownerId: owner.ownerId,
            deviceId: owner.deviceId,
            scope: actor,
            proof: { kind: 'loopback', channel: 'loopback', verifiedAt: new Date().toISOString() }
          }
        },
        context: {},
        withCommitGuard: (action) => action()
      };
      let status: RunStatus = 'running';
      let otherStatus: RunStatus = 'running';
      const store = new SqliteDocumentStore(db);
      await store.initialize();
      const writes = await openOfficeUseWrites(db, store, async (_actor, id) =>
        id === runId
          ? { sessionId, status }
          : id === otherRunId
            ? { sessionId, status: otherStatus }
            : null
      );
      const service = new OfficeService({
        store,
        compute: (job, signal) => compute.run(job, signal),
        writeActivity: writes.activity,
        installationAuthorizer: firstPartyOfficeAuthorizer({ installations: ['local'] }),
        attachments: {
          async read() {
            throw new Error('unexpected attachment read');
          },
          async publish() {
            throw new Error('unexpected attachment write');
          }
        }
      });
      office = service;
      const model = (operation: string, args: object, run = runId, key = newEntityId()) =>
        service.invokeWithContext(
          {
            actor,
            source: 'model',
            installationId: 'local',
            callId: key,
            turnId: run,
            application: {
              ...application,
              principal: { ...application.principal, runId: run }
            }
          },
          operation,
          JSON.stringify(args),
          key
        );
      const base = (head: Version) => ({
        documentId: head.documentId,
        baseVersion: head.version,
        baseDigest: head.digest
      });
      const edit = (head: Version, commands: object[]) => ({ ...base(head), commands });
      const text = '第一轮验收正在进行';
      const updated = '第一轮验收已经完成';
      const created = (await model('create', { title: 'OfficeUse', format })) as Version;
      expect(await writes.list(actor, sessionId)).toEqual([]);
      const firstCommand =
        format === 'docx'
          ? { type: 'insertParagraph', text }
          : format === 'pptx'
            ? { type: 'insertSlide', clientRef: 'first-page', title: text }
            : { type: 'setTableCell', sheetId: 's1', cell: 'A1', value: text };
      const first = (await model('transact', edit(created, [firstCommand]))) as Version;
      expect(await writes.list(actor, sessionId)).toMatchObject([
        { documentId: created.documentId, format, version: first.version, status: 'writing' }
      ]);
      expect(await writes.list({ ...actor, userId: newEntityId() }, sessionId)).toEqual([]);
      const current = (await service.invoke(
        actor,
        'inspect',
        JSON.stringify({ documentId: created.documentId }),
        ''
      )) as {
        metadata: {
          blocks?: { text: string; blockId: string }[];
          slides?: { elements: { elementId: string; text: string }[] }[];
        };
      };
      const commands =
        format === 'docx'
          ? (() => {
              const blockId = current.metadata.blocks!.find(
                (block) => block.text === text
              )!.blockId;
              return [
                { type: 'setTextBody', blockId, text: updated },
                { type: 'setRunStyle', blockId, bold: true }
              ];
            })()
          : format === 'pptx'
            ? (() => {
                const elementId = current.metadata
                  .slides!.flatMap((slide) => slide.elements)
                  .find((element) => element.text === text)!.elementId;
                return [
                  { type: 'setTextBody', elementId, paragraphs: [{ runs: [{ text: updated }] }] },
                  { type: 'setElementStyle', elementId, bold: true }
                ];
              })()
            : [
                { type: 'setTableCell', sheetId: 's1', cell: 'A1', value: updated },
                { type: 'setCellStyle', sheetId: 's1', cell: 'A1', bold: true }
              ];
      const humanWrite = (head: Version) =>
        service.invoke(actor, 'transact', JSON.stringify(edit(head, commands)), newEntityId());
      const append = [{ type: 'insertParagraph', text: '智能体续写第二节' }];
      let next: Version;
      if (format === 'docx') {
        const saved = (await humanWrite(first)) as Version;
        const second = (await service.invoke(
          actor,
          'transact',
          JSON.stringify(edit(saved, [{ type: 'insertParagraph', text: '用户补充的说明' }])),
          newEntityId()
        )) as Version;
        expect(second).toMatchObject({
          collaborationVersions: [
            { first: 1, last: first.version, author: 'agent' },
            { first: saved.version, last: second.version, author: 'human' }
          ]
        });
        const undone = (await service.invoke(
          actor,
          'undo',
          JSON.stringify(base(second)),
          newEntityId()
        )) as Version;
        expect(undone).toMatchObject({ restoredVersion: first.version, digest: first.digest });
        const human = (await service.invoke(
          actor,
          'redo',
          JSON.stringify({
            ...base(undone),
            targetVersion: second.version
          }),
          newEntityId()
        )) as Version;
        expect(human.digest).toEqual(second.digest);
        expect(await writes.list(actor, sessionId)).toMatchObject([
          { runId, documentId: first.documentId, version: human.version, status: 'writing' }
        ]);
        const blockId = current.metadata.blocks!.find((block) => block.text === text)!.blockId;
        await expect(
          model(
            'transact',
            edit(first, [{ type: 'setTextBody', blockId, text: '第一轮验收尚未开始' }])
          )
        ).rejects.toMatchObject({
          code: 'version_conflict',
          message: expect.stringContaining('不带 targetVersion 检查同一 documentId')
        });
        await expect(model('transact', edit(human, append), otherRunId)).rejects.toMatchObject({
          code: 'document_write_locked'
        });
        const latest = (await model('inspect', { documentId: first.documentId })) as Version;
        expect(latest).toMatchObject({ version: human.version, digest: human.digest });
        expect(latest).not.toHaveProperty('collaborationVersions');
        next = (await model(
          'transact',
          edit(first, [
            { type: 'replaceTextRange', blockId, start: 1, count: 1, text: '二' },
            ...append
          ])
        )) as Version;
        expect(next).toMatchObject({
          version: human.version + 1,
          mergedHumanEdits: {
            changes: expect.arrayContaining([
              { kind: 'edited', blockId, before: text, after: updated },
              expect.objectContaining({ kind: 'inserted', after: '用户补充的说明' })
            ])
          }
        });
        expect(next).not.toHaveProperty('collaborationVersions');
        await expect(humanWrite(human)).rejects.toMatchObject({ code: 'version_conflict' });
      } else {
        const saved = (await humanWrite(first)) as Version;
        const independent =
          format === 'xlsx'
            ? { type: 'setTableCell', sheetId: 's1', cell: 'B2', value: '智能体补充' }
            : {
                type: 'setTextBody',
                elementId: current.metadata.slides![0]!.elements[0]!.elementId,
                paragraphs: [{ runs: [{ text: '智能体补充' }] }]
              };
        expect(saved).toMatchObject({
          replaySafeAfter: first.version,
          collaborationVersions: [
            { first: 1, last: first.version, author: 'agent' },
            { first: saved.version, last: saved.version, author: 'human' }
          ]
        });
        await expect(
          model('transact', edit(saved, [independent]), otherRunId)
        ).rejects.toMatchObject({
          code: 'document_write_locked'
        });
        await expect(
          model('transact', edit(first, [independent, ...commands]))
        ).rejects.toMatchObject({
          code: 'version_conflict',
          message: expect.stringContaining('不带 targetVersion 检查同一 documentId')
        });
        next = (await model('transact', edit(first, [independent]))) as Version;
        expect(next).toMatchObject({
          version: saved.version + 1,
          mergedHumanEdits: {
            changes: expect.arrayContaining([expect.objectContaining({ after: updated })])
          }
        });
      }
      expect(await writes.list(actor, sessionId)).toMatchObject([
        { documentId: first.documentId, version: next.version, status: 'writing' }
      ]);
      const snapshot = await service.invoke(
        actor,
        'inspect',
        JSON.stringify({ documentId: next.documentId }),
        ''
      );
      expect(JSON.stringify(snapshot)).toContain(
        format === 'docx' ? '第二轮验收已经完成' : updated
      );
      if (format === 'docx') {
        expect(JSON.stringify(snapshot)).toContain('用户补充的说明');
        expect(JSON.stringify(snapshot)).toContain('智能体续写第二节');
      } else {
        expect(JSON.stringify(snapshot)).toContain('智能体补充');
        expect(snapshot).toMatchObject({
          replaySafeAfter: next.version - 1,
          collaborationVersions: [
            { first: 1, last: 2, author: 'agent' },
            { first: 3, last: 3, author: 'human' },
            { first: 4, last: 4, author: 'agent' }
          ]
        });
      }
      expect(JSON.stringify(snapshot)).toContain('"bold":true');
      status = 'canceling';
      await expect(model('transact', edit(next, commands))).rejects.toMatchObject({
        code: 'version_conflict'
      });
      status = 'canceled';
      if (format === 'docx') {
        next = (await model('transact', edit(next, append), otherRunId)) as Version;
        otherStatus = 'canceled';
        const reopened = await openOfficeUseWrites(db, store, async () => null);
        const versions = reopened.activity.collaborationVersions;
        expect(await versions(actor, next.documentId, next.version)).toMatchObject([
          { first: 1, last: 2, author: 'agent' },
          { first: 3, last: 6, author: 'human' },
          { first: 7, last: 7, author: 'agent' },
          { first: 8, last: 8, author: 'agent' }
        ]);
        expect(await versions(actor, next.documentId, next.version, 4, runId)).toMatchObject([
          { first: 5, last: 6, author: 'human' },
          { first: 7, last: 7, author: 'agent' }
        ]);
        expect(
          await versions({ ...actor, userId: newEntityId() }, next.documentId, next.version)
        ).toEqual([]);
      }
      await expect(humanWrite(next)).resolves.toMatchObject({ version: next.version + 1 });
      expect((await writes.list(actor, sessionId))[0]).toMatchObject({
        documentId: first.documentId,
        version: next.version,
        status: 'stopped'
      });
    } finally {
      await office?.close();
      await compute.dispose();
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);
