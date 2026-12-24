import { Context } from '@keeco/cordis';
import { AgentContextService, agentContextConfigSchema } from '@keeco/agent-context';
import {
  nativeSessionHistoryContext,
  officeEvidenceAuthorizer,
  SessionEvidenceReader,
  withCoreMemoryEvidence
} from '@keeco/execution-plane';
import {
  sessionToolEvidence,
  historyContentDigest,
  runHistorySource,
  type RunToolEvidence
} from '@keeco/agent-runtime';
import { expect, it, vi } from 'vitest';
import { evidenceFixture } from './fixtures/session-evidence.js';
import { officeHistoryInputGuard } from '../apps/api/src/local-office-history-input.js';
import { withOfficeHistoryEvidence } from '../apps/api/src/local-office-history-evidence.js';
import { withDataHistoryEvidence } from '../apps/api/src/local-data-history-evidence.js';

// Session and source-authority protocol tests; the native host suite covers
// actual Office document bytes, permissions, cropper and production assembly.
async function world(tool = 'office.use') {
  const f = await evidenceFixture();
  const trace = {
    ...f.trace,
    tool,
    invocation: {
      ...f.trace.invocation,
      name: tool,
      arguments:
        tool === 'office.use'
          ? f.trace.invocation.arguments
          : JSON.stringify({ arguments: JSON.parse(f.trace.invocation.arguments).arguments })
    },
    result: { ...f.trace.result, metadata: { text: 'Original protected Office content' } }
  };
  f.getCall.mockResolvedValue(trace);
  const section = { ...f.section, text: JSON.stringify({ traceReference: f.fold.itemId, trace }) };
  f.run.status = 'running';
  f.run.input.sessionContext!.sections = [section];
  await f.store.foldItemEvent(f.scope, 'session', {
    ...f.fold,
    throughSeq: 1,
    payload: { ...f.fold.payload, tool }
  });
  const runs = {
    getRun: vi.fn(async () => f.run),
    revalidateSessionRun: vi.fn(async () => ({ ok: true as const }))
  };
  const composer = new AgentContextService(new Context(), agentContextConfigSchema.parse({}));
  let reader: typeof f.reader | undefined = f.reader;
  composer.addInputGuard(officeHistoryInputGuard(runs, () => reader));
  const history = nativeSessionHistoryContext(runs, composer);
  const assemble = (signal?: AbortSignal) =>
    history.assemble({
      runId: f.run.id,
      snapshot: structuredClone(f.run.input.sessionContext!),
      tools: [],
      ...(signal ? { signal } : {})
    });
  return {
    ...f,
    trace,
    runs,
    composer,
    assemble,
    evidence: sessionToolEvidence([section])[0]!,
    readerAvailable: (available: boolean) => {
      reader = available ? f.reader : undefined;
    }
  };
}

it('rejects original Office history before native text assembly when its source is revoked', async () => {
  const w = await world();
  w.authorizeSource.mockResolvedValue(false);
  await expect(w.assemble()).rejects.toThrow('session_evidence_source_denied');
});

it.each(['office.create', 'office.inspect', 'office.export', 'office.capabilities'])(
  'checks historical %s through the same source authority as office.use',
  async (tool) => {
    const w = await world(tool);
    w.authorizeSource.mockResolvedValue(false);
    await expect(w.assemble()).rejects.toThrow('session_evidence_source_denied');
    expect(w.authorizeSource).toHaveBeenCalled();
  }
);

it('assembles and revalidates native history containing an original capabilities receipt', async () => {
  const w = await world();
  const value = { handler: 'keeco.office.v1', format: 'pptx', themes: {}, commands: ['old'] };
  const arguments_ = JSON.stringify({ operation: 'capabilities', arguments: {} });
  const trace = {
    ...w.trace,
    invocation: { ...w.trace.invocation, arguments: arguments_ },
    result: { isError: false, value, content: [{ type: 'text', text: JSON.stringify(value) }] }
  };
  w.getCall.mockResolvedValue(trace);
  w.run.input.sessionContext!.sections[0]!.text = JSON.stringify({
    traceReference: w.fold.itemId,
    trace
  });
  const source = { ...w.run, id: trace.runId };
  const receipt: RunToolEvidence = {
    callId: trace.callId,
    tool: trace.tool,
    arguments: { encoding: 'recorded-json', content: arguments_ },
    result: { encoding: 'stored-json', content: JSON.stringify(value) }
  };
  const readToolEvidence = vi.fn(async () => receipt);
  const authorize = vi.fn(async () => []);
  const sourceAuthority = officeEvidenceAuthorizer(
    null,
    { readRevisionMetadata: vi.fn() },
    authorize,
    undefined,
    { getHistorySource: async () => source, readToolEvidence }
  );
  w.authorizeSource.mockImplementation(
    async (run, entry) => (await sourceAuthority(run, [entry]))[0]!
  );
  const projected = await w.assemble();
  expect(projected.text).toContain('keeco.office.v1');
  await projected.validate();
  // The same snapshot must stop passing if its original source is revoked.
  authorize.mockResolvedValue(null as never);
  await expect(projected.validate()).rejects.toThrow('session_evidence_source_denied');
  authorize.mockResolvedValue([]);
  await projected.validate();
  readToolEvidence.mockResolvedValue({
    ...receipt,
    result: { encoding: 'stored-json', content: '{}' }
  });
  await expect(projected.validate()).rejects.toThrow('office_preference_history_receipt_changed');
});

