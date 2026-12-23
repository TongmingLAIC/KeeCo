import { z } from 'zod';
import { capabilityOriginSchema } from './capability-origin.js';

const entityId = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

/** Persisted compatibility keys. Historical system-app means KeeCo-owned built-in domains,
 * never operating-system applications. Immutable descriptions retain this exact value. */
export const appStoreKinds = [
  'system-app',
  'os-app',
  'external-app',
  'agent',
  'skill',
  'workflow',
  'model',
  'plugin'
] as const;
export const appStoreKindSchema = z.enum(appStoreKinds);
export type AppStoreKind = z.infer<typeof appStoreKindSchema>;

/** Product browsing categories are independent of historical storage keys. */
export const appStoreCategories = [
  'builtin-app',
  'os-app',
  'external-app',
  'agent',
  'skill',
  'workflow',
  'model',
  'plugin'
] as const;
export const appStoreCategorySchema = z.enum(appStoreCategories);
export type AppStoreCategory = z.infer<typeof appStoreCategorySchema>;
export function appStoreCategoryForKind(kind: AppStoreKind): AppStoreCategory {
  return kind === 'system-app' ? 'builtin-app' : kind;
}
export function appStoreKindForCategory(category: AppStoreCategory): AppStoreKind {
  return category === 'builtin-app' ? 'system-app' : category;
}

/** Supplied by the authenticated authority, never an ownership assertion from a form.
 * Migration 0079 account references remain valid until their recoverable identity migration.
 * This only references an existing account; new entities still require UUID v7. */
export const appStoreOwnerSchema = z
  .strictObject({
    kind: z.enum(['local-owner', 'account', 'enterprise']),
    id: z.union([entityId, z.string().regex(/^acct:[A-Za-z0-9_-]{1,200}$/)])
  })
  .refine((owner) => owner.kind === 'account' || entityId.safeParse(owner.id).success, {
    path: ['id']
  });
export type AppStoreOwner = z.infer<typeof appStoreOwnerSchema>;

export const appStoreItemInputSchema = z.strictObject({
  kind: appStoreKindSchema,
  name: z.string().trim().min(1).max(160),
  summary: z.string().trim().max(2000),
  publisherName: z.string().trim().min(1).max(160),
  visibility: z.enum(['public', 'owner'])
});
export type AppStoreItemInput = z.infer<typeof appStoreItemInputSchema>;

const publicationHttpsUrl = z
  .string()
  .max(2048)
  .url()
  .refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  });
