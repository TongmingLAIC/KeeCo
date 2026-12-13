import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { RunRecord } from '@keeco/agent-runtime';
import { createDelegationSourceReader } from '../apps/api/src/local-delegation-sources.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
it('follows the authenticated project identity and retains an authorized pinned excerpt', async () => {
  const projectId = newEntityId(),
    fileId = newEntityId(),
    path = 'samples.csv',
    source = { kind: 'project-file' as const, path };
  const run = {
    id: newEntityId(),
    input: {
      principal: {
        tenantId: newEntityId(),
        localOwnerAuthentication: { ownerId: newEntityId() },
        subject: { kind: 'user', id: newEntityId() }
      },
      sessionContext: { sessionId: newEntityId() }
    }
  } as unknown as RunRecord;
  const original = 'A,37,50';
  const receipt = {
    projectId,
    fileId,
    file: { path, version: 1, digest: digest(original) },
    offset: 0,
    nextOffset: null,
    text: original
  };
  let text = 'B,46,50';
  let id = fileId;
  const target = vi.fn(async () => ({ projectId, revision: 1 }));
  const allows = vi.fn(async () => true);
  const options = {
    runs: {
      listNativeToolResults: async () => [
        {
          tool: 'workspace.files.read',
          callId: 'read',
          arguments: { path },
          value: receipt,
          recordedAt: new Date()
        }
      ],
      revalidateSessionRun: async () => ({ ok: true })
    },
    permissions: { assertCall: async () => ({}), allows },
    projects: {
      target,
      files: {
        sourcePath: async () => path,
        readBytes: async () => ({
          fileId: id,
          file: { version: 2, digest: digest(text) },
          bytes: Buffer.from(text)
        })
      }
    }
  } as unknown as Parameters<typeof createDelegationSourceReader>[0];
  const read = createDelegationSourceReader(options);
  expect(await read(run, source)).toMatchObject({ text, version: 2, observedVersion: 1 });
  expect(await read(run, { ...source, version: 1, range: { offset: 2, length: 2 } })).toMatchObject(
    { text: '37', version: 1 }
  );
  id = newEntityId();
  await expect(read(run, source)).rejects.toThrow('身份已变化');
  id = fileId;
  text = 'unreleased';
  target
    .mockResolvedValueOnce({ projectId, revision: 1 })
    .mockResolvedValueOnce({ projectId, revision: 2 });
  await expect(read(run, source)).rejects.toThrow('协作项目已变化');
  allows.mockResolvedValue(false);
  await expect(read(run, source)).rejects.toThrow('读取权限');
});

it('authenticates wrapped Office inspections, checks the selected version again and preserves selection authority', async () => {
  const documentId = newEntityId(),
    actorId = newEntityId();
  const run = {
    id: newEntityId(),
    input: {
      principal: {
        tenantId: newEntityId(),
        localOwnerAuthentication: { ownerId: newEntityId() },
        subject: { kind: 'user', id: actorId }
      },
      sessionContext: { sessionId: newEntityId() }
    }
  } as unknown as RunRecord;
  const originalArgs = { arguments: { documentId } };
  const assertCall = vi.fn(async () => ({}));
  let whole = true;
  const read = createDelegationSourceReader({
    runs: {
      listNativeToolResults: async () => [
        {
          tool: 'office.inspect',
          callId: 'read',
          arguments: originalArgs,
          value: { documentId, version: 1, digest: digest('old') },
          recordedAt: new Date()
        }
      ],
      revalidateSessionRun: async () => ({ ok: true })
    },
    permissions: { assertCall, allows: async () => true },
    wholeDocument: async () => whole,
    access: async (
      _actor: unknown,
      _op: unknown,
      validate: () => Promise<void>,
      work: () => Promise<unknown>
    ) => {
      await validate();
      return work();
    },
    documents: {
      readDocument: async (_a: unknown, _id: string, version: number) => {
        const text = version === 1 ? 'old' : 'new';
        return {
          id: documentId,
          version: version || 2,
          digest: digest(text),
          sourceName: 'references.docx',
          content: Buffer.from(text)
        };
      }
    },
    extract: async (_name: string, bytes: Buffer) => ({
      text: bytes.toString(),
      contentDigest: 'sha256:' + digest(bytes.toString()),
      parseDigest: 'sha256:' + digest(bytes.toString()),
      truncated: false
    })
  } as unknown as Parameters<typeof createDelegationSourceReader>[0]);
  const source = { kind: 'office-document' as const, documentId };
  expect(await read(run, source)).toMatchObject({ text: 'new', version: 2 });
  expect(await read(run, { ...source, version: 1 })).toMatchObject({ text: 'old', version: 1 });
  expect(assertCall).toHaveBeenCalledWith(run, 'office.inspect', originalArgs, 'read');
  whole = false;
  await expect(read(run, source)).rejects.toThrow('选区');
});