it('revalidates the original receipt on dispatch and permits restoration without replacing historical content', async () => {
  const w = await world();
  const projected = await w.assemble();
  expect(projected.text).toContain('Original protected Office content');
  const checks = w.authorizeSource.mock.calls.length;
  w.authorizeSource.mockResolvedValue(false);
  await expect(projected.validate()).rejects.toThrow('session_evidence_source_denied');
  expect(w.authorizeSource.mock.calls.length).toBeGreaterThan(checks);
  w.authorizeSource.mockResolvedValue(true);
  await projected.validate();
  expect((await w.assemble()).text).toBe(projected.text);
});

it('refuses an unsupported historical source instead of treating a sealed receipt as authorization', async () => {
  const w = await world();
  w.authorizeSource.mockResolvedValue('unsupported');
  await expect(w.assemble()).rejects.toThrow('office_history_source_unavailable');
});

it('refuses a disappeared original receipt even while the sealed snapshot retains its contents', async () => {
  const w = await world();
  const projected = await w.assemble();
  w.getCall.mockResolvedValue(null);
  await expect(projected.validate()).rejects.toThrow();
});

it.each(['status', 'generation', 'principal', 'snapshot'] as const)(
  'rejects %s changes during source authorization before returning historical content',
  async (changed) => {
    const w = await world();
    w.authorizeSource.mockImplementation(async () => {
      if (changed === 'status') w.run.status = 'canceled';
      if (changed === 'generation') w.run.leaseGeneration = (w.run.leaseGeneration ?? 0) + 1;
      if (changed === 'principal')
        w.run.input.principal = {
          ...w.run.input.principal!,
          subject: { ...w.run.input.principal!.subject, id: 'other' }
        };
      if (changed === 'snapshot') w.run.input.sessionContext!.digest = 'changed';
      return true;
    });
    await expect(w.assemble()).rejects.toThrow(
      /(?:office_history|session_evidence)_context_changed|native_history_context_unauthorized/
    );
  }
);

it('refuses missing or replaced history authority through the original dispatch', async () => {
  const w = await world();
  const projected = await w.assemble();
  w.readerAvailable(false);
  await expect(projected.validate()).rejects.toThrow('office_history_source_unavailable');
  w.readerAvailable(true);
  await projected.validate();
  w.authorizeSource.mockImplementation(async () => {
    w.readerAvailable(false);
    return true;
  });
  await expect(projected.validate()).rejects.toThrow('office_history_source_unavailable');
});

it('does not let an incomplete known Office receipt fall back to ordinary notice text', async () => {
  const w = await world();
  const section = w.run.input.sessionContext!.sections[0]!;
  const wrapper = JSON.parse(section.text);
  delete wrapper.trace.invocation;
  section.text = JSON.stringify(wrapper);
  await expect(w.assemble()).rejects.toThrow('office_history_evidence_unverifiable');
  expect(w.authorizeSource).not.toHaveBeenCalled();
});

it('keeps human text shaped like a Office receipt as human input', async () => {
  const w = await world();
  w.run.input.sessionContext!.sections[0]!.role = 'input';
  w.authorizeSource.mockResolvedValue(false);
  expect((await w.assemble()).text).toContain('Original protected Office content');
  expect(w.authorizeSource).not.toHaveBeenCalled();
});

it('preserves cancellation while awaiting original source authority', async () => {
  const w = await world();
  const controller = new AbortController();
  w.authorizeSource.mockImplementation(async () => {
    controller.abort(new Error('history canceled'));
    return true;
  });
  await expect(w.assemble(controller.signal)).rejects.toThrow('history canceled');
});