const publicationMediaUrl = z.union([
  publicationHttpsUrl,
  z
    .string()
    .max(512)
    .regex(
      /^\/app-store\/(?:[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*\/)*[a-zA-Z0-9_-]+\.(?:png|jpe?g|webp)$/
    )
]);
/** Inert publisher content, bound to the immutable version and its source proof. */
export const appStorePresentationSchema = z.strictObject({
  summary: z.string().trim().min(1).max(2000).optional(),
  body: z.string().trim().min(1).max(32000).optional(),
  releaseNotes: z.string().trim().min(1).max(8000).optional(),
  capabilityNotes: z
    .array(
      z.strictObject({
        capabilityKey: z.string().min(1).max(160),
        text: z.string().trim().min(1).max(4000)
      })
    )
    .max(200)
    .optional(),
  media: z
    .array(
      z.strictObject({
        url: publicationMediaUrl,
        alt: z.string().trim().min(1).max(400),
        host: z.enum(['desktop', 'web', 'mobile'])
      })
    )
    .max(12)
    .optional(),
  support: z
    .array(
      z.strictObject({
        label: z.string().trim().min(1).max(120),
        url: publicationHttpsUrl
      })
    )
    .max(8)
    .optional()
});

/** Descriptive declarations only. Neither this schema nor the catalog grants execution. */
export const appStoreManifestV1Schema = z
  .strictObject({
    schemaVersion: z.literal(1),
    hosts: z.array(z.enum(['desktop', 'web', 'mobile'])).min(1),
    capabilities: z
      .array(
        z.strictObject({
          key: z.string().min(1).max(160),
          name: z.string().min(1).max(160),
          /** Historical field: maps to KeeCo built-in domains, never an OS application. */
          systemApp: z.string().min(1).max(160).nullable(),
          role: z.enum(['native', 'source', 'delivery', 'backend', 'external']),
          operations: z.array(z.string().min(1).max(160)).min(1)
        })
      )
      .max(200),
    permissions: z.array(z.string().min(1).max(200)).max(500),
    dependencies: z
      .array(z.strictObject({ itemId: entityId, versionId: entityId }))
      .max(64)
      .optional(),
    configuration: z
      .array(
        z
          .strictObject({
            key: z.string().min(1).max(120),
            kind: z.enum(['string', 'number', 'boolean', 'string-list', 'secret-reference']),
            required: z.boolean(),
            /** Optional resource choices belong to use/settings, not first installation. */
            configureAt: z.enum(['installation', 'usage']).optional()
          })
          .refine((field) => field.configureAt !== 'usage' || !field.required, {
            message: 'Deferred resource configuration cannot be required for installation'
          })
      )
      .max(100)
      .optional(),
    /** Set only by trusted publication admission for sealed infrastructure. */
    systemEssential: z.boolean().optional(),
    presentation: appStorePresentationSchema.optional()
  })
  .superRefine((manifest, context) => {
    const keys = new Set(manifest.capabilities.map((capability) => capability.key));
    const noted = new Set<string>();
    for (const [index, note] of (manifest.presentation?.capabilityNotes ?? []).entries()) {
      if (!keys.has(note.capabilityKey) || noted.has(note.capabilityKey))
        context.addIssue({
          code: 'custom',
          path: ['presentation', 'capabilityNotes', index],
          message: 'Expected one note per declared capability'
        });
      noted.add(note.capabilityKey);
    }
    for (const [index, media] of (manifest.presentation?.media ?? []).entries()) {
      if (!manifest.hosts.includes(media.host))
        context.addIssue({
          code: 'custom',
          path: ['presentation', 'media', index, 'host'],
          message: 'Preview host must be declared'
        });
    }
  });
const appStoreVersionReferenceSchema = z.strictObject({ itemId: entityId, versionId: entityId });
const componentKey = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
export const appStoreCompositionTypeSchema = z.enum([
  'agent',
  'skill',
  'workflow',
  'model',
  'plugin'
]);
export const appStoreApplicationSchema = z.strictObject({
  position: z.enum(['builtin', 'os', 'external', 'standalone']),
  display: z.enum(['application', 'component']),
  domains: z.array(z.string().min(1).max(160)).max(64)
});
export type AppStoreApplication = z.infer<typeof appStoreApplicationSchema>;
const artifactPath = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (path) =>
      !path.startsWith('/') &&
      !/[\\:]/.test(path) &&
      [...path].every(
        (character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127
      ) &&
      path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
  );
export const appStoreCompositionSchema = z
  .strictObject({
    /** This rule identifier is included verbatim in the immutable manifest/plan digest. */
    type: z.literal('app-composition-v1'),
    provides: z
      .array(
        z.strictObject({
          key: componentKey,
          kind: appStoreCompositionTypeSchema,
          locator: z.discriminatedUnion('kind', [
            z.strictObject({ kind: z.literal('artifact-path'), path: artifactPath }),
            z.strictObject({ kind: z.literal('export'), symbol: z.string().min(1).max(160) })
          ])
        })
      )
      .max(64),
    contains: z.array(appStoreVersionReferenceSchema.extend({ key: componentKey })).max(64),
    requires: z.array(appStoreVersionReferenceSchema).max(64),
    /** Runtime requirements only: never implicit installation, permission or ownership. */
    uses: z
      .array(
        z.strictObject({
          key: componentKey,
          kind: z.enum(['source', 'resource']),
          capabilityKey: z.string().min(1).max(160)
        })
      )
      .max(64),
    /** The actual host must resolve an entry; this is not an executable URL. */
    entrypoints: z
      .array(
        z.strictObject({
          key: componentKey,
          componentKey,
          action: z.enum(['open', 'use-in-session', 'run', 'configure'])
        })
      )
      .max(64)
  })
  .superRefine((composition, context) => {
    const components = [...composition.provides, ...composition.contains];
    const keys = new Set(components.map((component) => component.key));
    if (!components.length || keys.size !== components.length)
      context.addIssue({ code: 'custom', message: 'Expected distinct delivered components' });
    if (composition.contains.length + composition.requires.length > 64)
      context.addIssue({ code: 'custom', message: 'Too many direct version relationships' });
    for (const rows of [composition.uses, composition.entrypoints])
      if (new Set(rows.map((row) => row.key)).size !== rows.length)
        context.addIssue({ code: 'custom', message: 'Expected distinct declaration keys' });
    for (const [index, entry] of composition.entrypoints.entries())
      if (!keys.has(entry.componentKey))
        context.addIssue({
          code: 'custom',
          path: ['entrypoints', index, 'componentKey'],
          message: 'Entry must refer to a delivered component'
        });
  });
export const appStoreManifestV2Schema = z
  .strictObject({
    ...appStoreManifestV1Schema.shape,
    schemaVersion: z.literal(2),
    /** Kept in the TypeScript union for old readers, but never accepted in v2 JSON. */
    dependencies: z.never().optional(),
    application: appStoreApplicationSchema,
    composition: appStoreCompositionSchema
  })
  .superRefine((manifest, context) => {
    const { application: _, composition: __, ...common } = manifest;
    const legacy = appStoreManifestV1Schema.safeParse({ ...common, schemaVersion: 1 });
    if (!legacy.success)
      for (const issue of legacy.error.issues)
        context.addIssue({ code: 'custom', path: issue.path, message: issue.message });
  });
/** v1 remains byte-compatible; v2 never rewrites its relationships into legacy data. */
export const appStoreManifestSchema = z.discriminatedUnion('schemaVersion', [
  appStoreManifestV1Schema,
  appStoreManifestV2Schema
]);
export type AppStoreManifest = z.infer<typeof appStoreManifestSchema>;

/** One interpretation shared by publication closure and the original installation graph.
 * v1 dependencies remain requires; contains/uses never become inferred permissions. */
export function appStoreRequiredVersions(
  manifest: AppStoreManifest
): { itemId: string; versionId: string }[] {
  return manifest.schemaVersion === 1
    ? (manifest.dependencies ?? [])
    : [
        ...manifest.composition.contains.map(({ itemId, versionId }) => ({ itemId, versionId })),
        ...manifest.composition.requires
      ];
}

export const appStoreVersionInputSchema = z.strictObject({
  label: z.string().trim().min(1).max(120),
  artifactDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  manifest: appStoreManifestSchema
});
export type AppStoreVersionInput = z.infer<typeof appStoreVersionInputSchema>;

export const appStoreItemSchema = appStoreItemInputSchema.extend({
  id: entityId,
  owner: appStoreOwnerSchema,
  createdAt: z.iso.datetime(),
  head: z.strictObject({ versionId: entityId.nullable(), revision: z.number().int().nonnegative() })
});
export type AppStoreItem = z.infer<typeof appStoreItemSchema>;

export const appStoreVersionSchema = appStoreVersionInputSchema.extend({
  id: entityId,
  itemId: entityId,
  createdAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable()
});
export type AppStoreVersion = z.infer<typeof appStoreVersionSchema>;

export const appStoreStringListSchema = z
  .array(z.string().min(1).max(2048))
  .max(256)
  .refine((values) => new Set(values).size === values.length, 'Expected distinct values');

export const appStoreSettingsSchema = z.record(
  z.string().min(1).max(120),
  z.union([
    z.string().max(8000),
    z.number().finite(),
    z.boolean(),
    z.strictObject({ secretRef: entityId }),
    appStoreStringListSchema
  ])
);
export type AppStoreSettings = z.infer<typeof appStoreSettingsSchema>;

/** Read-only configuration declarations; values and preparation identities are never client input. */
export const appStoreConfigurationGraphInputSchema = z.strictObject({
  /** Omitted: select the sole live instance. Null: explicitly create a new one. */
  installationId: entityId.nullable().optional(),
  itemId: entityId,
  versionId: entityId,
  host: z.enum(['desktop', 'web', 'mobile'])
});
export type AppStoreConfigurationGraphInput = z.infer<typeof appStoreConfigurationGraphInputSchema>;

export const appStoreConfigurationGraphNodeSchema = z.strictObject({
  itemId: entityId,
  versionId: entityId,
  artifactDigest: appStoreVersionInputSchema.shape.artifactDigest,
  name: appStoreItemInputSchema.shape.name,
  kind: appStoreKindSchema,
  dependencies: appStoreManifestV1Schema.shape.dependencies.unwrap(),
  configuration: appStoreManifestV1Schema.shape.configuration.unwrap()
});
export const appStoreConfigurationGraphSchema = appStoreConfigurationGraphInputSchema.extend({
  graph: z.array(appStoreConfigurationGraphNodeSchema).min(1).max(128)
});
export type AppStoreConfigurationGraph = z.infer<typeof appStoreConfigurationGraphSchema>;

export const appStorePlanInputSchema = z.strictObject({
  /** Omitted: select the sole live instance. Null: explicitly create a new one. */
  installationId: entityId.nullable().optional(),
  itemId: entityId,
  versionId: entityId,
  host: z.enum(['desktop', 'web', 'mobile']),
  versionPolicy: z.enum(['fixed', 'follow-installed']),
  configuration: z
    .array(z.strictObject({ itemId: entityId, values: appStoreSettingsSchema }))
    .max(128)
});
export type AppStorePlanInput = z.infer<typeof appStorePlanInputSchema>;

/** Trusted serving-host identity. Never accepted in a browser plan input. */
export const appStorePreparationTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('local-device'),
    host: z.enum(['desktop', 'mobile']),
    hostId: entityId
  }),
  z.strictObject({ kind: z.literal('server-service'), host: z.literal('web'), hostId: entityId })
]);
export type AppStorePreparationTarget = z.infer<typeof appStorePreparationTargetSchema>;

