import { readHistoryTranscript } from '@keeco/agent-protocol';
// Session/receipt/source-authority protocol tests. No model calls.
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  historyContentDigest,
  runHistorySource,
  sessionToolEvidence,
  type RunToolEvidence
} from '@keeco/agent-runtime';
import {
  SessionEvidenceReader,
  assertSessionEvidenceSourceScope,
  assertSessionMaintenanceEvidenceScope,
  type SessionMaintenanceSourceRequest,
  type SessionEvidenceOptions,
  recordedHistoryAuthorizer,
  recordedMaintenanceAuthorizer
} from '@keeco/execution-plane';
import { evidenceFixture } from './fixtures/session-evidence.js';
import { recordedResultKind, refusing } from './helpers/recorded-results.js';

async function world(
  native = false,
  part: 'result' | 'arguments' = 'result',
  sourceTool = 'data.read',
  maintenance = false
) {
  const f = await evidenceFixture();
  if (maintenance) {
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
  }
  f.run.status = 'running';
  const rootId = native ? 'tool:data-source' : 'data-source';
  const copyId = native ? 'tool:data-copy' : 'data-copy';
  const itemId = (id: string) => (native ? `native-call:previous:${id}` : `call:${id}`);
  const value = { text: 'Original protected Data 😀 content' };
  const root: RunToolEvidence = {
    callId: rootId,
    tool: sourceTool,
    arguments: {
      content: '{"generationId":"original"}',
      encoding: native ? 'stored-json' : 'recorded-json'
    },
    result: { content: JSON.stringify(value), encoding: 'stored-json' }
  };
  const parameters = { callId: rootId, part, offset: 1, maxCharacters: 12 };
  const material = root[part]!;
  const fragment = material.content.slice(1, 13);
  const copyValue = {
    callId: rootId,
    tool: root.tool,
    part,
    contentDigest: historyContentDigest(material.content),
    encoding: material.encoding,
    rangeUnit: 'utf16-code-units',
    offset: 1,
    content: fragment,
    totalCharacters: material.content.length,
    nextOffset: 1 + fragment.length < material.content.length ? 1 + fragment.length : null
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
  const rootTrace = trace(root, value),
    copyTrace = trace(copy, copyValue);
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
    [rootId, root],
    [copyId, copy]
  ]);
  const traces = new Map<string, unknown>([
    [rootId, rootTrace],
    [copyId, copyTrace]
  ]);
  const runs = {
    getHistorySource: vi.fn(async (id: string) =>
      id === 'previous' ? structuredClone(origin) : null
    ),
    readToolEvidence: vi.fn(async (runId: string, id: string) =>
      runId === 'previous' ? structuredClone(receipts.get(id) ?? null) : null
    )
  };
  const source = vi.fn(async () => true as boolean | 'unsupported');
  const request: SessionMaintenanceSourceRequest = {
    purpose: 'session-compaction',
    principal: structuredClone(f.run.input.principal!),
    sessionId: 'session',
    audience: 'members',
    snapshotDigest: 'original-snapshot',
    sections: f.run.input.sessionContext!.sections
  };
  const maintenanceData = vi.fn<
    import('@keeco/execution-plane').SessionMaintenanceSourceAuthorizer
  >(async (current, entries, _signal, sourceScope) => {
    entries.forEach((entry) => assertSessionMaintenanceEvidenceScope(sourceScope, current, entry));
    return Promise.all(entries.map(() => source()));
  });
  const maintenanceFallback = vi.fn<
    import('@keeco/execution-plane').SessionMaintenanceSourceAuthorizer
  >(async (_request, entries) => entries.map(() => 'unsupported'));
  const maintenanceRouter = recordedMaintenanceAuthorizer(
    [
      { ...refusing('data'), maintenance: maintenanceData },
      { ...refusing('office'), maintenance: maintenanceFallback }
    ],
    { runs, reader: () => reader }
  );
  const historyFallback = vi.fn<SessionEvidenceOptions['authorizeSources']>(async (_run, entries) =>
    entries.map(() => 'unsupported')
  );
  const reader: SessionEvidenceReader = new SessionEvidenceReader({
    store: f.store,
    messages: {
      createContextReader: () => ({
        getCall: async (runId: string, id: string) =>
          runId === 'previous' ? structuredClone(traces.get(id) ?? null) : null,
        getMessage: async () => null
      })
    },
    ...(maintenance
      ? {
          authorizeMaintenanceSources: maintenanceRouter
        }
      : {}),
    authorizeSources: recordedHistoryAuthorizer(
      [
        {
          owner: recordedResultKind('data'),
          history: async (run, entries, _signal, _ancestry, sourceScope) => {
            entries.forEach((entry) => assertSessionEvidenceSourceScope(sourceScope, run, entry));
            return Promise.all(entries.map(() => source()));
          }
        },
        { owner: recordedResultKind('office'), history: historyFallback }
      ],
      { runs, reader: () => reader }
    )
  });
  const read = (signal?: AbortSignal) => {
    const evidence = sessionToolEvidence(f.run.input.sessionContext!.sections)[0]!;
    return reader.readMany(
      f.run,
      [{ reference: evidence.reference, digest: evidence.digest }],
      signal
    );
  };
  return {
    ...f,
    reader,
    read,
    request,
    maintenanceData,
    maintenanceRouter,
    maintenanceFallback,
    historyFallback,
    readMaintenance: (signal?: AbortSignal) => reader.validateMaintenance(request, signal),
    source,
    runs,
    origin,
    root,
    copy,
    copyValue,
    copyTrace,
    rootTrace,
    receipts,
    traces,
    section,
    itemId,
    envelope
  };
}

