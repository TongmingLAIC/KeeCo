import type { ToolDecisionFacts } from '@keeco/harness/runtime/tools';
import contributions from './bindings/tool.risk.js';

export type OperationRisk = ToolDecisionFacts['risk'];
type Classifier = (input: {
  id: string;
  operation?: string;
  sideEffect: 'none' | 'idempotent' | 'external-unknown';
}) => OperationRisk;
const classifiers: readonly Classifier[] = contributions;
if (classifiers.length > 1) throw new Error('Conflicting tool risk classifiers');
export const operationRisk: Classifier = classifiers[0] ?? (() => 'unknown');