export const appStorePreparationBindingSchema = z.strictObject({
  itemId: entityId,
  versionId: entityId,
  artifactDigest: appStoreVersionInputSchema.shape.artifactDigest,
  /** Absent for v1; an empty v2 list still identifies a composition envelope. */
  components: z
    .array(z.strictObject({ key: componentKey, kind: appStoreCompositionTypeSchema }))
    .max(64)
    .optional()
});
export type AppStorePreparationBinding = z.infer<typeof appStorePreparationBindingSchema>;
export const APP_STORE_PREPARATION_BINDING_LIMIT = 256;

export const appStorePreparationScopeSchema = z.strictObject({
  owner: appStoreOwnerSchema,
  target: appStorePreparationTargetSchema,
  supported: z
    .array(z.strictObject({ itemId: entityId, versionId: entityId }))
    .min(1)
    .max(APP_STORE_PREPARATION_BINDING_LIMIT)
});
export type AppStorePreparationScope = z.infer<typeof appStorePreparationScopeSchema>;

export const appStorePlanSchema = appStorePlanInputSchema.extend({
  /** Absent only on retained historical records; never infer the current host. */
  target: appStorePreparationTargetSchema.optional(),
  id: entityId,
  owner: appStoreOwnerSchema,
  installationId: entityId.nullable(),
  /** Explicit new-instance intent; absent on retained historical plans. */
  newInstallation: z.literal(true).optional(),
  expectedRevision: z.number().int().nonnegative(),
  /** Summary: graph contains fresh item/version bindings. Per-node checks remain authoritative. */
  requiresPublishedHead: z.boolean(),
  graph: z
    .array(
      z.strictObject({
        itemId: entityId,
        versionId: entityId,
        artifactDigest: appStoreVersionInputSchema.shape.artifactDigest,
        manifest: appStoreManifestSchema,
        settings: appStoreSettingsSchema
      })
    )
    .min(1)
    .max(128),
  digest: appStoreVersionInputSchema.shape.artifactDigest,
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime()
});
export type AppStorePlan = z.infer<typeof appStorePlanSchema>;