it('delegates summary-only input to the original summary source reader before disclosure and dispatch', async () => {
  const w = await world();
  w.run.input.sessionContext!.sections = [
    { role: 'summary', text: 'Derived private summary', inputId: null }
  ];
  // Protocol routing test; original Session item/ledger verification belongs to the real reader suites.
  const check = vi.fn(
    async (_run: unknown, _summary: unknown, accepts: (tool: string) => boolean) => {
      expect(accepts('office.use')).toBe(true);
      expect(accepts('office.inspect')).toBe(true);
      expect(accepts('data.read')).toBe(false);
    }
  );
  Object.assign(w.reader, { readSummarySources: check });
  const projected = await w.assemble();
  expect(check).toHaveBeenCalledTimes(1);
  expect(projected.text).toContain('Derived private summary');
  check.mockRejectedValueOnce(new Error('summary_source_revoked'));
  await expect(projected.validate()).rejects.toThrow('summary_source_revoked');
  await projected.validate();
});

it('refuses summary-only history when its original reader is unavailable', async () => {
  const w = await world();
  w.run.input.sessionContext!.sections = [
    { role: 'summary', text: 'Unproved old summary', inputId: null }
  ];
  w.readerAvailable(false);
  await expect(w.assemble()).rejects.toThrow('office_history_source_unavailable');
});

it('revalidates current Run authority after awaited summary source authorization', async () => {
  const w = await world();
  w.run.input.sessionContext!.sections = [
    { role: 'summary', text: 'Derived summary', inputId: null }
  ];
  Object.assign(w.reader, {
    readSummarySources: async () => {
      w.run.status = 'canceled';
    }
  });
  await expect(w.assemble()).rejects.toThrow('native_history_context_unauthorized');
});

async function copyWorld(
  part: 'result' | 'arguments',
  withLineage = true,
  sourceTool = 'office.use'
) {
  const w = await world();
  const original: RunToolEvidence = {
    callId: w.trace.callId,
    tool: sourceTool,
    arguments: { content: w.trace.invocation.arguments, encoding: 'recorded-json' },
    result: { content: JSON.stringify(w.trace.result), encoding: 'stored-json' }
  };
  const material = original[part]!;
  const value = {
    callId: original.callId,
    tool: sourceTool,
    part,
    contentDigest: historyContentDigest(material.content),
    encoding: material.encoding,
    rangeUnit: 'utf16-code-units',
    offset: 1,
    content: material.content.slice(1, 13),
    totalCharacters: material.content.length,
    nextOffset: 13
  };
  const copy: RunToolEvidence = {
    callId: 'copy',
    tool: 'agent.result',
    arguments: {
      content: JSON.stringify({ callId: original.callId, part, offset: 1, maxCharacters: 12 }),
      encoding: 'recorded-json'
    },
    result: { content: JSON.stringify(value), encoding: 'stored-json' }
  };
  const copyTrace = {
    runId: 'previous',
    callId: copy.callId,
    tool: copy.tool,
    outcome: 'succeeded',
    result: value,
    invocation: { id: copy.callId, name: copy.tool, arguments: copy.arguments!.content }
  };
  const originalTrace = {
    ...w.trace,
    tool: sourceTool,
    invocation: { ...w.trace.invocation, name: sourceTool }
  };
  w.getCall.mockImplementation(async (...args: unknown[]) =>
    args[0] === 'previous'
      ? structuredClone(
          args[1] === copy.callId ? copyTrace : args[1] === original.callId ? originalTrace : null
        )
      : null
  );
  for (const receipt of [original, copy])
    await w.store.foldItemEvent(w.scope, 'session', {
      ...w.fold,
      itemId: `call:${receipt.callId}`,
      payload: { ...w.fold.payload, callId: receipt.callId, tool: receipt.tool },
      throughSeq: 2
    });
  const section = {
    role: 'notice' as const,
    inputId: null,
    text: JSON.stringify({ traceReference: 'call:copy', trace: copyTrace })
  };
  w.run.input.sessionContext!.sections = [section];
  const origin = runHistorySource({
    ...w.run,
    id: 'previous',
    input: { ...w.run.input, sessionContext: { ...w.run.input.sessionContext!, sections: [] } }
  });
  const receipts = new Map([
    [original.callId, original],
    [copy.callId, copy]
  ]);
  const runs = {
    ...w.runs,
    getHistorySource: vi.fn(async (id: string) =>
      id === 'previous' ? structuredClone(origin) : null
    ),
    readToolEvidence: vi.fn(async (runId: string, callId: string) =>
      runId === 'previous' ? structuredClone(receipts.get(callId) ?? null) : null
    )
  };
  const reader: SessionEvidenceReader = new SessionEvidenceReader({
    store: w.store,
    messages: w.messages,
    authorizeSources: withOfficeHistoryEvidence(
      withCoreMemoryEvidence(
        async (run, entries) =>
          Promise.all(
            entries.map((entry) =>
              entry.tool === sourceTool ? w.authorizeSource(run, entry) : 'unsupported'
            )
          ),
        () => null,
        { runs, reader: () => reader }
      ),
      { runs, reader: () => reader }
    )
  });
  const composer = new AgentContextService(new Context(), agentContextConfigSchema.parse({}));
  composer.addInputGuard(
    officeHistoryInputGuard(
      runs,
      () => reader,
      withLineage ? { runs, reader: () => reader } : undefined
    )
  );
  const history = nativeSessionHistoryContext(runs, composer);
  return {
    ...w,
    reader,
    lineage: { runs, reader: () => reader },
    value,
    copy,
    copyTrace,
    receipts,
    assemble: () =>
      history.assemble({
        runId: w.run.id,
        snapshot: structuredClone(w.run.input.sessionContext!),
        tools: []
      })
  };
}

