import { recordedResultKind } from './helpers/recorded-results.js';
import { describe, expect, it, vi } from 'vitest';
import { NO_RESULT_EVIDENCE } from '@keeco/contracts/operation-result';
import {
  historyContentDigest,
  runHistorySource,
  sessionToolEvidence,
  type RunToolEvidence
} from '@keeco/agent-runtime';
import { memoryMaterialDigest, type ResourceMemoryMaterials } from '@keeco/memory';
import { agentRuntimeTools } from '@keeco/plugins/sessions';
import {
  authorizeSessionEvidenceCopy,
  coreMemoryInputGuard,
  sessionEvidenceReceiptValue,
  SessionEvidenceReader,
  coreMemoryHistoryAuthority,
  recordedHistoryAuthorizer
} from '@keeco/execution-plane';
import { evidenceFixture } from './fixtures/session-evidence.js';
import { readObservation } from '../packages/execution-plane/src/harness/tools.js';

async function fixture(native = false, part: 'result' | 'arguments' = 'result') {
  const f = await evidenceFixture();
  f.run.status = 'running';
  const materials: ResourceMemoryMaterials = {
    format: 'keeco.resource-memory.v1',
    scope: { kind: 'resource', tenantId: 'tenant', userId: 'owner', sessionId: 'session' },
    trust: 'reference',
    materials: [
      {
        source: {
          provider: 'replacement',
          resourceType: 'user',
          id: 'owner',
          part: 'text',
          revision: '1',
          digest: memoryMaterialDigest('  original 😀\n')
        },
        text: '  original 😀\n',
        label: 'memory',
        visibility: 'resource',
        form: 'original',
        mediaType: 'text/plain'
      }
    ]
  };
  const rootId = native ? 'tool:memory-source' : 'memory-source';
  const copyId = native ? 'tool:memory-copy' : 'memory-copy';
  const itemId = (id: string) => (native ? `native-call:previous:${id}` : `call:${id}`);
  const value = { text: JSON.stringify(materials) };
  const root: RunToolEvidence = {
    callId: rootId,
    tool: 'memory.read',
    arguments: { content: '{}', encoding: native ? 'stored-json' : 'recorded-json' },
    result: native
      ? { content: JSON.stringify(value), encoding: 'stored-json' }
      : { content: value.text, encoding: 'text' }
  };
  const parameters = { callId: 'old-provider-alias', offset: 1, maxCharacters: 8, part };
  const copiedPart = root[part]!;
  const fragment = copiedPart.content.slice(1, 9);
  const copyValue = {
    callId: rootId,
    tool: 'memory.read',
    part,
    contentDigest: historyContentDigest(copiedPart.content),
    encoding: copiedPart.encoding,
    rangeUnit: 'utf16-code-units',
    offset: 1,
    content: fragment,
    totalCharacters: copiedPart.content.length,
    nextOffset: 1 + fragment.length < copiedPart.content.length ? 1 + fragment.length : null
  };
  const copy: RunToolEvidence = {
    callId: copyId,
    tool: 'agent.result',
    arguments: {
      content: JSON.stringify(parameters),
      encoding: native ? 'stored-json' : 'recorded-json'
    },
    result: { content: JSON.stringify(copyValue), encoding: 'stored-json' }
  };
  const envelope = (result: Record<string, unknown>) =>
    native
      ? { isError: false, value: result, content: [{ type: 'text', text: JSON.stringify(result) }] }
      : result;
  const trace = (receipt: RunToolEvidence, result: Record<string, unknown>) => ({
    runId: 'previous',
    callId: receipt.callId,
    tool: receipt.tool,
    outcome: 'succeeded',
    result: envelope(result),
    invocation: { id: receipt.callId, name: receipt.tool, arguments: receipt.arguments!.content }
  });
  const rootTrace = trace(root, value);
  const copyTrace = trace(copy, copyValue);
  const section = {
    role: 'notice' as const,
    inputId: null,
    text: JSON.stringify({ traceReference: itemId(copyId), trace: copyTrace, truncated: false })
  };
  f.run.input.sessionContext!.sections = [section];
  const origin = runHistorySource({
    ...f.run,
    id: 'previous',
    input: { ...f.run.input, sessionContext: { ...f.run.input.sessionContext!, sections: [] } }
  });
  for (const receipt of [root, copy])
    await f.store.foldItemEvent(f.scope, 'session', {
      ...f.fold,
      itemId: itemId(receipt.callId),
      payload: { ...f.fold.payload, runId: 'previous', callId: receipt.callId, tool: receipt.tool }
    });
  const receipts = new Map([
    [root.callId, root],
    [copy.callId, copy]
  ]);
  const traces = new Map<string, unknown>([
    [root.callId, rootTrace],
    [copy.callId, copyTrace]
  ]);
  const getCall = vi.fn(async (runId: string, id: string) =>
    runId === 'previous' ? structuredClone(traces.get(id) ?? null) : null
  );
  const runs = {
    getRun: vi.fn(async () => structuredClone(f.run)),
    getHistorySource: vi.fn(async (id: string) =>
      id === 'previous' ? structuredClone(origin) : null
    ),
    readToolEvidence: vi.fn(async (runId: string, id: string) =>
      runId === 'previous' ? structuredClone(receipts.get(id) ?? null) : null
    ),
    listCalls: vi.fn(async () => []),
    revalidateSessionRun: vi.fn(async () => ({ ok: true as const }))
  };
  const memory = { readMaterials: vi.fn(async () => structuredClone(materials)) };
  const reader: SessionEvidenceReader = new SessionEvidenceReader({
    store: f.store,
    messages: { createContextReader: () => ({ getCall, getMessage: async () => null }) },
    authorizeSources: recordedHistoryAuthorizer(
      [{ owner: recordedResultKind('memory'), history: coreMemoryHistoryAuthority(() => memory) }],
      { runs, reader: () => reader }
    )
  });
  const historical = sessionToolEvidence([section])[0]!;
  const read = (signal?: AbortSignal) =>
    reader.readMany(
      f.run,
      [{ reference: historical.reference, digest: historical.digest }],
      signal
    );
  return {
    ...f,
    runs,
    origin,
    materials,
    memory,
    reader,
    read,
    historical,
    root,
    copy,
    rootTrace,
    copyTrace,
    section,
    receipts,
    traces,
    getCall,
    itemId
  };
}

