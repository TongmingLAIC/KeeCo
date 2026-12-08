import { z } from 'zod';
import {
  assetI18nSchema,
  assetLocalizationShape,
  compatibleTextSchema
} from './asset-localization.js';

export const AGENT_API_VERSION = 'agent.tlaic.io/v1alpha1';
export const AGENT_KIND = 'Agent';

export const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

export const TRIGGER_KINDS = [
  'conversation',
  'http',
  'schedule',
  'event',
  'queue',
  'webhook',
  'manual',
  'agentCall'
] as const;
export type TriggerKind = (typeof TRIGGER_KINDS)[number];

export const EXPERIENCE_SURFACE_KINDS = [
  'chat',
  'workspace',
  'api',
  'files',
  'terminal',
  'logs'
] as const;

export const DEPENDENCY_KINDS = [
  'plugin',
  'model',
  'skill',
  'agent',
  'artifact',
  'workflow'
] as const;

export const legacyAgentSpecSchema = z.strictObject({
  apiVersion: z.string(),
  kind: z.string(),
  metadata: z.strictObject({
    ...assetLocalizationShape,
    key: z.string().default(''),
    name: compatibleTextSchema(200).default(''),
    description: compatibleTextSchema().default(''),
    tags: z.array(z.string()).default([])
  }),
  capabilityPolicy: z.literal('session').optional(),
  protocolPolicy: z
    .strictObject({ a2a: z.boolean(), publicCard: z.boolean().optional() })
    .optional(),
  interface: z
    .strictObject({
      inputSchemaRef: z.string().default(''),
      outputSchemaRef: z.string().default('')
    })
    .default({ inputSchemaRef: '', outputSchemaRef: '' }),
  graph: z
    .strictObject({
      nodes: z
        .array(
          z.strictObject({
            id: z.string(),
            kind: z.string().default(''),
            name: z.string().default(''),
            // Node-kind-specific configuration. Deep per-kind validation is
            // owned by the P12c pattern migration; the authoring core keeps
            // it opaque but durable.
            config: z.record(z.string(), z.unknown()).default({})
          })
        )
        .default([]),
      controlEdges: z
        .array(
          z.strictObject({
            id: z.string().default(''),
            from: z.string(),
            to: z.string(),
            condition: z.string().default('')
          })
        )
        .default([]),
      schemas: z
        .array(
          z.strictObject({
            name: z.string(),
            schema: z.unknown().optional()
          })
        )
        .default([])
    })
    .default({ nodes: [], controlEdges: [], schemas: [] }),
  instructions: z
    .strictObject({
      system: z.string().default(''),
      guardrails: z.array(z.string()).default([])
    })
    .default({ system: '', guardrails: [] }),
  conversation: z
    .strictObject({
      i18n: assetI18nSchema.optional(),
      greeting: compatibleTextSchema(4000).default(''),
      suggestedQuestions: z.array(compatibleTextSchema(200)).max(8).default([]),
      followUp: z
        .strictObject({
          enabled: z.boolean().default(false),
          instruction: z.string().default('')
        })
        .nullable()
        .default(null)
    })
    .nullable()
    .default(null),
  pluginBindings: z
    .array(
      z.strictObject({
        id: z.string(),
        pluginDependencyId: z.string().default(''),
        packageSource: z
          .strictObject({ installationHandle: z.string().min(1), componentKey: z.string().min(1) })
          .optional(),
        operations: z.array(z.string()).default([])
      })
    )
    .default([]),
  stateContract: z
    .strictObject({
      slots: z
        .array(
          z.strictObject({
            id: z.string(),
            schemaRef: z.string().default(''),
            persistence: z.enum(['execution', 'session', 'durable']).default('execution')
          })
        )
        .default([])
    })
    .default({ slots: [] }),
  triggerContract: z
    .strictObject({
      triggers: z
        .array(
          z.strictObject({
            id: z.string(),
            kind: z.enum(TRIGGER_KINDS),
            inputSchemaRef: z.string().default(''),
            http: z
              .strictObject({ method: z.string().default(''), path: z.string().default('') })
              .nullable()
              .default(null),
            schedule: z
              .strictObject({ cron: z.string().default(''), timezone: z.string().default('') })
              .nullable()
              .default(null),
            event: z
              .strictObject({ eventType: z.string().default('') })
              .nullable()
              .default(null),
            queue: z
              .strictObject({ messageType: z.string().default('') })
              .nullable()
              .default(null),
            webhook: z
              .strictObject({
                path: z.string().default(''),
                signaturePolicy: z.string().default('')
              })
              .nullable()
              .default(null)
          })
        )
        .default([])
    })
    .default({ triggers: [] }),
  executionRequirements: z
    .strictObject({
      networkPolicy: z.enum(['isolated', 'restricted', 'open']).default('isolated'),
      deploymentTarget: z.enum(['sandbox', 'platform', 'external']).default('sandbox'),
      sandboxProvider: z.string().default('')
    })
    .default({ networkPolicy: 'isolated', deploymentTarget: 'sandbox', sandboxProvider: '' }),
  experience: z
    .strictObject({
      surfaces: z
        .array(
          z.strictObject({
            id: z.string(),
            kind: z.enum(EXPERIENCE_SURFACE_KINDS),
            title: z.string().default(''),
            serviceName: z.string().default(''),
            path: z.string().default('')
          })
        )
        .default([])
    })
    .default({ surfaces: [] }),
  evaluationPolicy: z
    .strictObject({ requiredSuites: z.array(z.string()).default([]) })
    .default({ requiredSuites: [] }),
  observabilityPolicy: z
    .strictObject({
      traceLevel: z.enum(['none', 'execution', 'node']).default('execution'),
      logRetentionDays: z.number().int().min(0).max(3650).default(30),
      metrics: z.array(z.string()).default([])
    })
    .default({ traceLevel: 'execution', logRetentionDays: 30, metrics: [] }),
  dependencyRequirements: z
    .array(
      z.strictObject({
        id: z.string(),
        kind: z.enum(DEPENDENCY_KINDS),
        revisionDigest: z.string().default('')
      })
    )
    .default([])
});
