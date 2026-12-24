import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { RunToolEvidence } from '@keeco/agent-runtime';
import { budgetedRunResultView } from '@keeco/execution-plane';
import type { VersionRef } from '@keeco/plugins/data';
import {
  createLocalDataModelSourceValidator,
  createNativeDataModelSourceValidator
} from '../apps/api/src/local-data-model-sources.js';

const source = (): VersionRef => ({
  resource: { kind: 'keeco', owner: 'document', entityId: newEntityId() },
  revision: '1',
  digest: `sha256:${'a'.repeat(64)}`,
  readMode: 'immutable'
});
function fixture(
  tool = 'data.query',
  result: Record<string, unknown> = { status: 'supported', sources: [{ version: source() }] },
  argumentsOverride?: Record<string, unknown>
) {
  const run = { id: newEntityId() },
    callId = 'provider-call-1';
  const args =
    argumentsOverride ??
    (tool === 'data.query'
      ? { question: 'Read the selected original' }
      : { generationId: newEntityId(), offset: 0, length: 100 });
  const evidence: RunToolEvidence = {
    callId: `tool:${callId}`,
    tool,
    arguments: { content: JSON.stringify(args), encoding: 'stored-json' },
    result: { content: JSON.stringify(result), encoding: 'stored-json' }
  };
  const messages = [
    {
      role: 'assistant',
      source: { kind: 'model' },
      content: [{ type: 'tool-call', id: callId, name: tool, arguments: JSON.stringify(args) }]
    },
    {
      role: 'tool',
      source: { kind: 'tool', callId },
      toolCallId: callId,
      content: [{ type: 'text', text: JSON.stringify(result) }]
    }
  ] satisfies [unknown, unknown];
  const read = vi.fn(async (runId: string, selectedCallId: string) => {
    expect(runId).toBe(run.id);
    expect(selectedCallId).toBe(callId);
    return evidence as RunToolEvidence | null;
  });
  const consume = vi.fn(async () => {});
  return {
    run,
    callId,
    args,
    evidence,
    messages,
    read,
    consume,
    validate: createLocalDataModelSourceValidator({ readToolEvidence: read, consume })
  };
}
it('checks the original receipt before loading a native data binding', async () => {
  const w = fixture('agent.result');
  const read = vi.fn(async () => w.run);
  const create = () =>
    createNativeDataModelSourceValidator({ readToolEvidence: w.read, consume: w.consume });
  const source = { id: w.run.id, read };
  const validate = create();
  await validate(source, w.messages);
  await validate(source, w.messages);
  expect(w.read).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
  w.read.mockResolvedValueOnce(null);
  await expect(create()(source, w.messages)).rejects.toThrow('data_model_evidence_invalid');
  expect(w.consume).not.toHaveBeenCalled();
});

it.each(['data.read', 'app.read'])('requires a live binding to consume %s', async (tool) => {
  const w = fixture(tool, { version: source(), text: 'original' });
  const read = vi.fn(async () => w.run);
  const resolveOperation = vi.fn(async () => 'data.read' as const);
  const validate = createNativeDataModelSourceValidator({
    readToolEvidence: w.read,
    consume: w.consume,
    resolveOperation
  });
  const reference = { id: w.run.id, read };
  read.mockRejectedValueOnce(new Error('binding_revoked'));
  await expect(validate(reference, w.messages)).rejects.toThrow('binding_revoked');
  expect(w.consume).not.toHaveBeenCalled();
  await validate(reference, w.messages);
  expect(w.consume.mock.calls[0]?.at(0)).toBe(w.run);
  expect(resolveOperation).toHaveBeenCalledTimes(tool === 'app.read' ? 2 : 0);
});

