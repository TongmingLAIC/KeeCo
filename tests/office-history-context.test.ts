import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { Context } from '@keeco/cordis';
import { agentContextPlugin } from '@keeco/agent-context';
import { sessionContextTranscript, type AgentContextAssemblyRequest } from '@keeco/agent-runtime';
import {
  officeHistoryStrategy,
  officeHistoryView,
  officeHistoryFact,
  officeReceipt,
  officeEvidenceAuthorizer,
  verifyOfficeUndoRevisions
} from '@keeco/execution-plane';
import { evidenceFixture } from './fixtures/session-evidence.js';

async function fixture(strategy: 'full' | 'office-history-v1' = 'office-history-v1') {
  const f = await evidenceFixture();
  const ctx = new Context();
  const fiber = ctx.plugin(agentContextPlugin, { strategy });
  await fiber;
  ctx.agentContext.addStrategy(officeHistoryStrategy({ getRun: async () => f.run }, f.reader));
  const request: AgentContextAssemblyRequest = {
    runId: f.run.id,
    iteration: 1,
    sessionId: 'session',
    scope: { tenantId: 'tenant', workspaceId: 'workspace' },
    principal: f.run.input.principal!,
    transcript: [...sessionContextTranscript([f.section]), { role: 'user', content: 'Continue' }],
    historicalEvidence: [f.evidence],
    tools: [{ id: 'session.evidence.read', inputSchema: { type: 'object' } }]
  };
  return { ...f, ctx, fiber, request };
}