describe('historical memory readback source lineage', () => {
  it.each(['legacy', 'native', 'observed', 'empty'])(
    'preserves canonical metadata indexes in history (%s)',
    async (format) => {
      const native = format !== 'legacy';
      const f = await fixture(native);
      const value = { part: 'index', rangeUnit: 'entries', offset: 0, calls: [], nextOffset: null };
      const copy: RunToolEvidence = {
        ...f.copy,
        arguments: { ...f.copy.arguments!, content: JSON.stringify({ part: 'index' }) },
        result: { ...f.copy.result, content: JSON.stringify(value) }
      };
      f.receipts.set(copy.callId, copy);
      f.copyTrace.invocation.arguments = copy.arguments!.content;
      const observation =
        format === 'observed'
          ? readObservation(copy.tool).observation!({ part: 'index' }, value)
          : format === 'empty'
            ? NO_RESULT_EVIDENCE
            : undefined;
      f.copyTrace.result = native
        ? {
            isError: false,
            value,
            ...(observation && { observation }),
            content: [{ type: 'text', text: JSON.stringify(value) }]
          }
        : value;
      f.section.text = JSON.stringify({
        traceReference: f.itemId(f.copy.callId),
        trace: f.copyTrace,
        truncated: false
      });
      f.run.input.sessionContext!.sections = [f.section];
      const guard = coreMemoryInputGuard(
        f.runs,
        () => f.memory,
        () => f.reader
      );
      const request = {
        runId: f.run.id,
        principal: f.run.input.principal!,
        scope: { tenantId: f.run.tenantId, workspaceId: f.run.workspaceId },
        sessionId: 'session',
        transcript: [{ role: 'user' as const, content: JSON.stringify([f.section]) }]
      };
      await guard.validate(request);
      expect(f.memory.readMaterials).not.toHaveBeenCalled();
      f.receipts.set(copy.callId, {
        ...copy,
        result: { ...copy.result, content: JSON.stringify({ ...value, content: 'injected' }) }
      });
      await expect(guard.validate(request)).rejects.toThrow();
    }
  );
  it('rejects untrusted metadata or extra content in a native read receipt', () => {
    const value = { text: 'original' };
    const block = { type: 'text', text: JSON.stringify(value) };
    const result = { isError: false, value, content: [block], observation: NO_RESULT_EVIDENCE };
    for (const change of [
      { observation: 'unexpected text' },
      { observation: ['a'.repeat(64)] },
      { extra: 'unexpected field' },
      { content: [block, block] },
      { value: { text: 'changed' } }
    ]) {
      const receipt = JSON.stringify({ outcome: 'succeeded', result: { ...result, ...change } });
      expect(() => sessionEvidenceReceiptValue(receipt)).toThrow(
        'memory_history_envelope_unsupported'
      );
    }
  });
  it('rechecks a diagnostic page against the failed call without granting successful evidence', async () => {
    const f = await fixture(true);
    const failed: RunToolEvidence = {
      callId: 'tool:failed',
      tool: 'project.process.run',
      arguments: { content: '{}', encoding: 'stored-json' },
      result: { content: 'Error: original failure', encoding: 'text' }
    };
    const readNativeToolFailure = vi.fn(async (): Promise<RunToolEvidence | null> =>
      structuredClone(failed)
    );
    const runs = { ...f.runs, readNativeToolFailure };
    const reader = agentRuntimeTools({
      store: runs,
      catalog: { describeCapability: () => null }
    }).find((tool) => tool.id === 'agent.result')!;
    const args = reader.schema.parse({ callId: 'failed', part: 'failure', maxCharacters: 14 });
    const page = await reader.run(args, f.run);
    const replay = (value: Record<string, unknown>) => {
      const ledger = {
        ...f.copy,
        arguments: { ...f.copy.arguments!, content: JSON.stringify(args) },
        result: { ...f.copy.result, content: JSON.stringify(value) }
      };
      f.receipts.set(ledger.callId, ledger);
      const result = {
        isError: false,
        content: [{ type: 'text', text: ledger.result.content }],
        value,
        observation: readObservation(f.copy.tool).observation!(args, value)
      };
      const content = JSON.stringify({ outcome: 'succeeded', result });
      const copy = {
        ...f.historical,
        arguments: ledger.arguments.content,
        content,
        digest: historyContentDigest(content)
      };
      return authorizeSessionEvidenceCopy(
        f.run,
        copy,
        { runs, reader: () => f.reader },
        () => true
      );
    };
    await expect(replay(page)).resolves.toBe('unsupported');
    await expect(replay({ ...page, outcome: 'succeeded' })).rejects.toThrow(
      'memory_lineage_copy_mismatch'
    );
    readNativeToolFailure.mockResolvedValueOnce(failed).mockResolvedValueOnce(null);
    await expect(replay(page)).rejects.toThrow('memory_lineage_changed');
    readNativeToolFailure.mockResolvedValue({ ...failed, tool: 'memory.read' });
    await expect(replay(page)).rejects.toThrow('memory_lineage_part_unavailable');
  });
  it.each([
    [false, 'receipt'],
    [false, 'arguments'],
    [true, 'receipt'],
    [true, 'arguments']
  ] as const)(
    'validates current readback pages through historical lineage (native=%s, part=%s)',
    async (native, part) => {
      const f = await fixture(native);
      const original = part === 'receipt' ? f.historical.content : f.historical.arguments;
      const parameters = {
        reference: f.historical.reference,
        digest: f.historical.digest,
        part,
        offset: 1,
        maxCharacters: 7,
        contentDigest: historyContentDigest(original)
      };
      const page = {
        reference: parameters.reference,
        digest: parameters.digest,
        part,
        contentDigest: parameters.contentDigest,
        offsetUnit: 'utf16-code-units',
        offset: 1,
        content: original.slice(1, 8),
        totalCharacters: original.length,
        nextOffset: 8 < original.length ? 8 : null
      };
      let receipt: RunToolEvidence = {
        callId: 'current-copy',
        tool: 'session.evidence.read',
        arguments: { content: JSON.stringify(parameters), encoding: 'stored-json' },
        result: { content: JSON.stringify(page), encoding: 'stored-json' }
      };
      const readOriginal = f.runs.readToolEvidence.getMockImplementation()!;
      f.runs.readToolEvidence.mockImplementation(async (runId, id) =>
        runId === f.run.id && id === receipt.callId
          ? structuredClone(receipt)
          : readOriginal(runId, id)
      );
      const request = () => ({
        runId: f.run.id,
        principal: f.run.input.principal!,
        scope: { tenantId: f.run.tenantId, workspaceId: f.run.workspaceId },
        sessionId: 'session',
        transcript: [
          {
            role: 'assistant' as const,
            content: '',
            toolCalls: [
              { id: receipt.callId, name: receipt.tool, arguments: receipt.arguments!.content }
            ]
          },
          {
            role: 'tool' as const,
            toolCallId: receipt.callId,
            toolName: receipt.tool,
            content: receipt.result.content
          }
        ]
      });
      const guard = coreMemoryInputGuard(
        f.runs,
        () => f.memory,
        () => f.reader
      );
      await guard.validate(request());
      // Even internally consistent transcript/ledger copies must match their source.
      for (const field of [
        'content',
        'contentDigest',
        'offsetUnit',
        'offset',
        'totalCharacters',
        'nextOffset'
      ]) {
        receipt = {
          ...receipt,
          result: { ...receipt.result, content: JSON.stringify({ ...page, [field]: 'forged' }) }
        };
        await expect(guard.validate(request())).rejects.toThrow('copy_mismatch');
      }
      receipt = {
        ...receipt,
        result: { ...receipt.result, content: JSON.stringify(page) },
        arguments: {
          ...receipt.arguments!,
          content: JSON.stringify({ ...parameters, contentDigest: 'stale' })
        }
      };
      await expect(guard.validate(request())).rejects.toThrow('digest_mismatch');
      receipt = {
        ...receipt,
        arguments: { ...receipt.arguments!, content: JSON.stringify(parameters) }
      };
      f.memory.readMaterials.mockResolvedValue({ ...f.materials, materials: [] });
      await expect(guard.validate(request())).rejects.toThrow();
      expect(receipt.result.content).toBe(JSON.stringify(page));
    }
  );
  it('does not leak an unreadable body through parser diagnostics', async () => {
    const f = await fixture();
    f.receipts.set(f.copy.callId, {
      ...f.copy,
      result: { content: 'PRIVATE_UNAUTHORIZED_TEXT', encoding: 'stored-json' }
    });
    await expect(f.read()).rejects.toThrow('memory_lineage_json_invalid');
  });
  it('rechecks membership before exposing a previously verified copy', async () => {
    const f = await fixture();
    await f.read();
    f.memory.readMaterials.mockClear();
    f.core.memberships.get('session|human|owner')!.status = 'removed';
    await expect(f.read()).rejects.toThrow('access_denied');
    expect(f.memory.readMaterials).not.toHaveBeenCalled();
  });
  it.each(['content', 'contentDigest', 'encoding', 'totalCharacters'] as const)(
    'rejects a ledger-consistent copy with mismatched %s',
    async (field) => {
      const f = await fixture();
      const value = JSON.parse(f.copy.result.content);
      value[field] = field === 'totalCharacters' ? 1 : 'forged';
      f.receipts.set(f.copy.callId, {
        ...f.copy,
        result: { content: JSON.stringify(value), encoding: 'stored-json' }
      });
      const trace = { ...f.copyTrace, result: value };
      f.traces.set(f.copy.callId, trace);
      const section = {
        ...f.section,
        text: JSON.stringify({ traceReference: f.historical.reference, trace, truncated: false })
      };
      f.run.input.sessionContext!.sections = [section];
      const evidence = sessionToolEvidence([section])[0]!;
      await expect(
        f.reader.readMany(f.run, [{ reference: evidence.reference, digest: evidence.digest }])
      ).rejects.toThrow('copy_mismatch');
      expect(f.memory.readMaterials).not.toHaveBeenCalled();
    }
  );
  it.each(['receipt', 'arguments'] as const)(
    'follows a Session %s copy through an earlier agent.result copy to its memory owner',
    async (part) => {
      const f = await fixture();
      const parameters = {
        reference: f.historical.reference,
        digest: f.historical.digest,
        part,
        offset: 0,
        maxCharacters: 9
      };
      const original = part === 'receipt' ? f.historical.content : f.historical.arguments;
      const value = {
        reference: f.historical.reference,
        digest: f.historical.digest,
        part,
        contentDigest: historyContentDigest(original),
        offsetUnit: 'utf16-code-units',
        offset: 0,
        content: original.slice(0, 9),
        totalCharacters: original.length,
        nextOffset: original.length > 9 ? 9 : null
      };
      const outer: RunToolEvidence = {
        callId: 'evidence-copy',
        tool: 'session.evidence.read',
        arguments: { content: JSON.stringify(parameters), encoding: 'recorded-json' },
        result: { content: JSON.stringify(value), encoding: 'stored-json' }
      };
      const trace = {
        runId: 'intermediate',
        callId: outer.callId,
        tool: outer.tool,
        outcome: 'succeeded',
        result: value,
        invocation: { id: outer.callId, name: outer.tool, arguments: outer.arguments!.content }
      };
      const section = {
        role: 'notice' as const,
        inputId: null,
        text: JSON.stringify({ traceReference: 'call:evidence-copy', trace, truncated: false })
      };
      const middle = {
        ...f.origin,
        id: 'intermediate',
        input: {
          ...f.origin.input,
          sessionContext: { ...f.origin.input.sessionContext!, sections: [f.section] }
        }
      };
      f.runs.getHistorySource.mockImplementation(async (id) =>
        id === 'intermediate'
          ? structuredClone(middle)
          : id === 'previous'
            ? structuredClone(f.origin)
            : null
      );
      const readOriginal = f.runs.readToolEvidence.getMockImplementation()!;
      f.runs.readToolEvidence.mockImplementation(async (runId, callId) =>
        runId === 'intermediate' && callId === outer.callId
          ? structuredClone(outer)
          : readOriginal(runId, callId)
      );
      const getOriginal = f.getCall.getMockImplementation()!;
      f.getCall.mockImplementation(async (runId, callId) =>
        runId === 'intermediate' && callId === outer.callId
          ? structuredClone(trace)
          : getOriginal(runId, callId)
      );
      await f.store.foldItemEvent(f.scope, 'session', {
        ...f.fold,
        itemId: 'call:evidence-copy',
        payload: {
          ...f.fold.payload,
          runId: 'intermediate',
          callId: outer.callId,
          tool: outer.tool
        }
      });
      f.run.input.sessionContext!.sections = [section];
      const evidence = sessionToolEvidence([section])[0]!;
      const read = () =>
        f.reader.readMany(f.run, [{ reference: evidence.reference, digest: evidence.digest }]);
      expect(await read()).toEqual([evidence]);
      f.memory.readMaterials.mockRejectedValue(new Error('memory_revoked'));
      await expect(read()).rejects.toThrow('memory_revoked');
    }
  );

  it.each(['cycle', 'depth'] as const)(
    'refuses %s before recursively reading a source',
    async (kind) => {
      const f = await fixture();
      const ancestry =
        kind === 'cycle'
          ? [JSON.stringify(['tenant', 'session', 'previous', f.copy.callId])]
          : Array.from({ length: 8 }, (_, index) => String(index));
      await expect(
        f.reader.readDependency(
          f.run,
          { runId: 'previous', callId: f.copy.callId },
          undefined,
          ancestry
        )
      ).rejects.toThrow(kind === 'cycle' ? 'lineage_cycle' : 'lineage_depth_exceeded');
      expect(f.memory.readMaterials).not.toHaveBeenCalled();
    }
  );

  it('rejects original item changes during source authorization even if the copy remains visible', async () => {
    const f = await fixture();
    f.memory.readMaterials.mockImplementationOnce(async () => {
      await f.store.foldItemEvent(f.scope, 'session', {
        ...f.fold,
        itemId: f.itemId(f.root.callId),
        throughSeq: 10,
        payload: {
          ...f.fold.payload,
          runId: 'previous',
          callId: f.root.callId,
          tool: 'memory.read',
          sourceInputSeq: 2
        }
      });
      return f.materials;
    });
    await expect(f.read()).rejects.toThrow('changed_or_unavailable');
  });
  it.each([
    { native: false, part: 'result' as const },
    { native: true, part: 'result' as const },
    { native: false, part: 'arguments' as const },
    { native: true, part: 'arguments' as const }
  ])(
    'verifies an exact native=$native $part copy whose original is outside the selected snapshot',
    async ({ native, part }) => {
      const f = await fixture(native, part);
      expect(sessionToolEvidence(f.run.input.sessionContext!.sections)).toHaveLength(1);
      const before = f.historical.content;
      expect(await f.read()).toEqual([f.historical]);
      expect(f.historical.content).toBe(before);
      expect(f.runs.readToolEvidence.mock.calls.some(([, id]) => id === 'old-provider-alias')).toBe(
        false
      );
      expect(f.memory.readMaterials).toHaveBeenCalled();
      const guard = coreMemoryInputGuard(
        f.runs,
        () => f.memory,
        () => f.reader
      );
      const request = {
        runId: f.run.id,
        principal: f.run.input.principal!,
        scope: { tenantId: 'tenant', workspaceId: 'workspace' },
        sessionId: 'session',
        transcript: [{ role: 'user' as const, content: JSON.stringify([f.section]) }]
      };
      await guard.validate(request);
      f.memory.readMaterials.mockRejectedValue(new Error('memory_revoked'));
      await expect(guard.validate(request)).rejects.toThrow('memory_revoked');
    }
  );
  it.each(['body', 'revision', 'delete', 'origin', 'principal', 'copy', 'cancel'] as const)(
    'rejects %s changes while tracing a copy',
    async (kind) => {
      const f = await fixture();
      if (kind === 'body')
        f.memory.readMaterials.mockResolvedValue({ ...f.materials, materials: [] });
      if (kind === 'revision')
        f.memory.readMaterials.mockResolvedValue({
          ...f.materials,
          materials: [
            {
              ...f.materials.materials[0]!,
              source: { ...f.materials.materials[0]!.source, revision: '2' }
            }
          ]
        });
      if (kind === 'delete') f.receipts.delete(f.root.callId);
      if (kind === 'origin')
        f.runs.getHistorySource.mockResolvedValue({ ...f.origin, tenantId: 'foreign' });
      if (kind === 'copy')
        f.receipts.set(f.copy.callId, {
          ...f.copy,
          result: { content: '{}', encoding: 'stored-json' }
        });
      if (kind === 'principal') {
        const principal = { ...f.origin.input.principal!, tenantId: 'foreign' };
        f.runs.getHistorySource.mockResolvedValue({
          ...f.origin,
          input: { ...f.origin.input, principal },
          binding: { ...f.origin.binding!, principal }
        });
      }
      const controller = new AbortController();
      if (kind === 'cancel') controller.abort(new Error('cancelled'));
      await expect(f.read(controller.signal)).rejects.toThrow();
    }
  );
  it('does not let a visible copy bypass the original item audience', async () => {
    const f = await fixture();
    await f.store.foldItemEvent(f.scope, 'session', {
      ...f.fold,
      itemId: f.itemId(f.root.callId),
      throughSeq: 10,
      audience: 'owner',
      payload: {
        ...f.fold.payload,
        runId: 'previous',
        callId: f.root.callId,
        tool: 'memory.read',
        sourceInputSeq: 0
      }
    });
    // The current adoption floor must apply to the source, not only the newer copy.
    f.run.input.sessionContext!.sourceInputSeq = 1;
    await expect(f.read()).rejects.toThrow('access_denied');
    expect(f.memory.readMaterials).not.toHaveBeenCalled();
  });
  it('rejects native rendering that contains additional unverified text', async () => {
    const f = await fixture(true);
    const changed = structuredClone(f.rootTrace);
    changed.result = {
      ...changed.result,
      content: [{ type: 'text', text: 'unverified extra material' }]
    };
    f.traces.set(f.root.callId, changed);
    await expect(f.read()).rejects.toThrow('unsupported');
  });
  it('detects ledger erasure during the current source authorization', async () => {
    const f = await fixture();
    f.memory.readMaterials.mockImplementationOnce(async () => {
      f.receipts.delete(f.root.callId);
      return f.materials;
    });
    await expect(f.read()).rejects.toThrow('lineage_changed');
  });
});
