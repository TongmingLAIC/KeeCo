import { describe, expect, it, vi } from 'vitest';
import {
  sessionToolEvidence,
  workingRunIdentity,
  type AgentReferenceRequest
} from '@keeco/agent-runtime';
import { InMemoryDocumentStore } from '@keeco/document';
import {
  officeWorkingResourceContributor,
  type OfficeWorkingResources
} from '@keeco/plugins/composition/libraries/documents/host/working-context';
import { sessionOfficeWorkingResourceSource } from '@keeco/plugins/composition/libraries/documents/host/working-history';
import { evidenceFixture } from './fixtures/session-evidence.js';

const presentationWrites = ['startgeneration', 'generatepage', 'updateoutline'] as const;

async function fixture(format: 'docx' | 'pptx' = 'docx') {
  const f = await evidenceFixture();
  Object.assign(f.run, {
    status: 'running',
    executionKind: 'legacy',
    driverVersion: 1,
    leaseGeneration: 1
  });
  const live: OfficeWorkingResources = { totalResources: 0, resources: [] };
  const current = { read: vi.fn(async () => structuredClone(live)) };
  const runs = {
    getHistorySource: vi.fn(async () => structuredClone(f.run)),
    getWorkingIdentity: vi.fn(async () => workingRunIdentity(f.run)),
    revalidateSessionRun: vi.fn(async () => ({ ok: true as const }))
  };
  const source = sessionOfficeWorkingResourceSource(current, runs, f.reader);
  const documents = new InMemoryDocumentStore();
  for (const version of [2, 3])
    await documents.insertRevision(
      { tenantId: 'tenant', userId: 'owner' },
      {
        id: 'document',
        version,
        digest: version === 2 ? 'a'.repeat(64) : 'b'.repeat(64),
        content: Buffer.from('large document'),
        format,
        sourceName: 'doc'
      }
    );
  const request: AgentReferenceRequest = {
    runId: f.run.id,
    principal: f.run.input.principal!,
    sessionId: 'session',
    scope: { tenantId: 'tenant', workspaceId: 'workspace' }
  };
  const contributor = officeWorkingResourceContributor(runs, source, documents);
  return { ...f, live, current, runs, source, documents, request, contributor };
}

