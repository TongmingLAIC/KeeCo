export type DecisionQuestion =
  | { readonly type: 'binary'; readonly instructions: string }
  | { readonly type: 'choice'; readonly instructions: string; readonly options: readonly string[] }
  | { readonly type: 'score'; readonly instructions: string; readonly levels: readonly string[] };

type Distribution = {
  readonly probabilities: Readonly<Record<string, number>>;
  readonly confidence?: number;
};
export type DecisionValue =
  | { readonly type: 'binary'; readonly probability: number }
  | ({ readonly type: 'choice'; readonly choice: string } & Distribution)
  | ({ readonly type: 'score'; readonly score: number } & Distribution);
export type DecisionQuestions = Readonly<Record<string, DecisionQuestion>>;
export type DecisionValues = Readonly<Record<string, DecisionValue>>;

const probability = (value: number) => Number.isFinite(value) && value >= 0 && value <= 1;
const label = (value: string) =>
  typeof value === 'string' && !!value.trim() && value.length <= 1024;
const map = (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value);

export function assertDecisionQuestions(questions: DecisionQuestions): void {
  if (!map(questions) || !Object.keys(questions).length || Object.keys(questions).length > 32)
    throw new Error('decision_invalid_questions');
  for (const [key, q] of Object.entries(questions)) {
    if (
      !/^[a-zA-Z][a-zA-Z0-9_.-]{0,95}$/.test(key) ||
      !map(q) ||
      typeof q.instructions !== 'string' ||
      !q.instructions.trim() ||
      q.instructions.length > 16000
    )
      throw new Error('decision_invalid_question');
    if (q.type === 'binary') continue;
    const labels = q.type === 'choice' ? q.options : q.type === 'score' ? q.levels : undefined;
    if (
      !Array.isArray(labels) ||
      labels.length < 2 ||
      labels.length > 256 ||
      new Set(labels).size !== labels.length ||
      !labels.every(label)
    )
      throw new Error('decision_invalid_options');
  }
}

export function assertDecisionValues(questions: DecisionQuestions, values: DecisionValues): void {
  assertDecisionQuestions(questions);
  if (!map(values) || Object.keys(questions).length !== Object.keys(values).length)
    throw new Error('decision_invalid_answers');
  for (const [key, q] of Object.entries(questions)) {
    const v = values[key];
    if (!v || !Object.hasOwn(values, key) || v.type !== q.type)
      throw new Error('decision_answer_mismatch');
    if (v.type === 'binary') {
      if (!probability(v.probability)) throw new Error('decision_invalid_probability');
      continue;
    }
    const keys =
      q.type === 'choice' ? q.options : q.type === 'score' ? q.levels.map((_, i) => String(i)) : [];
    const p = v.probabilities;
    if (
      !map(p) ||
      Object.keys(p).length !== keys.length ||
      keys.some((k) => !Object.hasOwn(p, k) || !probability(p[k]!)) ||
      Math.abs(Object.values(p).reduce((sum, x) => sum + x, 0) - 1) > 0.01 ||
      (v.confidence !== undefined && !probability(v.confidence))
    )
      throw new Error('decision_invalid_distribution');
    if (v.type === 'choice') {
      if (!keys.includes(v.choice) || p[v.choice] !== Math.max(...Object.values(p)))
        throw new Error('decision_invalid_choice');
    } else if (!Number.isFinite(v.score) || v.score < 0 || v.score > keys.length - 1)
      throw new Error('decision_invalid_score');
  }
}
