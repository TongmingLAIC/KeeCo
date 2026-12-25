import { Context } from '@keeco/cordis';
import { describe, expect, it, vi } from 'vitest';
import { AgentContextService, agentContextConfigSchema } from '@keeco/agent-context';
import { InMemoryDocumentStore, documentDigest } from '@keeco/document';
import { summarizeOfficeHumanEdits } from '@keeco/office';
import { docxEngine } from '@keeco/office/portable';
import { workingRunIdentity, type AgentReferenceRequest } from '@keeco/agent-runtime';
import {
  officeWorkingResourceContributor,
  type OfficeWorkingResources
} from '@keeco/plugins/composition/libraries/documents/host/working-context';
import { evidenceFixture } from './fixtures/session-evidence.js';

async function fixture() {
  const { run } = await evidenceFixture();
  Object.assign(run, {
    status: 'running',
    executionKind: 'legacy',
    driverVersion: 1,
    leaseGeneration: 1
  });
  const actor = { tenantId: 'tenant', userId: 'owner' };
  const documents = new InMemoryDocumentStore();
  const commit = async (version: number) => {
    const content = Buffer.from(`version ${version} ${'BODY'.repeat(10000)}`);
    const digest = documentDigest(content);
    await documents.insertRevision(actor, {
      id: 'document',
      version,
      digest,
      content,
      format: 'docx',
      sourceName: 'document.docx'
    });
    return digest;
  };
  const digest = await commit(1);
  const facts: OfficeWorkingResources = {
    totalResources: 1,
    resources: [
      {
        callId: 'call',
        operation: 'compose',
        documentId: 'document',
        version: 1,
        digest,
        recordedAt: new Date(1).toISOString()
      }
    ]
  };
  const source = {
    read: vi.fn(async (): Promise<OfficeWorkingResources | null> => structuredClone(facts))
  };
  const runs = {
    getWorkingIdentity: vi.fn(async () => workingRunIdentity(run)),
    revalidateSessionRun: vi.fn(async () => ({ ok: true as const }))
  };
  const request: AgentReferenceRequest = {
    runId: run.id,
    principal: structuredClone(run.input.principal!),
    sessionId: 'session',
    scope: { tenantId: 'tenant', workspaceId: 'workspace' }
  };
  const contributor = officeWorkingResourceContributor(runs, source, documents);
  return { run, runs, actor, documents, commit, facts, source, request, contributor };
}

