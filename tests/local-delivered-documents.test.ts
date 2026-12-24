import { mkdtemp, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import type { RunRecord } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { localDeliveredDocuments } from '../apps/api/src/local-delivered-documents.js';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

it('reads what a Run left for its user under current access, and nothing for a code change', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-delivered-'));
  const db = await SqliteDatabase.open(join(directory, 'test.db'));
  onTestFinished(async () => {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  });
  await db.query(
    'CREATE TABLE agent_call_correlations(run_id,kind,provider_or_tool,intent,dispatch_state,receipt,call_id,receipt_recorded_at,intent_recorded_at)'
  );
  const id = newEntityId();
  const documentId = newEntityId();
  let step = 0;
  const call = (tool: string, args: object) =>
    db.query("INSERT INTO agent_call_correlations VALUES(?,'tool',?,?,'completed',?,?,?,?)", [
      id,
      tool,
      JSON.stringify({ arguments: args }),
      JSON.stringify({ outcome: 'succeeded', result: { value: {} } }),
      `tool:${++step}`,
      `2026-10-01T00:00:${10 + step}Z`,
      `2026-10-01T00:00:${10 + step}Z`
    ]);
  const files: Record<string, string> = { '纪要.md': '会议纪要', 'README.md': '说明' };
  let allowed = true;
  const extracted = (name: string, content: Uint8Array) => {
    const text = `${name} 正文`;
    return Promise.resolve({
      text,
      contentDigest: 'sha256:' + sha(Buffer.from(content).toString()),
      parseDigest: 'sha256:' + sha(text),
      parserVersion: 'fixture'
    } as never);
  };
  const delivered = localDeliveredDocuments({
    db,
    runs: {
      revalidateSessionRun: async () => ({ ok: allowed }) as never,
      listNativeToolResults: async () =>
        [
          { operation: 'create', arguments: {}, documentId },
          { operation: 'inspect', arguments: { documentId: 'source' }, documentId: 'source' }
        ].map(({ operation, arguments: args, documentId }) => ({
          callId: operation,
          tool: 'office.' + operation,
          arguments: { arguments: args },
          value: { documentId, version: 1, digest: 'a'.repeat(64) }
        })) as never
    },
    projects: {
      target: async () => ({ projectId: 'folder' }),
      withWorkspaceRead: async (_actor, _session, _folder, task) => task(),
      files: {
        readBytes: async (_actor, _folder, path) => {
          const text = files[path];
          if (text === undefined) throw new Error('missing');
          return { bytes: Buffer.from(text), file: { digest: sha(text) } } as never;
        }
      }
    },
    documents: {
      readDocument: async () =>
        ({ sourceName: '材料.docx', content: Buffer.from('docx'), digest: sha('docx') }) as never
    },
    access: async (_actor, _action, validate, task) => {
      await validate();
      return task();
    },
    extract: extracted,
    wholeDocument: async () => true
  });
  const run = {
    id,
    input: {
      principal: {
        tenantId: 'tenant',
        subject: { kind: 'user', id: 'owner' },
        localOwnerAuthentication: { version: 1 }
      },
      sessionContext: { sessionId: newEntityId() }
    }
  } as unknown as RunRecord;
  const names = async () =>
    (await delivered(run, new AbortController().signal)).map(({ name }) => name);

  await call('workspace.files.write', { path: '纪要.md', expectedVersion: 0 });
  await call('workspace.files.write', { path: 'extract.py', expectedVersion: 0 });
  await call('workspace.files.edit', { path: 'README.md', expectedVersion: 3 });
  await call('workspace.files.write', { path: '已删除.md', expectedVersion: 0 });
  expect(await delivered(run, new AbortController().signal)).toEqual([
    { id: documentId, name: '材料.docx', text: '材料.docx 正文' },
    { id: '纪要.md', name: '纪要.md', text: '会议纪要' }
  ]);
  allowed = false;
  expect(await names()).toEqual(['纪要.md']);
  await call('workspace.files.edit', { path: 'src/index.ts', expectedVersion: 1 });
  expect(await names()).toEqual([]);
});
