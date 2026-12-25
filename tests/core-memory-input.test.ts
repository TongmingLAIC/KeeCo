import { recordedResultKind } from './helpers/recorded-results.js';
import { describe, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { AgentContextService, agentContextConfigSchema } from '@keeco/agent-context';
import {
  historyContentDigest,
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  nativeToolReceiptLocator,
  buildExecutionBinding,
  sessionContextTranscript,
  type RunAuthoritySnapshot,
  type RunStore,
  type RunToolEvidence
} from '@keeco/agent-runtime';
import {
  coreMemoryInputGuard,
  budgetedRunResultView,
  authorizeSessionEvidenceCopy,
  NativeAgentTools,
  SessionEvidenceReader,
  coreMemoryHistoryAuthority,
  recordedHistoryAuthorizer
} from '@keeco/execution-plane';
import { memoryMaterialDigest, type ResourceMemoryMaterials } from '@keeco/memory';
import { evidenceFixture } from './fixtures/session-evidence.js';
import { agentRuntimeTools } from '@keeco/plugins/sessions';

async function fixture() {
  const f = await evidenceFixture();
  f.run.status = 'running';
  const material: ResourceMemoryMaterials = {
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
          digest: memoryMaterialDigest('original')
        },
        text: 'original',
        label: 'memory',
        visibility: 'resource',
        form: 'original',
        mediaType: 'text/plain'
      }
    ]
  };
  const evidence: RunToolEvidence = {
    callId: 'canonical',
    tool: 'memory.read',
    arguments: { content: '{}', encoding: 'recorded-json' },
    result: { content: JSON.stringify(material), encoding: 'text' }
  };
  const memory = { readMaterials: vi.fn(async () => structuredClone(material)) };
  const authority = () =>
    structuredClone<RunAuthoritySnapshot>({
      id: f.run.id,
      tenantId: f.run.tenantId,
      workspaceId: f.run.workspaceId,
      status: f.run.status,
      input: f.run.input,
      binding: { principal: f.run.binding!.principal },
      bindingProof: JSON.stringify(f.run.binding),
      executionKind: 'harness',
      leaseGeneration: 1
    });
  const runs = {
    getRun: vi.fn(async () => structuredClone(f.run)),
    getRunAuthority: vi.fn(async (): Promise<RunAuthoritySnapshot | null> => authority()),
    readToolEvidence: vi.fn(async (_runId: string, id: string): Promise<RunToolEvidence | null> =>
      ['alias', 'canonical'].includes(id) ? structuredClone(evidence) : null
    ),
    revalidateSessionRun: vi.fn<NonNullable<RunStore['revalidateSessionRun']>>(async () => ({
      ok: true as const
    })),
    listCalls: vi.fn(async () => [])
  };
  const history = { readMany: vi.fn(async () => []) };
  const guard = coreMemoryInputGuard(
    runs,
    () => memory,
    () => history
  );
  const request = {
    runId: f.run.id,
    principal: f.run.input.principal!,
    scope: { tenantId: f.run.tenantId, workspaceId: f.run.workspaceId },
    sessionId: 'session',
    transcript: [
      {
        role: 'assistant' as const,
        content: '',
        toolCalls: [{ id: 'alias', name: 'memory.read', arguments: '{}' }]
      },
      {
        role: 'tool' as const,
        toolName: 'memory.read',
        toolCallId: 'alias',
        content: evidence.result.content
      }
    ]
  };
  return { ...f, material, evidence, memory, runs, history, guard, request, authority };
}