it.each([false, true])(
  'rejects historical Data copies revoked by a later domain (native=%s)',
  async (native) => {
    const w = await world(native);
    const callId = native ? 'tool:later-domain' : 'later-domain';
    const trace = {
      runId: 'previous',
      callId,
      tool: 'office.use',
      outcome: 'succeeded',
      result: {},
      invocation: { id: callId, name: 'office.use', arguments: '{}' }
    };
    w.traces.set(callId, trace);
    await w.store.foldItemEvent(w.scope, 'session', {
      ...w.fold,
      itemId: w.itemId(callId),
      payload: { ...w.fold.payload, runId: 'previous', callId, tool: 'office.use' }
    });
    w.run.input.sessionContext!.sections = [
      w.section,
      {
        role: 'notice',
        inputId: null,
        text: JSON.stringify({ traceReference: w.itemId(callId), trace })
      }
    ];
    w.historyFallback.mockImplementation(async (_run, entries) => {
      w.source.mockResolvedValue(false);
      return entries.map(() => true);
    });
    await expect(
      w.reader.readMany(
        w.run,
        sessionToolEvidence(w.run.input.sessionContext!.sections).map(({ reference, digest }) => ({
          reference,
          digest
        }))
      )
    ).rejects.toThrow();
    expect(w.historyFallback).toHaveBeenCalled();
  }
);

it.each([
  [false, 'result'],
  [true, 'result'],
  [false, 'arguments'],
  [true, 'arguments']
] as const)(
  'revalidates maintenance Data pages without an access Run (native=%s, part=%s)',
  async (native, part) => {
    const w = await world(native, part, 'data.read', true);
    const original = structuredClone(w.origin);
    const noAccessRun = vi.spyOn(w.reader, 'readDependency').mockImplementation(async () => {
      throw new Error('maintenance_must_not_borrow_access_run');
    });
    await w.readMaintenance();
    expect(w.maintenanceData).toHaveBeenCalled();
    expect(w.maintenanceData.mock.calls[0]![1][0]!.callId).toBe(w.root.callId);
    expect(noAccessRun).not.toHaveBeenCalled();
    w.source.mockResolvedValue(false);
    await expect(w.readMaintenance()).rejects.toThrow();
    w.source.mockResolvedValue(true);
    await w.readMaintenance();
    expect(w.origin).toEqual(original);
    expect(w.maintenanceData.mock.calls.at(-1)![3]!.active).toBe(false);
  }
);

it.each(['content', 'tool', 'contentDigest', 'offset', 'totalCharacters'])(
  'refuses maintenance copy %s tampering before the original Data consumer',
  async (field) => {
    const w = await world(true, 'result', 'data.read', true);
    replaceCopy(w, { ...w.copyValue, [field]: 'changed' });
    await expect(w.readMaintenance()).rejects.toThrow('memory_lineage_copy_mismatch');
    expect(w.source).not.toHaveBeenCalled();
  }
);

it.each(['source-ledger', 'copy-ledger', 'origin', 'request', 'cancel'] as const)(
  'rejects maintenance %s drift during original Data authorization',
  async (changed) => {
    const w = await world(true, 'result', 'data.read', true);
    const controller = new AbortController();
    w.source.mockImplementation(async () => {
      if (changed === 'origin') w.origin.input.sessionContext!.digest = 'changed';
      else if (changed === 'request') w.request.snapshotDigest = 'changed';
      else if (changed === 'cancel') controller.abort(new Error('copy canceled'));
      else {
        const receipt = changed === 'source-ledger' ? w.root : w.copy;
        w.receipts.set(receipt.callId, {
          ...receipt,
          result: { ...receipt.result, content: '{}' }
        });
      }
      return true;
    });
    await expect(w.readMaintenance(controller.signal)).rejects.toThrow();
    expect(w.source).toHaveBeenCalled();
  }
);