export const appStoreInstallationSchema = z.strictObject({
  id: entityId,
  owner: appStoreOwnerSchema,
  itemId: entityId,
  target: appStorePreparationTargetSchema.optional(),
  versionPolicy: z.enum(['fixed', 'follow-installed']),
  desiredState: z.enum(['enabled', 'disabled', 'uninstalling', 'uninstalled']),
  realizationState: z.enum([
    'pending',
    'ready',
    'failed',
    'disabled',
    'uninstalling',
    'uninstalled'
  ]),
  controlRevision: z.number().int().positive(),
  effectiveRevisionId: entityId.nullable(),
  /** Host preparation fence only. This is not an execution permission. */
  admissionOpen: z.boolean(),
  operationId: entityId,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime()
});
export type AppStoreInstallation = z.infer<typeof appStoreInstallationSchema>;

export const appStoreOperationSchema = z
  .strictObject({
    id: entityId,
    installationId: entityId,
    owner: appStoreOwnerSchema,
    planId: entityId.nullable(),
    target: appStorePreparationTargetSchema.optional(),
    preparationBindings: z
      .array(appStorePreparationBindingSchema)
      .min(1)
      .max(APP_STORE_PREPARATION_BINDING_LIMIT)
      .optional(),
    action: z.enum(['install', 'update', 'enable', 'disable', 'uninstall']),
    phase: z.enum(['pending', 'preparing', 'succeeded', 'failed', 'superseded']),
    controlRevision: z.number().int().positive(),
    attempt: z.number().int().nonnegative(),
    leaseUntil: z.iso.datetime().nullable(),
    errorCode: z.string().max(160).nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime()
  })
  .refine((operation) =>
    operation.action === 'disable' || operation.action === 'uninstall'
      ? operation.planId === null
      : operation.planId !== null
  );
