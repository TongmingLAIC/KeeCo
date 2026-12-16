import { createDecisionProviderPlugin, HarnessHost, ModuleResolver } from '@keeco/harness';
import {
  createJevDecisionProvider,
  decodeJev,
  decodeNovitaJev,
  encodeJev,
  encodeNovitaJev
} from '@keeco/harness/portable';
import { SessionId } from '@keeco/harness/runtime/session';
import { createUserMessage } from '@keeco/harness/runtime/types';
import { newEntityId } from '@keeco/ids';
import { expect, it, onTestFinished, vi } from 'vitest';

const state = { request: '对照上次聊过的方案和现行制度。' };
const questions = {
  history: { type: 'binary', instructions: '需要既往对话吗？' },
  source: { type: 'choice', instructions: '制度来源？', options: ['knowledge', 'unknown'] },
  relevance: { type: 'score', instructions: '相关程度？', levels: ['无关', '背景', '直接依据'] }
} as const;
const answers = {
  relevance: {
    type: 'score',
    score: 1.25,
    confidence: 0.6,
    probabilities: { 0: 0, 1: 0.75, 2: 0.25 },
    legend: { 0: '无关', 1: '背景', 2: '直接依据' }
  },
  source: {
    type: 'choice',
    choice: 'knowledge',
    confidence: 0.7,
    probabilities: { knowledge: 0.8, unknown: 0.2 }
  },
  history: { type: 'noul', noul: 0.9 }
};

it('matches mixed System One answers by name and keeps confidence distinct from probabilities', () => {
  expect(encodeJev('jev-latest', state, questions)).toEqual({
    model: 'jev-latest',
    state,
    questions: {
      history: { type: 'noul', instructions: questions.history.instructions },
      source: {
        type: 'choice',
        instructions: questions.source.instructions,
        criteria: { knowledge: 'knowledge', unknown: 'unknown' }
      },
      relevance: {
        type: 'score',
        instructions: questions.relevance.instructions,
        criteria: questions.relevance.levels
      }
    }
  });
  expect(decodeJev({ model: 'jev-1.14.0', answers }, questions)).toEqual({
    history: { type: 'binary', probability: 0.9 },
    source: answers.source,
    relevance: {
      type: 'score',
      score: 1.25,
      confidence: 0.6,
      probabilities: { 0: 0, 1: 0.75, 2: 0.25 }
    }
  });
});

it('rejects mismatched answers, changed rubrics and malformed probability data', () => {
  const { history, source, relevance } = answers;
  for (const invalid of [
    { history, source },
    { ...answers, extra: history },
    { source, relevance, other: history },
    { ...answers, history: { type: 'score', noul: 1 } },
    { ...answers, history: { type: 'noul', noul: 1.1 } },
    { ...answers, source: { ...source, choice: 'other' } },
    { ...answers, source: { ...source, confidence: undefined } },
    { ...answers, source: { ...source, probabilities: { knowledge: 1, other: 0 } } },
    { ...answers, relevance: { ...relevance, legend: { ...relevance.legend, 0: '直接依据' } } },
    { ...answers, relevance: { ...relevance, score: 2 } },
    { ...answers, relevance: { ...relevance, probabilities: { 0: 1, 1: 1, 2: 0 } } }
  ])
    expect(() => decodeJev({ answers: invalid }, questions)).toThrow();
});

async function fixture(mode: 'enforce' | 'shadow' | 'missing' = 'enforce') {
  const host = new HarnessHost();
  onTestFinished(async () => {
    await host.close();
  });
  const reference = { id: 'typed-jev', version: '1' };
  const invoke = vi.fn(async () => ({ answers }));
  const provider = createJevDecisionProvider({ ...reference, model: 'jev-1.14.0', invoke });
  const generation = await host.prepare({
    publicationId: newEntityId(),
    entries: [],
    moduleResolver: new ModuleResolver({ mode: 'release' }),
    decisionPlugins: mode === 'missing' ? [] : [createDecisionProviderPlugin(provider)]
  });
  const ctx = generation.internalContext();
  const { decision } = ctx;
  const point = { id: 'discovery', version: '1', choices: ['history', 'knowledge', 'draft'] };
  decision.registerPoint(
    {
      ...point,
      validateState() {},
      questionnaire: {
        questions: () => questions,
        suggest: ({ history, source }) => [
          ...(history?.type === 'binary' && history.probability > 0.8 ? ['history'] : []),
          ...(source?.type === 'choice' ? [source.choice] : [])
        ]
      }
    },
    {
      version: '1',
      provider: reference,
      mode: mode === 'shadow' ? 'shadow' : 'enforce',
      timeoutMs: 1000
    }
  );
  const { agent } = await ctx.agents.create({
    sessionId: SessionId(newEntityId()),
    agentOptions: { provider: 'fixture', model: 'fixture' }
  });
  const { session } = agent;
  const evidence = session.append(
    'user/message',
    createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: state.request }]
    }),
    { surfaceOp: 'append' }
  );
  const request = {
    point: point.id,
    occurrence: String(evidence.seq),
    turn: 1,
    step: 1,
    candidates: point.choices,
    state
  };
  const signal = new AbortController().signal;
  return { decision, session, request, signal, invoke, evidenceSeq: evidence.seq };
}

