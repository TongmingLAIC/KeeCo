import type { LoopAggregation } from '@keeco/contracts/graph-definition';
import { GraphEvaluationError, graphNull, graphNumber, type GraphValue } from './value.js';

const mismatch = (): never => {
  throw new GraphEvaluationError('graph_schema_mismatch', '循环归约值与其声明的操作不匹配');
};

/** Exact bounded decimal addition. Exponent gaps never allocate unbounded zero strings. */
function sum(values: readonly GraphValue[]): GraphValue {
  let coefficient = 0n,
    exponent = 0;
  for (const value of values) {
    if (value.kind !== 'number') return mismatch();
    graphNumber(value.value);
    const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(value.value)!;
    let next = BigInt(`${match[1]}${match[2]}${match[3] ?? ''}`);
    let power = Number(match[4] ?? 0) - (match[3]?.length ?? 0);
    if (next === 0n) continue;
    while (next % 10n === 0n) {
      next /= 10n;
      power++;
    }
    if (coefficient === 0n) {
      coefficient = next;
      exponent = power;
      continue;
    }
    const lowest = Math.min(exponent, power);
    if (Math.max(exponent, power) - lowest > 2048)
      throw new GraphEvaluationError('graph_evaluation_budget', '精确十进制归约超出系数预算');
    coefficient =
      coefficient * 10n ** BigInt(exponent - lowest) + next * 10n ** BigInt(power - lowest);
    exponent = lowest;
    if (coefficient !== 0n)
      while (coefficient % 10n === 0n) {
        coefficient /= 10n;
        exponent++;
      }
    if (coefficient.toString().length > 1024)
      throw new GraphEvaluationError('graph_evaluation_budget', '精确十进制归约超出系数预算');
  }
  return graphNumber(
    coefficient === 0n ? '0' : exponent === 0 ? `${coefficient}` : `${coefficient}e${exponent}`
  );
}

export function reduceGraphLoopValues(
  aggregation: LoopAggregation,
  values: readonly GraphValue[]
): GraphValue {
  switch (aggregation.mode) {
    case 'collect':
      return { kind: 'array', items: [...values] };
    case 'last':
      return values.at(-1) ?? graphNull();
    case 'sum':
      return sum(values);
    case 'join':
      return {
        kind: 'string',
        value: values
          .map((v) => (v.kind === 'string' ? v.value : mismatch()))
          .join(aggregation.separator ?? '')
      };
    case 'concat':
      return {
        kind: 'array',
        items: values.flatMap((v) => (v.kind === 'array' ? [...v.items] : mismatch()))
      };
  }
}