describe('Office current resource context', () => {
  it('keeps the changed part of long Word paragraphs within the serialized excerpt budget', () => {
    const prefix = '段落'.repeat(400);
    const initial = docxEngine.apply(docxEngine.create('报告', 'blank').document, [
      { type: 'insertParagraph', text: prefix + '待定' }
    ]);
    const blocks = initial.metadata['blocks'] as { blockId: string; text: string }[];
    const blockId = blocks.find((block) => block.text.endsWith('待定'))!.blockId;
    const saved = docxEngine.apply(initial.document, [
      { type: 'setTextBody', blockId, text: prefix + '通过' },
      ...Array.from({ length: 10 }, () => ({ type: 'insertParagraph', text: '📚'.repeat(400) }))
    ]);
    const edits = summarizeOfficeHumanEdits('docx', initial.document, saved.document);
    expect(edits.changes[0]).toMatchObject({
      blockId,
      before: expect.stringContaining('待定'),
      after: expect.stringContaining('通过')
    });
    expect(edits.inspect).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(edits))).toBeLessThanOrEqual(4096);
  });

  it('distinguishes exact successful observation from a newer committed head, without reading bodies', async () => {
    const f = await fixture();
    const read = vi.spyOn(f.documents, 'readDocument');
    const head = await f.commit(2);
    const content = (await f.contributor.contribute(f.request))!;
    expect(JSON.parse(content)).toMatchObject({
      totalResources: 1,
      omittedResources: 0,
      resources: [
        {
          observed: { version: 1, callId: 'call' },
          current: { version: 2, digest: head },
          state: 'changed-since-observation'
        }
      ]
    });
    expect(content).not.toContain('BODY');
    expect(read).not.toHaveBeenCalled();
    await f.contributor.validate!(f.request, content);
    // A fresh process/contributor reconstructs exactly the same owner-derived state.
    const rebuilt = officeWorkingResourceContributor(f.runs, f.source, f.documents);
    expect(await rebuilt.contribute(f.request)).toBe(content);
    f.run.driverVersion++;
    await rebuilt.validate!(f.request, content);
  });

  it('blocks stale resource adoption through the shared Context service after a concurrent write', async () => {
    const f = await fixture();
    const composer = new AgentContextService(new Context(), agentContextConfigSchema.parse({}));
    const remove = composer.addContributor(f.contributor);
    try {
      const assembly = await composer.assembleReferences(f.request);
      expect(assembly.references).toHaveLength(1);
      await composer.validateReferences(f.request, assembly);
      await f.commit(2);
      await expect(composer.validateReferences(f.request, assembly)).rejects.toThrow(
        'changed_before_adoption'
      );
      const fresh = await composer.assembleReferences(f.request);
      await composer.validateReferences(f.request, fresh);
    } finally {
      remove();
      composer.release();
    }
  });

  it.each([
    'receipt',
    'generation',
    'policy',
    'session',
    'principal',
    'stop',
    'binding',
    'driver-regression'
  ] as const)('rejects changed %s before adoption', async (change) => {
    const f = await fixture();
    const content = (await f.contributor.contribute(f.request))!;
    if (change === 'receipt') f.facts.resources[0]!.callId = 'replacement';
    if (change === 'driver-regression') f.run.driverVersion--;
    if (change === 'generation') f.run.leaseGeneration++;
    if (change === 'policy') f.run.input.sessionContext!.policyRevision++;
    if (change === 'session') f.run.input.sessionContext!.sessionId = 'other';
    if (change === 'principal') Object.assign(f.run.input.principal!.subject, { id: 'other' });
    if (change === 'stop') f.run.status = 'canceled';
    if (change === 'binding') f.source.read.mockResolvedValue(null);
    await expect(f.contributor.validate!(f.request, content)).rejects.toThrow();
  });

  it('rejects receipt changes during source reads and forged revision evidence', async () => {
    const f = await fixture();
    f.source.read.mockResolvedValueOnce(structuredClone(f.facts));
    f.facts.resources[0]!.callId = 'replacement';
    await expect(f.contributor.contribute(f.request)).rejects.toThrow('changed_during_read');
    f.facts.resources[0]!.digest = 'f'.repeat(64);
    await expect(f.contributor.contribute(f.request)).rejects.toThrow('revision_mismatch');
  });

  it('fails closed on missing source revisions, changed ownership and cancellation', async () => {
    const f = await fixture();
    f.facts.resources[0]!.version = 3;
    await expect(f.contributor.contribute(f.request)).rejects.toMatchObject({
      code: 'document_not_found'
    });
    f.facts.resources[0]!.version = 1;
    vi.spyOn(f.documents, 'readCurrentMetadataMany').mockImplementation(async () => [
      {
        ...(await f.documents.readRevisionMetadata(f.actor, 'document', 1)),
        actor: { ...f.actor, userId: 'other' }
      }
    ]);
    await expect(f.contributor.contribute(f.request)).rejects.toThrow('revision_mismatch');
    const abort = new AbortController();
    abort.abort();
    await expect(
      f.contributor.contribute({ ...f.request, signal: abort.signal })
    ).rejects.toThrow();
  });

  it('keeps unsupported stores and empty source coverage explicit through absence of a contribution', async () => {
    const f = await fixture();
    const unsupported = officeWorkingResourceContributor(f.runs, f.source, {
      readRevisionMetadata: f.documents.readRevisionMetadata.bind(f.documents)
    });
    expect(await unsupported.contribute(f.request)).toBeNull();
    expect(f.source.read).not.toHaveBeenCalled();
    f.facts.totalResources = 0;
    f.facts.resources = [];
    expect(await f.contributor.contribute(f.request)).toBeNull();
    f.source.read.mockResolvedValue(null);
    expect(await f.contributor.contribute(f.request)).toBeNull();
  });

  it('rejects unbounded or duplicate source sets instead of implying complete coverage', async () => {
    const f = await fixture();
    f.facts.totalResources = 10;
    await expect(f.contributor.contribute(f.request)).rejects.toThrow('invalid_source');
    f.facts.resources = Array.from({ length: 8 }, () => ({ ...f.facts.resources[0]! }));
    await expect(f.contributor.contribute(f.request)).rejects.toThrow('invalid_source');
  });
});