it.each(['data.query', 'app.query'])(
  'reauthorizes sources omitted from the exact versioned %s preview',
  async (tool) => {
    const version = source();
    const w = fixture(tool, {
      first: '前'.repeat(4000),
      sources: [{ version }],
      last: '后'.repeat(4000)
    });
    const view = budgetedRunResultView(w.evidence)!;
    expect(view).not.toContain(version.digest);
    w.messages[1].content[0]!.text = view;
    const run = { ...w.run, binding: { sessionContinuityVersion: 1 as const } };
    const reference = { id: run.id, read: vi.fn(async () => run) };
    const resolveOperation = vi.fn(async () => 'data.query' as const);
    const validate = createNativeDataModelSourceValidator({
      readToolEvidence: w.read,
      consume: w.consume,
      resolveOperation
    });
    await validate(reference, w.messages);
    expect(reference.read).toHaveBeenCalledOnce();
    expect(resolveOperation).toHaveBeenCalledTimes(tool === 'app.query' ? 2 : 0);
    expect(w.consume).toHaveBeenCalledWith(
      run,
      'data.query',
      w.args,
      [version],
      undefined,
      undefined,
      w.evidence
    );
    w.consume.mockRejectedValueOnce(new Error('original_source_revoked'));
    await expect(validate(reference, w.messages)).rejects.toThrow('original_source_revoked');
  }
);

it('refuses unversioned, changed, or stale data previews before consuming sources', async () => {
  const w = fixture('data.read', { version: source(), text: 'x'.repeat(12000) });
  const view = budgetedRunResultView(w.evidence)!;
  const block = w.messages[1].content[0]!;
  const run = { ...w.run, binding: { sessionContinuityVersion: 1 as const } };
  block.text = view;
  await expect(w.validate(w.run, w.messages)).rejects.toThrow('data_model_evidence_invalid');
  block.text = view + ' ';
  await expect(w.validate(run, w.messages)).rejects.toThrow('data_model_evidence_invalid');
  block.text = view;
  w.read.mockResolvedValueOnce({
    ...w.evidence,
    result: { ...w.evidence.result, content: w.evidence.result.content.replace('xxx', 'xxy') }
  });
  await expect(w.validate(run, w.messages)).rejects.toThrow('data_model_evidence_invalid');
  expect(w.consume).not.toHaveBeenCalled();
});

it.each(['canonical JSON', 'native receipt locator'] as const)(
  'passes original query evidence versions to the source owner with %s',
  async (format) => {
    const original = source();
    const sample = fixture('data.query', {
      status: 'supported',
      sources: [{ version: original }]
    });
    if (format === 'native receipt locator')
      sample.messages[1].content.push({
        type: 'text',
        text: `Receipt callId: ${JSON.stringify(sample.callId)}`
      });
    await sample.validate(sample.run, sample.messages);
    expect(sample.consume).toHaveBeenCalledWith(
      sample.run,
      'data.query',
      sample.args,
      [original],
      undefined,
      undefined,
      sample.evidence
    );
    expect(sample.consume.mock.calls[0]?.at(-1)).toBe(sample.evidence);
  }
);
it.each([
  'foreign locator',
  'changed value',
  'legacy ledger identity',
  'plain text receipt'
] as const)(
  'rejects projected evidence with a %s before consulting the source owner',
  async (change) => {
    const sample = fixture();
    const content = sample.messages[1].content;
    if (change === 'changed value') content[0] = { type: 'text', text: '{}' };
    if (change === 'legacy ledger identity')
      sample.read.mockResolvedValueOnce({ ...sample.evidence, callId: sample.callId });
    if (change === 'plain text receipt')
      sample.read.mockResolvedValueOnce({
        ...sample.evidence,
        result: { ...sample.evidence.result, encoding: 'text' }
      });
    const locator = change === 'foreign locator' ? 'other-call' : sample.callId;
    content.push({ type: 'text', text: `Receipt callId: ${JSON.stringify(locator)}` });
    await expect(sample.validate(sample.run, sample.messages)).rejects.toThrow(
      'data_model_evidence_invalid'
    );
    expect(sample.consume).not.toHaveBeenCalled();
  }
);
it('revalidates original exploration provenance and propagates a current source revocation', async () => {
  const original = source();
  const w = fixture('data.read', {
    generationId: newEntityId(),
    version: original,
    text: 'original confidential bytes'
  });
  w.consume.mockRejectedValueOnce(new Error('original_source_revoked'));
  await expect(w.validate(w.run, w.messages)).rejects.toThrow('original_source_revoked');
});
it.each(['receipt', 'arguments', 'result'] as const)(
  'rejects missing or mismatched %s evidence before consulting the source owner',
  async (part) => {
    const w = fixture();
    if (part === 'receipt') w.read.mockResolvedValueOnce(null);
    if (part === 'arguments')
      w.read.mockResolvedValueOnce({
        ...w.evidence,
        arguments: { content: '{}', encoding: 'stored-json' }
      });
    if (part === 'result')
      w.read.mockResolvedValueOnce({
        ...w.evidence,
        result: { content: '{}', encoding: 'stored-json' }
      });
    await expect(w.validate(w.run, w.messages)).rejects.toThrow('data_model_evidence_invalid');
    expect(w.consume).not.toHaveBeenCalled();
  }
);
it('does not infer provenance from user or assistant text that resembles a data tool result', async () => {
  const w = fixture();
  await w.validate(w.run, [
    {
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: JSON.stringify(w.messages) }]
    }
  ]);
  expect(w.read).not.toHaveBeenCalled();
  expect(w.consume).not.toHaveBeenCalled();
});
it('rejects a supported original result whose historical provenance is unavailable', async () => {
  const w = fixture('data.read', { text: 'unmapped historical content' });
  await expect(w.validate(w.run, w.messages)).rejects.toThrow(
    'data_model_source_provenance_unavailable'
  );
  expect(w.consume).not.toHaveBeenCalled();
});

