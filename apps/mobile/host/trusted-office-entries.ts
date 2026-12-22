import {
  DocumentContentStore,
  DocumentError,
  SqliteDocumentStore,
  type DocumentActor
} from '@keeco/document/portable';
import {
  createOfficePlugin,
  createLocalOfficeUseTool,
  firstPartyOfficeAuthorizer,
  OFFICE_DEPLOYMENT_INSTALLATION,
  officeAttachmentsFromDocumentHost,
  type OfficeHost
} from '@keeco/plugins/documents/portable';
import { OfficeServiceError, officeHttpEnvelope } from '@keeco/office/portable';
import { mobileOfficePayloads } from '@keeco/contracts/mobile-native-bridge';
import type { Context } from '@keeco/cordis';
import type { Composition } from '@keeco/plugins/composition/portable';
import type { SqliteDriverPort } from '@keeco/storage/driver';
import type { openTrustedAttachments } from './trusted-attachment-entries.js';
import type { TrustedLocalOwnerView } from './trusted-entries.js';
import { TrustedEntryFailure, type TrustedEntryHandler } from './trusted-engine-core.js';
import { mobileOfficeComputeFactory } from './office-platform.js';
import { sqliteEngine } from '@keeco/storage/driver';

/** Platform composition only: the exact desktop document owner, Office plugin and Session tool. */
export async function openTrustedOffice(input: {
  context: Context;
  composition: Composition;
  driver: SqliteDriverPort;
  attachments: Awaited<ReturnType<typeof openTrustedAttachments>>;
  documents?: SqliteDocumentStore;
  resolve(): Promise<TrustedLocalOwnerView | null>;
}) {
  const documents =
    input.documents ??
    new SqliteDocumentStore(
      input.driver,
      new DocumentContentStore(input.attachments.documentObjects)
    );
  await documents.initialize();
  let suspended = false;
  const reads = new Set<AbortController>();
  const actor = async (): Promise<DocumentActor> => {
    const owner = await input.resolve();
    if (suspended || !owner?.scope || owner.scope.status !== 'active')
      throw new Error('office_owner_unavailable');
    return { tenantId: owner.scope.tenantId, userId: owner.scope.userId };
  };
  const revalidate = async (expected: DocumentActor) => {
    const current = await actor();
    if (current.tenantId !== expected.tenantId || current.userId !== expected.userId)
      throw new Error('office_owner_changed');
  };
  const pinned = firstPartyOfficeAuthorizer({
    installations: [OFFICE_DEPLOYMENT_INSTALLATION],
    isLive: () => !suspended
  });
  const options = {
    store: documents,
    attachments: officeAttachmentsFromDocumentHost(input.attachments.attachments),
    computeFactory: mobileOfficeComputeFactory(),
    installationAuthorizer: {
      async authorize(request: Parameters<typeof pinned.authorize>[0]) {
        await revalidate(request.actor);
        return pinned.authorize(request);
      }
    }
  };
  const fiber = await input.composition.mount({
    id: 'keeco-office',
    name: '@keeco/plugins/documents',
    plugin: createOfficePlugin(options)
  });
  const host = input.context.get('office') as OfficeHost;
  if (!host) throw new Error('office_composition_unavailable');
  const tool = createLocalOfficeUseTool(
    sqliteEngine(input.driver),
    async (context, operation, body, key, report) => {
      await revalidate(context.actor);
      const scope = input.context.isolate('office');
      const callFiber = scope.plugin(createOfficePlugin(options));
      let callHost: OfficeHost | undefined;
      try {
        await callFiber;
        callHost = scope.get('office') as OfficeHost;
        return await callHost.invokeWithContext(
          { ...context, installationId: OFFICE_DEPLOYMENT_INSTALLATION },
          operation,
          body,
          key
        );
      } finally {
        try {
          await callFiber.dispose();
          report({ resource: 'office-cordis-scope', released: callHost?.released === true });
        } catch {
          report({
            resource: 'office-cordis-scope',
            released: false,
            failure: 'Office scope release failed'
          });
        }
      }
    }
  );
  const entries = new Map<string, TrustedEntryHandler>();
  entries.set('office.read', async (raw) => {
    const parsed = mobileOfficePayloads['office.read'].safeParse(raw);
    if (!parsed.success)
      throw new TrustedEntryFailure('trusted_payload_invalid', 'invalid Office read');
    const current = await actor();
    const controller = new AbortController();
    reads.add(controller);
    try {
      const { operation, input: args, requestKey } = parsed.data;
      // Never expose preview-as-proposal or generation mutation through the phone UI.
      if (args['proposalId'] || args['commands'] || args['plan'] || args['preview'])
        return {
          ok: false,
          status: 403,
          code: 'office_read_only',
          message: '手机端只支持阅读、预览和导出。'
        };
      if ((operation === 'open' || operation === 'export') && !requestKey)
        return {
          ok: false,
          status: 400,
          code: 'office_key_required',
          message: '请重新打开文件后重试。'
        };
      const value = await host.invokeWithContext(
        {
          actor: current,
          installationId: OFFICE_DEPLOYMENT_INSTALLATION,
          callId: requestKey ?? 'office-read',
          turnId: 'office-read',
          source: 'human',
          signal: controller.signal
        },
        operation,
        JSON.stringify(args),
        requestKey ?? ''
      );
      await revalidate(current);
      return officeHttpEnvelope(value);
    } catch (error) {
      if (error instanceof OfficeServiceError || error instanceof DocumentError)
        return {
          ok: false,
          status: error.code.includes('not_found')
            ? 404
            : error.code.includes('conflict')
              ? 409
              : 400,
          code: error.code,
          message: error.message
        };
      throw error;
    } finally {
      reads.delete(controller);
    }
  });
  return {
    entries,
    tools: [tool],
    documents,
    async understandAttachment(current: DocumentActor, id: string) {
      await revalidate(current);
      const controller = new AbortController();
      reads.add(controller);
      try {
        const result = await host.understandAttachment(current, id, undefined, controller.signal);
        await revalidate(current);
        return result;
      } finally {
        reads.delete(controller);
      }
    },
    async authorizeResultTransfer(entry: string, raw: unknown) {
      if (entry !== 'office.read') return null;
      mobileOfficePayloads['office.read'].parse(raw);
      const current = await actor();
      return () => revalidate(current);
    },
    suspend() {
      suspended = true;
      for (const controller of reads) controller.abort();
    },
    resume() {
      suspended = false;
    },
    async close() {
      suspended = true;
      for (const controller of reads) controller.abort();
      await fiber.dispose();
    }
  };
}