describe('cross-Run Office resource restoration', () => {
  it('checks the live history scope before loading tools for sealed notices', async () => {
    const f = await fixture();
    const run = workingRunIdentity(f.run);
    const empty = structuredClone(f.run);
    empty.input.sessionContext = { ...empty.input.sessionContext!, sections: [] };
    const getRunHistoryScope = vi.fn(async () => empty);
    const source = sessionOfficeWorkingResourceSource(
      f.current,
      { ...f.runs, getRunHistoryScope },
      f.reader
    );
    expect(await source.read(run)).toEqual(f.live);
    expect(f.runs.getHistorySource).not.toHaveBeenCalled();
    getRunHistoryScope.mockResolvedValueOnce({ ...empty, workspaceId: 'another' });
    await expect(source.read(run)).rejects.toThrow('office_history_resources_context_changed');
    expect(f.runs.getHistorySource).not.toHaveBeenCalled();
    getRunHistoryScope.mockResolvedValueOnce(f.run);
    await source.read(run);
    expect(f.runs.getHistorySource).toHaveBeenCalledWith(run.id);
  });

  it.each(['open', 'export', 'render', ...presentationWrites, 'applybrand'] as const)(
    'refuses %s resources without the authorized historical source reference',
    async (operation) => {
      const writing = presentationWrites.some((name) => name === operation);
      const f = await fixture(writing ? 'pptx' : 'docx');
      f.live.totalResources = 1;
      f.live.resources.push({
        callId: 'current',
        operation,
        documentId: 'document',
        version: 2,
        digest: 'a'.repeat(64),
        recordedAt: writing ? null : new Date(0).toISOString()
      });
      await expect(f.contributor.contribute(f.request)).rejects.toThrow(
        'office_working_context_invalid_source'
      );
    }
  );

  it.each(['open', 'export', 'render', ...presentationWrites, 'applybrand'])(
    'restores the authorized %s historical revision without invalidating working context',
    async (operation) => {
      const f = await fixture();
      const section = {
        ...f.section,
        text: JSON.stringify({
          traceReference: f.fold.itemId,
          trace: {
            ...f.trace,
            invocation: {
              ...f.trace.invocation,
              arguments: JSON.stringify({
                operation,
                arguments:
                  operation === 'open'
                    ? { attachmentId: 'source-attachment' }
                    : { documentId: 'document' }
              })
            },
            result: {
              ...f.trace.result,
              ...(operation === 'export'
                ? {
                    attachmentId: 'export-attachment',
                    name: 'document.docx',
                    mediaType:
                      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                    sizeBytes: 100,
                    contentDigest: `sha256:${'c'.repeat(64)}`
                  }
                : {})
            }
          }
        })
      };
      f.run.input.sessionContext!.sections = [section];
      const evidence = sessionToolEvidence([section]);
      const readMany = vi.fn(async () => evidence);
      const contributor = officeWorkingResourceContributor(
        f.runs,
        sessionOfficeWorkingResourceSource(f.current, f.runs, { readMany }),
        f.documents
      );
      const content = await contributor.contribute(f.request);
      expect(JSON.parse(content!)).toMatchObject({
        totalResources: 1,
        resources: [
          {
            documentId: 'document',
            observed: { runId: 'previous', version: 2 }
          }
        ]
      });
      expect(readMany).toHaveBeenCalledWith(expect.anything(), evidence, undefined);
      readMany.mockRejectedValue(new Error('files_read_revoked'));
      await expect(contributor.validate!(f.request, content!)).rejects.toThrow(
        'files_read_revoked'
      );
    }
  );

  it('rebuilds an authorized historical observation, retaining its origin and checking current head', async () => {
    const f = await fixture();
    const content = (await f.contributor.contribute(f.request))!;
    expect(JSON.parse(content)).toMatchObject({
      coverage: 'current-run-and-sealed-session-office-receipts',
      totalResources: 1,
      resources: [
        {
          documentId: 'document',
          observed: {
            runId: 'previous',
            callId: 'receipt',
            version: 2,
            receiptRecordedAt: null,
            evidence: { reference: f.evidence.reference, digest: f.evidence.digest }
          },
          current: { version: 3 },
          state: 'changed-since-observation'
        }
      ]
    });
    expect(content).not.toContain('正文');
    expect(content).not.toContain('commands');
    await officeWorkingResourceContributor(
      f.runs,
      sessionOfficeWorkingResourceSource(f.current, f.runs, f.reader),
      f.documents
    ).validate!(f.request, content);
    f.run.driverVersion++;
    await f.contributor.validate!(f.request, content);
    f.authorizeSource.mockResolvedValue(false);
    await expect(f.contributor.validate!(f.request, content)).rejects.toThrow('source_denied');
  });

  it.each(['inspect', ...presentationWrites] as const)(
    'uses the current %s observation without re-reading historical payloads',
    async (operation) => {
      const f = await fixture(operation === 'inspect' ? 'docx' : 'pptx');
      f.live.totalResources = 1;
      f.live.resources.push({
        callId: 'current-call',
        operation,
        documentId: 'document',
        version: 3,
        digest: 'b'.repeat(64),
        recordedAt: new Date(1).toISOString()
      });
      const content = (await f.contributor.contribute(f.request))!;
      expect(JSON.parse(content).resources).toMatchObject([
        {
          observed: { runId: 'current', callId: 'current-call', operation, version: 3 },
          state: 'observed-current'
        }
      ]);
      expect(f.getCall).not.toHaveBeenCalled();
      expect(f.authorizeSource).not.toHaveBeenCalled();
    }
  );

  it('shares the eight-resource budget and chooses the final snapshot observation per document', async () => {
    const f = await fixture();
    const entries = Array.from({ length: 10 }, (_, i) => ({
      ...f.section,
      text: JSON.stringify({
        traceReference: `call:previous:call-${i}`,
        trace: {
          ...f.trace,
          callId: `call-${i}`,
          result: { ...f.trace.result, documentId: `doc-${i}` },
          invocation: {
            ...f.trace.invocation,
            id: `provider-${i}`,
            arguments: JSON.stringify({
              operation: 'inspect',
              arguments: { documentId: `doc-${i}` }
            })
          }
        }
      })
    }));
    f.run.input.sessionContext!.sections = entries;
    const readMany = vi.fn(async (_run, refs) =>
      sessionToolEvidence(entries).filter((entry) =>
        refs.some((ref: { reference: string }) => ref.reference === entry.reference)
      )
    );
    f.live.totalResources = 1;
    f.live.resources = [
      {
        callId: 'live',
        operation: 'inspect',
        documentId: 'doc-0',
        version: 3,
        digest: 'b'.repeat(64),
        recordedAt: new Date(1).toISOString()
      }
    ];
    const source = sessionOfficeWorkingResourceSource(f.current, f.runs, { readMany });
    const result = (await source.read(workingRunIdentity(f.run)))!;
    expect(result.totalResources).toBe(10);
    expect(result.resources.map((item) => item.documentId)).toEqual([
      'doc-0',
      'doc-9',
      'doc-8',
      'doc-7',
      'doc-6',
      'doc-5',
      'doc-4',
      'doc-3'
    ]);
    expect(readMany.mock.calls[0]![1]).toHaveLength(9);
    f.live.totalResources = 10;
    f.live.resources = Array.from({ length: 8 }, (_, i) => ({
      ...f.live.resources[0]!,
      documentId: `doc-${i}`
    }));
    readMany.mockClear();
    f.runs.getHistorySource.mockClear();
    expect((await source.read(workingRunIdentity(f.run)))!.resources).toHaveLength(8);
    expect(readMany).not.toHaveBeenCalled();
    expect(f.runs.getHistorySource).not.toHaveBeenCalled();
  });

  it('reads only the last observation of a repeated document and never falls back after its revocation', async () => {
    const f = await fixture();
    const last = {
      ...f.section,
      text: JSON.stringify({
        traceReference: 'call:previous:latest',
        trace: {
          ...f.trace,
          callId: 'latest',
          result: { ...f.trace.result, version: 3 },
          invocation: { ...f.trace.invocation, id: 'latest-provider' }
        }
      })
    };
    f.run.input.sessionContext!.sections = [f.section, last];
    const evidence = sessionToolEvidence([last])[0]!;
    const readMany = vi.fn(async () => [evidence]);
    const source = sessionOfficeWorkingResourceSource(f.current, f.runs, { readMany });
    const result = await source.read(workingRunIdentity(f.run));
    expect(result?.resources).toMatchObject([{ callId: 'latest', version: 3 }]);
    expect(readMany.mock.calls).toHaveLength(1);
    expect(readMany).toHaveBeenCalledWith(expect.anything(), [evidence], undefined);
    readMany.mockRejectedValueOnce(new Error('revoked'));
    await expect(source.read(workingRunIdentity(f.run))).rejects.toThrow('revoked');
  });

  it.each(['receipt', 'snapshot', 'audience', 'floor', 'revocation'] as const)(
    'rejects stale %s at final adoption',
    async (change) => {
      const f = await fixture();
      const content = (await f.contributor.contribute(f.request))!;
      if (change === 'receipt') f.trace.result.metadata.text = 'changed';
      if (change === 'snapshot') f.run.input.sessionContext!.sections = [];
      if (change === 'audience')
        await f.store.foldItemEvent(f.scope, 'session', {
          ...f.fold,
          audience: 'owner',
          throughSeq: 2
        });
      if (change === 'floor') f.run.input.sessionContext!.sourceInputSeq = 2;
      if (change === 'revocation') f.authorizeSource.mockResolvedValue(false);
      await expect(f.contributor.validate!(f.request, content)).rejects.toThrow();
    }
  );

  it('refuses changed snapshot during retrieval, unsupported evidence and cancellation', async () => {
    const f = await fixture();
    f.authorizeSource.mockImplementationOnce(async () => {
      f.run.input.sessionContext!.sections = [];
      return true;
    });
    await expect(f.contributor.contribute(f.request)).rejects.toThrow('context_changed');
    f.run.input.sessionContext!.sections = [f.section];
    f.authorizeSource.mockResolvedValue('unsupported');
    expect(await f.contributor.contribute(f.request)).toBeNull();
    const controller = new AbortController();
    f.authorizeSource.mockImplementationOnce(async () => {
      controller.abort();
      return true;
    });
    await expect(
      f.contributor.contribute({ ...f.request, signal: controller.signal })
    ).rejects.toThrow();
  });
});
