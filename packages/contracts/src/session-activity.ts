import { currentCapabilityId } from './recorded-capability.js';
import {
  compatibleTextSchema,
  assetI18nSchema,
  assetLocalizationShape
} from './asset-localization.js';
import { entityIdSchema } from './interaction/identity.js';
import { z } from 'zod';
/** Evidence captured by the run owner; never resolved against today's skill catalog. */
export const skillActivationSnapshotSchema = z.strictObject({
  skillId: z.string().min(1),
  revisionId: z.string().min(1),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  characters: z.number().int().nonnegative(),
  placement: z.enum(['instructions', 'reference']),
  stage: z.enum(['registered', 'model-input'])
});
export type SkillActivationSnapshot = z.infer<typeof skillActivationSnapshotSchema>;
/** Presentation-only category declared by a plugin operation or trusted adapter. */
export const sessionActivityActionSchema = z.enum([
  'generate',
  'memoryRead',
  'memoryWrite',
  'normalize',
  'ask',
  'delegate',
  'delegations',
  'resourceRead',
  'resourceLink',
  'surface',
  'knowledge',
  'skillRead',
  'skillLoad',
  'pluginLoad',
  'search',
  'webOpen',
  'webRead',
  'fileFind',
  'fileRead',
  'fileWrite',
  'command',
  'tool'
]);
export type SessionActivityAction = z.infer<typeof sessionActivityActionSchema>;

/** Runtime behavior declared by the trusted owner of a Session tool. */
export const sessionToolRoleSchema = z.enum(['humanInput', 'attachmentReader']);
export type SessionToolRole = z.infer<typeof sessionToolRoleSchema>;

/** A tool's business verdict, separate from whether its dispatch succeeded. */
export const sessionActivityOutcomeSchema = z.strictObject({
  label: z.string().trim().min(1).max(120),
  summary: z.string().trim().min(1).max(1200).optional(),
  i18n: assetI18nSchema.optional(),
  tone: z.enum(['error', 'warning']).optional()
});

/** Read-only presentation facts. They never authorize a call or prove its outcome. */
export const sessionActivitySchema = z.strictObject({
  ...assetLocalizationShape,
  version: z.literal(1),
  action: sessionActivityActionSchema,
  identity: z.string().max(500),
  name: compatibleTextSchema(200).optional(),
  toolDisplay: z
    .strictObject({
      ...assetLocalizationShape,
      provider: compatibleTextSchema(200),
      operation: compatibleTextSchema(100)
    })
    .optional(),
  description: compatibleTextSchema(8000).optional(),
  target: z.string().max(300).optional(),
  /** Durable target identity when the target is a managed resource rather than a path. */
  targetId: entityIdSchema.optional(),
  query: z.string().max(200).optional(),
  result: z.string().max(300).optional(),
  outcome: sessionActivityOutcomeSchema.optional(),
  source: z.enum(['call', 'skill', 'plugin']),
  skillSnapshot: skillActivationSnapshotSchema.optional()
});
/** Semantic actions for native project discovery and source reads, including historical calls. */
export function projectFileActivity(identity: string): 'fileRead' | 'fileFind' | undefined {
  switch (currentCapabilityId(identity)) {
    case 'workspace.files.read':
      return 'fileRead';
    case 'workspace.files.list':
    case 'workspace.files.glob':
    case 'workspace.files.search':
      return 'fileFind';
    default:
      return undefined;
  }
}
export type SessionActivity = z.infer<typeof sessionActivitySchema>;

/** Used by an owning plugin to normalize receipts that predate the standard metadata. */
export type ReadRecordedToolActivity = (call: {
  tool: unknown;
  operation: unknown;
  output: unknown;
  succeeded: boolean;
  declared: SessionActivityAction | undefined;
}) =>
  Pick<SessionActivity, 'action' | 'target' | 'targetId' | 'outcome' | 'toolDisplay'> | undefined;