export type AppStoreOperation = z.infer<typeof appStoreOperationSchema>;

export const appStoreControlInputSchema = z.strictObject({
  action: z.enum(['enable', 'disable', 'uninstall']),
  expectedRevision: z.number().int().positive(),
  idempotencyKey: z
    .string()
    .min(1)
    .max(200)
    .refine((key) => key.trim().length > 0)
});
export type AppStoreControlInput = z.infer<typeof appStoreControlInputSchema>;

export const appStoreRealizationEvidenceSchema = z.strictObject({
  kind: z.enum(['content', 'domain', 'gateway', 'cordis']),
  reference: z.string().trim().min(1).max(500),
  /** Old simple evidence stays readable, but cannot complete targeted work. */
  preparation: z
    .strictObject({
      owner: appStoreOwnerSchema,
      target: appStorePreparationTargetSchema,
      operationId: entityId,
      installationId: entityId,
      attempt: z.number().int().positive(),
      controlRevision: z.number().int().positive(),
      planId: entityId.nullable(),
      bindings: z
        .array(appStorePreparationBindingSchema)
        .min(1)
        .max(APP_STORE_PREPARATION_BINDING_LIMIT),
      implementations: z
        .array(
          z.strictObject({
            entryId: z.string().min(1).max(200),
            name: z.string().min(1).max(200),
            version: z.string().min(1).max(160),
            abi: z.string().min(1).max(160),
            incarnation: entityId,
            /** Exact delivered parts acknowledged by this trusted implementation. */
            parts: z
              .array(
                z.strictObject({
                  itemId: entityId,
                  versionId: entityId,
                  componentKey: componentKey.nullable()
                })
              )
              .min(1)
              .max(APP_STORE_PREPARATION_BINDING_LIMIT * 64)
              .optional()
          })
        )
        .min(1)
        .max(128)
    })
    .optional()
});
export type AppStoreRealizationEvidence = z.infer<typeof appStoreRealizationEvidenceSchema>;

export const appStoreInstallationRevisionSchema = z.strictObject({
  id: entityId,
  installationId: entityId,
  planId: entityId,
  evidence: appStoreRealizationEvidenceSchema,
  createdAt: z.iso.datetime()
});
export type AppStoreInstallationRevision = z.infer<typeof appStoreInstallationRevisionSchema>;

