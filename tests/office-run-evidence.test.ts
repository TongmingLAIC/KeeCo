import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import type { RunToolEvidence } from '@keeco/agent-runtime';
import {
  NativeAgentTools,
  officeRunEvidenceAuthorizer,
  type NativeSessionCapabilities
} from '@keeco/execution-plane';
import { evidenceFixture } from './fixtures/session-evidence.js';

async function fixture() {
  const { run, trace } = await evidenceFixture();
  run.status = 'running';
  run.leaseGeneration = 1;
  run.binding = {
    ...run.binding!,
    tools: [
      ...run.binding!.tools,
      {
        capability: 'agent.result',
        capabilityVersion: '1.0.0',
        plugin: null,
        operations: []
      }
    ]
  };
  const evidence: RunToolEvidence = {
    callId: 'tool:canonical',
    tool: 'office.use',
    arguments: { content: trace.invocation.arguments, encoding: 'recorded-json' },
    result: { content: JSON.stringify(trace.result), encoding: 'stored-json' }
  };
  const query = vi.fn(async () => ({
    rowCount: 1,
    rows: [{ ceiling: null as unknown }]
  }));
  const metadata = {
    actor: { tenantId: run.tenantId, userId: 'owner' },
    documentId: 'document',
    version: 2,
    digest: 'a'.repeat(64),
    recordedAt: new Date(0)
  };
  const documents = { readRevisionMetadata: vi.fn(async () => structuredClone(metadata)) };
  const runs = {
    getRun: vi.fn(async () => structuredClone(run)),
    readToolEvidence: vi.fn(async (): Promise<RunToolEvidence | null> => structuredClone(evidence)),
    revalidateSessionRun: vi.fn(
      async (): Promise<{ ok: true } | { ok: false; reason: string; message: string }> => ({
        ok: true
      })
    )
  };
  // The production owner is a Pool; only its query surface is used here.
  const owner = officeRunEvidenceAuthorizer({ query } as unknown as Pool, documents, runs);
  return { run, evidence, query, metadata, documents, runs, owner };
}

