import { assetLocalizationShape, compatibleTextSchema, localizedAsset } from '@keeco/contracts';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  graphWorkflowSpecSchema,
  isGraphWorkflowSpec,
  canonicalGraphDefinition,
  validateGraphDefinition
} from './graph-definition/index.js';
import { DEPENDENCY_KINDS, DIGEST_PATTERN, TRIGGER_KINDS, type ValidationIssue } from './spec.js';

/**
 * WorkflowSpec model + canonicalization. The legacy contract
 * (`workflow_spec.go`): same envelope as AgentSpec with instructions,
 * conversation and experience intentionally absent — a Workflow is
 * presentation-free and source-neutral. Identity constants
 * `workflow.tlaic.io/v1alpha1` / `Workflow`.
 */

export const WORKFLOW_API_VERSION = 'workflow.tlaic.io/v1alpha1';
export const WORKFLOW_KIND = 'Workflow';
export const WORKFLOW_CANONICAL_COMPILER_VERSION = 'workflow-spec-canonicalizer/v1';

export const legacyWorkflowSpecSchema = z.strictObject({
  apiVersion: z.string(),
  kind: z.string(),
  metadata: z.strictObject({
    ...assetLocalizationShape,
    key: z.string().default(''),
    name: compatibleTextSchema(200).default(''),
    description: compatibleTextSchema().default(''),
    tags: z.array(z.string()).default([])
  }),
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
        .array(z.strictObject({ name: z.string(), schema: z.unknown().optional() }))
        .default([])
    })
    .default({ nodes: [], controlEdges: [], schemas: [] }),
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

export const workflowSpecSchema = z.union([legacyWorkflowSpecSchema, graphWorkflowSpecSchema]);
export type LegacyWorkflowSpec = z.infer<typeof legacyWorkflowSpecSchema>;
export type WorkflowSpec = z.infer<typeof workflowSpecSchema>;

export function parseWorkflowSpec(input: unknown): WorkflowSpec {
  return workflowSpecSchema.parse(input);
}

export function isWorkflowSpecIdentity(spec: WorkflowSpec): boolean {
  return spec.apiVersion === WORKFLOW_API_VERSION && spec.kind === WORKFLOW_KIND;
}