export const appStoreBrowseQuerySchema = z.strictObject({
  kind: appStoreKindSchema.optional(),
  category: appStoreCategorySchema.optional(),
  search: z.string().trim().max(200).optional(),
  publisher: z.string().trim().max(160).optional(),
  /** Exclusive item-ID cursor; ordering is stable even if its publication is withdrawn. */
  after: entityId.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50)
});
/** Exclusive job-ID cursor over newest-first publication history. */
export const appStoreExternalPublicationQuerySchema = z.strictObject({
  after: entityId.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(100)
});
export type AppStoreExternalPublicationQuery = z.infer<
  typeof appStoreExternalPublicationQuerySchema
>;
export const appStoreTargetQuerySchema = z.strictObject({ enterpriseId: entityId.optional() });
export const appStoreRevisionInputSchema = z.strictObject({
  expectedRevision: z.number().int().nonnegative()
});
export const appStoreCommitInputSchema = z.strictObject({
  idempotencyKey: appStoreControlInputSchema.shape.idempotencyKey
});
export const appStoreIdParamsSchema = z.strictObject({ id: entityId });
export const appStoreVersionParamsSchema = z.strictObject({ id: entityId, versionId: entityId });
export const appStoreEmptyInputSchema = z.strictObject({});

/** Old consumers understand one skill. A caller must explicitly accept a complete composition. */
export const appStoreSessionSelectionInputSchema = z.strictObject({
  maxSkills: z.number().int().min(1).max(8).optional(),
  /** Consumer capability only; installation and execution authorization remain mandatory. */
  allowAgent: z.boolean().optional()
});

/** Detail actions are projected for the caller's capacity; this grants no use authority. */
export const pluginResourceInstallationListQuerySchema = z.strictObject({
  kind: z.enum(['skill', 'agent']).optional()
});

export const appStoreInstallationQuerySchema = z.strictObject({
  maxSkills: z.coerce
    .number()
    .pipe(appStoreSessionSelectionInputSchema.shape.maxSkills.unwrap())
    .optional(),
  allowAgent: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional()
});

/** References only. Resolving a selection creates neither a Session nor a Run. */
export const appStoreSessionSelectionSchema = z
  .strictObject({
    agentId: entityId.optional(),
    agentInstallationId: entityId.optional(),
    agentInstallationRevisionId: entityId.optional(),
    skills: z
      .array(
        z.strictObject({
          skillId: entityId,
          revisionId: entityId,
          storeInstallationId: entityId,
          storeInstallationRevisionId: entityId.optional()
        })
      )
      .max(8)
      .refine((skills) => new Set(skills.map((skill) => skill.skillId)).size === skills.length)
  })
  .refine((selection) =>
    selection.agentId !== undefined
      ? selection.agentInstallationId !== undefined && selection.skills.length === 0
      : selection.agentInstallationId === undefined &&
        selection.agentInstallationRevisionId === undefined &&
        selection.skills.length > 0
  );

export type AppStoreSessionSelection = z.infer<typeof appStoreSessionSelectionSchema>;