it('consumes typed source snapshots recorded by the real data receipt producer', async () => {
  const { createDataSourceEvidence } = await import('@keeco/plugins/data/host/source-evidence');
  const original = source();
  const invocation = {
    subjectId: newEntityId(),
    operationId: newEntityId(),
    installationId: newEntityId(),
    releaseDigest: `sha256:${'c'.repeat(64)}`,
    sessionId: newEntityId(),
    signal: new AbortController().signal
  };
  const { signal: _signal, ...scope } = invocation;
  const result = { text: 'exact original content' };
  const evidence = createDataSourceEvidence(
    'data.read',
    invocation,
    [{ invocation: scope, source: original }],
    result
  );
  const w = fixture('data.read', { ...result, dataSourceEvidence: evidence });
  await w.validate(w.run, w.messages);
  expect(w.consume).toHaveBeenCalledWith(
    w.run,
    'data.read',
    w.args,
    [original],
    undefined,
    evidence,
    w.evidence
  );
  expect(w.consume.mock.calls[0]?.at(-1)).toBe(w.evidence);
});
it('permits an explicit empty metadata result but rejects an empty content-source claim', async () => {
  const { createDataSourceEvidence } = await import('@keeco/plugins/data/host/source-evidence');
  const invocation = {
    subjectId: newEntityId(),
    operationId: newEntityId(),
    installationId: newEntityId(),
    releaseDigest: `sha256:${'c'.repeat(64)}`,
    sessionId: newEntityId(),
    signal: new AbortController().signal
  };
  const metadata = { sources: [] };
  const evidence = createDataSourceEvidence('data.status', invocation, [], metadata);
  expect(evidence.coverage).toBe('metadata-only');
  const w = fixture('data.status', { ...metadata, dataSourceEvidence: evidence });
  await w.validate(w.run, w.messages);
  expect(w.consume).toHaveBeenCalledWith(
    w.run,
    'data.status',
    w.args,
    [],
    undefined,
    evidence,
    w.evidence
  );
  const text = { text: 'untracked source content' };
  const unsupported = createDataSourceEvidence('data.read', invocation, [], text);
  expect(unsupported.coverage).toBe('unsupported');
  const denied = fixture('data.read', { ...text, dataSourceEvidence: unsupported });
  await expect(denied.validate(denied.run, denied.messages)).rejects.toThrow(
    'data_model_source_provenance_unavailable'
  );
});
it.each(['data.directory.sync'] as const)(
  'does not claim complete coverage for %s bypassing original-source tracking',
  async (tool) => {
    const { createDataSourceEvidence } = await import('@keeco/plugins/data/host/source-evidence');
    const invocation = {
      subjectId: newEntityId(),
      operationId: newEntityId(),
      installationId: newEntityId(),
      releaseDigest: `sha256:${'c'.repeat(64)}`,
      sessionId: newEntityId(),
      signal: new AbortController().signal
    };
    const { signal: _signal, ...scope } = invocation;
    const evidence = createDataSourceEvidence(
      tool,
      invocation,
      [{ invocation: scope, source: source() }],
      {}
    );
    expect(evidence.coverage).toBe('unsupported');
    const w = fixture(tool, { dataSourceEvidence: evidence });
    await expect(w.validate(w.run, w.messages)).rejects.toThrow(
      'data_model_source_provenance_unavailable'
    );
  }
);