it('records the host selection, then replays only that subset without repeating inference', async () => {
  const { decision, session, request, signal, invoke, evidenceSeq } = await fixture();
  const result = await decision.ask(session, request, signal);
  expect(result?.suggestions).toEqual(['history', 'knowledge']);
  expect(invoke).toHaveBeenCalledWith({
    sessionId: session.id,
    decisionId: result!.id,
    signal: expect.any(AbortSignal),
    body: encodeJev('jev-1.14.0', state, questions)
  });
  const consume = (selected: string[]) =>
    decision.consume(session, result!.id, selected, evidenceSeq, signal);
  await expect(consume(['draft'])).rejects.toThrow('decision_invalid_consumption');
  await consume(['knowledge']);
  await consume(['knowledge']);
  await expect(consume(['history'])).rejects.toThrow('decision_application_conflict');
  expect(await decision.ask(session, request, signal)).toEqual({
    ...result,
    suggestions: ['knowledge']
  });
  expect(session.workingEvents().filter((e) => e.type === 'decision/consumed')).toHaveLength(1);
  expect(invoke).toHaveBeenCalledTimes(1);
});

it('refuses invalid answers and suggestions outside the current candidates', async () => {
  const { decision, session, request, signal, invoke } = await fixture();
  invoke.mockResolvedValueOnce({ answers: { ...answers, history: { type: 'noul', noul: 2 } } });
  expect(await decision.ask(session, request, signal)).toBeUndefined();
  const restricted = { ...request, occurrence: 'restricted', candidates: ['history'] };
  expect(await decision.ask(session, restricted, signal)).toBeUndefined();
  expect(decision.records(session)).toMatchObject([
    { outcome: { status: 'failed' } },
    { outcome: { status: 'failed', reason: 'decision_invalid_suggestions' } }
  ]);
});

it.each(['shadow', 'missing'] as const)(
  'leaves the caller on its default path in %s mode',
  async (mode) => {
    const { decision, session, request, signal, invoke, evidenceSeq } = await fixture(mode);
    expect(await decision.ask(session, request, signal)).toBeUndefined();
    const records = decision.records(session);
    if (mode === 'missing') {
      expect(invoke).not.toHaveBeenCalled();
      expect(records).toHaveLength(0);
    } else {
      expect(records[0]?.outcome?.status).toBe('answered');
      await expect(
        decision.consume(session, records[0]!.id, ['history'], evidenceSeq, signal)
      ).rejects.toThrow();
    }
  }
);

it('reads Novita affirmative probability by label even when the winning label is negative', () => {
  const { history } = questions;
  expect(encodeNovitaJev(state, history)).toEqual({
    kind: 'noul',
    state: JSON.stringify(state),
    question: history.instructions,
    thinking: 'off'
  });
  const binary = {
    options: ['false', 'true'],
    choice: 'false',
    choice_index: 0,
    probabilities: [0.9, 0.1]
  };
  expect(decodeNovitaJev(binary, history)).toEqual({ type: 'binary', probability: 0.1 });
  expect(decodeNovitaJev({ ...binary, choice: 'yes', options: ['yes', 'no'] }, history)).toEqual({
    type: 'binary',
    probability: 0.9
  });
  expect(() => decodeNovitaJev({ ...binary, options: ['false', 'other'] }, history)).toThrow();
  expect(() => decodeNovitaJev({ ...binary, probabilities: [0.9, 0.8] }, history)).toThrow();
});

it('binds the Novita choice and probability vector to the requested options', () => {
  const { source } = questions;
  const response = {
    options: source.options,
    choice: 'unknown',
    choice_index: 1,
    probabilities: [0.4, 0.6]
  };
  expect(encodeNovitaJev('text', source)).toEqual({
    kind: 'choice',
    state: 'text',
    question: source.instructions,
    options: source.options,
    thinking: 'off'
  });
  expect(decodeNovitaJev(response, source)).toEqual({
    type: 'choice',
    choice: 'unknown',
    probabilities: { knowledge: 0.4, unknown: 0.6 }
  });
  expect(() => decodeNovitaJev({ ...response, choice_index: 0 }, source)).toThrow();
  expect(() => decodeNovitaJev({ ...response, options: ['other', 'unknown'] }, source)).toThrow();
});

it('uses the expectation over Novita’s fixed six levels and refuses other rubrics', () => {
  const score = {
    ...questions.relevance,
    levels: ['none', 'low', 'some', 'medium', 'high', 'full']
  };
  const raw = {
    options: ['0', '1', '2', '3', '4', '5'],
    choice: '4',
    choice_index: 4,
    probabilities: [0, 0, 0, 0, 0.75, 0.25]
  };
  expect(encodeNovitaJev(state, score).question).toContain(JSON.stringify({ ...score.levels }));
  expect(decodeNovitaJev(raw, score)).toEqual({
    type: 'score',
    score: 4.25,
    probabilities: { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0.75, 5: 0.25 }
  });
  expect(() => encodeNovitaJev(state, questions.relevance)).toThrow();
  expect(() => decodeNovitaJev(raw, questions.relevance)).toThrow();
});
