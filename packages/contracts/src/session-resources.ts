import { localizedAssetField } from './asset-localization.js';
import { assetI18nSchema } from './asset-localization.js';
import { z } from 'zod';
import { productSessionIdSchema } from './session.js';
import { projectFilePathSchema } from './projects.js';

/**
 * Session resources, dynamic surfaces and delivery — contract §8/§12.
 * Bytes and document bodies stay in the artifacts/document authorities;
 * the session owns only the relations, the surface protocol and the
 * delivery manifests.
 */

// ---- Resource relations (contract §12.3: four distinct lifecycles) ------------------

export const sessionResourceRelationSchema = z.enum([
  /** Fixed version referenced by one message. */
  'message_reference',
  /** Addable/unbindable working set, independent of any run. */
  'working_set',
  /** Exact version a step/call actually read. */
  'execution_read',
  /** Produced/delivered version with producer receipt. */
  'artifact_delivery'
]);
export type SessionResourceRelation = z.infer<typeof sessionResourceRelationSchema>;

export const sessionResourceLinkSchema = z.strictObject({
  linkId: z.string().min(1),
  sessionId: productSessionIdSchema,
  relation: sessionResourceRelationSchema,
  /** Opaque id in the owning resource authority (artifact/document/file). */
  resourceId: z.string().min(1).max(200),
  /** Immutable version reference; unbinding never rewrites history. */
  versionRef: z.string().min(1).max(200),
  /** Source fact that created the link (message/step/call/delivery). */
  sourceRef: z.string().min(1).max(300),
  projectFilePath: projectFilePathSchema.optional(),
  audience: z.enum(['members', 'editors', 'owner']),
  sourceInputSeq: z.number().int().positive().optional(),
  answeringInputSeq: z.number().int().positive().optional(),
  linkedAt: z.iso.datetime(),
  unlinkedAt: z.iso.datetime().nullable()
});
export type SessionResourceLink = z.infer<typeof sessionResourceLinkSchema>;

// ---- Content revision/dependency relations (contract §12.1/§12.2) ---------------------

export const sessionContentRelationSchema = z.enum([
  'corrects',
  'supersedes',
  'retracts',
  'dependsOn',
  'derivedFrom',
  'validatedAgainst'
]);
export type SessionContentRelation = z.infer<typeof sessionContentRelationSchema>;

export const sessionContentRelationFactSchema = z.strictObject({
  relation: sessionContentRelationSchema,
  fromContentRef: z.string().min(1).max(300),
  /** Fixed source version — the resource authority keeps the bytes. */
  toContentRef: z.string().min(1).max(300),
  /** Who/what created the relation and why it must be traceable. */
  createdBy: z.string().min(1).max(200),
  reason: z.string().max(1000).optional(),
  createdAt: z.iso.datetime()
});
export type SessionContentRelationFact = z.infer<typeof sessionContentRelationFactSchema>;

/** Validation state of an artifact version against its dependencies. */
export const artifactValidationStateSchema = z.enum([
  'unverified',
  'verified',
  /** Dependency changed after verification — needs re-check, not deletion. */
  'stale',
  'failed'
]);
export type ArtifactValidationState = z.infer<typeof artifactValidationStateSchema>;

// ---- Surfaces (GenUI, contract §8.2/§12.4) ---------------------------------------------

/**
 * Whitelisted surface component schema. `unknown` renders as a readable
 * table/text degradation, never a blank screen and never arbitrary HTML.
 */