it('rejects a sealed successful tool message with neither original declaration nor receipt', async () => {
  const w = fixture();
  w.read.mockResolvedValueOnce(null);
  await expect(w.validate(w.run, [w.messages[1]!])).rejects.toThrow('data_model_evidence_invalid');
  expect(w.consume).not.toHaveBeenCalled();
});
it('does not impose data provenance on a ledger-proven non-data tool result', async () => {
  const w = fixture('workspace.files.list', { entries: [] });
  await w.validate(w.run, w.messages);
  expect(w.read).toHaveBeenCalledOnce();
  expect(w.consume).not.toHaveBeenCalled();
});

it('rejects a sealed successful tool message whose call identity was lost', async () => {
  const w = fixture();
  const { toolCallId: _lost, ...message } = w.messages[1]!;
  await expect(w.validate(w.run, [message])).rejects.toThrow('data_model_evidence_invalid');
  expect(w.consume).not.toHaveBeenCalled();
});

it.each(['data.methods.read', 'data.methods.search'] as const)(
  'requires original-owner result evidence for %s',
  async (tool) => {
    const { createDataSourceEvidence } = await import('@keeco/plugins/data/host/source-evidence');
    const invocation = {
      subjectId: newEntityId(),
      operationId: newEntityId(),
      installationId: newEntityId(),
      releaseDigest: 'sha256:' + 'c'.repeat(64),
      sessionId: newEntityId(),
      signal: new AbortController().signal
    };
    const result =
      tool === 'data.methods.search'
        ? { items: [], total: 0, nextOffset: null }
        : { skill: { id: newEntityId() }, instruction: 'original' };
    const proof = createDataSourceEvidence(tool, invocation, [], result);
    expect(proof).toMatchObject({
      version: 'keeco-data-source-evidence-v2',
      coverage: 'owner-result',
      sources: []
    });
    const w = fixture(tool, { ...result, dataSourceEvidence: proof });
    await w.validate(w.run, w.messages);
    expect(w.consume).toHaveBeenCalledWith(w.run, tool, w.args, [], undefined, proof, w.evidence);
    const old = fixture(tool, {
      ...result,
      dataSourceEvidence: { ...proof, version: 'keeco-data-source-evidence-v1' }
    });
    await expect(old.validate(old.run, old.messages)).rejects.toThrow(
      'data_model_source_provenance_unavailable'
    );
    const wrong = fixture('data.query', { ...result, dataSourceEvidence: proof });
    await expect(wrong.validate(wrong.run, wrong.messages)).rejects.toThrow(
      'data_model_source_provenance_unavailable'
    );
  }
);

