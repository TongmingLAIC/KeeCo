/** Anonymous browser observations, not authoritative task or billing counters. */
export const productMetricLimits = {
  first_message_ms: 30 * 24 * 60 * 60 * 1000,
  approval_shown: 1,
  approval_handled: 1,
  approval_wait_ms: 30 * 24 * 60 * 60 * 1000,
  question_shown: 1,
  question_handled: 1,
  question_wait_ms: 30 * 24 * 60 * 60 * 1000,
  attention_opened: 1,
  attention_handled: 1,
  task_succeeded: 1,
  task_failed: 1,
  task_canceled: 1,
  task_abandoned: 1,
  task_succeeded_reported_problem: 1,
  task_interventions: 512,
  task_interventions_unavailable: 1
} as const;
export type ProductMetricName = keyof typeof productMetricLimits;
export function validProductMetric(name: unknown, value: unknown): name is ProductMetricName {
  if (typeof name !== 'string' || !Object.hasOwn(productMetricLimits, name)) return false;
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= (name.endsWith('_ms') || name === 'task_interventions' ? 0 : 1) &&
    value <= productMetricLimits[name as ProductMetricName]
  );
}
