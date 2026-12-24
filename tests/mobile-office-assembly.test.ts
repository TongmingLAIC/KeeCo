import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { sha256BytesHex } from '@keeco/contracts/sha256';
import { openComposition, mobileProfile } from '@keeco/plugins/composition/portable';
import { OFFICE_DEPLOYMENT_INSTALLATION, type OfficeHost } from '@keeco/plugins/documents/portable';
import { mapDomainError, officePlatform } from '@keeco/office/portable';
import { zipFromParts } from '@keeco/office-kernel';
import { deflateRawSync } from 'node:zlib';
import {
  installMobileOfficeFacilities,
  mobileOfficeComputeFactory
} from '../packages/plugins/dist/modules/office/mobile-platform.js';
import { openTrustedOffice } from '../packages/plugins/dist/modules/office/mobile-entries.js';
import { TrustedEntryFailure } from '../apps/mobile/host/trusted-engine-core.js';
import { openTrustedAttachments } from '../apps/mobile/host/trusted-attachment-entries.js';
import type { TrustedLocalOwnerView } from '../apps/mobile/host/trusted-entries.js';
import { nativeBytes } from './helpers/mobile-artifact-native.js';

// Real shared format engines, Cordis plugin, SQLite and artifact owner. No model is exercised.
it('assembles the shared Office owner, persists all three formats, exports and fences phone mutations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-mobile-office-'));
  const native = nativeBytes();
  const owner: TrustedLocalOwnerView = {
    kind: 'local-owner',
    accountLinks: [],
    ownerId: newEntityId(),
    deviceId: newEntityId(),
    deviceName: 'test',
    scope: { tenantId: newEntityId(), userId: newEntityId(), status: 'active' }
  };
  let current: TrustedLocalOwnerView | null = owner;
  const actor = { tenantId: owner.scope.tenantId, userId: owner.scope.userId };
  const resolve = async () => current;
  installMobileOfficeFacilities();
  let cancelDuringSave: AbortController | undefined;
  const open = async () => {
    const db = await SqliteDatabase.open(join(root, 'owner.sqlite3'));
    const attachments = await openTrustedAttachments(db, native.facility, resolve);
    const put = attachments.documentObjects.put;
    attachments.documentObjects.put = async (...args) => {
      const result = await put(...args);
      cancelDuringSave?.abort();
      return result;
    };
    const context = new Context();
    const composition = openComposition(context, mobileProfile);
    const office = await openTrustedOffice({
      context,
      composition,
      driver: db,
      invalidPayload: (detail) => new TrustedEntryFailure('trusted_payload_invalid', detail),
      attachments,
      resolve
    });
    const host = context.get('office') as OfficeHost;
    return {
      db,
      office,
      host,
      attachments,
      async close() {
        await office.close();
        await composition.dispose();
        await attachments.dispose();
        await db.close();
      }
    };
  };
  let mounted = await open();
  const ids: string[] = [];
  const read = (operation: string, input: Record<string, unknown>, requestKey?: string) =>
    mounted.office.entries.get('office.read')!({
      operation,
      input,
      ...(requestKey ? { requestKey } : {})
    });
  try {
    for (const format of ['docx', 'xlsx', 'pptx']) {
      const response = (await mounted.host.invokeWithContext(
        {
          actor,
          installationId: OFFICE_DEPLOYMENT_INSTALLATION,
          callId: 'create',
          turnId: 'test',
          source: 'human'
        },
        'create',
        JSON.stringify({ format, title: `验收 ${format}` }),
        `create-${format}`
      )) as { documentId: string };
      expect(response.documentId).toMatch(/^[0-9a-f-]{14}7/);
      ids.push(response.documentId);
      expect(await read('inspect', { documentId: response.documentId })).toMatchObject({
        documentId: response.documentId,
        format,
        version: 1
      });
      const exported = (await read(
        'export',
        { documentId: response.documentId },
        `export-${format}`
      )) as { attachmentId: string };
      expect(exported.attachmentId).toBeTruthy();
      const bytes = await mounted.attachments.attachments.read(actor, exported.attachmentId);
      expect(bytes.content.subarray(0, 2)).toEqual(new Uint8Array([80, 75]));
      const parsed = await mounted.office.understandAttachment(actor, exported.attachmentId);
      expect(parsed).toMatchObject({
        attachmentId: exported.attachmentId,
        format,
        contentDigest: (
          await mounted.attachments.attachments.metadata(actor, exported.attachmentId)
        ).digest
      });
    }
    cancelDuringSave = new AbortController();
    await expect(
      mounted.host.invokeWithContext(
        {
          actor,
          installationId: OFFICE_DEPLOYMENT_INSTALLATION,
          callId: 'cancel',
          turnId: 'test',
          source: 'human',
          signal: cancelDuringSave.signal
        },
        'create',
        JSON.stringify({ format: 'docx', title: 'cancelled-save' }),
        'cancelled-save'
      )
    ).rejects.toThrow();
    cancelDuringSave = undefined;
    expect(
      (await mounted.db.query('SELECT DISTINCT document_id FROM document_revisions')).rows
    ).toHaveLength(3);
    await expect(read('create', { format: 'docx' }, 'forged')).rejects.toMatchObject({
      code: 'trusted_payload_invalid'
    });
    expect(await read('render', { documentId: ids[0], commands: [] })).toMatchObject({
      status: 403
    });
    mounted.office.suspend();
    await expect(read('inspect', { documentId: ids[0] })).rejects.toThrow(
      'office_owner_unavailable'
    );
    mounted.office.resume();
    await mounted.close();
    mounted = await open();
    for (const documentId of ids)
      expect(await read('inspect', { documentId })).toMatchObject({ documentId, version: 1 });

    const documentId = ids[2]!;
    const inspect = () =>
      read('inspect', { documentId }) as Promise<{
        version: number;
        digest: string;
        result: { slides: { slideId: string }[] };
      }>;
    const first = await inspect();
    const afterSlideId = first.result.slides[0]!.slideId;
    const title = '第二页验证';
    await mounted.host.invokeWithContext(
      {
        actor,
        installationId: OFFICE_DEPLOYMENT_INSTALLATION,
        callId: 'insert',
        turnId: 'test',
        source: 'human'
      },
      'transact',
      JSON.stringify({
        documentId,
        baseVersion: first.version,
        baseDigest: first.digest,
        commands: [{ type: 'insertSlide', clientRef: 'second', title, afterSlideId }]
      }),
      'insert'
    );
    const view = await inspect();
    expect(view.version).toBe(2);
    const { slideId } = view.result.slides[1]!;
    const source = { documentId, targetVersion: view.version };
    const rendered = (await read('render', { ...source, slideId })) as {
      result: { svg: string; preview: { attachmentId: string; digest: string; sizeBytes: number } };
    };
    const revision = { documentId, version: view.version, digest: view.digest };
    expect(rendered).toMatchObject({
      ...revision,
      result: { slideId, preview: { mediaType: 'image/svg+xml' } }
    });
    const { svg, preview } = rendered.result;
    const { content } = await mounted.attachments.attachments.read(actor, preview.attachmentId);
    expect(sha256BytesHex(content)).toBe(preview.digest);
    expect(content.length).toBe(preview.sizeBytes);
    expect(new TextDecoder().decode(content)).toEqual(svg);
    expect(svg).toContain('<svg');
    expect(svg).toContain(title);
    const exported = (await read('export', source, 'export-second')) as { attachmentId: string };
    const file = await mounted.attachments.attachments.read(actor, exported.attachmentId);
    expect(exported).toMatchObject({
      ...revision,
      result: { contentDigest: `sha256:${sha256BytesHex(file.content)}` }
    });
    current = { ...owner, scope: { ...owner.scope, userId: newEntityId() } };
    expect(await read('inspect', { documentId: ids[0] })).toMatchObject({ ok: false, status: 404 });
  } finally {
    await mounted.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('bounds ZIP inflation and refuses cancelled or oversized compute before publication', async () => {
  installMobileOfficeFacilities();
  const original = new Uint8Array([1, 2, 3]);
  const compressed = deflateRawSync(original);
  expect(officePlatform().inflate(compressed, 100, 3)).toEqual(original);
  expect(() => officePlatform().inflate(compressed, 100, 2)).toThrow();
  expect(() => officePlatform().inflate(compressed, 100, 4)).toThrow();
  const compute = mobileOfficeComputeFactory()();
  try {
    const controller = new AbortController();
    controller.abort();
    await expect(
      compute.run({ operation: 'create', format: 'docx' }, controller.signal)
    ).rejects.toThrow();
    await expect(
      compute.run({
        operation: 'inspect',
        format: 'docx',
        content: new Uint8Array(17 * 1024 * 1024)
      })
    ).rejects.toThrow('预算');
    await expect(
      compute
        .run({ operation: 'inspect', format: 'pptx', content: new Uint8Array([80, 75, 0, 0]) })
        .catch(mapDomainError)
    ).rejects.toMatchObject({ code: 'document_invalid' });
    const archive = zipFromParts(
      Object.fromEntries(
        Array.from({ length: 2001 }, (_, index) => [`part${index}`, new Uint8Array([1])])
      )
    );
    await expect(
      compute.run({ operation: 'inspect', format: 'docx', content: archive })
    ).rejects.toThrow('预算');
  } finally {
    await compute.dispose();
  }
});
