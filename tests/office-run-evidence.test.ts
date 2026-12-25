import { recordedResultKind } from './helpers/recorded-results.js';
import {
  initialRunResultView,
  isRunResultView
} from '../packages/execution-plane/src/tool-result-preview.js';
import { SESSION_TOOL_RESULT_BYTES } from '@keeco/agent-protocol';
import { describe, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { AgentContextService, agentContextConfigSchema } from '@keeco/agent-context';
import { pptxInspectionWindow } from '@keeco/office/portable';
import { canPreviewOfficeResult } from '@keeco/plugins/office/host/history-tools';
import type { Pool } from 'pg';
import type { AgentInputRequest, RunToolEvidence } from '@keeco/agent-runtime';
import {
  budgetedRunResultView,
  NativeAgentTools,
  recordedHistoryInputGuard,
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
  it('previews recoverable Office receipts only', async () => {
    const { evidence } = await fixture();
    const args = JSON.parse(evidence.arguments!.content);
    const value = JSON.parse(evidence.result.content);
    expect(canPreviewOfficeResult(evidence.tool, args, value)).toBe(true);
    expect(canPreviewOfficeResult(evidence.tool, args, { ...value, proposalId: 'pending' })).toBe(
      false
    );
    expect(canPreviewOfficeResult(evidence.tool, args, { ...value, documentId: 'foreign' })).toBe(
      false
    );
    expect(canPreviewOfficeResult('office.inspect', args, value)).toBe(false);
    const catalog = { operation: 'listthemes', arguments: { format: 'pptx' } };
    const templates = [{ templateId: 'theme', revisionId: 'revision' }];
    expect(canPreviewOfficeResult('office.use', catalog, { templates })).toBe(true);
    expect(canPreviewOfficeResult('office.use', catalog, { templates: [{}] })).toBe(false);
    expect(canPreviewOfficeResult('office.use', { ...catalog, operation: 'propose' }, value)).toBe(
      false
    );
  });

  it('keeps Word headings and a revision-bound continuation visible on a long inspect', async () => {
    const { evidence: original } = await fixture();
    const value = JSON.parse(original.result.content);
    const blocks = [
      { type: 'paragraph', blockId: 'p1', text: '正文'.repeat(12_000) },
      { type: 'paragraph', blockId: 'p2', style: 'Heading1', text: '证据取舍' },
      { type: 'paragraph', blockId: 'p3', text: '分析'.repeat(12_000) }
    ];
    value.metadata = { kind: 'docx', statistics: { paragraphs: 3 }, blocks, styles: [] };
    const evidence: RunToolEvidence = {
      ...original,
      arguments: {
        ...original.arguments!,
        content: JSON.stringify({
          operation: 'inspect',
          arguments: { documentId: value.documentId }
        })
      },
      result: { ...original.result, content: JSON.stringify(value) }
    };
    const text = initialRunResultView(evidence.tool, 'canonical', value, evidence.result.content)!;
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(SESSION_TOOL_RESULT_BYTES);
    expect(isRunResultView(evidence, (view) => view === text)).toBe(true);
    expect(JSON.parse(text)).toMatchObject({
      historicalEvidence: { read: { tool: 'agent.result', callId: evidence.callId } },
      retained: {
        metadata: { partial: true, outline: [{ blockId: 'p2', text: '证据取舍', offset: 1 }] }
      },
      next: {
        input: {
          documentId: value.documentId,
          targetVersion: value.version,
          offset: 0,
          contentOffset: expect.any(Number)
        }
      }
    });
    value.metadata.partial = true;
    expect(
      JSON.parse(initialRunResultView(evidence.tool, 'canonical', value, JSON.stringify(value))!)
        .retained.metadata
    ).not.toHaveProperty('outline');
  });

  it('keeps slide and cell text in order with a readback link to the original inspect', async () => {
    const f = await fixture();
    const args = { arguments: { documentId: 'document' } };
    const slides = [
      {
        slideId: 's2',
        notes: 'speaker notes',
        elements: [
          {
            elementId: 'title-2',
            name: 'Title',
            text: '进展',
            paragraphs: [{ runs: ['style'.repeat(42000)] }]
          },
          { cells: [{ text: '完成' }, { text: '12' }] }
        ]
      },
      { slideId: 's1', hidden: true, elements: [{ name: '标题', text: '下一步' }] }
    ];
    const value = {
      ...JSON.parse(f.evidence.result.content),
      format: 'pptx',
      sourceName: '汇报.pptx',
      metadata: { slides }
    };
    const evidence: RunToolEvidence = {
      ...f.evidence,
      tool: 'office.inspect',
      arguments: { ...f.evidence.arguments!, content: JSON.stringify(args) },
      result: { ...f.evidence.result, content: JSON.stringify(value) }
    };
    expect(canPreviewOfficeResult(evidence.tool, args, value)).toBe(true);
    const text = initialRunResultView(evidence.tool, 'canonical', value, evidence.result.content)!;
    expect(Buffer.byteLength(text)).toBeLessThan(2048);
    expect(text).toBe(budgetedRunResultView(evidence));
    expect(text).not.toContain('speaker notes');
    const priorPreview = budgetedRunResultView(evidence, 'text-only')!;
    expect(priorPreview).not.toContain('title-2');
    expect(JSON.parse(text)).toMatchObject({
      historicalEvidence: { read: { tool: 'agent.result', callId: evidence.callId } },
      retained: {
        metadata: {
          coverage: 'slide-text',
          slideCount: 2,
          partial: false,
          slides: [
            {
              slideId: 's2',
              text: '进展\n完成\n12',
              elements: [{ elementId: 'title-2', firstLine: '进展' }]
            },
            { slideId: 's1', hidden: true, text: '下一步' }
          ]
        }
      }
    });
    expect(evidence.result.content).toBe(JSON.stringify(value));
    expect(
      canPreviewOfficeResult(evidence.tool, args, {
        ...value,
        metadata: { slides, partial: true }
      })
    ).toBe(false);
    f.run.input.sessionContext!.sections = [];
    f.run.binding = { ...f.run.binding!, sessionContinuityVersion: 1 };
    f.runs.readToolEvidence.mockResolvedValue(evidence);
    const call = { id: 'canonical', name: evidence.tool, arguments: evidence.arguments!.content };
    const request: AgentInputRequest = {
      sessionContinuityVersion: 1,
      runId: f.run.id,
      sessionId: 'session',
      scope: { tenantId: f.run.tenantId, workspaceId: f.run.workspaceId },
      principal: f.run.input.principal!,
      transcript: [
        { role: 'assistant', content: '', toolCalls: [call] },
        { role: 'tool', content: text, toolCallId: call.id }
      ]
    };
    const guard = recordedHistoryInputGuard(
      recordedResultKind('office'),
      f.runs,
      () => undefined,
      undefined,
      f.owner
    );
    await guard.validate(request);
    await guard.validate({
      ...request,
      transcript: [
        request.transcript[0]!,
        { role: 'tool', content: priorPreview, toolCallId: call.id }
      ]
    });
    expect(f.documents.readRevisionMetadata).toHaveBeenCalledTimes(4);
  });

  it('continues long slide text by Unicode scalar and indexes the remaining slides', async () => {
    const text = '进展🧭'.repeat(980);
    const data = {
      slides: [
        { slideId: 'a', elements: [{ text }] },
        { slideId: 'b', elements: [{ name: 'Title', text: '结论' }] }
      ]
    };
    const first = pptxInspectionWindow(data);
    expect(first.metadata).toMatchObject({
      partial: true,
      outline: [{ offset: 0 }, { offset: 1, title: '结论' }]
    });
    const next = first.next!;
    expect(next).toMatchObject({ offset: 0, contentOffset: expect.any(Number) });
    const last = pptxInspectionWindow(data, next.offset, next.contentOffset);
    expect(String(first.metadata.slides[0]!.text) + String(last.metadata.slides[0]!.text)).toBe(
      text
    );
    expect(last.metadata.slides[1]).toMatchObject({ slideId: 'b', text: '结论' });
    expect(last.next).toBeUndefined();
  });

  it('rechecks the exact preview and its authorized Office revision at dispatch', async () => {
    const f = await fixture();
    f.run.input.sessionContext!.sections = [];
    const priorBinding = f.run.binding!;
    f.run.binding = { ...priorBinding, sessionContinuityVersion: 1 };
    const composer = new AgentContextService(new Context(), agentContextConfigSchema.parse({}));
    composer.addInputGuard(
      recordedHistoryInputGuard(
        recordedResultKind('office'),
        f.runs,
        () => undefined,
        undefined,
        f.owner
      )
    );
    const call = {
      id: 'canonical',
      name: f.evidence.tool,
      arguments: f.evidence.arguments!.content
    };
    const preview = budgetedRunResultView(f.evidence)!;
    const result = { role: 'tool' as const, content: preview, toolCallId: call.id };
    const request: AgentInputRequest = {
      runId: f.run.id,
      sessionId: 'session',
      scope: { tenantId: f.run.tenantId, workspaceId: f.run.workspaceId },
      principal: f.run.input.principal!,
      transcript: [{ role: 'assistant', content: '', toolCalls: [call] }, result]
    };
    const current = { ...request, sessionContinuityVersion: 1 as const };
    try {
      await composer.validateInput(request);
      expect(f.runs.readToolEvidence).not.toHaveBeenCalled();
      const required = await composer.validateInput(current);
      expect(f.documents.readRevisionMetadata).toHaveBeenCalledTimes(2);
      result.content = preview + ' ';
      await expect(composer.validateInput(current, required)).rejects.toThrow(
        'office_current_run_preview_invalid'
      );
      result.content = preview;
      f.documents.readRevisionMetadata.mockResolvedValueOnce({
        ...f.metadata,
        digest: 'c'.repeat(64)
      });
      await expect(composer.validateInput(current, required)).rejects.toThrow(
        'office_run_evidence_source_denied'
      );
      f.run.binding = priorBinding;
      await expect(composer.validateInput(current, required)).rejects.toThrow(
        'office_current_run_preview_invalid'
      );
    } finally {
      composer.release();
    }
  });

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
    f.query.mockResolvedValueOnce({
      rowCount: 1,
      rows: [{ ceiling: JSON.stringify({ documentReferences: restricted }) }]
    });
    await expect(f.owner.authorize(f.run, f.evidence)).rejects.toThrow('unsupported');
    expect(f.documents.readRevisionMetadata).not.toHaveBeenCalled();
    f.runs.readToolEvidence.mockImplementationOnce(async () => {
      f.query.mockResolvedValue({
        rowCount: 1,
        rows: [{ ceiling: JSON.stringify({ documentReferences: restricted }) }]
      });
      return f.evidence;
    });
    await expect(f.owner.authorize(f.run, f.evidence)).rejects.toThrow('unsupported');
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

  it.each(['office.use', 'office.inspect'])(
    'reauthorizes every page of a %s receipt',
    async (tool) => {
      const f = await fixture();
      if (tool !== 'office.use') {
        const invocation = JSON.parse(f.evidence.arguments!.content) as { arguments: object };
        Object.assign(f.evidence, {
          tool,
          arguments: {
            ...f.evidence.arguments!,
            content: JSON.stringify({
              arguments: { ...invocation.arguments, documentId: 'document' }
            })
          }
        });
        f.run.binding = {
          ...f.run.binding!,
          tools: f.run.binding!.tools.map((pin) =>
            pin.capability === 'office.use' ? { ...pin, capability: tool } : pin
          )
        };
      }
      // This test exercises the public model-facing tool, with the same source
      // owner used by API and worker. Unused ledger methods are never accessed.
      const target = new NativeAgentTools({
        store: f.runs as unknown as import('@keeco/agent-runtime').RunStore
      });
      try {
        await expect(target.invokeTool('agent.result', { callId: 'alias' }, f.run)).rejects.toThrow(
          'resource_evidence_unavailable'
        );
        target.bindSessionCapabilities(
          () =>
            ({
              resourceRunEvidence: { office: f.owner.authorize }
            }) as unknown as NativeSessionCapabilities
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
    }
  );
});

it('projects the same bounded command directory for single operation and multiplexed tools', () => {
  const value = {
    formatCapabilities: [
      {
        format: 'docx',
        commands: ['edit'],
        commandSchemas: { edit: { fields: ['id', 'value'], description: 'x'.repeat(50_000) } }
      }
    ]
  };
  for (const tool of ['office.capabilities', 'office.use']) {
    const args =
      tool === 'office.use' ? { operation: 'capabilities', arguments: {} } : { arguments: {} };
    const view = initialRunResultView(
      tool,
      'call',
      value,
      JSON.stringify(value),
      false,
      undefined,
      undefined,
      { args }
    );
    expect(JSON.parse(view!).formats).toEqual([
      {
        format: 'docx',
        fields: { edit: ['id', 'value'] },
        schemaPath: '/formatCapabilities/0/commandSchemas'
      }
    ]);
    expect(view!.length).toBeLessThan(1000);
  }
});
