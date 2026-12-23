import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AgentPlatformError } from './types.js';
import {
  canonicalizeWorkflowSpec,
  WORKFLOW_API_VERSION,
  WORKFLOW_KIND,
  type LegacyWorkflowSpec,
  type WorkflowSpec
} from './workflow-spec.js';
import { DEPENDENCY_KINDS } from './spec.js';
import { isGraphWorkflowSpec } from './graph-definition/index.js';

/**
 * External workflow import domain. Ported from the legacy Go
 * module (`domain/workflow_import.go`, `domain/workflow_import_mapping.go`,
 * `integration/source/external/graph.go`):
 * - the import source is a closed envelope: kind + pinned version + exactly
 *   one payload (`coze` | `bisheng`), export ≤ 1 MiB, no plaintext secrets;
 * - the scaffold is the platform-owned portion of an imported Workflow; source
 *   adapters may derive graph semantics only from the pinned export and this
 *   scaffold;
 * - raw source identifiers never become native node ids — the native id is
 *   `<kind>-<sha256(sourceID)[:24]>` hex;
 * - the only recognized mapping product is the pure scaffold projection or a
 *   Start → End pass-through graph; persistence revalidates the derived spec
 *   independently (`validateExternalWorkflowDerivedSpec`), it does not trust
 *   an adapter's in-memory proof;
 * - a conversion with resolution items carries NO spec (the frontend's
 *   `needs_resolution` state); otherwise the spec is canonicalized.
 *
 * Registered simplifications vs the Go port (verification record P12.md):
 * - the Go defensive bounded-JSON token stream (depth/element budgets and
 *   duplicate-key detection) is replaced by the 1 MiB export cap, `JSON.parse`
 *   and strict zod wire shapes;
 * - the scaffold follows the legacy frontend wire contract, then projects onto
 *   the platform WorkflowSpec model: legacy `graph.limits` and
 *   `executionRequirements.{maxWallTimeSeconds,maxNodeRuns,sandbox}` are
 *   validated for sanity but not persisted (the platform execution model owns
 *   those budgets); `networkPolicy` denied→isolated / declared→restricted and
 *   `deploymentTarget` docker→sandbox / kubernetes→platform are mapped.
 */

export const WORKFLOW_IMPORT_KINDS = ['coze', 'bisheng'] as const;
export type WorkflowImportKind = (typeof WORKFLOW_IMPORT_KINDS)[number];

export const WORKFLOW_IMPORT_VERSIONS: Record<WorkflowImportKind, string> = {
  coze: 'coze.canvas/v1',
  bisheng: 'bisheng.flow/v1'
};

export const MAX_WORKFLOW_IMPORT_EXPORT_BYTES = 1048576;
export const WORKFLOW_IMPORT_CONVERSION_DIGEST_LABEL = 'workflow-import-conversion.tlaic.io/v1';

const invalid = (message: string): AgentPlatformError =>
  new AgentPlatformError('workflow_import_invalid', message);

// ---------------------------------------------------------------------------
// Sensitive material scan (port of construction.go containsSensitiveMaterial):
// JSON values are walked; a key whose normalized form contains a credential
// marker must not carry material. Non-JSON text is scanned for assignments.
// ---------------------------------------------------------------------------

const SENSITIVE_MARKERS = [
  'apikey',
  'authorization',
  'password',
  'passwd',
  'token',
  'secret',
  'cookie'
] as const;

const GOVERNED_SECRET_REF = /^[a-z][a-z0-9+.-]*:\/\/[A-Za-z0-9._/@:-]+$/;
// eslint-disable-next-line no-control-regex -- intentional: rejects control characters
const CONTROL_CHARS = /[\0-\x1f\x7f]/;

const normalizedSensitiveKey = (key: string): string => key.toLowerCase().replace(/[^a-z0-9]/g, '');

const sensitiveSourceKey = (key: string): boolean => {
  const normalized = normalizedSensitiveKey(key);
  return SENSITIVE_MARKERS.some((marker) => normalized.includes(marker));
};

