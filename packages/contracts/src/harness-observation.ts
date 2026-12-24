import { z } from 'zod';

export const harnessDomains = [
  'loop',
  'context',
  'tools',
  'permission',
  'memory',
  'orchestration',
  'verification',
  'runtime'
] as const;
export type HarnessDomain = (typeof harnessDomains)[number];

/** A redacted observation of one authorized step. Never a grant, retry command or completion proof. */
export const harnessObservationSchema = z.strictObject({
  version: z.literal(1),
  domain: z.enum(harnessDomains),
  outcome: z.enum([
    'observed',
    'waiting',
    'completed',
    'blocked',
    'failed',
    'cancelled',
    'recovering',
    'uncertain'
  ]),
  guidance: z
    .enum([
      'reconcile-effect',
      'refresh-input',
      'reread-memory',
      'check-access',
      'check-budget',
      'check-history',
      'review-progress',
      'check-receipt',
      'supply-evidence',
      'revise-report',
      'check-review',
      'check-dependency'
    ])
    .optional()
});
export type HarnessObservation = z.infer<typeof harnessObservationSchema>;