it.each(['result', 'arguments'] as const)(
  'revalidates the original Office authority behind a copied %s page and restores the unchanged history',
  async (part) => {
    const w = await copyWorld(part);
    const assembled = await w.assemble();
    w.authorizeSource.mockResolvedValue(false);
    await expect(assembled.validate()).rejects.toThrow('session_evidence_source_denied');
    await expect(w.assemble()).rejects.toThrow('session_evidence_source_denied');
    w.authorizeSource.mockResolvedValue(true);
    await assembled.validate();
    expect((await w.assemble()).text).toBe(assembled.text);
  }
);

it('refuses copied Office history when original lineage is unavailable', async () => {
  const w = await copyWorld('result', false);
  await expect(w.assemble()).rejects.toThrow('office_history_source_unavailable');
});

it('does not let a copied Office page claim a different source domain', async () => {
  const w = await copyWorld('result');
  w.value.tool = 'data.read';
  w.receipts.set(w.copy.callId, {
    ...w.copy,
    result: { ...w.copy.result!, content: JSON.stringify(w.value) }
  });
  w.run.input.sessionContext!.sections[0]!.text = JSON.stringify({
    traceReference: 'call:copy',
    trace: w.copyTrace
  });
  await expect(w.assemble()).rejects.toThrow();
});

it('leaves a verified non-Office copy to its original domain guard', async () => {
  const w = await copyWorld('result', true, 'data.read');
  await w.assemble();
  expect(w.authorizeSource).not.toHaveBeenCalled();
});

it.each([false, true])(
  'rechecks an earlier summary after a later Office source revokes it (copy=%s)',
  async (copy) => {
    const w = copy ? await copyWorld('result') : await world();
    w.run.input.sessionContext!.sections = [
      { role: 'summary', text: 'Earlier Office summary', inputId: null },
      ...w.run.input.sessionContext!.sections
    ];
    let allowed = true;
    Object.assign(w.reader, {
      readSummarySources: async () => {
        if (!allowed) throw new Error('summary_source_revoked');
      }
    });
    const assembled = await w.assemble();
    w.authorizeSource.mockImplementation(async () => {
      allowed = false;
      return true;
    });
    await expect(assembled.validate()).rejects.toThrow('summary_source_revoked');
    w.authorizeSource.mockResolvedValue(true);
    allowed = true;
    await assembled.validate();
  }
);

it.each(['office', 'data'] as const)(
  'rechecks a %s copy after a direct source tail check revokes it',
  async (domain) => {
    const sourceTool = domain === 'office' ? 'office.use' : 'data.read';
    const w = await copyWorld('result', true, sourceTool);
    const copy = sessionToolEvidence(w.run.input.sessionContext!.sections)[0]!;
    const direct = {
      ...w.evidence,
      tool: sourceTool,
      callId: 'direct-source',
      reference: 'call:direct-source'
    };
    let reads = 0,
      revoke = false;
    // The direct domain authority is a protocol callback; the copied source still
    // traverses the original Session reader, item, receipt and lineage checks.
    const authorizeDirect: import('@keeco/execution-plane').SessionEvidenceOptions['authorizeSources'] =
      async (_run, entries) => {
        if (++reads === 2 && revoke) w.authorizeSource.mockResolvedValue(false);
        return entries.map(() => true);
      };
    const authorize =
      domain === 'office'
        ? withOfficeHistoryEvidence(authorizeDirect, w.lineage)
        : withDataHistoryEvidence(
            async (_run, entries) => entries.map(() => 'unsupported'),
            authorizeDirect,
            w.lineage
          );
    expect(await authorize(w.run, [direct, copy])).toEqual([true, true]);
    reads = 0;
    revoke = true;
    await expect(authorize(w.run, [direct, copy])).rejects.toThrow();
    reads = 0;
    revoke = false;
    w.authorizeSource.mockResolvedValue(true);
    expect(await authorize(w.run, [direct, copy])).toEqual([true, true]);
  }
);
