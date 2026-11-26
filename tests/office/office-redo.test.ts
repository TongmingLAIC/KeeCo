import { afterEach, expect, test } from 'vitest';
import { InMemoryDocumentStore } from '../../packages/document/src/memory.js';
import { OfficeService } from '../../packages/plugins/src/modules/office/service/src/service.js';
import { ComputeHost } from '../../packages/plugins/src/modules/office/service/src/worker-host.js';
import type { AttachmentsPort } from '../../packages/plugins/src/modules/office/service/src/service.js';

const actor = { tenantId: 'tenant', userId: 'alice' };
const hosts: ComputeHost[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) void host.dispose();
});

function makeService() {
  const store = new InMemoryDocumentStore();
  const computeHost = new ComputeHost();
  hosts.push(computeHost);
  const attachments: AttachmentsPort = {
    read: async () => {
      throw new Error('attachment not requested');
    },
    publish: async () => {
      throw new Error('publication not requested');
    }
  };
  const service = new OfficeService({
    store,
    attachments,
    compute: (job, signal) => computeHost.run(job, signal),
    installationAuthorizer: { authorize: async () => true }
  });
  return { service, store };
}

async function createdDeck(service: OfficeService) {
  const created = (await service.invoke(
    actor,
    'create',
    JSON.stringify({ format: 'pptx', title: 'Redo test', theme: 'business' }),
    'redo-create'
  )) as { documentId: string; version: number; digest: string };
  const inspected = (await service.invoke(
    actor,
    'inspect',
    JSON.stringify({ documentId: created.documentId }),
    ''
  )) as { metadata: { slides: Array<{ slideId: string }> } };
  return { ...created, slideId: inspected.metadata.slides[0]!.slideId };
}

async function transact(
  service: OfficeService,
  context: Awaited<ReturnType<typeof createdDeck>>,
  text: string,
  key: string
) {
  return (await service.invoke(
    actor,
    'transact',
    JSON.stringify({
      documentId: context.documentId,
      baseVersion: context.version,
      baseDigest: context.digest,
      commands: [{ type: 'setNotes', slideId: context.slideId, text }]
    }),
    key
  )) as { version: number; digest: string };
}

test('redo restores a previously undone revision as a new version and keeps history', async () => {
  const { service, store } = makeService();
  const initial = await createdDeck(service);
  const edited = await transact(service, initial, 'to undone', 'redo-tx');
  const undone = (await service.invoke(
    actor,
    'undo',
    JSON.stringify({
      documentId: initial.documentId,
      baseVersion: edited.version,
      baseDigest: edited.digest,
      targetVersion: initial.version
    }),
    'redo-undo'
  )) as { version: number; digest: string; restoredVersion: number };
  expect(undone.restoredVersion).toBe(initial.version);

  const redone = (await service.invoke(
    actor,
    'redo',
    JSON.stringify({
      documentId: initial.documentId,
      baseVersion: undone.version,
      baseDigest: undone.digest,
      targetVersion: edited.version
    }),
    'redo-redo'
  )) as { version: number; digest: string; restoredVersion: number };
  expect(redone.restoredVersion).toBe(edited.version);
  expect(redone.version).toBe(undone.version + 1);
  expect(redone.digest).toBe(edited.digest);
  expect(await store.readDocument(actor, initial.documentId, edited.version)).toBeTruthy();
});

test('redo refuses a missing, current or future target version', async () => {
  const { service } = makeService();
  const initial = await createdDeck(service);
  const edited = await transact(service, initial, 'to redo', 'redo-negative-tx');
  const undone = (await service.invoke(
    actor,
    'undo',
    JSON.stringify({
      documentId: initial.documentId,
      baseVersion: edited.version,
      baseDigest: edited.digest,
      targetVersion: initial.version
    }),
    'redo-negative-undo'
  )) as { version: number; digest: string };
  const body = (targetVersion?: number) =>
    JSON.stringify({
      documentId: initial.documentId,
      baseVersion: undone.version,
      baseDigest: undone.digest,
      ...(targetVersion === undefined ? {} : { targetVersion })
    });
  await expect(service.invoke(actor, 'redo', body(), 'redo-missing')).rejects.toMatchObject({
    code: 'invalid_request'
  });
  await expect(
    service.invoke(actor, 'redo', body(undone.version), 'redo-current')
  ).rejects.toMatchObject({ code: 'invalid_request' });
  await expect(
    service.invoke(actor, 'redo', body(undone.version + 1), 'redo-future')
  ).rejects.toMatchObject({ code: 'invalid_request' });
});