function sensitiveValueIsMaterial(key: string, value: unknown): boolean {
  // maxOutputTokens persists as a JSON number: execution policy, not a
  // credential. A string under the same key remains rejected.
  if (normalizedSensitiveKey(key) === 'maxoutputtokens' && typeof value === 'number') return false;
  if (typeof value === 'string') {
    const text = value.trim();
    if (text === '') return false;
    if (
      normalizedSensitiveKey(key).endsWith('secretref') &&
      GOVERNED_SECRET_REF.test(text) &&
      text.length <= 2048 &&
      !CONTROL_CHARS.test(text)
    ) {
      return false;
    }
    return true;
  }
  return value !== null && value !== undefined;
}

function containsSensitiveJSONValue(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsSensitiveJSONValue);
  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (sensitiveSourceKey(key)) {
        if (sensitiveValueIsMaterial(key, child)) return true;
        continue;
      }
      if (containsSensitiveJSONValue(child)) return true;
    }
    return false;
  }
  if (typeof value === 'string') return containsSensitiveAssignment(value);
  return false;
}

const SENSITIVE_ASSIGNMENT =
  /(?:^|[\n\r,;{(/[])\s*["']?([a-z0-9_-]+)["']?\s*[:=]\s*([^\n\r,;}\])]+)/gi;

function unquoteAssignmentValue(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    if ((first === '"' || first === "'") && trimmed[trimmed.length - 1] === first) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

function containsSensitiveAssignment(body: string): boolean {
  for (const match of body.matchAll(SENSITIVE_ASSIGNMENT)) {
    const key = match[1] ?? '';
    if (
      sensitiveSourceKey(key) &&
      sensitiveValueIsMaterial(key, unquoteAssignmentValue(match[2] ?? ''))
    ) {
      return true;
    }
  }
  return false;
}

export function containsSensitiveMaterial(text: string): boolean {
  try {
    return containsSensitiveJSONValue(JSON.parse(text));
  } catch {
    return containsSensitiveAssignment(text);
  }
}

// ---------------------------------------------------------------------------
// Legacy wire scaffold (frontend contract `ExternalWorkflowImportPayload`).
// ---------------------------------------------------------------------------

const boundedText = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => !CONTROL_CHARS.test(value), 'control characters are not allowed');

const schemaNameSchema = z
  .string()
  .regex(
    /^[A-Za-z][A-Za-z0-9]{0,127}$/,
    'schema name must be alphanumeric, starting with a letter'
  );

const SCHEMA_TYPES = ['string', 'integer', 'number', 'boolean', 'object', 'array'] as const;

const scalarValueSchema = z.union([z.string().max(4096), z.number(), z.boolean()]);

interface ValueSchemaShape {
  type: (typeof SCHEMA_TYPES)[number];
  description?: string;
  nullable?: boolean;
  format?: string;
  enum?: (string | number | boolean)[];
  properties?: { name: string; schema: ValueSchemaShape }[];
  required?: string[];
  items?: ValueSchemaShape;
}

const valueSchemaCore = z.strictObject({
  type: z.enum(SCHEMA_TYPES),
  description: boundedText(1024).optional(),
  nullable: z.boolean().optional(),
  format: boundedText(128).optional(),
  enum: z.array(scalarValueSchema).max(128).optional(),
  required: z.array(boundedText(128)).max(128).optional()
});

const valueSchemaSchema: z.ZodType<ValueSchemaShape> = valueSchemaCore.extend({
  properties: z
    .array(z.strictObject({ name: boundedText(128), schema: z.lazy(() => valueSchemaSchema) }))
    .max(128)
    .optional(),
  items: z.lazy(() => valueSchemaSchema).optional()
}) as z.ZodType<ValueSchemaShape>;

export const namedSchemaSchema = z.strictObject({
  name: schemaNameSchema,
  schema: valueSchemaSchema
});
export type NamedImportSchema = z.infer<typeof namedSchemaSchema>;

export const externalWorkflowScaffoldSchema = z.strictObject({
  metadata: z.strictObject({
    key: boundedText(256),
    name: boundedText(256),
    description: boundedText(4096).default(''),
    tags: z.array(boundedText(128)).max(64).default([])
  }),
  executionRequirements: z.strictObject({
    maxWallTimeSeconds: z.number().int(),
    maxNodeRuns: z.number().int(),
    networkPolicy: z.enum(['denied', 'declared']),
    sandbox: z.boolean().optional(),
    deploymentTarget: z.enum(['docker', 'kubernetes']).optional(),
    sandboxProvider: z.enum(['docker', 'opensandbox']).optional()
  }),
  evaluationPolicy: z.strictObject({
    requiredSuites: z.array(boundedText(256)).max(64).default([])
  }),
  observabilityPolicy: z.strictObject({
    traceLevel: z.enum(['none', 'execution', 'node']),
    logRetentionDays: z.number().int().min(0).max(3650),
    metrics: z.array(boundedText(128)).max(64).default([])
  }),
  dependencyRequirements: z
    .array(
      z.strictObject({
        id: boundedText(256),
        kind: z.enum(DEPENDENCY_KINDS),
        revisionDigest: boundedText(128).default('')
      })
    )
    .max(128)
    .default([]),
  graph: z.strictObject({
    schemas: z.array(namedSchemaSchema).max(128).default([]),
    limits: z.strictObject({
      maxNodeRuns: z.number().int(),
      maxWallTimeSeconds: z.number().int()
    })
  })
});
export type ExternalWorkflowScaffold = z.infer<typeof externalWorkflowScaffoldSchema>;

const importPayloadSchema = z.strictObject({
  export: z.string().min(1),
  scaffold: externalWorkflowScaffoldSchema
});
export type ExternalWorkflowImportPayload = z.infer<typeof importPayloadSchema>;

/** Closed wire envelope (`ImportWorkflowRequest.source`). */
export const workflowImportSourceSchema = z.union([
  z.strictObject({
    kind: z.literal('coze'),
    version: z.literal(WORKFLOW_IMPORT_VERSIONS.coze),
    coze: importPayloadSchema
  }),
  z.strictObject({
    kind: z.literal('bisheng'),
    version: z.literal(WORKFLOW_IMPORT_VERSIONS.bisheng),
    bisheng: importPayloadSchema
  })
]);
export type WorkflowImportSource = z.infer<typeof workflowImportSourceSchema>;

export function parseWorkflowImportSource(input: unknown): WorkflowImportSource {
  const parsed = workflowImportSourceSchema.safeParse(input);
  if (!parsed.success) throw invalid('workflow import envelope is malformed');
  return parsed.data;
}

/**
 * Envelope + isolation validation (port of `WorkflowImportSource.Validate` /
 * `ValidateWorkflowImportEnvelope` / `ValidateExternalExport` /
 * `ValidateExternalScaffoldIsolation` and `ValidateExternalWorkflowScaffold`).
 */
export function validateWorkflowImportEnvelope(source: WorkflowImportSource): void {
  const payload = source.kind === 'coze' ? source.coze : source.bisheng;
  const bytes = Buffer.byteLength(payload.export, 'utf8');
  if (bytes === 0 || bytes > MAX_WORKFLOW_IMPORT_EXPORT_BYTES)
    throw invalid('workflow import export must be 1 byte to 1 MiB');
  if (containsSensitiveMaterial(payload.export))
    throw invalid('workflow import export carries sensitive material');
  validateExternalWorkflowScaffold(payload.scaffold);
}

/** Scaffold sanity + hygiene (port of `ValidateExternalWorkflowScaffold`). */
export function validateExternalWorkflowScaffold(scaffold: ExternalWorkflowScaffold): void {
  if (containsSensitiveJSONValue(scaffold as unknown))
    throw invalid('workflow import scaffold carries sensitive material');
  if (scaffold.metadata.key.trim() === '') throw invalid('scaffold metadata.key is required');
  if (scaffold.metadata.name.trim() === '') throw invalid('scaffold metadata.name is required');
  if (scaffold.graph.limits.maxNodeRuns < 0)
    throw invalid('graph legacy node runs must not be negative');
  if (scaffold.graph.limits.maxWallTimeSeconds <= 0)
    throw invalid('graph wall time must be bounded');
  if (scaffold.executionRequirements.maxNodeRuns < 0)
    throw invalid('execution legacy node runs must not be negative');
  if (scaffold.executionRequirements.maxWallTimeSeconds <= 0)
    throw invalid('execution wall time must be bounded');
  const schemaNames = new Set<string>();
  for (const schema of scaffold.graph.schemas) {
    if (schemaNames.has(schema.name)) throw invalid(`duplicate schema name '${schema.name}'`);
    schemaNames.add(schema.name);
  }
  const dependencyIds = new Set<string>();
  for (const dependency of scaffold.dependencyRequirements) {
    if (dependency.id.trim() === '') throw invalid('dependency id is required');
    if (dependencyIds.has(dependency.id))
      throw invalid(`duplicate dependency id '${dependency.id}'`);
    dependencyIds.add(dependency.id);
  }
}

// ---------------------------------------------------------------------------
// Scaffold → WorkflowSpec projection (port of `WorkflowSpecProjection` onto
// the platform spec model; see the registered simplifications above).
// ---------------------------------------------------------------------------

export function projectScaffoldToWorkflowSpec(
  scaffold: ExternalWorkflowScaffold
): LegacyWorkflowSpec {
  return {
    apiVersion: WORKFLOW_API_VERSION,
    kind: WORKFLOW_KIND,
    metadata: {
      key: scaffold.metadata.key,
      name: scaffold.metadata.name,
      description: scaffold.metadata.description,
      tags: [...scaffold.metadata.tags]
    },
    interface: { inputSchemaRef: '', outputSchemaRef: '' },
    graph: {
      nodes: [],
      controlEdges: [],
      schemas: scaffold.graph.schemas.map((schema) => ({
        name: schema.name,
        schema: structuredClone(schema.schema)
      }))
    },
    pluginBindings: [],
    stateContract: { slots: [] },
    triggerContract: { triggers: [] },
    executionRequirements: {
      networkPolicy:
        scaffold.executionRequirements.networkPolicy === 'denied' ? 'isolated' : 'restricted',
      deploymentTarget:
        scaffold.executionRequirements.deploymentTarget === 'kubernetes' ? 'platform' : 'sandbox',
      sandboxProvider: scaffold.executionRequirements.sandboxProvider ?? ''
    },
    evaluationPolicy: { requiredSuites: [...scaffold.evaluationPolicy.requiredSuites] },
    observabilityPolicy: {
      traceLevel: scaffold.observabilityPolicy.traceLevel,
      logRetentionDays: scaffold.observabilityPolicy.logRetentionDays,
      metrics: [...scaffold.observabilityPolicy.metrics]
    },
    dependencyRequirements: scaffold.dependencyRequirements.map((dependency) => ({
      ...dependency
    }))
  };
}

// ---------------------------------------------------------------------------
// Native mapping (port of `workflow_import_mapping.go`).
// ---------------------------------------------------------------------------

const NATIVE_NODE_ID_PATTERN = /^(?:coze|bisheng)-[0-9a-f]{24}$/;

/** Raw source identifiers never become native ids. */
export function externalWorkflowNativeNodeId(kind: WorkflowImportKind, sourceId: string): string {
  const sum = createHash('sha256').update(sourceId, 'utf8').digest('hex');
  return `${kind}-${sum.slice(0, 24)}`;
}

export interface ExternalWorkflowGraphMapping {
  startSourceId: string;
  endSourceId: string;
  schema: NamedImportSchema;
  startOutputName: string;
  endInputName: string;
  directEdge: boolean;
}

export const emptyGraphMapping = (): ExternalWorkflowGraphMapping => ({
  startSourceId: '',
  endSourceId: '',
  schema: { name: '', schema: { type: 'string' } },
  startOutputName: '',
  endInputName: '',
  directEdge: false
});

const NORMALIZED_IDENTIFIER = /^[a-z][a-z0-9-]{0,127}$/;

export function safeExternalSourceIdentity(value: string): boolean {
  return value !== '' && value === value.trim() && value.length <= 256 && !/[\r\n\0]/.test(value);
}

function validExternalWorkflowMapping(mapping: ExternalWorkflowGraphMapping): boolean {
  if (!safeExternalSourceIdentity(mapping.startSourceId)) return false;
  if (
    mapping.endSourceId !== '' &&
    (!safeExternalSourceIdentity(mapping.endSourceId) ||
      mapping.endSourceId === mapping.startSourceId)
  ) {
    return false;
  }
  if (!NORMALIZED_IDENTIFIER.test(mapping.startOutputName)) return false;
  if (mapping.endSourceId === '' && mapping.endInputName !== '') return false;
  if (mapping.endSourceId !== '' && !NORMALIZED_IDENTIFIER.test(mapping.endInputName)) return false;
  if (mapping.directEdge && mapping.endSourceId === '') return false;
  return namedSchemaSchema.safeParse(mapping.schema).success;
}

/**
 * The only recognized mapping product: the pure scaffold projection, plus —
 * when a source unit is verified — a Start → End pass-through graph expressed
 * in the platform graph model (nodes `start`/`end`, one control edge).
 */
export function buildVerifiedExternalWorkflowSpec(
  kind: WorkflowImportKind,
  scaffold: ExternalWorkflowScaffold,
  mapping: ExternalWorkflowGraphMapping
): WorkflowSpec {
  validateExternalWorkflowScaffold(scaffold);
  const spec = projectScaffoldToWorkflowSpec(scaffold);
  if (mapping.startSourceId === '') {
    if (mapping.endSourceId !== '' || mapping.directEdge)
      throw invalid('external workflow native mapping');
    return spec;
  }
  if (!validExternalWorkflowMapping(mapping)) throw invalid('external workflow native mapping');

  const existing = spec.graph.schemas.find((schema) => schema.name === mapping.schema.name);
  if (existing) {
    if (JSON.stringify(existing.schema) !== JSON.stringify(mapping.schema.schema))
      throw invalid('external workflow native mapping');
  } else {
    spec.graph.schemas.push({
      name: mapping.schema.name,
      schema: structuredClone(mapping.schema.schema)
    });
  }

  const schemaRef = `#/schemas/${mapping.schema.name}`;
  const startId = externalWorkflowNativeNodeId(kind, mapping.startSourceId);
  spec.interface = { inputSchemaRef: schemaRef, outputSchemaRef: schemaRef };
  spec.graph.nodes = [{ id: startId, kind: 'start', name: '', config: {} }];
  if (mapping.endSourceId !== '') {
    const endId = externalWorkflowNativeNodeId(kind, mapping.endSourceId);
    spec.graph.nodes.push({ id: endId, kind: 'end', name: '', config: {} });
    if (mapping.directEdge) {
      spec.graph.controlEdges = [{ id: '', from: startId, to: endId, condition: '' }];
    }
  }
  validateExternalWorkflowDerivedSpec(scaffold, spec);
  return spec;
}

const deepEqual = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

/**
 * Persistence-side independent revalidation (port of
 * `ValidateExternalWorkflowDerivedSpec`, adapted to the platform graph model):
 * a derived spec is either the exact scaffold projection or the closed native
 * unit graph. The platform model has no per-node ports — the unit contract is
 * carried by the interface refs and the appended named schema.
 */
export function validateExternalWorkflowDerivedSpec(
  scaffold: ExternalWorkflowScaffold,
  spec: WorkflowSpec
): void {
  const fail = (): never => {
    throw invalid('external workflow native mapping');
  };
  if (isGraphWorkflowSpec(spec)) return fail();
  validateExternalWorkflowScaffold(scaffold);
  const projection = projectScaffoldToWorkflowSpec(scaffold);
  if (deepEqual(spec, projection)) return;
  if (
    spec.apiVersion !== projection.apiVersion ||
    spec.kind !== projection.kind ||
    !deepEqual(spec.metadata, projection.metadata) ||
    !deepEqual(spec.executionRequirements, projection.executionRequirements) ||
    !deepEqual(spec.evaluationPolicy, projection.evaluationPolicy) ||
    !deepEqual(spec.observabilityPolicy, projection.observabilityPolicy) ||
    !deepEqual(spec.dependencyRequirements, projection.dependencyRequirements) ||
    spec.pluginBindings.length !== 0 ||
    spec.stateContract.slots.length !== 0 ||
    spec.triggerContract.triggers.length !== 0
  ) {
    fail();
  }
  if (
    spec.graph.schemas.length < projection.graph.schemas.length ||
    spec.graph.schemas.length > projection.graph.schemas.length + 1
  ) {
    fail();
  }
  for (let index = 0; index < projection.graph.schemas.length; index += 1) {
    if (!deepEqual(spec.graph.schemas.at(index), projection.graph.schemas.at(index))) fail();
  }
  const { inputSchemaRef, outputSchemaRef } = spec.interface;
  if (inputSchemaRef === '' || inputSchemaRef !== outputSchemaRef) fail();
  if (!inputSchemaRef.startsWith('#/schemas/')) fail();
  const schemaName = inputSchemaRef.slice('#/schemas/'.length);
  if (!spec.graph.schemas.some((schema) => schema.name === schemaName)) fail();
  if (spec.graph.nodes.length < 1 || spec.graph.nodes.length > 2) fail();

  const start = spec.graph.nodes.at(0);
  if (
    start === undefined ||
    !NATIVE_NODE_ID_PATTERN.test(start.id) ||
    start.kind !== 'start' ||
    start.name !== '' ||
    Object.keys(start.config).length !== 0
  ) {
    return fail();
  }
  const startNode = start;
  if (spec.graph.nodes.length === 1) {
    if (spec.graph.controlEdges.length !== 0) fail();
    return;
  }

  const end = spec.graph.nodes.at(1);
  if (
    end === undefined ||
    !NATIVE_NODE_ID_PATTERN.test(end.id) ||
    end.id === startNode.id ||
    !end.id.startsWith(`${startNode.id.split('-')[0] ?? ''}-`) ||
    end.kind !== 'end' ||
    end.name !== '' ||
    Object.keys(end.config).length !== 0
  ) {
    return fail();
  }
  const endNode = end;
  if (spec.graph.controlEdges.length === 0) return;
  const edge = spec.graph.controlEdges.at(0);
  if (
    spec.graph.controlEdges.length !== 1 ||
    edge === undefined ||
    edge.id !== '' ||
    edge.condition !== '' ||
    edge.from !== startNode.id ||
    edge.to !== endNode.id
  ) {
    fail();
  }
}

// ---------------------------------------------------------------------------
// Conversion report (port of `NewWorkflowImportConversion`).
// ---------------------------------------------------------------------------

export interface WorkflowImportResolutionItem {
  code: string;
  path: string;
  sourceElementId: string;
  message: string;
}

export interface ConversionDiagnostic {
  code: string;
  path: string;
  sourceElementId: string;
  message: string;
}

export interface WorkflowImportConversion {
  adapterKind: WorkflowImportKind;
  adapterVersion: string;
  spec: WorkflowSpec | null;
  provenance: {
    sourceRevision: string;
    provenanceDigest: string;
    contentDigest: string;
  };
  diagnostics: ConversionDiagnostic[];
  diagnosticCodes: string[];
  resolutionItems: WorkflowImportResolutionItem[];
  canonicalDigest: string;
  conversionDigest: string;
}

const STABLE_CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;

function validateReportItem(item: WorkflowImportResolutionItem): void {
  if (!STABLE_CODE.test(item.code)) throw invalid('conversion report item code is malformed');
  if (item.path.length > 1024 || CONTROL_CHARS.test(item.path))
    throw invalid('conversion report item path is malformed');
  if (item.sourceElementId.length > 512 || CONTROL_CHARS.test(item.sourceElementId))
    throw invalid('conversion report item source element id is malformed');
  if (item.message.length > 2048 || CONTROL_CHARS.test(item.message))
    throw invalid('conversion report item message is malformed');
}

const reportItemKey = (item: WorkflowImportResolutionItem): string =>
  [item.code, item.path, item.sourceElementId, item.message].join('\0');

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
  return `{${entries.join(',')}}`;
}

const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

export const digestExportBytes = (text: string): string => `sha256:${sha256Hex(text)}`;

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

export function newWorkflowImportConversion(input: {
  kind: WorkflowImportKind;
  version: string;
  sourceRevision: string;
  sourceBytes: string;
  spec: WorkflowSpec;
  diagnostics: ConversionDiagnostic[];
  resolutionItems: WorkflowImportResolutionItem[];
}): WorkflowImportConversion {
  const exportBytes = Buffer.byteLength(input.sourceBytes, 'utf8');
  if (
    WORKFLOW_IMPORT_VERSIONS[input.kind] !== input.version ||
    !DIGEST_PATTERN.test(input.sourceRevision) ||
    exportBytes === 0 ||
    exportBytes > MAX_WORKFLOW_IMPORT_EXPORT_BYTES ||
    containsSensitiveMaterial(input.sourceBytes)
  ) {
    throw invalid('workflow import conversion input');
  }
  const diagnostics = input.diagnostics.map((diagnostic) => ({ ...diagnostic }));
  for (const diagnostic of diagnostics) validateReportItem(diagnostic);
  diagnostics.sort((a, b) => {
    const left = reportItemKey(a);
    const right = reportItemKey(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  const resolutionItems = input.resolutionItems.map((item) => ({ ...item }));
  for (const item of resolutionItems) validateReportItem(item);
  resolutionItems.sort((a, b) => {
    const left = reportItemKey(a);
    const right = reportItemKey(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  const diagnosticCodes = [...new Set(diagnostics.map((diagnostic) => diagnostic.code))].sort();

  const contentDigest = digestExportBytes(input.sourceBytes);
  let spec: WorkflowSpec | null = input.spec;
  let canonicalDigest = '';
  if (resolutionItems.length === 0) {
    const canonical = canonicalizeWorkflowSpec(input.spec);
    canonicalDigest = canonical.digest;
  } else {
    // needs_resolution: the conversion carries NO spec.
    spec = null;
  }
  const conversionDigest = `sha256:${sha256Hex(
    `${WORKFLOW_IMPORT_CONVERSION_DIGEST_LABEL}\n${stableStringify({
      adapterKind: input.kind,
      adapterVersion: input.version,
      sourceRevision: input.sourceRevision,
      contentDigest,
      canonicalDigest,
      diagnostics,
      resolutionItems
    })}`
  )}`;
  return {
    adapterKind: input.kind,
    adapterVersion: input.version,
    spec,
    provenance: {
      sourceRevision: input.sourceRevision,
      provenanceDigest: conversionDigest,
      contentDigest
    },
    diagnostics,
    diagnosticCodes,
    resolutionItems,
    canonicalDigest,
    conversionDigest
  };
}

/**
 * The adapter tail shared by coze and bisheng (port of
 * `external.BuildMappedConversion`): resolution items ⇒ no spec; otherwise the
 * verified spec is canonicalized into the conversion.
 */
export function buildMappedConversion(input: {
  kind: WorkflowImportKind;
  scaffold: ExternalWorkflowScaffold;
  mapping: ExternalWorkflowGraphMapping;
  exportText: string;
  diagnostics: ConversionDiagnostic[];
  resolutionItems: WorkflowImportResolutionItem[];
}): WorkflowImportConversion {
  const verified = buildVerifiedExternalWorkflowSpec(input.kind, input.scaffold, input.mapping);
  return newWorkflowImportConversion({
    kind: input.kind,
    version: WORKFLOW_IMPORT_VERSIONS[input.kind],
    sourceRevision: digestExportBytes(input.exportText),
    sourceBytes: input.exportText,
    spec: verified,
    diagnostics: input.diagnostics,
    resolutionItems: input.resolutionItems
  });
}