const sortedStrings = (values: readonly string[]): string[] =>
  [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

const byId = <T extends { id: string }>(items: readonly T[]): T[] =>
  [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/** Same normalization family as AgentSpec: sort order-insensitive sets. */
export function normalizeWorkflowSpec(spec: WorkflowSpec): WorkflowSpec {
  if (isGraphWorkflowSpec(spec)) return structuredClone(spec);
  return {
    ...spec,
    metadata: { ...spec.metadata, tags: sortedStrings(spec.metadata.tags) },
    graph: {
      nodes: byId(spec.graph.nodes),
      controlEdges: [...spec.graph.controlEdges].sort((a, b) => {
        const key = (e: { from: string; to: string; id: string }) => `${e.from}→${e.to}#${e.id}`;
        const left = key(a);
        const right = key(b);
        return left < right ? -1 : left > right ? 1 : 0;
      }),
      schemas: [...spec.graph.schemas].sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0
      )
    },
    pluginBindings: byId(spec.pluginBindings).map((binding) => ({
      ...binding,
      operations: sortedStrings(binding.operations)
    })),
    stateContract: { slots: byId(spec.stateContract.slots) },
    triggerContract: { triggers: byId(spec.triggerContract.triggers) },
    evaluationPolicy: { requiredSuites: sortedStrings(spec.evaluationPolicy.requiredSuites) },
    observabilityPolicy: {
      ...spec.observabilityPolicy,
      metrics: sortedStrings(spec.observabilityPolicy.metrics)
    },
    dependencyRequirements: byId(spec.dependencyRequirements)
  };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
  return `{${entries.join(',')}}`;
}

export interface CanonicalWorkflowSpec {
  readonly compilerVersion: string;
  readonly json: string;
  readonly digest: string;
}

function canonicalOf(spec: WorkflowSpec): CanonicalWorkflowSpec {
  if (isGraphWorkflowSpec(spec)) return canonicalGraphDefinition(spec);
  const json = stableStringify(normalizeWorkflowSpec(spec));
  const digest = `sha256:${createHash('sha256').update(json, 'utf8').digest('hex')}`;
  return { compilerVersion: WORKFLOW_CANONICAL_COMPILER_VERSION, json, digest };
}

/** Draft fingerprint: no full validation — incomplete studio drafts save. */
export function fingerprintWorkflowSpec(spec: WorkflowSpec): CanonicalWorkflowSpec {
  return canonicalOf(spec);
}

/** Semantic validation: identity, unique ids, graph closure, hygiene. */
export function validateWorkflowSpec(spec: WorkflowSpec): ValidationIssue[] {
  if (isGraphWorkflowSpec(spec)) return validateGraphDefinition(spec);
  const issues: ValidationIssue[] = [];
  const error = (code: string, path: string, message: string) =>
    issues.push({ severity: 'error', code, path, message });

  if (spec.apiVersion !== WORKFLOW_API_VERSION)
    error('spec_api_version', 'apiVersion', `apiVersion must be ${WORKFLOW_API_VERSION}`);
  if (spec.kind !== WORKFLOW_KIND) error('spec_kind', 'kind', `kind must be ${WORKFLOW_KIND}`);
  if (spec.metadata.key.trim() === '')
    error('metadata_key_required', 'metadata.key', 'metadata.key is required');
  if (localizedAsset(spec.metadata, 'zh-CN').name.trim() === '')
    error('metadata_name_required', 'metadata.name', 'metadata.name is required');

  const seen = (kind: string) => {
    const ids = new Set<string>();
    return (id: string, path: string) => {
      if (id.trim() === '') error(`${kind}_id_required`, path, `${kind} id is required`);
      else if (ids.has(id)) error(`${kind}_id_duplicate`, path, `duplicate ${kind} id '${id}'`);
      ids.add(id);
    };
  };
  const nodeId = seen('node');
  const nodeIds = new Set<string>();
  spec.graph.nodes.forEach((node, i) => {
    nodeId(node.id, `graph.nodes[${i}].id`);
    nodeIds.add(node.id);
    if (node.kind.trim() === '')
      error('node_kind_required', `graph.nodes[${i}].kind`, 'node kind is required');
  });
  spec.graph.controlEdges.forEach((edge, i) => {
    if (!nodeIds.has(edge.from))
      error('edge_from_dangling', `graph.controlEdges[${i}].from`, `no node '${edge.from}'`);
    if (!nodeIds.has(edge.to))
      error('edge_to_dangling', `graph.controlEdges[${i}].to`, `no node '${edge.to}'`);
  });
  const triggerId = seen('trigger');
  spec.triggerContract.triggers.forEach((trigger, i) => {
    triggerId(trigger.id, `triggerContract.triggers[${i}].id`);
    const payload: Record<string, unknown> = {
      http: trigger.http,
      schedule: trigger.schedule,
      event: trigger.event,
      queue: trigger.queue,
      webhook: trigger.webhook
    };
    if (trigger.kind in payload && payload[trigger.kind] === null)
      error(
        'trigger_payload_missing',
        `triggerContract.triggers[${i}].${trigger.kind}`,
        `kind '${trigger.kind}' requires its ${trigger.kind} block`
      );
  });
  const slotId = seen('state_slot');
  spec.stateContract.slots.forEach((slot, i) => slotId(slot.id, `stateContract.slots[${i}].id`));
  const bindingId = seen('plugin_binding');
  spec.pluginBindings.forEach((binding, i) => {
    bindingId(binding.id, `pluginBindings[${i}].id`);
    if (binding.pluginDependencyId.trim() === '')
      error(
        'plugin_dependency_required',
        `pluginBindings[${i}].pluginDependencyId`,
        'pluginDependencyId is required'
      );
  });
  const dependencyId = seen('dependency');
  spec.dependencyRequirements.forEach((dependency, i) => {
    dependencyId(dependency.id, `dependencyRequirements[${i}].id`);
    if (dependency.revisionDigest !== '' && !DIGEST_PATTERN.test(dependency.revisionDigest))
      error(
        'dependency_digest_invalid',
        `dependencyRequirements[${i}].revisionDigest`,
        'revisionDigest must be sha256:<64 hex> or empty'
      );
  });
  return issues;
}

/** Canonical form for revision pins / production candidates: zero errors. */
export function canonicalizeWorkflowSpec(spec: WorkflowSpec): CanonicalWorkflowSpec {
  const errors = validateWorkflowSpec(spec).filter((issue) => issue.severity === 'error');
  if (errors.length > 0) {
    throw new Error(
      `workflow spec is not canonicalizable: ${errors.map((issue) => issue.code).join(', ')}`
    );
  }
  return canonicalOf(spec);
}

/** Empty starting draft for a newly created workflow. */
export function defaultWorkflowSpec(name: string): LegacyWorkflowSpec {
  return legacyWorkflowSpecSchema.parse({
    apiVersion: WORKFLOW_API_VERSION,
    kind: WORKFLOW_KIND,
    metadata: {
      key:
        name
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, '-') || 'workflow',
      name
    }
  });
}