it('refuses unsupported maintenance Data sources without accepting the copied page', async () => {
  const w = await world(true, 'result', 'data.read', true);
  w.source.mockResolvedValue('unsupported');
  await expect(w.readMaintenance()).rejects.toThrow();
});

it('requires a live maintenance scope before querying the copy ledger', async () => {
  const w = await world(true, 'result', 'data.read', true);
  const entry = sessionToolEvidence(w.request.sections)[0]!;
  await expect(w.maintenanceRouter(w.request, [entry])).rejects.toThrow(
    'session_maintenance_source_scope_required'
  );
  expect(w.runs.getHistorySource).not.toHaveBeenCalled();
  expect(w.source).not.toHaveBeenCalled();
  await w.readMaintenance();
  const [request, entries, , scope] = w.maintenanceData.mock.calls[0]!;
  w.source.mockClear();
  await expect(w.maintenanceRouter(request, entries, undefined, scope)).rejects.toThrow(
    'session_maintenance_source_scope_required'
  );
  expect(w.source).not.toHaveBeenCalled();
});

it('rejects incomplete maintenance domain authorization decisions', async () => {
  const w = await world(true, 'result', 'data.read', true);
  w.maintenanceData.mockResolvedValue([]);
  await expect(w.readMaintenance()).rejects.toThrow('data_history_router_incomplete');
});

it.each([false, true])(
  'revalidates original Data readback pages and permits restoration (native=%s)',
  async (native) => {
    const w = await world(native);
    expect((await w.read())[0]).not.toBeNull();
    expect(w.source).toHaveBeenCalled();
    w.source.mockResolvedValue(false);
    await expect(w.read()).rejects.toThrow('session_evidence_source_denied');
    w.source.mockResolvedValue(true);
    expect((await w.read())[0]).not.toBeNull();
  }
);

it.each([false, true])('preserves original Data argument pages (native=%s)', async (native) => {
  const w = await world(native, 'arguments');
  expect((await w.read())[0]).not.toBeNull();
  expect(w.source).toHaveBeenCalled();
});

function replaceCopy(w: Awaited<ReturnType<typeof world>>, value: Record<string, unknown>) {
  w.receipts.set(w.copy.callId, {
    ...w.copy,
    result: { ...w.copy.result, content: JSON.stringify(value) }
  });
  w.copyTrace.result = w.envelope(value);
  w.section.text = JSON.stringify({ traceReference: w.itemId(w.copy.callId), trace: w.copyTrace });
}

it.each(['content', 'tool', 'contentDigest', 'offset', 'totalCharacters'])(
  'rejects a canonical copy whose %s disagrees with its original Data source',
  async (field) => {
    const w = await world(true);
    replaceCopy(w, { ...w.copyValue, [field]: 'changed' });
    await expect(w.read()).rejects.toThrow('memory_lineage_copy_mismatch');
    expect(w.source).not.toHaveBeenCalled();
  }
);

it.each(['source-ledger', 'copy-ledger', 'origin'] as const)(
  'rejects %s drift during original Data authorization',
  async (changed) => {
    const w = await world(true);
    w.source.mockImplementation(async () => {
      if (changed === 'origin') w.origin.input.sessionContext!.digest = 'changed';
      else {
        const receipt = changed === 'source-ledger' ? w.root : w.copy;
        w.receipts.set(receipt.callId, {
          ...receipt,
          result: { ...receipt.result, content: '{}' }
        });
      }
      return true;
    });
    await expect(w.read()).rejects.toThrow('memory_lineage_changed');
  }
);

it('preserves cancellation during original Data copy authorization', async () => {
  const w = await world(true);
  const controller = new AbortController();
  w.source.mockImplementation(async () => {
    controller.abort(new Error('copy canceled'));
    return true;
  });
  await expect(w.read(controller.signal)).rejects.toThrow('copy canceled');
});

it('refuses an unsupported original Data source instead of treating the copied page as authorization', async () => {
  const w = await world(true);
  w.source.mockResolvedValue('unsupported');
  await expect(w.read()).rejects.toThrow();
});

