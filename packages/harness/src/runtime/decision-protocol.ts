import { sha256Hex } from '@keeco/contracts/sha256';
import { snapshotJsonValue, type JsonValue } from './values.js';
import type { DecisionBinding, DecisionRequest } from './decision.js';

function canonical(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) => `${JSON.stringify(key)}:${canonical((value as Record<string, JsonValue>)[key]!)}`
      )
      .join(',')}}`;
  return JSON.stringify(value);
}

/** Same immutable decision identity on every host; no runtime service is needed to verify it. */
export function decisionRequestDigest(request: DecisionRequest, binding: DecisionBinding): string {
  const data = snapshotJsonValue({ request, binding });
  if (data === undefined) throw new Error('decision_invalid_json');
  return sha256Hex(canonical(data));
}