it('covers restore with its actual original archive, including an empty archive', async () => {
  const { createDataSourceEvidence } = await import('@keeco/plugins/data/host/source-evidence');
  const invocation = {
    subjectId: newEntityId(),
    operationId: newEntityId(),
    installationId: newEntityId(),
    releaseDigest: 'sha256:' + 'c'.repeat(64),
    signal: new AbortController().signal
  };
  const { signal: _signal, ...scope } = invocation;
  const archive: VersionRef = {
    resource: { kind: 'keeco', owner: 'data-archive', entityId: newEntityId() },
    digest: 'sha256:' + 'd'.repeat(64),
    revision: 'sha256:' + 'd'.repeat(64),
    readMode: 'immutable'
  };
  const result = { buildId: newEntityId(), state: 'frozen', generationIds: [] };
  const proof = createDataSourceEvidence(
    'data.workspace.restore',
    invocation,
    [{ invocation: scope, source: archive }],
    result
  );
  expect(proof.coverage).toBe('sources');
  const w = fixture(
    'data.workspace.restore',
    { ...result, dataSourceEvidence: proof },
    {
      artifactId: archive.resource.kind === 'keeco' ? archive.resource.entityId : '',
      digest: archive.digest
    }
  );
  await w.validate(w.run, w.messages);
  expect(w.consume).toHaveBeenCalledWith(
    w.run,
    'data.workspace.restore',
    w.args,
    [archive],
    undefined,
    proof,
    w.evidence
  );
  const wrong = fixture(
    'data.workspace.restore',
    { ...result, dataSourceEvidence: proof },
    { ...w.args, artifactId: newEntityId() }
  );
  await expect(wrong.validate(wrong.run, wrong.messages)).rejects.toThrow(
    'data_model_source_provenance_unavailable'
  );
});

it('refuses restore provenance that omits the archive or uses a legacy sources-only claim', async () => {
  const { createDataSourceEvidence } = await import('@keeco/plugins/data/host/source-evidence');
  const invocation = {
    subjectId: newEntityId(),
    operationId: newEntityId(),
    installationId: newEntityId(),
    releaseDigest: 'sha256:' + 'c'.repeat(64),
    signal: new AbortController().signal
  };
  const { signal: _signal, ...scope } = invocation;
  const proof = createDataSourceEvidence(
    'data.workspace.restore',
    invocation,
    [{ invocation: scope, source: source() }],
    {}
  );
  expect(proof.coverage).toBe('unsupported');
  const w = fixture('data.workspace.restore', {
    dataSourceEvidence: { ...proof, coverage: 'sources' }
  });
  await expect(w.validate(w.run, w.messages)).rejects.toThrow(
    'data_model_source_provenance_unavailable'
  );
});

it('accepts authenticated empty directory facts and rejects coverage or result substitutions', async () => {
  const invocation = {
    subjectId: newEntityId(),
    operationId: newEntityId(),
    installationId: newEntityId(),
    releaseDigest: `sha256:${'c'.repeat(64)}`,
    sessionId: newEntityId()
  };
  const facts = {
    version: 'keeco-data-directory-completion-v1',
    invocation,
    projectId: newEntityId(),
    projectPath: '',
    recursive: false,
    dryRun: true,
    before: { revision: 0, sources: [] },
    listing: { paths: [], skipped: [], listedEntries: [], directories: [''] },
    files: [],
    after: null
  };
  const evidence = {
    version: 'keeco-data-source-evidence-v3',
    coverage: 'directory',
    invocation,
    sources: [],
    directory: facts
  };
  const result = {
    dryRun: true,
    sourceCount: 0,
    skipped: [],
    changes: { added: [], modified: [], unchanged: [], removed: [] },
    dataSourceEvidence: evidence
  };
  const accepted = fixture('data.directory.sync', result, {});
  await accepted.validate(accepted.run, accepted.messages);
  expect(accepted.consume).toHaveBeenCalledOnce();
  const wrongTool = fixture('data.status', result, {});
  await expect(wrongTool.validate(wrongTool.run, wrongTool.messages)).rejects.toThrow(
    'data_model_source_provenance_unavailable'
  );
  const changed = fixture('data.directory.sync', { ...result, sourceCount: 1 }, {});
  await expect(changed.validate(changed.run, changed.messages)).rejects.toThrow(
    'data_directory_evidence_invalid'
  );
  const missing = fixture(
    'data.directory.sync',
    {
      ...result,
      dataSourceEvidence: {
        ...evidence,
        directory: { ...facts, listing: { ...facts.listing, directories: [] } }
      }
    },
    {}
  );
  await expect(missing.validate(missing.run, missing.messages)).rejects.toThrow(
    'data_model_source_provenance_unavailable'
  );
  const downgraded = fixture(
    'data.directory.sync',
    {
      ...result,
      dataSourceEvidence: {
        version: 'keeco-data-source-evidence-v1',
        coverage: 'sources',
        invocation,
        sources: [{ invocation, source: source() }]
      }
    },
    {}
  );
  await expect(downgraded.validate(downgraded.run, downgraded.messages)).rejects.toThrow(
    'data_model_source_provenance_unavailable'
  );
});