export const appStoreUsageQuerySchema = z.strictObject({
  after: entityId.optional(),
  runId: entityId.optional(),
  callAfter: z.string().min(1).max(200).optional(),
  callLimit: z.coerce.number().int().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30)
});
export const appStoreUsageInvestigationSchema = z.strictObject({
  initiator: z.strictObject({ kind: z.literal('local-owner'), ownerId: entityId }),
  agentId: entityId.nullable(),
  versionLabel: appStoreVersionInputSchema.shape.label.nullable(),
  destination: z.string().min(1).max(500).nullable(),
  navigation: z
    .strictObject({ sessionId: entityId, path: z.string().regex(/^\/session\/[0-9a-f-]+$/) })
    .refine(
      (value) => value.path === `/session/${value.sessionId}`,
      'Session navigation must match its authoritative ID'
    )
    .nullable()
});
export type AppStoreUsageInvestigation = z.infer<typeof appStoreUsageInvestigationSchema>;
export const appStoreUsageRecordSchema = z.strictObject({
  id: entityId,
  runId: entityId,
  evidence: z.enum(['run-binding', 'application-declaration', 'call-ledger']),
  versionId: entityId,
  capability: z.string().max(200).nullable(),
  callId: z.string().max(200).nullable(),
  /** Optional on older hosts; all facts come from the original accepted evidence. */
  investigation: appStoreUsageInvestigationSchema.optional(),
  /** Original connector calls grouped under their immutable Run; no synthetic IDs. */
  calls: z
    .strictObject({
      records: z
        .array(
          z.strictObject({
            callId: z.string().min(1).max(200),
            capability: z.string().min(1).max(200),
            status: z.string().min(1).max(100),
            outcome: z.enum(['succeeded', 'failed', 'cancelled', 'external-unknown']).nullable(),
            destination: z.string().max(500).nullable(),
            createdAt: z.iso.datetime()
          })
        )
        .max(100),
      more: z.boolean(),
      nextCursor: z.string().min(1).max(200).nullable().optional()
    })
    .optional(),
  /** Original ledger state. Binding does not imply a model or tool was executed. */
  status: z.string().min(1).max(100),
  createdAt: z.iso.datetime()
});
export const appStoreUsageSchema = z.strictObject({
  available: z.boolean(),
  records: z.array(appStoreUsageRecordSchema).max(100),
  nextCursor: entityId.nullable()
});
export type AppStoreUsage = z.infer<typeof appStoreUsageSchema>;
export type AppStoreUsageQuery = z.infer<typeof appStoreUsageQuerySchema>;
export const appStoreUninstallImpactSchema = z.strictObject({
  installationId: entityId,
  controlRevision: z.number().int().positive(),
  available: z.boolean(),
  effects: z
    .strictObject({
      newUses: z.literal('denied'),
      runningUses: z.literal('next-use-revalidated'),
      sourceContent: z.literal('retained'),
      otherInstallations: z.literal('retained'),
      installationData: z.literal('deleted').optional()
    })
    .nullable(),
  activeRunIds: z.array(entityId).max(100),
  moreActiveRuns: z.boolean()
});
export type AppStoreUninstallImpact = z.infer<typeof appStoreUninstallImpactSchema>;

/** Metadata only. Credential material remains in its original authorization authority. */
export const appStoreCredentialOptionsQuerySchema = z.strictObject({
  configurationKey: z.string().min(1).max(128),
  secretRef: entityId.optional()
});
export const appStoreCredentialIssueSchema = z.strictObject({
  configurationKey: z.string().min(1).max(128),
  externalAuthorizationId: entityId
});
export const appStoreCredentialReferenceSchema = z.strictObject({ secretRef: entityId });
export const appStoreCredentialOptionsSchema = z.strictObject({
  authorizationProvider: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,63}$/)
    .optional(),
  authorizationMethod: z.enum(['oauth-pkce', 'client-credentials']).optional(),
  configurationKey: z.string().min(1).max(128),
  options: z.array(
    z.strictObject({
      externalAuthorizationId: entityId,
      label: z.string(),
      available: z.boolean()
    })
  ),
  selected: z
    .strictObject({
      secretRef: entityId,
      externalAuthorizationId: entityId,
      label: z.string(),
      available: z.boolean()
    })
    .nullable()
});

export const appStoreDetailSchema = z.strictObject({
  item: appStoreItemSchema,
  version: appStoreVersionSchema,
  installAvailable: z.boolean().optional(),
  /** Currently resolved and supported host adapters, not manifest-only claims. */
  installationHosts: z.array(appStorePlanInputSchema.shape.host).optional(),
  /** Host decision for the requesting owner. Absent on hosts that predate it. */
  origin: capabilityOriginSchema.optional()
});
export const appStoreInstallationResultSchema = z.strictObject({
  installation: appStoreInstallationSchema,
  operation: appStoreOperationSchema
});
export const appStoreFeishuCalendarsSchema = z.strictObject({
  calendars: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(1024),
        title: z.string().max(500)
      })
    )
    .max(1000)
});

