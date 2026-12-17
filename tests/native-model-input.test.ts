import { describe, expect, it } from 'vitest';
import {
  observeHarnessTimings,
  sealModelDispatchInput,
  sameModelDispatchInput,
  validModelDispatchInput,
  nativeModelBoundary,
  validNativeModelEntry
} from '@keeco/harness';
import { fixtureUserEvent } from './fixtures/dsh-run-path/helpers.js';
import type { SessionEvent } from '@keeco/harness/runtime/session';

function request() {
  return {
    provider: 'governed',
    model: 'model',
    system: 'instructions',
    messages: [
      {
        id: 'message-1',
        role: 'tool',
        content: [{ type: 'text', text: 'done' }],
        toolCallId: 'call-1',
        source: { kind: 'tool', callId: 'call-1' }
      }
    ],
    tools: [{ name: 'tool', parameters: { type: 'object', required: ['operation'] } }],
    contextEvidence: [{ kind: 'keeco.references', value: { revision: 1 } }]
  };
}

describe('native model input evidence', () => {
  it('normalizes and hashes a detached snapshot once while rechecking every current input', () => {
    const stages: string[] = [];
    const stop = observeHarnessTimings(({ name }) => stages.push(name));
    try {
      const source = request();
      const saved = sealModelDispatchInput(source);
      const entry = {
        version: 'native-model-entry-v1',
        phase: 'entered',
        attempts: 1,
        priorAttempts: []
      };
      const nested = (saved.request as typeof source).messages[0]!.content;
      expect(Object.isFrozen(saved.request)).toBe(true);
      expect(Object.isFrozen(nested)).toBe(true);
      expect(Reflect.set(nested[0]!, 'text', 'forged')).toBe(false);
      for (const current of [source, structuredClone(source), { ...source, optional: undefined }]) {
        const check = sealModelDispatchInput(current, saved.request);
        expect(check.request).toBe(saved.request);
        expect(sameModelDispatchInput(saved, check)).toBe(true);
        expect(validNativeModelEntry({ ...check, entry })).toBe(true);
      }
      expect(validNativeModelEntry({ ...saved, entry: { ...entry, attempts: 0 } })).toBe(false);
      expect(validModelDispatchInput({ ...saved, requestDigest: 'forged' })).toBe(false);
      expect(stages.filter((n) => n === 'modelInput.canonical')).toHaveLength(1);
      expect(stages.filter((n) => n === 'modelInput.digest')).toHaveLength(1);
      expect(stages.filter((n) => n === 'modelInput.compare')).toHaveLength(3);
      source.messages[0]!.content[0]!.text = 'changed after dispatch';
      expect(sameModelDispatchInput(saved, sealModelDispatchInput(source, saved.request))).toBe(
        false
      );
    } finally {
      stop();
    }
  });

  it('preserves the v1 digest and captures regenerated transport IDs without trusting external freezes', () => {
    const value = {
      system: 'a',
      messages: [
        { role: 'user', id: 'x', content: [{ text: '你好😀', type: 'text', id: 'nested' }] },
        { id: 'y', toolCallId: 't', role: 'tool', content: [] }
      ],
      z: null,
      a: undefined,
      tools: [
        { parameters: JSON.parse('{"__proto__":true,"2":"two","11":false,"a":0}'), name: 'n' }
      ]
    };
    const saved = sealModelDispatchInput(value);
    expect(saved.requestDigest).toBe(
      'sha256:586c015cee64bd2f0f789e91198715028778cbbd4b07b23862be686bbf1b0595'
    );
    value.messages[0]!.id = 'new';
    const next = sealModelDispatchInput(value, saved.request);
    expect(next.requestDigest).toBe(saved.requestDigest);
    expect(next.request.messages).toEqual(value.messages);
    const decoded = structuredClone(saved);
    Object.freeze(decoded.request);
    expect(validModelDispatchInput(decoded)).toBe(true);
    (decoded.request as typeof value).messages[0]!.content[0]!.id = 'other';
    expect(validModelDispatchInput(decoded)).toBe(false);
    expect(sealModelDispatchInput(decoded.request, decoded.request).requestDigest).not.toBe(
      saved.requestDigest
    );
  });

  it('never invokes array accessors or caller-supplied mapping functions to reuse a seal', () => {
    const source = request();
    const saved = sealModelDispatchInput(source);
    const messages = source.messages;
    Object.defineProperty(messages, 'map', { value: () => saved.request.messages });
    messages[0]!.role = 'user';
    expect(sealModelDispatchInput(source, saved.request).requestDigest).not.toBe(
      saved.requestDigest
    );
    Object.defineProperty(messages, 0, {
      get() {
        throw new Error('accessor invoked');
      }
    });
    expect(() => sealModelDispatchInput(source, saved.request)).toThrow(
      'native_model_input_not_json'
    );
  });

  it('locates the same adopted boundary across prompt refresh and ignores queued but unadopted messages', () => {
    const user = fixtureUserEvent(0, 'goal', 'original goal');
    const context = fixtureUserEvent(2, 'context', 'new memory');
    const dynamic = {
      ...context,
      data: { ...context.data, source: { kind: 'runtime-context' } }
    } as SessionEvent;
    const queued = fixtureUserEvent(3, 'queued', 'not yet adopted');
    const events = [
      user,
      { type: 'turn/start', seq: 1, data: { turn: 2 } } as SessionEvent,
      dynamic,
      queued
    ];
    const adopted = new Set(['msg-goal', 'msg-context']);
    expect(nativeModelBoundary(events, adopted)).toEqual(nativeModelBoundary([user]));
    adopted.add('msg-queued');
    expect(nativeModelBoundary(events, adopted)?.seq).toBe(3);
    expect(nativeModelBoundary([dynamic])).toBeNull();
  });

  it('requires a complete known entry proof independently of the input digest', () => {
    const input = sealModelDispatchInput(request());
    expect(validNativeModelEntry(input)).toBe(false);
    expect(
      validNativeModelEntry({
        ...input,
        entry: {
          version: 'native-model-entry-v1',
          phase: 'prepared',
          attempts: 1,
          priorAttempts: []
        }
      })
    ).toBe(true);
    expect(
      validNativeModelEntry({
        ...input,
        entry: {
          version: 'native-model-entry-v1',
          phase: 'prepared',
          attempts: 2,
          priorAttempts: [null]
        }
      })
    ).toBe(false);
  });
  it('retains complete detached input while transport IDs and JSONB key order do not change identity', () => {
    const input = request(),
      saved = sealModelDispatchInput(input);
    const replay = { ...input, messages: input.messages.map((m) => ({ ...m, id: 'rebuilt' })) };
    expect(sameModelDispatchInput(saved, sealModelDispatchInput(replay))).toBe(true);
    expect(validModelDispatchInput(JSON.parse(JSON.stringify(saved)))).toBe(true);
    input.messages[0]!.content[0]!.text = 'mutated';
    expect(JSON.stringify(saved)).toContain('done');
    expect(sameModelDispatchInput(saved, sealModelDispatchInput(input))).toBe(false);
  });

  it.each(['role', 'tool-result-id', 'schema', 'system', 'source'] as const)(
    'rejects changed %s even if the legacy call hash is unchanged',
    (field) => {
      const input = request(),
        saved = sealModelDispatchInput(input);
      if (field === 'role') input.messages[0]!.role = 'user';
      if (field === 'tool-result-id') input.messages[0]!.toolCallId = 'other-call';
      if (field === 'schema') input.tools[0]!.parameters.required = ['different'];
      if (field === 'system') input.system = 'different instructions';
      if (field === 'source') input.contextEvidence[0]!.value.revision++;
      expect(sameModelDispatchInput(saved, sealModelDispatchInput(input))).toBe(false);
    }
  );

  it('does not accept a forged digest, unknown version or non-JSON evidence', () => {
    const saved = sealModelDispatchInput(request());
    expect(validModelDispatchInput({ ...saved, requestDigest: 'sha256:fake' })).toBe(false);
    expect(validModelDispatchInput({ ...saved, version: 'future' })).toBe(false);
    expect(() => sealModelDispatchInput({ messages: [], unsafe: () => 'not data' })).toThrow(
      'native_model_input_not_json'
    );
  });
});