export const surfaceComponentSchema = z.discriminatedUnion('component', [
  z.strictObject({
    component: z.literal('intent_suggestion'),
    suggestionId: z.string().min(1).max(200)
  }),
  z.strictObject({
    component: z.literal('web_search'),
    // Wire compatibility for persisted baidu.search v1 surfaces. Destinations are never model input.
    engine: z.literal('baidu'),
    query: z.string().max(500)
  }),
  // The JSONL is the original A2UI v0.9 stream, validated by its official
  // processor at publication. Do not translate it into our legacy components.
  z.strictObject({ component: z.literal('a2ui'), jsonl: z.string().min(1).max(200_000) }),
  z.strictObject({ component: z.literal('text'), text: z.string().max(10_000) }),
  z.strictObject({
    component: z.literal('table'),
    columns: z.array(z.string().min(1).max(200)).min(1).max(64),
    rows: z.array(z.array(z.unknown())).max(10_000)
  }),
  z.strictObject({
    component: z.literal('metric'),
    label: z.string().min(1).max(200),
    value: z.union([z.string().max(500), z.number(), z.boolean()]),
    unit: z.string().max(64).optional()
  }),
  z.strictObject({
    component: z.literal('chart'),
    chartKind: z.enum(['line', 'bar', 'pie']),
    series: z
      .array(
        z.strictObject({
          name: z.string().min(1).max(200),
          points: z.array(z.strictObject({ x: z.number(), y: z.number() })).max(10_000)
        })
      )
      .max(32)
  }),
  z.strictObject({
    component: z.literal('form'),
    fields: z
      .array(
        z.strictObject({
          key: z.string().min(1).max(120),
          i18n: assetI18nSchema.optional(),
          label: z.string().max(300),
          input: z.enum(['text', 'textarea', 'number', 'select', 'multiselect']),
          options: z
            .array(
              z.union([
                z.string().max(300),
                z.strictObject({
                  value: z.string().max(300),
                  label: z.string().max(300),
                  i18n: assetI18nSchema.optional()
                })
              ])
            )
            .max(32)
            .optional(),
          required: z.boolean().optional(),
          placeholder: z.string().max(300).optional(),
          help: z.string().max(600).optional(),
          initialValue: z.unknown().optional()
        })
      )
      .max(64)
  }),
  z.strictObject({
    component: z.literal('version_compare'),
    resourceId: z.string().min(1).max(200).optional(),
    baseVersionRef: z.string().min(1).max(200),
    headVersionRef: z.string().min(1).max(200)
  }),
  /** Unknown whitelisted-schema component: degrade to readable data. */
  z.strictObject({
    component: z.literal('unknown'),
    raw: z.record(z.string(), z.unknown())
  })
]);
export type SurfaceComponent = z.infer<typeof surfaceComponentSchema>;

/** Shared usability validation; action owners still enforce their domain permissions. */
export function surfaceFormErrors(
  components: readonly SurfaceComponent[],
  params: Record<string, unknown>,
  language = 'zh-CN'
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const component of components) {
    if (component.component !== 'form') continue;
    for (const field of component.fields) {
      const value = params[field.key];
      const empty =
        value == null ||
        (typeof value === 'string' && !value.trim()) ||
        (Array.isArray(value) && value.length === 0);
      if (empty) {
        if (field.required)
          errors[field.key] = `请填写${localizedAssetField(field, 'label', language)}`;
        continue;
      }
      if (field.input === 'number' && (typeof value !== 'number' || !Number.isFinite(value)))
        errors[field.key] = '请输入有效数字';
      if (['text', 'textarea'].includes(field.input) && typeof value !== 'string')
        errors[field.key] = '请输入文字';
      if (
        field.input === 'select' &&
        (typeof value !== 'string' ||
          !field.options?.some(
            (option) => (typeof option === 'string' ? option : option.value) === value
          ))
      )
        errors[field.key] = '请选择有效选项';
      if (
        field.input === 'multiselect' &&
        (!Array.isArray(value) ||
          value.some(
            (entry) =>
              typeof entry !== 'string' ||
              !field.options?.some(
                (option) => (typeof option === 'string' ? option : option.value) === entry
              )
          ))
      )
        errors[field.key] = '请选择有效选项';
    }
  }
  return errors;
}