it('refuses a different historical subject before calling the Data owner', async () => {
  const w = await world(true);
  w.origin.input.principal = {
    ...w.origin.input.principal!,
    subject: { kind: 'user', id: 'other' }
  };
  await expect(w.read()).rejects.toThrow('memory_lineage_origin_denied');
  expect(w.source).not.toHaveBeenCalled();
});

it.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true]
] as const)(
  'validates Data Session readback and nested copies (nested=%s, maintenance=%s)',
  async (nested, maintenance) => {
    const w = await world(true, 'result', 'data.read', maintenance);
    const sourceSection = nested
      ? w.section
      : {
          role: 'notice' as const,
          inputId: null,
          text: JSON.stringify({ traceReference: w.itemId(w.root.callId), trace: w.rootTrace })
        };
    w.origin.input.sessionContext!.sections = [sourceSection];
    const source = sessionToolEvidence([sourceSection])[0]!;
    const parameters = {
      reference: source.reference,
      digest: source.digest,
      part: 'receipt',
      offset: 2,
      maxCharacters: 15
    };
    const value = {
      reference: source.reference,
      digest: source.digest,
      part: 'receipt',
      contentDigest: historyContentDigest(source.content),
      offsetUnit: 'utf16-code-units',
      offset: 2,
      content: source.content.slice(2, 17),
      totalCharacters: source.content.length,
      nextOffset: 17 < source.content.length ? 17 : null
    };
    const receipt: RunToolEvidence = {
      callId: 'tool:outer-copy',
      tool: 'session.evidence.read',
      arguments: { content: JSON.stringify(parameters), encoding: 'stored-json' },
      result: { content: JSON.stringify(value), encoding: 'stored-json' }
    };
    const trace = {
      runId: 'previous',
      callId: receipt.callId,
      tool: receipt.tool,
      outcome: 'succeeded',
      result: w.envelope(value),
      invocation: { id: receipt.callId, name: receipt.tool, arguments: receipt.arguments!.content }
    };
    w.receipts.set(receipt.callId, receipt);
    w.traces.set(receipt.callId, trace);
    await w.store.foldItemEvent(w.scope, 'session', {
      ...w.fold,
      itemId: w.itemId(receipt.callId),
      payload: { ...w.fold.payload, runId: 'previous', callId: receipt.callId, tool: receipt.tool }
    });
    w.run.input.sessionContext!.sections = [
      {
        role: 'notice',
        inputId: null,
        text: JSON.stringify({ traceReference: w.itemId(receipt.callId), trace })
      }
    ];
    w.request.sections = w.run.input.sessionContext!.sections;
    const read = async () => {
      if (maintenance) await w.readMaintenance();
      else expect((await w.read())[0]).not.toBeNull();
    };
    await read();
    expect(w.source).toHaveBeenCalled();
    w.source.mockResolvedValue(false);
    await expect(read()).rejects.toThrow(
      maintenance ? 'session_maintenance_source_denied' : 'session_evidence_source_denied'
    );
    w.source.mockResolvedValue(true);
    await read();
  }
);

async function projection(w: Awaited<ReturnType<typeof world>>, withLineage = true) {
  const { Context } = await import('@keeco/cordis');
  const { AgentContextService, agentContextConfigSchema } = await import('@keeco/agent-context');
  const { nativeSessionHistoryContext, recordedHistoryInputGuard } =
    await import('@keeco/execution-plane');
  const runs = {
    ...w.runs,
    getRun: vi.fn(async () => w.run),
    revalidateSessionRun: vi.fn(async () => ({ ok: true as const }))
  };
  const composer = new AgentContextService(new Context(), agentContextConfigSchema.parse({}));
  composer.addInputGuard(
    recordedHistoryInputGuard(
      recordedResultKind('data'),
      runs,
      () => w.reader,
      withLineage ? { runs, reader: () => w.reader } : undefined
    )
  );
  const history = nativeSessionHistoryContext(runs, composer);
  const assemble = () =>
    history.assemble({
      runId: w.run.id,
      snapshot: structuredClone(w.run.input.sessionContext!),
      tools: []
    });
  return assemble;
}

it('rechecks summary authority after a copied Data source is consumed', async () => {
  const w = await world(true);
  w.run.input.sessionContext!.sections = [
    { role: 'summary', text: 'Earlier Data summary', inputId: null },
    ...w.run.input.sessionContext!.sections
  ];
  let allowed = true;
  Object.assign(w.reader, {
    readSummarySources: async () => {
      if (!allowed) throw new Error('summary_source_revoked');
    }
  });
  const assemble = await projection(w);
  const assembled = await assemble();
  w.source.mockImplementation(async () => {
    allowed = false;
    return true;
  });
  await expect(assembled.validate()).rejects.toThrow('summary_source_revoked');
  w.source.mockResolvedValue(true);
  allowed = true;
  await assembled.validate();
});