describe('current Run Office evidence source authority', () => {
  it.each(['recorded-json', 'stored-json'] as const)(
    'checks the owned historical revision for %s arguments without changing readback bytes',
    async (encoding) => {
      const f = await fixture();
      const original = { ...f.evidence, arguments: { ...f.evidence.arguments!, encoding } };
      f.runs.readToolEvidence.mockResolvedValue(original);
      const before = structuredClone(original);
      await f.owner.authorize(f.run, original);
      expect(original).toEqual(before);
      expect(f.runs.readToolEvidence).toHaveBeenCalledExactlyOnceWith(f.run.id, 'tool:canonical');
      expect(f.documents.readRevisionMetadata).toHaveBeenCalledTimes(2);
      expect(f.documents.readRevisionMetadata).toHaveBeenCalledWith(
        { tenantId: 'tenant', userId: 'owner' },
        'document',
        2
      );
      expect(f.runs.revalidateSessionRun).toHaveBeenCalledTimes(2);
    }
  );

  it('authorizes native Office receipts through the same revision owner and refuses changed native arguments', async () => {
    const f = await fixture();
    const native: RunToolEvidence = {
      ...f.evidence,
      tool: 'office.inspect',
      arguments: {
        ...f.evidence.arguments!,
        content: JSON.stringify({ arguments: { documentId: 'document' } })
      }
    };
    f.runs.readToolEvidence.mockResolvedValue(native);
    await expect(f.owner.authorize(f.run, native)).resolves.toBeUndefined();
    const altered: RunToolEvidence = {
      ...native,
      arguments: {
        ...native.arguments!,
        content: JSON.stringify({ operation: 'create', arguments: { documentId: 'document' } })
      }
    };
    await expect(f.owner.authorize(f.run, altered)).rejects.toThrow();
  });

  it.each(['principal', 'binding', 'session', 'generation', 'status'] as const)(
    'rejects a changed %s before reading the resource',
    async (kind) => {
      const f = await fixture();
      const changed = structuredClone(f.run);
      if (kind === 'principal')
        changed.input.principal = {
          ...changed.input.principal!,
          subject: { kind: 'user', id: 'other' }
        };
      if (kind === 'binding') changed.binding = { ...changed.binding!, tools: [] };
      if (kind === 'session') changed.input.sessionContext!.sessionId = 'other';
      if (kind === 'generation') changed.leaseGeneration++;
      if (kind === 'status') changed.status = 'canceled';
      f.runs.getRun.mockResolvedValue(changed);
      await expect(f.owner.authorize(f.run, f.evidence)).rejects.toThrow('context_changed');
      expect(f.documents.readRevisionMetadata).not.toHaveBeenCalled();
    }
  );

  it.each(['tenantId', 'userId', 'documentId', 'version', 'digest'] as const)(
    'rejects mismatched revision %s',
    async (field) => {
      const f = await fixture();
      const changed = structuredClone(f.metadata);
      if (field === 'tenantId' || field === 'userId') changed.actor[field] = 'other';
      else if (field === 'version') changed.version++;
      else changed[field] = 'other';
      f.documents.readRevisionMetadata.mockResolvedValue(changed);
      await expect(f.owner.authorize(f.run, f.evidence)).rejects.toThrow('source_denied');
    }
  );

  it('leaves a scoped receipt to the current revision owner and fails closed when the selection changes', async () => {
    const f = await fixture();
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
    const scoped = {
      rowCount: 1,
      rows: [{ ceiling: JSON.stringify({ documentReferences: restricted }) }]
    };
    // The run's own selection bounds its Office calls, never the Session's
    // history: a consistent selection leaves the read to the revision owner.
    f.query.mockResolvedValue(scoped);
    await expect(f.owner.authorize(f.run, f.evidence)).resolves.toBeUndefined();
    expect(f.documents.readRevisionMetadata).toHaveBeenCalled();
    // A selection inherited or changed while the source is read fails closed.
    f.query.mockResolvedValue({ rowCount: 1, rows: [{ ceiling: null as unknown }] });
    f.query.mockResolvedValueOnce(scoped);
    await expect(f.owner.authorize(f.run, f.evidence)).rejects.toThrow('source_denied');
  });

  it.each(['erase', 'replace', 'membership', 'revision', 'run', 'cancel'] as const)(
    'rechecks %s changes while authorizing a read',
    async (change) => {
      const f = await fixture();
      const controller = new AbortController();
      f.runs.readToolEvidence.mockImplementationOnce(async () => {
        if (change === 'erase') return null;
        if (change === 'replace')
          return { ...f.evidence, result: { content: '{}', encoding: 'text' } };
        if (change === 'membership')
          f.runs.revalidateSessionRun.mockResolvedValue({
            ok: false,
            reason: 'revoked',
            message: 'revoked'
          });
        if (change === 'revision')
          f.documents.readRevisionMetadata.mockResolvedValue({
            ...f.metadata,
            digest: 'b'.repeat(64)
          });
        if (change === 'run') f.runs.getRun.mockResolvedValue({ ...f.run, status: 'canceled' });
        if (change === 'cancel') controller.abort(new Error('canceled'));
        return f.evidence;
      });
      await expect(f.owner.authorize(f.run, f.evidence, controller.signal)).rejects.toThrow(
        change === 'erase' || change === 'replace'
          ? 'changed_or_unavailable'
          : change === 'membership'
            ? 'session_authorization_revoked'
            : change === 'revision'
              ? 'source_denied'
              : change === 'run'
                ? 'context_changed'
                : 'canceled'
      );
    }
  );

  it.each(['arguments', 'malformed', 'proposal'] as const)(
    'does not invent authorization for missing or unsupported %s',
    async (kind) => {
      const f = await fixture();
      const evidence = structuredClone(f.evidence);
      const altered: RunToolEvidence =
        kind === 'arguments'
          ? { ...evidence, arguments: null }
          : {
              ...evidence,
              result: {
                content:
                  kind === 'malformed'
                    ? 'plain text'
                    : JSON.stringify({
                        ...JSON.parse(evidence.result.content),
                        proposalId: 'pending'
                      }),
                encoding: 'text'
              }
            };
      await expect(f.owner.authorize(f.run, altered)).rejects.toThrow(
        kind === 'arguments' ? 'context_required' : 'unsupported'
      );
    }
  );

  it('uses the dynamically bound domain owner for both result and argument pages', async () => {
    const f = await fixture();
    // This test exercises the public model-facing tool, with the same source
    // owner used by API and worker. Unused ledger methods are never accessed.
    const target = new NativeAgentTools({
      store: f.runs as unknown as import('@keeco/agent-runtime').RunStore
    });
    try {
      await expect(target.invokeTool('agent.result', { callId: 'alias' }, f.run)).rejects.toThrow(
        'office_run_evidence_unavailable'
      );
      target.bindSessionCapabilities(
        () => ({ officeRunEvidence: f.owner }) as NativeSessionCapabilities
      );
      for (const part of ['result', 'arguments'] as const) {
        const first = await target.invokeTool(
          'agent.result',
          { callId: 'alias', part, maxCharacters: 7 },
          f.run
        );
        expect(first['content']).toBe(f.evidence[part]!.content.slice(0, 7));
        expect(first['callId']).toBe('tool:canonical');
        f.query.mockResolvedValueOnce({ rowCount: 0, rows: [] });
        await expect(
          target.invokeTool(
            'agent.result',
            {
              callId: 'tool:canonical',
              part,
              offset: 7,
              expectedDigest: first['contentDigest']
            },
            f.run
          )
        ).rejects.toThrow('source_denied');
      }
    } finally {
      await target.close();
    }
  });
});