export const sessionSurfaceSchema = z.strictObject({
  surfaceId: z.string().min(1),
  sessionId: productSessionIdSchema,
  schemaVersion: z.number().int().positive(),
  /** Trusted renderer key; historical surfaces render without market lookup. */
  rendererKey: z.string().min(1).max(200),
  dataRevision: z.number().int().nonnegative(),
  components: z.array(surfaceComponentSchema).max(256),
  /** Call that produced this surface, for provenance. */
  sourceCallId: z.string().min(1).optional(),
  sourceInputSeq: z.number().int().nonnegative().optional(),
  answeringInputSeq: z.number().int().positive().optional(),
  audience: z.enum(['members', 'editors', 'owner']).optional(),
  /** Actions currently admitted by the server (12.4: recovery ≠ old grants). */
  actions: z
    .array(
      z.strictObject({
        actionKey: z.string().min(1).max(120),
        label: z.string().min(1).max(300),
        /** Short-lived token; one action, one idempotent result. */
        actionToken: z.string().min(16).max(200),
        expiresAt: z.iso.datetime(),
        state: z.enum(['ready', 'pending', 'accepted', 'rejected']).optional(),
        inputRef: z.string().min(1).optional()
      })
    )
    .max(64)
});
export type SessionSurface = z.infer<typeof sessionSurfaceSchema>;

export const surfaceActionRequestSchema = z.strictObject({
  actionToken: z.string().min(16).max(200),
  actionKey: z.string().min(1).max(120),
  /** Data revision the user saw when acting — mismatch is a 409, draft kept. */
  baseDataRevision: z.number().int().nonnegative(),
  params: z.record(z.string(), z.unknown())
});
export type SurfaceActionRequest = z.infer<typeof surfaceActionRequestSchema>;

export const surfaceActionResultSchema = z.strictObject({
  outcome: z.enum(['accepted', 'duplicate', 'conflict', 'rejected']),
  /** New data revision once the action is applied. */
  dataRevision: z.number().int().nonnegative().optional(),
  /** Resulting input/interaction reference for downstream tracking. */
  inputRef: z.string().min(1).optional()
});
export type SurfaceActionResult = z.infer<typeof surfaceActionResultSchema>;

// ---- Delivery manifests (contract §8.4) --------------------------------------------------

export const deliveryTargetSchema = z.strictObject({
  targetId: z.string().min(1).max(200),
  kind: z.enum(['email', 'publish', 'release', 'export']),
  destination: z.string().min(1).max(500)
});
export type DeliveryTarget = z.infer<typeof deliveryTargetSchema>;

export const deliveryManifestSchema = z.strictObject({
  sourceInputSeq: z.number().int().positive().nullable().optional(),
  answeringInputSeq: z.number().int().positive().nullable().optional(),
  approvedBy: z.string().nullable().optional(),
  manifestId: z.string().min(1),
  sessionId: productSessionIdSchema,
  /** Immutable pinned versions — changes after approval need re-approval. */
  items: z
    .array(
      z.strictObject({
        resourceId: z.string().min(1).max(200),
        versionRef: z.string().min(1).max(200),
        digest: z.string().min(16).max(200)
      })
    )
    .min(1)
    .max(256),
  targets: z.array(deliveryTargetSchema).min(1).max(64),
  status: z.enum([
    'draft',
    'pending_approval',
    'approved',
    'executing',
    'partial',
    'completed',
    'failed'
  ]),
  /** Per-target receipts; unknown stays unknown — never bulk-failed. */
  receipts: z
    .array(
      z.strictObject({
        targetId: z.string().min(1).max(200),
        outcome: z.enum(['succeeded', 'failed', 'unknown']),
        externalKey: z.string().max(300).optional(),
        evidenceRef: z.string().max(500).optional()
      })
    )
    .max(64)
});
export type DeliveryManifest = z.infer<typeof deliveryManifestSchema>;