/** Metadata for a renewed consent on the exact installed identity, not a grant. */
export const appStoreFeishuAuthorizationQuerySchema = z.strictObject({
  operation: z.enum(['read', 'update', 'delete']).optional()
});
export const appStoreFeishuAuthorizationSchema = z.strictObject({
  connectionId: entityId,
  providerAppId: entityId,
  authMethod: z.enum(['oauth-pkce', 'device-code', 'client-credentials']),
  identityKind: z.enum(['user', 'app']),
  requestedScopes: z.array(z.string()),
  missingScopes: z.array(z.string()),
  status: z.enum(['active', 'reauth_required', 'revoke_pending', 'revoked']),
  expiresAt: z.iso.datetime().nullable()
});

/** Observed platform facts only; neither platform scopes nor publication grants
 * the caller a KeeCo permission or a user's external resource access. */
export const appStoreFeishuPlatformSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('application-authorization-required') }),
  z.strictObject({
    status: z.literal('verified'),
    clientId: z.string().min(1),
    checkedAt: z.iso.datetime(),
    scopes: z
      .array(
        z.strictObject({
          scopeName: z.string().min(1),
          scopeType: z.enum(['user', 'tenant']).optional(),
          grantStatus: z.union([z.literal(1), z.literal(2)])
        })
      )
      .max(10000),
    publication: z.discriminatedUnion('status', [
      z.strictObject({ status: z.literal('not-queried') }),
      z.strictObject({
        status: z.literal('verified'),
        appStatus: z.number().int().min(0).max(3),
        sceneType: z.number().int().min(0).max(3),
        version: z
          .strictObject({
            versionId: z.string().min(1),
            version: z.string().min(1),
            status: z.literal(1),
            publishTime: z.string(),
            scopes: z.array(
              z.strictObject({
                scope: z.string(),
                tokenTypes: z.array(z.enum(['user', 'tenant']))
              })
            )
          })
          .nullable()
      })
    ])
  })
]);

export const appStoreInstallationDetailSchema = appStoreInstallationResultSchema.extend({
  resource: z.strictObject({ item: appStoreItemSchema, version: appStoreVersionSchema }).optional(),
  /** Advisory current host fact; the open command revalidates before returning its path. */
  actions: z
    .strictObject({
      openAvailable: z.boolean(),
      useInSessionAvailable: z.boolean().optional()
    })
    .catchall(z.boolean())
    .optional(),
  candidate: appStorePlanSchema.nullable(),
  effective: z
    .strictObject({
      revision: appStoreInstallationRevisionSchema,
      plan: appStorePlanSchema,
      version: z
        .strictObject({ id: entityId, label: appStoreVersionInputSchema.shape.label })
        .nullable()
        .optional()
    })
    .nullable()
});
export const appStoreErrorResponseSchema = z.strictObject({
  error: z.strictObject({ code: z.string().regex(/^app_store_[a-z_]+$/) })
});
export const appStoreManagementDetailSchema = z.strictObject({
  item: appStoreItemSchema,
  versions: z.array(appStoreVersionSchema),
  actions: z
    .strictObject({
      withdraw: z.boolean(),
      revokeVersion: z.boolean()
    })
    .optional()
});

/** Complete byte inventory; trust, identity, artifact IDs and scanner reports are host-only. */
export const appStoreExternalComponentSchema = z.strictObject({
  entryPath: z.string().min(1).max(240),
  name: appStoreItemInputSchema.shape.name,
  summary: appStoreItemInputSchema.shape.summary,
  publisherName: appStoreItemInputSchema.shape.publisherName,
  label: appStoreVersionInputSchema.shape.label
});
export const appStoreExternalPublicationInputSchema = z.strictObject({
  sourceId: entityId.optional(),
  idempotencyKey: z
    .string()
    .min(1)
    .max(160)
    .regex(/^[a-zA-Z0-9._:/-]+$/)
    .optional(),
  visibility: z.enum(['owner', 'public']).default('owner'),
  files: z
    .array(z.strictObject({ path: z.string().min(1).max(240), base64: z.string().max(2796204) }))
    .min(1)
    .max(512),
  components: z.array(appStoreExternalComponentSchema).min(1).max(512)
});