it('resolves App results through their owner while retaining the original ledger capability', async () => {
  const capability = `app.${newEntityId()}`;
  const original = source();
  const w = fixture(capability, { version: original, text: 'original App result' });
  const resolveOperation = vi.fn(async () => 'data.read' as const);
  const validate = createLocalDataModelSourceValidator({
    readToolEvidence: w.read,
    consume: w.consume,
    resolveOperation
  });
  await validate(w.run, w.messages);
  expect(resolveOperation).toHaveBeenCalledWith(w.run, capability);
  expect(w.consume).toHaveBeenCalledWith(
    w.run,
    'data.read',
    w.args,
    [original],
    undefined,
    undefined,
    w.evidence
  );
  expect(w.evidence.tool).toBe(capability);
});

it('refuses an App result without a source resolver instead of skipping it as another domain', async () => {
  const w = fixture(`app.${newEntityId()}`);
  await expect(w.validate(w.run, w.messages)).rejects.toThrow(
    'data_application_source_resolver_required'
  );
  expect(w.consume).not.toHaveBeenCalled();
});

it('skips Data consumption only after the owner classifies a different App', async () => {
  const w = fixture(`app.${newEntityId()}`);
  const resolveOperation = vi.fn(async () => null);
  const validate = createLocalDataModelSourceValidator({
    readToolEvidence: w.read,
    consume: w.consume,
    resolveOperation
  });
  await validate(w.run, w.messages);
  expect(resolveOperation).toHaveBeenCalledWith(w.run, w.evidence.tool);
  expect(w.consume).not.toHaveBeenCalled();
});

it.each(['binding', 'operation', 'receipt'] as const)(
  'refuses changed canonical source %s',
  async (change) => {
    const w = fixture(`app.${newEntityId()}`, { version: source(), text: 'protected' });
    const resolveOperation = vi.fn(async (): Promise<'data.read' | null> => 'data.read');
    if (change === 'binding')
      resolveOperation.mockRejectedValueOnce(new Error('application_installation_stale'));
    if (change === 'operation')
      resolveOperation.mockResolvedValueOnce('data.read').mockResolvedValueOnce(null);
    if (change === 'receipt')
      w.read.mockResolvedValueOnce({ ...w.evidence, tool: `app.${newEntityId()}` });
    const validate = createLocalDataModelSourceValidator({
      readToolEvidence: w.read,
      consume: w.consume,
      resolveOperation
    });
    await expect(validate(w.run, w.messages)).rejects.toThrow();
    if (change !== 'operation') expect(w.consume).not.toHaveBeenCalled();
  }
);

it('rejects duplicate tool IDs even when a later non-Data name tries to replace an App call', async () => {
  const w = fixture(`app.${newEntityId()}`);
  w.messages.splice(1, 0, {
    role: 'assistant',
    source: { kind: 'model' },
    content: [{ type: 'tool-call', id: w.callId, name: 'another.tool', arguments: '{}' }]
  });
  await expect(w.validate(w.run, w.messages)).rejects.toThrow('data_model_evidence_invalid');
  expect(w.consume).not.toHaveBeenCalled();
});