describe('memory input source guard', () => {
  it('checks ordered index receipts in batches and rejects a changed second read', async () => {
    const f = await fixture();
    f.run.input.sessionContext!.sections = [];
    const entries = ['a', 'b'].map((id, offset) => ({
      callId: 'tool:' + id,
      tool: 'agent.result',
      arguments: {
        content: JSON.stringify({ part: 'index', offset }),
        encoding: 'stored-json' as const
      },
      result: {
        content: JSON.stringify({
          part: 'index',
          rangeUnit: 'entries',
          calls: [],
          offset,
          nextOffset: null
        }),
        encoding: 'stored-json' as const
      }
    }));
    const read = vi.fn(
      async (_run: string, _ids: readonly string[]): Promise<RunToolEvidence[] | null> =>
        structuredClone(entries)
    );
    const guard = coreMemoryInputGuard(
      { ...f.runs, readNativeToolEvidenceBatch: read },
      () => f.memory,
      () => f.history
    );
    const request = {
      ...f.request,
      transcript: entries.flatMap((entry) => {
        const id = entry.callId.slice(5);
        return [
          {
            role: 'assistant' as const,
            content: '',
            toolCalls: [{ id, name: entry.tool, arguments: entry.arguments.content }]
          },
          {
            role: 'tool' as const,
            toolName: entry.tool,
            toolCallId: id,
            content: entry.result.content
          }
        ];
      })
    };
    await guard.validate(request);
    expect(f.runs.getRunAuthority).toHaveBeenCalledTimes(2);
    expect(f.runs.revalidateSessionRun).toHaveBeenCalledTimes(2);
    expect(f.runs.getRun).not.toHaveBeenCalled();
    expect(read.mock.calls).toEqual([
      [request.runId, ['a', 'b']],
      [request.runId, ['tool:a', 'tool:b']]
    ]);
    expect(f.runs.readToolEvidence).not.toHaveBeenCalled();
    read.mockResolvedValueOnce(entries).mockResolvedValueOnce(entries.slice(1));
    await expect(guard.validate(request)).rejects.toThrow('core_memory_input_evidence_changed');
    read.mockResolvedValueOnce(null);
    await expect(guard.validate(request)).rejects.toThrow('core_memory_input_evidence_unavailable');
    expect(f.runs.readToolEvidence).toHaveBeenCalledWith(request.runId, 'a');
    request.transcript[1]!.content = '{}';
    await expect(guard.validate(request)).rejects.toThrow('core_memory_input_evidence_mismatch');
  });

  it('rejects stale or missing authority and revoked membership without a full-read fallback', async () => {
    const f = await fixture();
    f.run.input.sessionContext!.sections = [];
    const request = { ...f.request, transcript: [] };
    const snapshot = f.authority();
    for (const changed of [
      { ...snapshot, bindingProof: 'different binding' },
      { ...snapshot, leaseGeneration: 2 },
      {
        ...snapshot,
        input: {
          ...snapshot.input,
          sessionContext: { ...snapshot.input.sessionContext!, sections: [f.section] }
        }
      },
      null
    ]) {
      f.runs.getRunAuthority.mockResolvedValueOnce(snapshot).mockResolvedValueOnce(changed);
      await expect(f.guard.validate(request)).rejects.toThrow('core_memory_input_context_changed');
    }
    f.runs.getRunAuthority.mockResolvedValueOnce(null);
    await expect(f.guard.validate(request)).rejects.toThrow('core_memory_input_context_mismatch');
    f.runs.revalidateSessionRun
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, reason: 'revoked', message: 'revoked' });
    await expect(f.guard.validate(request)).rejects.toThrow('session_authorization_revoked');
    expect(f.runs.getRun).not.toHaveBeenCalled();
  });

  it('accepts renewed local proofs for historical copies while retaining live source authorization', async () => {
    const f = await fixture();
    await f.store.foldItemEvent(f.scope, 'session', {
      ...f.fold,
      itemId: 'native-call:previous:receipt'
    });
    f.run.input.sessionContext!.sections[0]!.text = f.section.text.replace(
      'call:previous:receipt',
      'native-call:previous:receipt'
    );
    const principal = {
      ...f.run.input.principal!,
      localOwnerAuthentication: {
        kind: 'local-owner' as const,
        ownerId: 'owner',
        deviceId: 'device',
        proof: {
          kind: 'loopback' as const,
          channel: 'trusted-host' as const,
          verifiedAt: new Date(0).toISOString()
        }
      }
    };
    f.run.input.principal = principal;
    f.run.binding = { ...f.run.binding!, principal };
    const current = structuredClone(f.run);
    current.id = 'next';
    current.input.principal = {
      ...principal,
      localOwnerAuthentication: {
        ...principal.localOwnerAuthentication,
        proof: {
          ...principal.localOwnerAuthentication.proof,
          verifiedAt: new Date(1).toISOString()
        }
      }
    };
    current.binding = { ...current.binding!, principal: current.input.principal };
    const read = () => f.reader.readCallResult(f.run, { callId: 'receipt' }, undefined, current);
    expect(await read()).toMatchObject({ sourceRunId: 'previous', historical: true });
    f.authorizeSource.mockResolvedValue(false);
    await expect(read()).rejects.toThrow('session_evidence_source_denied');
    f.authorizeSource.mockResolvedValue(true);
    // The owner and device are sealed: a Run carrying another one is a new principal.
    const authenticated = current.input.principal!.localOwnerAuthentication!;
    const principalOf = current.input.principal!;
    const seal = (localOwnerAuthentication: typeof authenticated) => {
      const sealed = { ...principalOf, localOwnerAuthentication };
      current.input.principal = sealed;
      current.binding = { ...current.binding!, principal: sealed };
    };
    for (const changed of [
      { ...authenticated, ownerId: 'changed' },
      { ...authenticated, deviceId: 'changed' }
    ]) {
      seal(changed);
      await expect(read()).rejects.toThrow('session_evidence_access_denied');
    }
  });

  it('routes historical copies to their original domain before replaying source authorization', async () => {
    const f = await fixture();
    const parameters = { callId: 'receipt', part: 'result' };
    const value = await f.reader.readCallResult(f.run, parameters);
    const ledger: RunToolEvidence = {
      callId: 'copy',
      tool: 'agent.result',
      arguments: { content: JSON.stringify(parameters), encoding: 'stored-json' },
      result: { content: JSON.stringify(value), encoding: 'stored-json' }
    };
    const { sessionToolEvidence, runHistorySource } = await import('@keeco/agent-runtime');
    const [copy] = sessionToolEvidence([
      {
        role: 'notice',
        inputId: null,
        text: JSON.stringify({
          traceReference: 'call:copy',
          trace: {
            runId: f.run.id,
            callId: 'copy',
            tool: 'agent.result',
            outcome: 'succeeded',
            result: value,
            invocation: { id: 'copy', name: 'agent.result', arguments: ledger.arguments!.content }
          }
        })
      }
    ]);
    const replay = vi.fn(async () => value);
    const reader = { readCallResult: replay, readDependency: vi.fn() };
    const ports = {
      runs: {
        getHistorySource: async () => runHistorySource(f.run),
        readToolEvidence: async () => structuredClone(ledger)
      },
      reader: () => reader
    };
    expect(
      await authorizeSessionEvidenceCopy(f.run, copy!, ports, (tool) => tool === 'memory.read')
    ).toBe('unsupported');
    expect(replay).not.toHaveBeenCalled();
    expect(
      await authorizeSessionEvidenceCopy(f.run, copy!, ports, (tool) => tool === 'office.use')
    ).toBe(true);
    expect(replay).toHaveBeenCalledOnce();
    replay.mockRejectedValueOnce(new Error('source_revoked'));
    await expect(
      authorizeSessionEvidenceCopy(f.run, copy!, ports, (tool) => tool === 'office.use')
    ).rejects.toThrow('source_revoked');
  });

  it('reauthorizes a historical result before the next model request instead of searching the current run', async () => {
    const f = await fixture();
    const parameters = { callId: 'receipt', part: 'result' };
    const copy = await f.reader.readCallResult(f.run, parameters);
    expect(copy).toMatchObject({ sourceRunId: 'previous', historical: true, nextOffset: 4096 });
    let receipt: RunToolEvidence = {
      callId: 'copy',
      tool: 'agent.result',
      arguments: { content: JSON.stringify(parameters), encoding: 'stored-json' },
      result: { content: JSON.stringify(copy), encoding: 'stored-json' }
    };
    f.runs.readToolEvidence.mockImplementation(async (_run, id) =>
      id === 'copy' ? receipt : null
    );
    f.request.transcript = [
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'copy', name: 'agent.result', arguments: receipt.arguments!.content }]
      },
      {
        role: 'tool',
        toolName: 'agent.result',
        toolCallId: 'copy',
        content: receipt.result.content
      }
    ];
    const guard = coreMemoryInputGuard(
      f.runs,
      () => f.memory,
      () => f.reader
    );
    await guard.validate(f.request);
    const original = receipt.result.content;
    receipt = {
      ...receipt,
      result: { ...receipt.result, content: JSON.stringify({ ...copy, sourceRunId: 'unrelated' }) }
    };
    f.request.transcript[1]!.content = receipt.result.content;
    await expect(guard.validate(f.request)).rejects.toThrow('core_memory_input_copy_mismatch');
    receipt = { ...receipt, result: { ...receipt.result, content: original } };
    f.request.transcript[1]!.content = original;
    f.authorizeSource.mockResolvedValue(false);
    await expect(guard.validate(f.request)).rejects.toThrow('session_evidence_source_denied');
  });

  it('accepts canonical metadata indexes but rejects content hidden in an index', async () => {
    const f = await fixture();
    const value = { part: 'index', rangeUnit: 'entries', offset: 0, calls: [], nextOffset: null };
    let receipt: RunToolEvidence = {
      callId: 'index',
      tool: 'agent.result',
      arguments: { content: '{"part":"index"}', encoding: 'stored-json' },
      result: { content: JSON.stringify(value), encoding: 'stored-json' }
    };
    f.runs.readToolEvidence.mockImplementation(async (_run, id) =>
      id === 'index' ? structuredClone(receipt) : null
    );
    const request = () => ({
      ...f.request,
      transcript: [
        {
          role: 'assistant' as const,
          content: '',
          toolCalls: [{ id: 'index', name: 'agent.result', arguments: receipt.arguments!.content }]
        },
        {
          role: 'tool' as const,
          toolName: 'agent.result',
          toolCallId: 'index',
          content: receipt.result.content
        }
      ]
    });
    await f.guard.validate(request());
    expect(f.memory.readMaterials).not.toHaveBeenCalled();
    for (const invalid of [
      { ...value, content: 'hidden memory' },
      {
        ...value,
        calls: [
          {
            callId: 'id',
            tool: 'memory.read',
            recordedAt: '2026-10-22T00:00:00.000Z',
            goalEvidenceEligible: true,
            content: 'hidden memory'
          }
        ]
      },
      { ...value, nextOffset: 1 }
    ]) {
      receipt = { ...receipt, result: { ...receipt.result, content: JSON.stringify(invalid) } };
      await expect(f.guard.validate(request())).rejects.toThrow();
    }
    receipt = { ...receipt, result: { ...receipt.result, content: JSON.stringify(value) } };
    const forged = request();
    forged.transcript[1]!.content = JSON.stringify({ ...value, content: 'forged' });
    await expect(f.guard.validate(forged)).rejects.toThrow('evidence_mismatch');
  });
  it.each(['pairs', 'container'] as const)(
    'refuses unsupported cross-Run memory readback lineage in %s',
    async (placement) => {
      const f = await fixture();
      const trace = {
        ...f.trace,
        tool: 'agent.result',
        invocation: {
          ...f.trace.invocation,
          name: 'agent.result',
          arguments: JSON.stringify({ callId: 'alias' })
        }
      };
      const section = {
        ...f.section,
        text: JSON.stringify({ traceReference: f.fold.itemId, trace, truncated: false })
      };
      f.run.input.sessionContext!.sections = [section];
      const transcript =
        placement === 'pairs'
          ? sessionContextTranscript([section])
          : [{ role: 'user' as const, content: JSON.stringify([section]) }];
      await expect(f.guard.validate({ ...f.request, transcript })).rejects.toThrow(
        'historical_copy_unsupported'
      );
    }
  );
  it('rejects a known truncated memory trace instead of letting it become opaque history text', async () => {
    const f = await fixture();
    const trace = {
      ...f.trace,
      tool: 'memory.read',
      invocation: { ...f.trace.invocation, name: 'memory.read', arguments: '{}' }
    };
    const section = {
      ...f.section,
      text: JSON.stringify({ traceReference: f.fold.itemId, trace, truncated: true })
    };
    f.run.input.sessionContext!.sections = [section];
    await expect(
      f.guard.validate({ ...f.request, transcript: sessionContextTranscript([section]) })
    ).rejects.toThrow('history_unverifiable');
  });
  it('routes memory evidence to its owner alone', async () => {
    const f = await fixture();
    const other = vi.fn(async () => []);
    const route = recordedHistoryAuthorizer(
      [
        { owner: recordedResultKind('office'), history: other },
        { owner: recordedResultKind('memory'), history: coreMemoryHistoryAuthority(() => f.memory) }
      ],
      { runs: f.runs, reader: () => undefined }
    );
    expect(
      await route(f.run, [
        {
          ...f.evidence,
          reference: 'source',
          runId: 'previous',
          toolCallId: 'call',
          digest: 'digest',
          arguments: '{}',
          content: JSON.stringify({
            outcome: 'succeeded',
            result: { text: JSON.stringify(f.material) }
          })
        }
      ])
    ).toEqual([true]);
    expect(other).not.toHaveBeenCalled();
  });
  it('stops a real queued full-history model call after memory is revoked, retaining the successful tool receipt', async () => {
    const f = await fixture();
    const store = new InMemoryRunStore();
    vi.spyOn(store, 'revalidateSessionRun').mockResolvedValue({ ok: true });
    const composer = new AgentContextService(
      new Context(),
      agentContextConfigSchema.parse({ strategy: 'full' })
    );
    composer.addInputGuard(
      coreMemoryInputGuard(
        store,
        () => f.memory,
        () => undefined
      )
    );
    const target = new NativeAgentTools({ store, memory: () => f.memory });
    const generate = vi.fn(async () => ({
      content: null,
      toolCalls: [{ id: 'memory-call', name: 'memory.read', arguments: '{}' }]
    }));
    const principal = f.run.input.principal!;
    const options = {
      store,
      scope: f.request.scope,
      authority: 'test',
      context: composer,
      targets: [new LocalTrustedTarget({ id: 'test', generate }, []), target],
      resolver: {
        async resolveForSubmission() {
          return {
            ok: true as const,
            binding: buildExecutionBinding({
              principal,
              agent: null,
              model: null,
              tools: [
                {
                  capability: 'memory.read',
                  capabilityVersion: '1.0.0',
                  plugin: null,
                  operations: []
                }
              ],
              skills: [],
              budget: { maxCalls: 20, maxAttemptsPerCall: 1, runDeadlineMs: 60000 },
              compilerVersion: 'test/v1',
              targetRequirements: {
                networkPolicy: null,
                deploymentTarget: null,
                sandboxProvider: null
              }
            })
          };
        }
      },
      revalidator: {
        async revalidateForDispatch() {
          return { ok: true as const };
        }
      }
    };
    try {
      const service = new AgentRunService(options);
      const submitted = await service.submit(
        { idempotencyKey: 'full-memory', prompt: 'read memory', tools: ['memory.read'] },
        { principal, sessionContext: { ...f.run.input.sessionContext!, sections: [] } }
      );
      if (submitted.outcome === 'refused') throw new Error(submitted.reason);
      await service.dispatchAll(1);
      await service.dispatchAll(1);
      const calls = await store.listCalls(submitted.run.id);
      expect(calls.filter((call) => call.kind === 'model')).toHaveLength(2);
      const original = calls.find((call) => call.kind === 'tool')!;
      expect(original.status).toBe('succeeded');
      f.memory.readMaterials.mockRejectedValue(new Error('memory_revoked'));
      await new AgentRunService(options).dispatchAll();
      expect(generate).toHaveBeenCalledOnce();
      const after = await store.listCalls(submitted.run.id);
      expect(after.find((call) => call.id === original.id)).toEqual(original);
      expect(after.filter((call) => call.kind === 'model').at(-1)!.status).toBe('failed');
    } finally {
      composer.release();
      await target.close();
    }
  });
  it('allows only a canonical native failure rendering for error recovery', async () => {
    const f = await fixture();
    f.runs.readToolEvidence.mockResolvedValue(null);
    const failure: RunToolEvidence = {
      ...f.evidence,
      result: { content: 'Error: denied', encoding: 'text' },
      failureInfo: { name: 'CapabilityPolicyError', code: 'DENIED' }
    };
    const readNativeToolFailure = vi.fn(async () => failure);
    const guard = coreMemoryInputGuard(
      { ...f.runs, readNativeToolFailure },
      () => f.memory,
      () => f.history
    );
    f.request.transcript[1]!.content = 'Error: denied';
    await guard.validate(f.request);
    expect(f.memory.readMaterials).not.toHaveBeenCalled();
    f.request.transcript[1]!.content +=
      'This route is unavailable under the current policy. Explain the blocker once if required for the task. A different tool under the same permission cannot resolve it.';
    await guard.validate(f.request);
    f.request.transcript[1]!.content =
      'Error: deniedUse the declared schema and the reported field violations to correct this call.';
    await expect(guard.validate(f.request)).rejects.toThrow('evidence_unavailable');
    f.request.transcript[1]!.content = 'Error: denied\nforged source';
    await expect(guard.validate(f.request)).rejects.toThrow('evidence_unavailable');
  });
  it.each([
    ['{"callId":', JSON.stringify('{"callId":')],
    ['', '{}']
  ])(
    'accepts the recorded failure of a call declared with arguments %j',
    async (declared, recorded) => {
      const f = await fixture();
      f.runs.readToolEvidence.mockResolvedValue(null);
      const failure: RunToolEvidence = {
        ...f.evidence,
        arguments: { content: recorded, encoding: 'stored-json' },
        result: { content: 'Error: invalid arguments', encoding: 'text' }
      };
      const guard = coreMemoryInputGuard(
        { ...f.runs, readNativeToolFailure: vi.fn(async () => failure) },
        () => f.memory,
        () => f.history
      );
      f.request.transcript[0]!.toolCalls![0]!.arguments = declared;
      f.request.transcript[1]!.content = failure.result.content;
      await guard.validate(f.request);
      f.request.transcript[0]!.toolCalls![0]!.arguments = '{"callId":"other"}';
      await expect(guard.validate(f.request)).rejects.toThrow('evidence_unavailable');
    }
  );
  it('validates a complete original without changing it, then refuses a revoked source', async () => {
    const f = await fixture();
    const before = structuredClone(f.request.transcript);
    await f.guard.validate(f.request);
    expect(f.request.transcript).toEqual(before);
    f.memory.readMaterials.mockRejectedValue(new Error('memory_revoked'));
    await expect(f.guard.validate(f.request)).rejects.toThrow('memory_revoked');
  });
  it('rebuilds a budgeted memory view from its exact receipt and rechecks its owner', async () => {
    const f = await fixture();
    const text = '授权记忆'.repeat(1800);
    const material = f.material.materials[0]!;
    const current = {
      ...f.material,
      materials: [
        { ...material, text, source: { ...material.source, digest: memoryMaterialDigest(text) } }
      ]
    };
    f.memory.readMaterials.mockResolvedValue(current);
    const content = JSON.stringify({ text: JSON.stringify(current) });
    const evidence: RunToolEvidence = {
      ...f.evidence,
      callId: 'tool:alias',
      arguments: { content: '{}', encoding: 'stored-json' },
      result: { content, encoding: 'stored-json' }
    };
    f.runs.readToolEvidence.mockResolvedValue(evidence);
    const result = f.request.transcript[1]!;
    const view = budgetedRunResultView(evidence)!;
    result.content = view;
    await expect(f.guard.validate(f.request)).rejects.toThrow(
      'core_memory_input_evidence_mismatch'
    );
    f.run.binding = { ...f.run.binding!, sessionContinuityVersion: 1 };
    await f.guard.validate(f.request);
    result.content = view + ' ';
    await expect(f.guard.validate(f.request)).rejects.toThrow(
      'core_memory_input_evidence_mismatch'
    );
    result.content = view;
    f.memory.readMaterials.mockRejectedValue(new Error('memory_revoked'));
    await expect(f.guard.validate(f.request)).rejects.toThrow('memory_revoked');
  });
  it('checks the canonical memory result with its exact native receipt locator', async () => {
    const f = await fixture();
    const content = JSON.stringify({ text: JSON.stringify(f.material) });
    f.runs.readToolEvidence.mockResolvedValue({
      ...f.evidence,
      callId: 'tool:alias',
      arguments: { content: '{}', encoding: 'stored-json' },
      result: { content, encoding: 'stored-json' }
    });
    f.request.transcript[1]!.content = content + nativeToolReceiptLocator('alias');
    await f.guard.validate(f.request);
    f.request.transcript[1]!.content = content + nativeToolReceiptLocator('another-call');
    await expect(f.guard.validate(f.request)).rejects.toThrow(
      'core_memory_input_evidence_mismatch'
    );
  });
  it.each(['scope', 'pair', 'receipt', 'ledger', 'revision'] as const)(
    'rejects %s mismatch',
    async (kind) => {
      const f = await fixture();
      if (kind === 'scope') f.request.scope.tenantId = 'foreign';
      if (kind === 'pair') f.request.transcript[0]!.toolCalls = [];
      if (kind === 'receipt') f.request.transcript[1]!.content += 'forged';
      if (kind === 'ledger') f.runs.readToolEvidence.mockResolvedValue(null);
      if (kind === 'revision')
        f.memory.readMaterials.mockResolvedValue({
          ...f.material,
          materials: [
            {
              ...f.material.materials[0]!,
              source: { ...f.material.materials[0]!.source, revision: '2' }
            }
          ]
        });
      await expect(f.guard.validate(f.request)).rejects.toThrow();
    }
  );
  it('revalidates copied agent.result pages against the original canonical receipt', async () => {
    const f = await fixture();
    const content = f.evidence.result.content;
    const copy = {
      callId: 'canonical',
      tool: 'memory.read',
      part: 'result',
      contentDigest: historyContentDigest(content),
      encoding: 'text',
      rangeUnit: 'utf16-code-units',
      offset: 0,
      content: content.slice(0, 7),
      totalCharacters: content.length,
      nextOffset: 7
    };
    const receipt: RunToolEvidence = {
      callId: 'copy',
      tool: 'agent.result',
      arguments: {
        content: JSON.stringify({ callId: 'alias', maxCharacters: 7 }),
        encoding: 'stored-json'
      },
      result: { content: JSON.stringify(copy), encoding: 'stored-json' }
    };
    const original = f.runs.readToolEvidence.getMockImplementation()!;
    f.runs.readToolEvidence.mockImplementation(async (runId, id) =>
      id === 'copy' ? receipt : original(runId, id)
    );
    f.request.transcript = [
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'copy', name: 'agent.result', arguments: receipt.arguments!.content }]
      },
      {
        role: 'tool',
        toolName: 'agent.result',
        toolCallId: 'copy',
        content: receipt.result.content
      }
    ];
    await f.guard.validate(f.request);
    f.memory.readMaterials.mockResolvedValue({ ...f.material, materials: [] });
    await expect(f.guard.validate(f.request)).rejects.toThrow('source_changed_or_denied');
  });
  it('validates default project result pages and previously recorded full results', async () => {
    const f = await fixture();
    const content = '字😀x'.repeat(2432);
    const source: RunToolEvidence = {
      callId: 'tool:project-read',
      tool: 'workspace.files.read',
      arguments: null,
      result: { content, encoding: 'text' }
    };
    f.runs.readToolEvidence.mockImplementation(async (_run, id) =>
      id === source.callId ? source : null
    );
    const tool = agentRuntimeTools({
      store: f.runs,
      catalog: { describeCapability: () => null }
    }).find((tool) => tool.id === 'agent.result')!;
    const validate = (parameters: Record<string, unknown>, page: Record<string, unknown>) => {
      const args = JSON.stringify(parameters);
      const receipt: RunToolEvidence = {
        callId: 'copy',
        tool: 'agent.result',
        arguments: { content: args, encoding: 'recorded-json' },
        result: { content: JSON.stringify(page), encoding: 'stored-json' }
      };
      f.runs.readToolEvidence.mockImplementation(async (_run, id) =>
        id === receipt.callId ? receipt : id === source.callId ? source : null
      );
      return f.guard.validate({
        ...f.request,
        transcript: [
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'copy', name: 'agent.result', arguments: args }]
          },
          {
            role: 'tool',
            toolName: 'agent.result',
            toolCallId: 'copy',
            content: receipt.result.content
          }
        ]
      });
    };
    const parameters = { callId: source.callId, part: 'result' };
    const page = await tool.run(tool.schema.parse(parameters), f.run);
    expect(page).toMatchObject({
      offset: 0,
      content: content.slice(0, 4096),
      totalCharacters: 9728,
      nextOffset: 4096
    });
    await validate(parameters, page);
    const next = { ...parameters, offset: page.nextOffset };
    const second = await tool.run(tool.schema.parse(next), f.run);
    expect(second).toMatchObject({
      offset: 4096,
      content: content.slice(4096, 8192),
      nextOffset: 8192
    });
    await validate(next, second);
    await validate(parameters, { ...page, content, nextOffset: null });
    for (const changed of [
      { ...page, content: 'x' + content.slice(1, 4096) },
      { ...page, nextOffset: null },
      { ...page, content: content.slice(0, 4097), nextOffset: 4097 },
      { ...page, content: content.slice(0, -1), nextOffset: null }
    ]) {
      await expect(validate(parameters, changed)).rejects.toThrow(
        'core_memory_input_copy_mismatch'
      );
    }
  });
  it('accepts a genuine failure page on the next model turn but refuses erased or relabeled failures', async () => {
    const f = await fixture();
    const failure: RunToolEvidence = {
      callId: 'tool:failed',
      tool: 'project.process.run',
      arguments: { content: '{}', encoding: 'stored-json' },
      result: { content: 'Error: failed\n字😀'.repeat(1000), encoding: 'text' }
    };
    const readNativeToolFailure = vi.fn(async (): Promise<RunToolEvidence | null> =>
      structuredClone(failure)
    );
    const runs = { ...f.runs, readNativeToolFailure };
    const reader = agentRuntimeTools({
      store: runs,
      catalog: { describeCapability: () => null }
    }).find((tool) => tool.id === 'agent.result')!;
    const input = reader.schema.parse({
      part: 'failure',
      callId: 'failed',
      offset: 3,
      maxCharacters: 17
    });
    const page = await reader.run(input, f.run);
    const receipt: RunToolEvidence = {
      callId: 'failure-page',
      tool: 'agent.result',
      arguments: { content: JSON.stringify(input), encoding: 'stored-json' },
      result: { content: JSON.stringify(page), encoding: 'stored-json' }
    };
    runs.readToolEvidence.mockImplementation(async (_run, id) =>
      id === receipt.callId ? receipt : null
    );
    f.request.transcript = [
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: receipt.callId, name: 'agent.result', arguments: receipt.arguments!.content }
        ]
      },
      {
        role: 'tool',
        toolName: 'agent.result',
        toolCallId: receipt.callId,
        content: receipt.result.content
      }
    ];
    const guard = coreMemoryInputGuard(
      runs,
      () => f.memory,
      () => f.history
    );
    await guard.validate(f.request);
    readNativeToolFailure.mockResolvedValueOnce(null);
    await expect(guard.validate(f.request)).rejects.toThrow('core_memory_input_copy_unavailable');
    const relabeled = {
      ...receipt,
      result: { ...receipt.result, content: JSON.stringify({ ...page, outcome: 'succeeded' }) }
    };
    runs.readToolEvidence.mockResolvedValue(relabeled);
    f.request.transcript[1]!.content = relabeled.result.content;
    await expect(guard.validate(f.request)).rejects.toThrow('core_memory_input_copy_mismatch');
    runs.readToolEvidence.mockResolvedValue(receipt);
    f.request.transcript[1]!.content = receipt.result.content;
    readNativeToolFailure.mockResolvedValue({ ...failure, tool: 'memory.read' });
    await expect(guard.validate(f.request)).rejects.toThrow('core_memory_input_copy_unavailable');
  });
  it('uses canonical historical Session evidence and the current memory owner', async () => {
    const f = await fixture();
    const trace = {
      ...f.trace,
      tool: 'memory.read',
      result: { text: JSON.stringify(f.material) },
      invocation: { ...f.trace.invocation, name: 'memory.read', arguments: '{}' }
    };
    const section = {
      ...f.section,
      text: JSON.stringify({ traceReference: 'call:previous:memory', trace, truncated: false })
    };
    f.run.input.sessionContext!.sections = [section];
    f.getCall.mockResolvedValue(trace);
    await f.store.foldItemEvent(f.scope, 'session', {
      ...f.fold,
      itemId: 'call:previous:memory',
      payload: { ...f.fold.payload, tool: 'memory.read' }
    });
    const reader = new SessionEvidenceReader({
      store: f.store,
      messages: f.messages,
      authorizeSources: coreMemoryHistoryAuthority(() => f.memory)
    });
    const guard = coreMemoryInputGuard(
      f.runs,
      () => f.memory,
      () => reader
    );
    const request = { ...f.request, transcript: sessionContextTranscript([section]) };
    await guard.validate(request);
    expect(f.runs.getRunAuthority).not.toHaveBeenCalled();
    await guard.validate({
      ...request,
      transcript: [{ role: 'user', content: JSON.stringify(f.run.input.sessionContext!.sections) }]
    });
    expect(f.runs.getRunAuthority).toHaveBeenCalledOnce();
    expect(f.runs.getRun).toHaveBeenCalledTimes(4);
    f.memory.readMaterials.mockResolvedValue({ ...f.material, materials: [] });
    await expect(guard.validate(request)).rejects.toThrow();
    await expect(
      guard.validate({
        ...request,
        transcript: [
          { role: 'user', content: JSON.stringify(f.run.input.sessionContext!.sections) }
        ]
      })
    ).rejects.toThrow();
    const withheldHistory = { fromSeq: 4, throughSeq: 4 };
    f.run.input.sessionContext!.sections = [{ ...section, seq: 4 }];
    await guard.validate({ ...request, transcript: [], withheldHistory });
    await expect(guard.validate({ ...request, withheldHistory })).rejects.toThrow(
      'core_memory_input_evidence_unavailable'
    );
  });
  it('does no source I/O for input without memory or readback tool results', async () => {
    const f = await fixture();
    await f.guard.validate({
      ...f.request,
      transcript: [{ role: 'user', content: 'memory.read is mentioned as text' }]
    });
    expect(f.memory.readMaterials).not.toHaveBeenCalled();
  });
});