it('bounds durable inputs to the adapter view and still validates legacy seals and current authority', async () => {
  const { currentNativeModelRequest } = await import('@keeco/harness');
  const context = (id: string, text: string) => ({
    id,
    role: 'user',
    source: { kind: 'runtime-context' },
    content: [{ type: 'text', text }]
  });
  const human = {
    ...context('human', 'Current runtime context: user-authored text'),
    source: { kind: 'user' }
  };
  const original = {
    ...request(),
    messages: [
      human,
      context('old', 'x'.repeat(400000)),
      ...request().messages,
      context('latest', 'current authorized sources')
    ]
  };
  const legacy = sealModelDispatchInput(original);
  const projected = currentNativeModelRequest(original);
  const current = sealModelDispatchInput(projected);
  expect(projected.messages as unknown[]).toHaveLength(3);
  expect(original.messages).toHaveLength(4);
  expect(JSON.stringify(current).length).toBeLessThan(3000);
  expect(sameModelDispatchInput(legacy, current)).toBe(true);
  expect(
    sameModelDispatchInput(
      { ...legacy, request: { ...legacy.request, system: 'tampered' } },
      current
    )
  ).toBe(false);
  expect(
    sameModelDispatchInput(legacy, sealModelDispatchInput({ ...projected, contextEvidence: [] }))
  ).toBe(false);
  expect(
    sameModelDispatchInput(
      legacy,
      sealModelDispatchInput({
        ...projected,
        messages: [human, ...request().messages, context('latest', 'different authority')]
      })
    )
  ).toBe(false);
});
