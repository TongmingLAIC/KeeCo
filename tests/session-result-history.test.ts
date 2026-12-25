import { expect, it, vi } from 'vitest';
import { agentRuntimeTools } from '@keeco/plugins/sessions';
import { historyContentDigest } from '@keeco/agent-runtime';
import { evidenceFixture } from './fixtures/session-evidence.js';

async function fixture(question = false) {
  const f = await evidenceFixture();
  if (question) {
    const trace = {
      ...f.trace,
      tool: 'session.question',
      result: { questionId: 'question', published: true },
      invocation: {
        ...f.trace.invocation,
        name: 'session.question',
        arguments: '{"question":"选择语言"}'
      }
    };
    f.run.input.sessionContext!.sections = [
      {
        ...f.section,
        text: JSON.stringify({
          traceReference: f.evidence.reference,
          trace,
          truncated: false
        })
      }
    ];
    f.getCall.mockResolvedValue(trace);
    await f.store.foldItemEvent(f.scope, 'session', {
      ...f.fold,
      throughSeq: 1,
      payload: { ...f.fold.payload, tool: trace.tool }
    });
    f.authorizeSource.mockResolvedValue('unsupported');
  }
  const ledger = { listCalls: vi.fn(async () => []), readToolEvidence: vi.fn(async () => null) };
  const tool = agentRuntimeTools({
    store: ledger,
    catalog: { describeCapability: () => null },
    historicalResult: (run, input, signal) => f.reader.readCallResult(run, input, signal)
  }).find((tool) => tool.id === 'agent.result')!;
  const read = (input: Record<string, unknown>, signal?: AbortSignal) =>
    tool.run(tool.schema.parse(input), f.run, signal);
  return { ...f, ledger, tool, read };
}

it('reads the original question receipt from sealed Session history without inventing an answer', async () => {
  const f = await fixture(true);
  const result = await f.read({ callId: 'receipt' });
  expect(result).toMatchObject({
    sourceRunId: 'previous',
    historical: true,
    tool: 'session.question',
    content: '{"questionId":"question","published":true}'
  });
  const args = await f.read({ callId: 'receipt', part: 'arguments', maxCharacters: 5 });
  expect(args).toMatchObject({
    content: '{"que',
    nextOffset: 5,
    contentDigest: historyContentDigest('{"question":"选择语言"}')
  });
  await expect(
    f.read({ callId: 'receipt', expectedDigest: `sha256:${'0'.repeat(64)}` })
  ).rejects.toThrow('digest_mismatch');
  await expect(f.read({ callId: 'receipt', part: 'failure' })).rejects.toThrow(
    'tool_result_not_found'
  );
  expect((await f.read({ part: 'index' })).calls).toEqual([]);
});

it('reauthorizes historical resources and never searches arbitrary runs or sessions', async () => {
  const f = await fixture();
  expect(await f.read({ callId: 'receipt' })).toMatchObject({
    sourceRunId: 'previous',
    historical: true
  });
  f.authorizeSource.mockResolvedValue(false);
  await expect(f.read({ callId: 'receipt' })).rejects.toThrow('session_evidence_source_denied');
  f.authorizeSource.mockResolvedValue('unsupported');
  await expect(f.read({ callId: 'receipt' })).rejects.toThrow(
    'session_evidence_source_unsupported'
  );
  f.getCall.mockClear();
  await expect(f.read({ callId: 'unknown' })).rejects.toThrow('tool_result_not_found');
  expect(f.getCall).not.toHaveBeenCalled();
  f.run.input.sessionContext!.sessionId = 'another-session';
  await expect(f.read({ callId: 'receipt' })).rejects.toThrow('session_evidence_access_denied');
});

it('refuses changed traces, changed membership, ambiguous calls and cancellation', async () => {
  const f = await fixture();
  f.getCall.mockResolvedValueOnce({ ...f.trace, result: 'changed' });
  await expect(f.read({ callId: 'receipt' })).rejects.toThrow(
    'session_evidence_changed_or_unavailable'
  );
  const sections = f.run.input.sessionContext!.sections;
  f.run.input.sessionContext!.sections = [...sections, f.section];
  await expect(f.read({ callId: 'receipt' })).rejects.toThrow('tool_result_ambiguous');
  f.run.input.sessionContext!.sections = sections;
  f.run.input.sessionContext!.sourceInputSeq = 10;
  await expect(f.read({ callId: 'receipt' })).rejects.toThrow('session_evidence_access_denied');
  const controller = new AbortController();
  controller.abort(new Error('cancelled'));
  await expect(f.read({ callId: 'receipt' }, controller.signal)).rejects.toThrow('cancelled');
});

it('prefers the current run and keeps historical receipts out of goal evidence', async () => {
  const f = await fixture();
  const original = await f.reader.readCall(f.run, 'receipt');
  f.ledger.readToolEvidence.mockResolvedValue(original!.evidence as never);
  f.authorizeSource.mockClear();
  // A current Office receipt still needs its own resource owner; history cannot bypass it.
  await expect(f.read({ callId: 'receipt' })).rejects.toThrow('resource_evidence_unavailable');
  expect(f.authorizeSource).not.toHaveBeenCalled();
});

it('rechecks the original source under a later turn’s reading floor when validating a historical copy', async () => {
  const f = await fixture(true);
  const section = f.run.input.sessionContext!.sections[0]!;
  const wrapper = JSON.parse(section.text);
  wrapper.traceReference = `native-call:${f.trace.runId}:${f.trace.callId}`;
  f.run.input.sessionContext!.sections = [{ ...section, text: JSON.stringify(wrapper) }];
  await f.store.foldItemEvent(f.scope, 'session', {
    ...f.fold,
    itemId: wrapper.traceReference,
    throughSeq: 2,
    payload: { ...f.fold.payload, tool: 'session.question' }
  });
  const later = structuredClone(f.run);
  later.id = 'later';
  later.input.sessionContext!.sections = [];
  const parameters = { callId: 'receipt', part: 'result' };
  expect(await f.reader.readCallResult(f.run, parameters, undefined, later)).toEqual(
    await f.read(parameters)
  );
  later.input.sessionContext!.sourceInputSeq = 10;
  await expect(f.reader.readCallResult(f.run, parameters, undefined, later)).rejects.toThrow(
    'session_evidence_access_denied'
  );
  later.input.sessionContext!.sourceInputSeq = 0;
  later.input.sessionContext!.sessionId = 'another-session';
  await expect(f.reader.readCallResult(f.run, parameters, undefined, later)).rejects.toThrow(
    'session_evidence_access_denied'
  );
});
