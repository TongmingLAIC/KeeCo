// Isolated SQLite document revisions and lifecycle guards. Session/ledger and
// application callbacks test the authorization protocol; no model calls.
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteDocumentStore, type DocumentConsumerGuard } from '@keeco/document';
import type { ReviewScope } from '@keeco/plugins/documents';
import {
  historyContentDigest,
  runHistorySource,
  sessionToolEvidence,
  type RunToolEvidence
} from '@keeco/agent-runtime';
import {
  SessionEvidenceReader,
  type OfficeReceiptAttachmentMetadata,
  type SessionMaintenanceSourceRequest,
  recordedMaintenanceAuthorizer
} from '@keeco/execution-plane';
import { createLocalOfficeMaintenanceAuthorizer } from '../apps/api/src/local-office-maintenance-evidence.js';
import { evidenceFixture } from './fixtures/session-evidence.js';
import { refusing } from './helpers/recorded-results.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
async function world(outerData = true, attachmentMetadata?: OfficeReceiptAttachmentMetadata) {
  const f = await evidenceFixture();
  const root = await mkdtemp(join(tmpdir(), 'keeco-office-maintenance-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  cleanups.push(() => db.close());
  const documents = new SqliteDocumentStore(db);
  await documents.initialize();
  await db.query('CREATE TABLE office_policy (enabled INTEGER)');
  await db.query('INSERT INTO office_policy VALUES (1)');
  const actor = { tenantId: 'tenant', userId: 'owner' };
  const documentId = newEntityId();
  const content = Buffer.from('Original document revision');
  const digest = createHash('sha256').update(content).digest('hex');
  for (const version of [1, 2])
    await documents.commitBatch(actor, documentId, {
      expectedVersion: version - 1,
      revision: {
        id: documentId,
        version,
        digest,
        content,
        format: 'text',
        sourceName: 'original.txt'
      },
      proposals: [],
      receipt: { key: `original-${version}`, digest, response: { version } }
    });
  f.trace.result.documentId = documentId;
  f.trace.result.digest = digest;
  const args = JSON.parse(f.trace.invocation.arguments);
  args.arguments.documentId = documentId;
  f.trace.invocation.arguments = JSON.stringify(args);
  f.fold.itemId = `call:${f.trace.callId}`;
  await f.store.foldItemEvent(f.scope, 'session', f.fold);
  f.section.text = JSON.stringify({ traceReference: f.fold.itemId, trace: f.trace });
  const principal = {
    ...f.run.input.principal!,
    localOwnerAuthentication: {
      kind: 'local-owner' as const,
      ownerId: newEntityId(),
      deviceId: newEntityId(),
      proof: {
        kind: 'loopback' as const,
        channel: 'trusted-host' as const,
        verifiedAt: new Date(0).toISOString()
      }
    }
  };
  f.run.input.principal = principal;
  f.run.binding = { ...f.run.binding!, principal: structuredClone(principal) };
  const currentOwner = {
    ...actor,
    ownerId: principal.localOwnerAuthentication.ownerId,
    deviceId: principal.localOwnerAuthentication.deviceId
  };
  let origin = runHistorySource({ ...f.run, id: 'previous' });
  let receipt: RunToolEvidence = {
    callId: f.trace.callId,
    tool: f.trace.tool,
    arguments: { content: f.trace.invocation.arguments, encoding: 'recorded-json' },
    result: { content: JSON.stringify(f.trace.result), encoding: 'stored-json' }
  };
  const copies = new Map<string, RunToolEvidence>();
  const laterOrigins = new Map<string, typeof origin>();
  const laterReceipts = new Map<string, RunToolEvidence>();
  const traces = new Map<string, unknown>();
  f.getCall.mockImplementation(async (...args: unknown[]) =>
    args[1] === receipt.callId
      ? structuredClone(f.trace)
      : structuredClone(traces.get(String(args[1])) ?? null)
  );
  const runs = {
    getHistorySource: vi.fn(async (id: string) =>
      structuredClone(id === origin.id ? origin : (laterOrigins.get(id) ?? null))
    ),
    readToolEvidence: vi.fn(async (runId: string, callId: string) =>
      runId === origin.id
        ? structuredClone(callId === receipt.callId ? receipt : (copies.get(callId) ?? null))
        : structuredClone(
            laterReceipts.get(runId)?.callId === callId ? (laterReceipts.get(runId) ?? null) : null
          )
    )
  };
  const request: SessionMaintenanceSourceRequest = {
    purpose: 'session-compaction',
    principal: structuredClone(principal),
    sessionId: 'session',
    audience: 'members',
    snapshotDigest: 'original',
    sections: [f.section]
  };
  const sourceScopes = vi.fn<
    Parameters<typeof createLocalOfficeMaintenanceAuthorizer>[0]['sourceScopes']
  >(async () => []);
  const authorizeCurrent = vi.fn(async () => {
    if (!(await db.query('SELECT 1 FROM office_policy WHERE enabled=1')).rows.length)
      throw new Error('documents_read_denied');
  });
  const documentAccess: DocumentConsumerGuard = async (_actor, _operation, validate, action) =>
    db.withReadConsumerGuard(() =>
      db.withCommitGuard(
        [{ sql: 'SELECT 1 FROM office_policy WHERE enabled=1', expectRows: 1 }],
        async () => {
          await validate();
          const result = await action();
          await validate();
          return result;
        }
      )
    );
  const authorize = createLocalOfficeMaintenanceAuthorizer({
    db,
    runs,
    documents,
    sourceScopes,
    ...(attachmentMetadata ? { attachmentMetadata } : {}),
    documentAccess,
    authorizeCurrent,
    owner: async () => ({ ...currentOwner })
  });
  const reader: SessionEvidenceReader = new SessionEvidenceReader({
    store: f.store,
    messages: f.messages,
    authorizeMaintenanceSources: recordedMaintenanceAuthorizer(
      [...(outerData ? [refusing('data')] : []), { ...refusing('office'), maintenance: authorize }],
      { runs, reader: () => reader }
    ),
    authorizeSources: async () => {
      throw new Error('maintenance_must_not_borrow_run');
    }
  });
  return {
    ...f,
    reader,
    copies,
    laterOrigins,
    laterReceipts,
    traces,
    db,
    documents,
    get origin() {
      return origin;
    },
    get receipt() {
      return receipt;
    },
    replaceOrigin(value: typeof origin) {
      origin = value;
    },
    replaceReceipt(value: RunToolEvidence) {
      receipt = value;
    },
    runs,
    request,
    sourceScopes,
    authorizeCurrent,
    currentOwner,
    authorize,
    read: (signal?: AbortSignal) => reader.validateMaintenance(request, signal)
  };
}

it.each(
  (['open', 'export'] as const).flatMap((operation) =>
    (['missing', 'denied', 'during-document', 'wrong-format', 'copied-revoked'] as const).map(
      (boundary) => ({
        operation,
        boundary
      })
    )
  )
)(
  'rechecks $operation attachment authority at $boundary during maintenance',
  async ({ operation, boundary }) => {
    const originalAttachment = {
      id: newEntityId(),
      name: 'original.txt',
      mediaType: 'text/plain',
      sizeBytes: 26,
      digest: `sha256:${'a'.repeat(64)}`
    };
    let currentAttachment = { ...originalAttachment };
    let enabled = true;
    const metadata = vi.fn<OfficeReceiptAttachmentMetadata>(async () => {
      if (!enabled) throw new Error('files_read_denied');
      return { ...currentAttachment };
    });
    const w = await world(true, boundary === 'missing' ? undefined : metadata);
    w.trace.result.format = boundary === 'wrong-format' ? 'docx' : 'text';
    w.trace.invocation.arguments = JSON.stringify({
      operation,
      arguments:
        operation === 'open'
          ? { attachmentId: originalAttachment.id }
          : { documentId: w.trace.result.documentId }
    });
    if (operation === 'export')
      Object.assign(w.trace.result, {
        attachmentId: originalAttachment.id,
        name: originalAttachment.name,
        mediaType: originalAttachment.mediaType,
        sizeBytes: originalAttachment.sizeBytes,
        contentDigest: originalAttachment.digest
      });
    w.replaceReceipt({
      ...w.receipt,
      arguments: { content: w.trace.invocation.arguments, encoding: 'recorded-json' },
      result: { content: JSON.stringify(w.trace.result), encoding: 'stored-json' }
    });
    w.section.text = JSON.stringify({ traceReference: w.fold.itemId, trace: w.trace });
    if (boundary === 'copied-revoked') await addCopy(w, 'result');
    if (boundary === 'missing') {
      await expect(w.read()).rejects.toThrow('office_history_attachment_unavailable');
      return;
    }
    if (boundary === 'wrong-format') {
      await expect(w.read()).rejects.toThrow('session_maintenance_source_denied');
      return;
    }
    const origin = structuredClone(w.origin);
    const receipt = structuredClone(w.receipt);
    await w.read();
    const read = w.documents.readRevisionMetadata.bind(w.documents);
    const spy = vi.spyOn(w.documents, 'readRevisionMetadata');
    if (boundary === 'denied' || boundary === 'copied-revoked') enabled = false;
    else
      spy.mockImplementation(async (...args) => {
        const result = await read(...args);
        currentAttachment = { ...originalAttachment, digest: `sha256:${'b'.repeat(64)}` };
        return result;
      });
    await expect(w.read()).rejects.toThrow(
      boundary === 'denied' || boundary === 'copied-revoked'
        ? 'files_read_denied'
        : 'office_history_attachment_changed'
    );
    enabled = true;
    currentAttachment = { ...originalAttachment };
    spy.mockImplementation(read);
    await w.read();
    expect(w.origin).toEqual(origin);
    expect(w.receipt).toEqual(receipt);
    expect(metadata).toHaveBeenCalledWith(
      { tenantId: 'tenant', userId: 'owner' },
      originalAttachment.id
    );
  }
);

async function addLaterOffice(w: Awaited<ReturnType<typeof world>>) {
  const runId = 'later-origin',
    callId = 'later-office';
  const trace = {
    ...structuredClone(w.trace),
    runId,
    callId,
    invocation: { ...w.trace.invocation, id: callId },
    result: { ...w.trace.result, version: 1 }
  };
  const receipt = {
    ...w.receipt,
    callId,
    result: { ...w.receipt.result, content: JSON.stringify(trace.result) }
  };
  w.laterOrigins.set(runId, { ...structuredClone(w.origin), id: runId });
  w.laterReceipts.set(runId, receipt);
  w.traces.set(callId, trace);
  const itemId = `call:${callId}`;
  await w.store.foldItemEvent(w.scope, 'session', {
    ...w.fold,
    itemId,
    payload: { ...w.fold.payload, runId, callId }
  });
  w.request.sections = [
    ...w.request.sections,
    {
      role: 'notice',
      inputId: null,
      text: JSON.stringify({ traceReference: itemId, trace })
    }
  ];
}

function selectOriginalInspection(w: Awaited<ReturnType<typeof world>>) {
  const scope: ReviewScope = {
    documentId: w.trace.result.documentId,
    version: 2,
    digest: w.trace.result.digest,
    format: 'text',
    startCharacter: 0,
    endCharacter: 8,
    intent: 'analyze'
  };
  // A retained, cropped inspect receipt. The ledger/selection callbacks remain
  // protocol fixtures; this does not claim to test the Office cropper or UI.
  w.trace.invocation.arguments = JSON.stringify({
    operation: 'inspect',
    arguments: { documentId: scope.documentId }
  });
  Object.assign(w.trace.result, {
    format: 'text',
    sourceName: 'original.txt',
    metadata: {
      kind: 'text',
      partial: true,
      startCharacter: 0,
      endCharacter: 8,
      text: 'Original'
    }
  });
  w.replaceReceipt({
    ...w.receipt,
    arguments: { content: w.trace.invocation.arguments, encoding: 'recorded-json' },
    result: { content: JSON.stringify(w.trace.result), encoding: 'stored-json' }
  });
  w.section.text = JSON.stringify({ traceReference: w.fold.itemId, trace: w.trace });
  w.sourceScopes.mockImplementation(async () => [structuredClone(scope)]);
  return scope;
}

it.each(
  [false, true].flatMap((outerData) =>
    ['direct', 'result', 'arguments', 'nested'].map((kind) => ({ outerData, kind }))
  )
)(
  'consumes an original selected Office $kind and preserves revocation (Data router=$outerData)',
  async ({ outerData, kind }) => {
    const w = await world(outerData);
    selectOriginalInspection(w);
    if (kind === 'result' || kind === 'arguments') await addCopy(w, kind);
    if (kind === 'nested') {
      const sourceSection = (await addCopy(w, 'result')).section;
      w.origin.input.sessionContext!.sections = [sourceSection];
      const source = sessionToolEvidence([sourceSection])[0]!;
      await addCopyReceipt(
        w,
        'session.evidence.read',
        {
          reference: source.reference,
          digest: source.digest,
          part: 'receipt',
          offset: 2,
          maxCharacters: 15
        },
        {
          reference: source.reference,
          digest: source.digest,
          part: 'receipt',
          contentDigest: historyContentDigest(source.content),
          offsetUnit: 'utf16-code-units',
          offset: 2,
          content: source.content.slice(2, 17),
          totalCharacters: source.content.length,
          nextOffset: 17 < source.content.length ? 17 : null
        }
      );
    }
    const original = structuredClone(w.receipt);
    const metadata = vi.spyOn(w.documents, 'readRevisionMetadata');
    await w.read();
    expect(metadata).toHaveBeenCalledWith(
      { tenantId: 'tenant', userId: 'owner' },
      w.trace.result.documentId,
      2
    );
    await w.db.query('UPDATE office_policy SET enabled=0');
    metadata.mockClear();
    await expect(w.read()).rejects.toThrow();
    expect(metadata).not.toHaveBeenCalled();
    await w.db.query('UPDATE office_policy SET enabled=1');
    await w.read();
    expect(w.receipt).toEqual(original);
  }
);

it.each(['missing', 'different'] as const)(
  'refuses selected Office metadata whose stored format is %s',
  async (mode) => {
    const w = await world();
    selectOriginalInspection(w);
    const original = w.documents.readRevisionMetadata.bind(w.documents);
    vi.spyOn(w.documents, 'readRevisionMetadata').mockImplementation(async (...args) => {
      const { format: _format, ...metadata } = await original(...args);
      return mode === 'missing' ? metadata : { ...metadata, format: 'markdown' };
    });
    await expect(w.read()).rejects.toThrow();
    expect(w.documents.readRevisionMetadata).toHaveBeenCalled();
  }
);

it('revalidates a selected Office scope after a later original revision is consumed', async () => {
  const w = await world();
  const scope = selectOriginalInspection(w);
  await addLaterOffice(w);
  w.sourceScopes.mockImplementation(async ({ runId }) =>
    runId === w.origin.id ? [structuredClone(scope)] : []
  );
  const original = w.documents.readRevisionMetadata.bind(w.documents);
  const metadata = vi
    .spyOn(w.documents, 'readRevisionMetadata')
    .mockImplementation(async (...args) => {
      const result = await original(...args);
      if (args[2] === 1) scope.endCharacter = 9;
      return result;
    });
  await expect(w.read()).rejects.toThrow('office_maintenance_source_denied');
  expect(metadata).toHaveBeenCalledWith(expect.anything(), scope.documentId, 1);
  metadata.mockImplementation(original);
  scope.endCharacter = 8;
  await w.read();
});

it.each(['document', 'version', 'digest', 'format', 'range', 'operation'] as const)(
  'refuses a selected Office receipt with mismatched %s before revision IO',
  async (changed) => {
    const w = await world();
    const scope = selectOriginalInspection(w);
    if (changed === 'document') scope.documentId = newEntityId();
    if (changed === 'version') scope.version = 1;
    if (changed === 'digest') scope.digest = 'b'.repeat(64);
    if (changed === 'format') scope.format = 'markdown';
    if (changed === 'range') scope.endCharacter = -1;
    if (changed === 'operation') {
      w.trace.invocation.arguments = JSON.stringify({
        operation: 'transact',
        arguments: { documentId: scope.documentId }
      });
      w.replaceReceipt({
        ...w.receipt,
        arguments: { content: w.trace.invocation.arguments, encoding: 'recorded-json' }
      });
      w.section.text = JSON.stringify({ traceReference: w.fold.itemId, trace: w.trace });
    }
    const metadata = vi.spyOn(w.documents, 'readRevisionMetadata');
    await expect(w.read()).rejects.toThrow();
    expect(metadata).not.toHaveBeenCalled();
  }
);

it.each(['range', 'intent', 'removed'] as const)(
  'rejects a selected Office %s change during revision IO and permits restoration',
  async (changed) => {
    const w = await world();
    const scope = selectOriginalInspection(w);
    const snapshot = structuredClone(scope);
    const original = w.documents.readRevisionMetadata.bind(w.documents);
    const metadata = vi
      .spyOn(w.documents, 'readRevisionMetadata')
      .mockImplementation(async (...args) => {
        const result = await original(...args);
        if (changed === 'range') scope.endCharacter = 9;
        if (changed === 'intent') scope.intent = 'edit';
        if (changed === 'removed') w.sourceScopes.mockResolvedValue([]);
        return result;
      });
    await expect(w.read()).rejects.toThrow();
    expect(metadata).toHaveBeenCalled();
    metadata.mockImplementation(original);
    w.sourceScopes.mockResolvedValue([snapshot]);
    await w.read();
  }
);

it.each(
  [false, true].flatMap((outerData) => ['direct', 'copy'].map((kind) => ({ outerData, kind })))
)(
  'rejects an Office $kind revoked by a later source (Data router=$outerData)',
  async ({ outerData, kind }) => {
    const w = await world(outerData);
    if (kind === 'copy') await addCopy(w, 'result');
    await addLaterOffice(w);
    const originalOrigin = structuredClone(w.origin),
      originalReceipt = structuredClone(w.receipt);
    let revoked = false;
    w.sourceScopes.mockImplementation(async ({ runId }) =>
      runId === w.origin.id && revoked ? null : []
    );
    const metadata = w.documents.readRevisionMetadata.bind(w.documents);
    const read = vi.spyOn(w.documents, 'readRevisionMetadata');
    read.mockImplementation(async (...args) => {
      const result = await metadata(...args);
      if (args[2] === 1) revoked = true;
      return result;
    });
    await expect(w.read()).rejects.toThrow('office_maintenance_source_denied');
    revoked = false;
    read.mockImplementation(metadata);
    await w.read();
    expect(w.origin).toEqual(originalOrigin);
    expect(w.receipt).toEqual(originalReceipt);
  }
);

async function addCopy(w: Awaited<ReturnType<typeof world>>, part: 'result' | 'arguments') {
  const material = w.receipt[part]!;
  const value = {
    callId: w.receipt.callId,
    tool: 'office.use',
    part,
    contentDigest: historyContentDigest(material.content),
    encoding: material.encoding,
    rangeUnit: 'utf16-code-units',
    offset: 1,
    content: material.content.slice(1, 13),
    totalCharacters: material.content.length,
    nextOffset: 13 < material.content.length ? 13 : null
  };
  return addCopyReceipt(
    w,
    'agent.result',
    { callId: w.receipt.callId, part, offset: 1, maxCharacters: 12 },
    value
  );
}

async function addCopyReceipt(
  w: Awaited<ReturnType<typeof world>>,
  tool: string,
  parameters: Record<string, unknown>,
  value: Record<string, unknown>
) {
  const callId = `copy-${w.copies.size}`;
  const copy: RunToolEvidence = {
    callId,
    tool,
    arguments: { content: JSON.stringify(parameters), encoding: 'recorded-json' },
    result: { content: JSON.stringify(value), encoding: 'stored-json' }
  };
  const trace = {
    runId: 'previous',
    callId,
    tool,
    outcome: 'succeeded',
    result: value,
    invocation: { id: callId, name: tool, arguments: copy.arguments!.content }
  };
  const itemId = `call:${callId}`;
  w.copies.set(callId, copy);
  w.traces.set(callId, trace);
  await w.store.foldItemEvent(w.scope, 'session', {
    ...w.fold,
    itemId,
    payload: { ...w.fold.payload, runId: 'previous', callId, tool }
  });
  const section = {
    role: 'notice' as const,
    inputId: null,
    text: JSON.stringify({ traceReference: itemId, trace })
  };
  w.request.sections = [section];
  return { copy, trace, section, value };
}

it.each(['result', 'arguments'] as const)(
  'revalidates Office %s copy pages against current document access',
  async (part) => {
    const w = await world();
    await addCopy(w, part);
    const original = structuredClone(w.origin);
    const metadata = vi.spyOn(w.documents, 'readRevisionMetadata');
    const borrowedRun = vi.spyOn(w.reader, 'readDependency').mockImplementation(async () => {
      throw new Error('maintenance_must_not_borrow_run');
    });
    await w.read();
    expect(metadata).toHaveBeenCalled();
    expect(borrowedRun).not.toHaveBeenCalled();
    await w.db.query('UPDATE office_policy SET enabled=0');
    metadata.mockClear();
    await expect(w.read()).rejects.toThrow('documents_read_denied');
    expect(metadata).not.toHaveBeenCalled();
    await w.db.query('UPDATE office_policy SET enabled=1');
    await w.read();
    expect(w.origin).toEqual(original);
  }
);

it.each([false, true])('revalidates Office Session receipt copies (nested=%s)', async (nested) => {
  const w = await world();
  const sourceSection = nested ? (await addCopy(w, 'result')).section : w.section;
  w.origin.input.sessionContext!.sections = [sourceSection];
  const source = sessionToolEvidence([sourceSection])[0]!;
  await addCopyReceipt(
    w,
    'session.evidence.read',
    {
      reference: source.reference,
      digest: source.digest,
      part: 'receipt',
      offset: 2,
      maxCharacters: 15
    },
    {
      reference: source.reference,
      digest: source.digest,
      part: 'receipt',
      contentDigest: historyContentDigest(source.content),
      offsetUnit: 'utf16-code-units',
      offset: 2,
      content: source.content.slice(2, 17),
      totalCharacters: source.content.length,
      nextOffset: 17 < source.content.length ? 17 : null
    }
  );
  await w.read();
  await w.db.query('UPDATE office_policy SET enabled=0');
  await expect(w.read()).rejects.toThrow('documents_read_denied');
  await w.db.query('UPDATE office_policy SET enabled=1');
  await w.read();
});

it.each(['content', 'contentDigest', 'offset', 'tool'])(
  'rejects changed Office copy %s before reading document metadata',
  async (field) => {
    const w = await world();
    const copy = await addCopy(w, 'result');
    copy.value[field] = 'tampered';
    w.copies.set(copy.copy.callId, {
      ...copy.copy,
      result: { ...copy.copy.result, content: JSON.stringify(copy.value) }
    });
    copy.section.text = JSON.stringify({
      traceReference: `call:${copy.copy.callId}`,
      trace: copy.trace
    });
    const metadata = vi.spyOn(w.documents, 'readRevisionMetadata');
    await expect(w.read()).rejects.toThrow('memory_lineage_copy_mismatch');
    expect(metadata).not.toHaveBeenCalled();
  }
);

it.each(['copy', 'owner', 'request', 'cancel'] as const)(
  'rejects Office copy %s drift during original metadata reading',
  async (changed) => {
    const w = await world();
    const copy = await addCopy(w, 'result');
    const controller = new AbortController();
    const original = w.documents.readRevisionMetadata.bind(w.documents);
    vi.spyOn(w.documents, 'readRevisionMetadata').mockImplementation(async (...args) => {
      const metadata = await original(...args);
      if (changed === 'copy')
        w.copies.set(copy.copy.callId, {
          ...copy.copy,
          result: { ...copy.copy.result, content: '{}' }
        });
      if (changed === 'owner') w.currentOwner.ownerId = newEntityId();
      if (changed === 'request') w.request.snapshotDigest = 'changed';
      if (changed === 'cancel') controller.abort(new Error('canceled'));
      return metadata;
    });
    await expect(w.read(controller.signal)).rejects.toThrow();
    expect(w.documents.readRevisionMetadata).toHaveBeenCalled();
  }
);

it('reads original document metadata with current explicit access, then revokes and restores', async () => {
  const w = await world();
  const original = structuredClone(w.origin);
  const metadata = vi.spyOn(w.documents, 'readRevisionMetadata');
  await w.read();
  expect(metadata).toHaveBeenCalledWith(
    { tenantId: 'tenant', userId: 'owner' },
    w.trace.result.documentId,
    2
  );
  expect(w.sourceScopes).toHaveBeenCalledWith(expect.objectContaining({ runId: 'previous' }));
  expect(w.runs.getHistorySource.mock.calls.every(([id]) => id === 'previous')).toBe(true);
  await w.db.query('UPDATE office_policy SET enabled=0');
  metadata.mockClear();
  await expect(w.read()).rejects.toThrow('documents_read_denied');
  expect(metadata).not.toHaveBeenCalled();
  await w.db.query('UPDATE office_policy SET enabled=1');
  await w.read();
  expect(w.origin).toEqual(original);
});

it.each(['owner', 'device', 'binding', 'receipt'] as const)(
  'rejects changed original Office %s',
  async (changed) => {
    const w = await world();
    if (changed === 'owner' || changed === 'device') {
      const auth = w.origin.input.principal!.localOwnerAuthentication!;
      const principal = {
        ...w.origin.input.principal!,
        localOwnerAuthentication: {
          ...auth,
          ...(changed === 'owner' ? { ownerId: newEntityId() } : { deviceId: newEntityId() })
        }
      };
      w.replaceOrigin({
        ...w.origin,
        input: { ...w.origin.input, principal },
        binding: { ...w.origin.binding!, principal }
      });
    }
    if (changed === 'binding')
      w.replaceOrigin({ ...w.origin, binding: { ...w.origin.binding!, tools: [] } });
    if (changed === 'receipt')
      w.replaceReceipt({ ...w.receipt, result: { ...w.receipt.result, content: '{}' } });
    const metadata = vi.spyOn(w.documents, 'readRevisionMetadata');
    await expect(w.read()).rejects.toThrow();
    expect(metadata).not.toHaveBeenCalled();
  }
);

it.each(['origin', 'receipt', 'request', 'cancel'] as const)(
  'rejects Office %s changes during metadata IO',
  async (changed) => {
    const w = await world(),
      controller = new AbortController();
    const original = w.documents.readRevisionMetadata.bind(w.documents);
    vi.spyOn(w.documents, 'readRevisionMetadata').mockImplementation(async (...args) => {
      const result = await original(...args);
      if (changed === 'origin') w.origin.input.sessionContext!.digest = 'changed';
      if (changed === 'receipt')
        w.replaceReceipt({ ...w.receipt, result: { ...w.receipt.result, content: '{}' } });
      if (changed === 'request') w.request.snapshotDigest = 'changed';
      if (changed === 'cancel') controller.abort(new Error('canceled'));
      return result;
    });
    await expect(w.read(controller.signal)).rejects.toThrow();
    expect(w.documents.readRevisionMetadata).toHaveBeenCalled();
  }
);

it('rejects missing original Office selection authority before metadata disclosure', async () => {
  const w = await world();
  w.sourceScopes.mockResolvedValue(null);
  const metadata = vi.spyOn(w.documents, 'readRevisionMetadata');
  await expect(w.read()).rejects.toThrow();
  expect(metadata).not.toHaveBeenCalled();
});

it('rejects a current local owner change during Office metadata IO', async () => {
  const w = await world();
  const original = w.documents.readRevisionMetadata.bind(w.documents);
  vi.spyOn(w.documents, 'readRevisionMetadata').mockImplementation(async (...args) => {
    const result = await original(...args);
    w.currentOwner.ownerId = newEntityId();
    return result;
  });
  await expect(w.read()).rejects.toThrow('office_maintenance_access_denied');
  expect(w.documents.readRevisionMetadata).toHaveBeenCalled();
});

it('rejects a different original revision digest', async () => {
  const w = await world();
  const original = w.documents.readRevisionMetadata.bind(w.documents);
  vi.spyOn(w.documents, 'readRevisionMetadata').mockImplementation(async (...args) => ({
    ...(await original(...args)),
    digest: 'f'.repeat(64)
  }));
  await expect(w.read()).rejects.toThrow('session_maintenance_source_denied');
});

it('ends detached SQL access when the original Office maintenance scope closes', async () => {
  const w = await world();
  await w.db.query('CREATE TABLE office_detached (value INTEGER)');
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  let detached!: Promise<void>;
  const original = w.documents.readRevisionMetadata.bind(w.documents);
  vi.spyOn(w.documents, 'readRevisionMetadata').mockImplementation(async (...args) => {
    detached = (async () => {
      await barrier;
      await w.db.query('INSERT INTO office_detached VALUES (1)');
    })();
    void detached.catch(() => {});
    return original(...args);
  });
  try {
    await w.read();
  } finally {
    release();
  }
  await expect(detached).rejects.toThrow();
  expect((await w.db.query('SELECT * FROM office_detached')).rows).toEqual([]);
});