describe('replaceable Office history strategy', () => {
  it('understands native receipt envelopes without discarding envelope facts or accepting errors', async () => {
    const f = await evidenceFixture();
    const body = JSON.parse(f.evidence.content);
    const evidence = {
      ...f.evidence,
      content: JSON.stringify({
        ...body,
        result: { value: body.result, isError: false, diagnostics: { warning: 'preserve' } }
      })
    };
    expect(officeReceipt(evidence)?.result.documentId).toBe('document');
    expect(officeReceipt({ ...evidence, tool: 'session.office' })).toEqual(officeReceipt(evidence));
    const view = JSON.parse(officeHistoryView(evidence)!);
    const fact = JSON.parse(officeHistoryFact(evidence)!);
    expect(view.result).toMatchObject({
      isError: false,
      diagnostics: { warning: 'preserve' },
      value: { documentId: 'document', version: 2 }
    });
    expect(view.result.value.metadata.text).toBeUndefined();
    expect(view.historicalEvidence.omitted).toContain('result.value.metadata.text');
    expect(fact.receipt.result.diagnostics).toEqual({ warning: 'preserve' });
    expect(fact.omittedReceiptFields).toContain('result.value.metadata.text');
    for (const isError of [true, 'false', null])
      expect(
        officeReceipt({
          ...evidence,
          content: JSON.stringify({ ...body, result: { value: body.result, isError } })
        })
      ).toBeNull();
    const create = {
      ...f.evidence,
      arguments: JSON.stringify({ operation: 'create', arguments: { title: 'Created' } })
    };
    expect(officeReceipt(create)?.result.documentId).toBe('document');
    expect(
      officeReceipt({
        ...create,
        arguments: JSON.stringify({ operation: 'transact', arguments: {} })
      })
    ).toBeNull();
  });

  it('verifies both revisions of a historical undo before disclosing its receipt', async () => {
    const f = await evidenceFixture();
    const args = {
      documentId: 'doc',
      baseVersion: 4,
      baseDigest: 'b'.repeat(64),
      targetVersion: 2
    };
    const result = {
      documentId: 'doc',
      format: 'docx',
      version: 5,
      restoredVersion: 2,
      digest: 'c'.repeat(64)
    };
    const parse = (arguments_: Record<string, unknown>) =>
      officeReceipt({
        ...f.evidence,
        arguments: JSON.stringify({ operation: 'undo', arguments: arguments_ }),
        content: JSON.stringify({ outcome: 'succeeded', result })
      });
    expect(parse({ ...args, targetVersion: 3 })).toBeNull();
    expect(parse({ ...args, baseVersion: 5 })).toBeNull();
    expect(parse({ documentId: 'doc', targetVersion: 2 })).toBeNull();
    const receipt = parse(args)!;
    const actor = { userId: 'alice', tenantId: 'tenant' };
    const revisions = {
      readRevisionMetadata: async (_: typeof actor, documentId: string, version: number) => ({
        actor,
        documentId,
        version,
        format: 'docx' as const,
        recordedAt: new Date(0),
        digest: version === 4 ? args.baseDigest : result.digest
      })
    };
    expect(await verifyOfficeUndoRevisions(receipt, actor, revisions)).toBe(true);
    args.baseDigest = 'a'.repeat(64);
    expect(await verifyOfficeUndoRevisions(receipt, actor, revisions)).toBe(false);
    args.baseDigest = 'b'.repeat(64);
    result.digest = 'd'.repeat(64);
    expect(await verifyOfficeUndoRevisions(receipt, actor, revisions)).toBe(false);
  });

  it('preserves selection and delegated selection ceilings, including changes during a batch', async () => {
    const f = await evidenceFixture();
    const restricted = [
      {
        selection: {
          documentId: 'document',
          version: 2,
          digest: 'a'.repeat(64),
          format: 'docx',
          name: 'document.docx',
          label: 'paragraph',
          blockId: 'p1'
        },
        annotations: []
      }
    ];
    const query = vi.fn(async () => ({
      rowCount: 1,
      rows: [{ ceiling: JSON.stringify({ documentReferences: restricted }) as unknown }]
    }));
    const readRevisionMetadata = vi.fn(async () => ({
      actor: { tenantId: 'tenant', userId: 'owner' },
      documentId: 'document',
      version: 2,
      digest: 'a'.repeat(64),
      recordedAt: new Date(0)
    }));
    const authorize = officeEvidenceAuthorizer({ query } as unknown as Pool, {
      readRevisionMetadata
    });
    expect(await authorize(f.run, [f.evidence])).toEqual(['unsupported']);
    expect(readRevisionMetadata).not.toHaveBeenCalled();
    query.mockResolvedValueOnce({ rowCount: 1, rows: [{ ceiling: null }] });
    expect(await authorize(f.run, [f.evidence])).toEqual([false]);
    expect(readRevisionMetadata).toHaveBeenCalledTimes(1);
  });

  it('reuses live Office scope checks and pins the exact owned Document revision', async () => {
    const f = await evidenceFixture();
    const query = vi.fn(async () => ({
      rowCount: 1,
      rows: [{ ceiling: null as unknown }]
    }));
    const readRevisionMetadata = vi.fn(async () => ({
      actor: { tenantId: 'tenant', userId: 'owner' },
      documentId: 'document',
      version: 2,
      digest: 'a'.repeat(64),
      recordedAt: new Date(0)
    }));
    const authorize = officeEvidenceAuthorizer({ query } as unknown as Pool, {
      readRevisionMetadata
    });
    expect(await authorize(f.run, [f.evidence])).toEqual([true]);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('WITH RECURSIVE lineage'), [
      'current',
      'tenant',
      'tenant',
      'owner',
      'current',
      'tenant',
      'workspace',
      'owner'
    ]);
    expect(readRevisionMetadata).toHaveBeenCalledWith(
      { tenantId: 'tenant', userId: 'owner' },
      'document',
      2
    );
    readRevisionMetadata.mockResolvedValueOnce({
      actor: { tenantId: 'tenant', userId: 'owner' },
      documentId: 'document',
      version: 2,
      digest: 'c'.repeat(64),
      recordedAt: new Date(0)
    });
    expect(await authorize(f.run, [f.evidence])).toEqual([false]);
    query.mockResolvedValueOnce({ rowCount: 0, rows: [] });
    expect(await authorize(f.run, [f.evidence])).toEqual([false]);
  });

  it('projects historical document views, retains effects and pairs, and reads the exact original back', async () => {
    const f = await fixture();
    try {
      const before = structuredClone(f.request);
      const output = await f.ctx.agentContext.assemble(f.request);
      expect(f.request).toEqual(before);
      expect(output.compactedEntryCount).toBe(1);
      expect(output.strategyVersion).toBe('office-history-v1');
      expect(output.transcript[0]).toEqual(f.request.transcript[0]);
      expect(output.transcript[2]).toEqual(f.request.transcript[2]);
      const view = JSON.parse(output.transcript[1]!.content);
      expect(view.result).toMatchObject({
        documentId: 'document',
        version: 2,
        digest: 'a'.repeat(64),
        metadata: { changedBlocks: ['p1'], warning: 'verify layout' }
      });
      expect(view.result.metadata).not.toHaveProperty('text');
      expect(view.result.metadata).not.toHaveProperty('inspect');
      const ref = view.historicalEvidence.read;
      expect((await f.reader.read(f.run, ref.reference, ref.digest)).content).toBe(
        f.evidence.content
      );
      expect(output.assembledCharacterCount).toBeLessThan(output.sourceCharacterCount);
    } finally {
      await f.fiber.dispose();
    }
  });

  it.each(['full', 'missing-tool', 'unsupported'] as const)(
    'keeps complete history for %s',
    async (mode) => {
      const f = await fixture(mode === 'full' ? 'full' : 'office-history-v1');
      try {
        if (mode === 'missing-tool') f.request.tools = [];
        if (mode === 'unsupported') f.authorizeSource.mockResolvedValue('unsupported');
        const output = await f.ctx.agentContext.assemble(f.request);
        expect(output.transcript).toEqual(f.request.transcript);
        expect(output.compactedEntryCount).toBe(0);
      } finally {
        await f.fiber.dispose();
      }
    }
  );

  it('refuses revoked sources rather than hiding permission failures as an empty projection', async () => {
    const f = await fixture();
    try {
      f.authorizeSource.mockResolvedValue(false);
      await expect(f.ctx.agentContext.assemble(f.request)).rejects.toThrow('source_denied');
    } finally {
      await f.fiber.dispose();
    }
  });

  it('does not borrow another principal from a guessed Run id', async () => {
    const f = await fixture();
    try {
      f.request.principal = { ...f.request.principal!, subject: { kind: 'user', id: 'other' } };
      await expect(f.ctx.agentContext.assemble(f.request)).rejects.toThrow('context_mismatch');
      expect(f.getCall).not.toHaveBeenCalled();
    } finally {
      await f.fiber.dispose();
    }
  });

  it('does not mistake current-run results for historical evidence', async () => {
    const f = await fixture();
    try {
      f.request.historicalEvidence = [];
      const output = await f.ctx.agentContext.assemble(f.request);
      expect(output.transcript).toEqual(f.request.transcript);
      expect(f.getCall).not.toHaveBeenCalled();
    } finally {
      await f.fiber.dispose();
    }
  });

  it.each(['failed', 'inspect', 'proposal', 'unknown', 'small'] as const)(
    'preserves %s receipts',
    async (mode) => {
      const f = await evidenceFixture();
      const body = JSON.parse(f.evidence.content);
      const invocation = JSON.parse(f.evidence.arguments);
      if (mode === 'failed') body.outcome = 'failed';
      if (mode === 'inspect') invocation.operation = 'inspect';
      if (mode === 'proposal') body.result.proposalId = 'pending';
      if (mode === 'unknown') body.result.metadata = { arbitrary: 'retain me' };
      if (mode === 'small') body.result.metadata = { text: 'short' };
      expect(
        officeHistoryView({
          ...f.evidence,
          content: JSON.stringify(body),
          arguments: JSON.stringify(invocation)
        })
      ).toBeNull();
    }
  );
});
