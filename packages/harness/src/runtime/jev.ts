import {
  assertDecisionQuestions,
  assertDecisionValues,
  type DecisionQuestion,
  type DecisionQuestions,
  type DecisionValue,
  type DecisionValues
} from './decision-questions.js';
import { deepEqualJson, type JsonValue } from './values.js';

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('jev_invalid_response');
  return value as Record<string, unknown>;
}

function encodeQuestion(question: DecisionQuestion) {
  const { instructions } = question;
  switch (question.type) {
    case 'binary':
      return { type: 'noul', instructions };
    case 'choice':
      if (question.options.length > 255) throw new Error('jev_too_many_options');
      return {
        type: 'choice',
        instructions,
        criteria: Object.fromEntries(question.options.map((name) => [name, name]))
      };
    case 'score':
      if (question.levels.length > 10) throw new Error('jev_too_many_levels');
      return { type: 'score', instructions, criteria: question.levels };
  }
}

export function encodeJev(
  model: string,
  state: JsonValue,
  questions: DecisionQuestions
): Record<string, unknown> {
  assertDecisionQuestions(questions);
  if (!model.trim() || (typeof state !== 'string' && (!state || typeof state !== 'object')))
    throw new Error('jev_invalid_request');
  return {
    model,
    state,
    questions: Object.fromEntries(
      Object.entries(questions).map(([key, question]) => [key, encodeQuestion(question)])
    )
  };
}

function expectedScore(probabilities: Readonly<Record<string, number>>): number {
  let weighted = 0;
  let total = 0;
  for (const [level, probability] of Object.entries(probabilities)) {
    if (!Number.isFinite(probability)) throw new Error('jev_invalid_probability');
    weighted += Number(level) * probability;
    total += probability;
  }
  return weighted / total;
}

function decodeAnswer(raw: unknown, question: DecisionQuestion): DecisionValue {
  const answer = record(raw);
  if (question.type === 'binary') {
    if (answer.type !== 'noul' || typeof answer.noul !== 'number')
      throw new Error('jev_invalid_noul');
    return { type: 'binary', probability: answer.noul };
  }
  const { confidence } = answer;
  if (answer.type !== question.type || typeof confidence !== 'number')
    throw new Error('jev_invalid_answer');
  const probabilities = record(answer.probabilities) as Record<string, number>;
  if (question.type === 'choice') {
    if (typeof answer.choice !== 'string') throw new Error('jev_invalid_choice');
    return { type: 'choice', choice: answer.choice, confidence, probabilities };
  }
  if (
    typeof answer.score !== 'number' ||
    !deepEqualJson(answer.legend, { ...question.levels }) ||
    Math.abs(answer.score - expectedScore(probabilities)) > 0.01
  )
    throw new Error('jev_invalid_score');
  return { type: 'score', score: answer.score, confidence, probabilities };
}

export function decodeJev(raw: unknown, questions: DecisionQuestions): DecisionValues {
  const answers = record(record(raw).answers);
  if (Object.keys(answers).length !== Object.keys(questions).length)
    throw new Error('jev_invalid_answers');
  const values = Object.fromEntries(
    Object.entries(questions).map(([key, question]) => {
      if (!Object.hasOwn(answers, key)) throw new Error('jev_missing_answer');
      return [key, decodeAnswer(answers[key], question)];
    })
  );
  assertDecisionValues(questions, values);
  return values;
}

// AutoTrust /decide uses a fixed 0–5 scale and takes the rubric in the question.
const novitaScale = ['0', '1', '2', '3', '4', '5'];

export function encodeNovitaJev(
  state: JsonValue,
  question: DecisionQuestion
): Record<string, unknown> {
  assertDecisionQuestions({ answer: question });
  let instructions = question.instructions;
  if (question.type === 'score') {
    if (question.levels.length !== novitaScale.length) throw new Error('jev_unsupported_scale');
    instructions += '\n0–5: ' + JSON.stringify({ ...question.levels });
    if (instructions.length > 16000) throw new Error('jev_question_too_long');
  }
  return {
    state: typeof state === 'string' ? state : JSON.stringify(state),
    kind: question.type === 'binary' ? 'noul' : question.type,
    question: instructions,
    ...(question.type === 'choice' && { options: question.options }),
    thinking: 'off'
  };
}

export function decodeNovitaJev(raw: unknown, question: DecisionQuestion): DecisionValue {
  const { options, probabilities, choice, choice_index: index } = record(raw);
  if (
    !Array.isArray(options) ||
    !Array.isArray(probabilities) ||
    options.length !== probabilities.length ||
    !options.every((option) => typeof option === 'string') ||
    typeof choice !== 'string' ||
    typeof index !== 'number' ||
    !Number.isInteger(index) ||
    options[index] !== choice
  )
    throw new Error('jev_invalid_response');
  const labels =
    question.type === 'choice'
      ? question.options
      : question.type === 'score'
        ? novitaScale
        : options.includes('true')
          ? ['false', 'true']
          : ['no', 'yes'];
  if (
    options.length !== labels.length ||
    (question.type !== 'binary' && !deepEqualJson(options, labels))
  )
    throw new Error('jev_invalid_options');
  const distribution = Object.fromEntries<number>(options.map((key, i) => [key, probabilities[i]]));
  const selected = { type: 'choice', choice, probabilities: distribution } as const;
  assertDecisionValues(
    { answer: { type: 'choice', instructions: question.instructions, options: labels } },
    { answer: selected }
  );
  if (question.type === 'choice') return selected;
  if (question.type === 'binary') return { type: 'binary', probability: distribution[labels[1]!]! };
  if (question.levels.length !== novitaScale.length) throw new Error('jev_unsupported_scale');
  return { type: 'score', score: expectedScore(distribution), probabilities: distribution };
}
