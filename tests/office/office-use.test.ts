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
  openOfficeUseWrites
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
    } finally {
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it.each(['docx', 'pptx', 'xlsx'] as const)(
  'exposes successive committed %s edits and locks other editors until the run ends',
  async (format) => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-office-use-'));
    const db = await SqliteDatabase.open(join(directory, 'office.sqlite'));
    const compute = new ComputeHost();
    let office: OfficeService | undefined;
    try {
      const owner = await ensureTestLocalOwner(db);
      const actor = { tenantId: owner.tenantId, userId: owner.userId };
      const runId = newEntityId();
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
      const store = new SqliteDocumentStore(db);
      await store.initialize();
      const writes = await openOfficeUseWrites(db, store, async (_actor, id) =>
        id === runId ? { sessionId, status } : null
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
      const model = (operation: string, args: object, key = newEntityId()) =>
        service.invokeWithContext(
          {
            actor,
            source: 'model',
            installationId: 'local',
            callId: key,
            turnId: runId,
            application
          },
          operation,
          JSON.stringify(args),
          key
        );
      const edit = (head: Version, commands: object[]) => ({
        documentId: head.documentId,
        baseVersion: head.version,
        baseDigest: head.digest,
        commands
      });
      const text = '第一轮验收';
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
        { documentId: created.documentId, version: first.version, status: 'writing' }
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
      await expect(humanWrite(first)).rejects.toMatchObject({ code: 'document_write_locked' });
      const next = (await model('transact', edit(first, commands))) as Version;
      expect(await writes.list(actor, sessionId)).toMatchObject([
        { documentId: first.documentId, version: next.version, status: 'writing' }
      ]);
      const snapshot = await service.invoke(
        actor,
        'inspect',
        JSON.stringify({ documentId: next.documentId }),
        ''
      );
      expect(JSON.stringify(snapshot)).toContain(updated);
      expect(JSON.stringify(snapshot)).toContain('"bold":true');
      status = 'canceling';
      await expect(humanWrite(next)).rejects.toMatchObject({ code: 'document_write_locked' });
      status = 'canceled';
      await expect(humanWrite(next)).resolves.toMatchObject({ version: next.version + 1 });
      expect(await writes.list(actor, sessionId)).toMatchObject([
        { documentId: first.documentId, version: next.version, status: 'stopped' }
      ]);
    } finally {
      await office?.close();
      await compute.dispose();
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);