it('refuses a copied Data page in the native history container before assembly and again on dispatch', async () => {
  const w = await world(true);
  const assemble = await projection(w);
  w.source.mockResolvedValue(false);
  await expect(assemble()).rejects.toThrow('session_evidence_source_denied');
  w.source.mockResolvedValue(true);
  const projected = await assemble();
  const transcript = readHistoryTranscript(projected.text);
  const receipt = transcript.find(
    (entry) => entry.role === 'tool' && entry.toolName === 'agent.result'
  );
  expect(receipt && JSON.parse(receipt.content)).toMatchObject({
    outcome: 'succeeded',
    result: { value: w.copyValue }
  });
  w.source.mockResolvedValue(false);
  await expect(projected.validate()).rejects.toThrow('session_evidence_source_denied');
  w.source.mockResolvedValue(true);
  await projected.validate();
});

it('does not classify a forged page as another domain from its claimed source tool', async () => {
  const w = await world(true, 'result', 'office.use');
  replaceCopy(w, { ...w.copyValue, tool: 'data.read', content: 'injected Data copy' });
  await expect(w.read()).rejects.toThrow('memory_lineage_copy_mismatch');
  expect(w.source).not.toHaveBeenCalled();
});

it('requires the original lineage reader for copied Data history', async () => {
  const w = await world(true);
  await expect((await projection(w, false))()).rejects.toThrow('data_history_source_unavailable');
});

it('leaves a verified other-domain copy to its original domain guard', async () => {
  const w = await world(true, 'result', 'office.use');
  await expect((await projection(w))()).resolves.toHaveProperty('text');
  expect(w.source).not.toHaveBeenCalled();
});

it('leaves an authenticated non-Data App receipt to its owner without suppressing denials', async () => {
  const w = await world(true, 'result', `app.${newEntityId()}`);
  w.run.input.sessionContext!.sections = [
    {
      role: 'notice',
      inputId: null,
      text: JSON.stringify({
        traceReference: w.itemId(w.root.callId),
        trace: w.rootTrace,
        truncated: false
      })
    }
  ];
  w.source.mockResolvedValue('unsupported');
  const assemble = await projection(w);
  const projected = await assemble();
  expect(w.source).toHaveBeenCalled();
  await projected.validate();
  w.source.mockResolvedValue(false);
  await expect(projected.validate()).rejects.toThrow('session_evidence_source_denied');
  w.source.mockResolvedValue('unsupported');
  w.traces.delete(w.root.callId);
  await expect(projected.validate()).rejects.toThrow();
});

it('still refuses unsupported legacy Data receipts', async () => {
  const w = await world(true);
  w.run.input.sessionContext!.sections = [
    {
      role: 'notice',
      inputId: null,
      text: JSON.stringify({
        traceReference: w.itemId(w.root.callId),
        trace: w.rootTrace,
        truncated: false
      })
    }
  ];
  w.source.mockResolvedValue('unsupported');
  await expect((await projection(w))()).rejects.toThrow('data_history_source_unavailable');
});

it('rejects a Data copy that claims to be from another domain in native history', async () => {
  const w = await world(true);
  replaceCopy(w, { ...w.copyValue, tool: 'office.use' });
  await expect((await projection(w))()).rejects.toThrow('memory_lineage_copy_mismatch');
});

it.each(['history', 'maintenance'] as const)(
  'routes original App copies through source owners during %s',
  async (kind) => {
    const w = await world(true, 'result', `app.${newEntityId()}`, kind === 'maintenance');
    if (kind === 'history') await w.read();
    else await w.readMaintenance();
    expect(w.source).toHaveBeenCalled();
    w.source.mockResolvedValue(false);
    if (kind === 'history') await expect(w.read()).rejects.toThrow();
    else await expect(w.readMaintenance()).rejects.toThrow();
  }
);

it.each(['history', 'maintenance'] as const)(
  'refuses in %s an App result that Data does not recognise',
  async (kind) => {
    const w = await world(true, 'result', `app.${newEntityId()}`, kind === 'maintenance');
    w.source.mockResolvedValue('unsupported');
    if (kind === 'history') await expect(w.read()).rejects.toThrow();
    else await expect(w.readMaintenance()).rejects.toThrow();
    expect(w.historyFallback).not.toHaveBeenCalled();
    expect(w.maintenanceFallback).not.toHaveBeenCalled();
  }
);
