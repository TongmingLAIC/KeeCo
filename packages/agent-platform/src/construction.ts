import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import { z } from 'zod';
import { AgentPlatformError } from './types.js';
import { nativeArtifactByteLimit } from './native-artifact-format.js';
import {
  CANONICAL_COMPILER_VERSION,
  DIGEST_PATTERN,
  agentSpecSchema,
  canonicalizeSpec,
  normalizeAgentSpec,
  validateAgentSpec,
  type AgentSpec
} from './spec.js';
import { containsSensitiveMaterial, type ConversionDiagnostic } from './workflow-import.js';

export type { ConversionDiagnostic };

/**
 * Construction build plane domain (P12c batch 6, b-1), ported from the legacy
 * Go `agent/domain/construction.go`, `authoring.go` (run state machine,
 * SourceSnapshot) and `artifact.go` (ArtifactRevision identity).
 *
 * Boundary decisions (same authority model as P12a/P12b):
 * - digests keep the legacy labels but are authoritative only inside this
 *   platform; canonical JSON uses the platform stable stringify;
 * - the legacy `project_id` scope collapses into the tenant scope;
 * - the wire keeps the legacy shape (kind/version + one payload, AgentSpec
 *   carried as base64 canonical JSON) so persisted inputs stay
 *   ecosystem-readable;
 * - BuildSandbox stays a port in the service layer — no
 *   container tooling is executed here.
 */

export const newConstructionRunId = () => newEntityId();
export const newConstructionInputId = () => newEntityId();
export const newConstructionOutputId = () => newEntityId();
export const newConstructionStepId = () => newEntityId();
export const newResolutionItemId = () => newEntityId();
export const newSourceSnapshotId = () => newEntityId();
export const newArtifactRevisionId = () => newEntityId();

export const MAX_CONSTRUCTION_INPUT_BYTES = 1048576;
const MAX_RESOLUTION_CODE_BYTES = 128;
const MAX_RESOLUTION_PATH_BYTES = 1024;
const MAX_SOURCE_ELEMENT_ID_BYTES = 256;
const MAX_RESOLUTION_MESSAGE_BYTES = 1024;
const MAX_RUNTIME_MANIFEST_BYTES = 1048576;

const GIT_COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const OCI_DIGEST_PATTERN = /^[^\s@]+@sha256:[0-9a-f]{64}$/;
const SAFE_OCI_REFERENCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/;
const STABLE_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]*$/;
const CONTROL_PATTERN = /\p{Cc}/u;

const invalid = (message: string): never => {
  throw new AgentPlatformError('construction_invalid', message);
};

const sha256 = (body: string): string =>
  `sha256:${createHash('sha256').update(body, 'utf8').digest('hex')}`;

/** Stable JSON: object keys sorted recursively, undefined dropped. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
  return `{${entries.join(',')}}`;
}

export const digestJSON = (value: unknown): string => sha256(stableStringify(value));

export function isValidDigest(value: string): boolean {
  if (!DIGEST_PATTERN.test(value)) return false;
  return !/^sha256:0{64}$/.test(value);
}

const hasControl = (value: string): boolean => CONTROL_PATTERN.test(value);

function safeRelativePath(value: string, allowEmpty: boolean): boolean {
  const trimmed = value.trim();
  if (trimmed === '') return allowEmpty;
  return (
    !trimmed.startsWith('/') &&
    !trimmed.startsWith('\\') &&
    !trimmed.includes('..') &&
    !hasControl(trimmed)
  );
}

function validatePersistedText(
  value: string,
  maxBytes: number,
  required: boolean,
  stable: boolean
): void {
  const trimmed = value.trim();
  if (
    (required && trimmed === '') ||
    trimmed.length > maxBytes ||
    hasControl(trimmed) ||
    containsSensitiveMaterial(trimmed) ||
    (stable && !STABLE_CODE_PATTERN.test(trimmed))
  ) {
    invalid('unsafe persisted construction text');
  }
}

// ---------------------------------------------------------------------------
// Source model
// ---------------------------------------------------------------------------

// Persisted source codecs include retired OCI history; only registered adapters may execute.
export const SOURCE_KINDS = ['native', 'git', 'oci', 'template'] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export const SOURCE_VERSIONS: Record<SourceKind, string> = {
  native: 'native/v1',
  git: 'git/v2',
  oci: 'oci/v1',
  template: 'template/v1'
};

export function sourceVersionForKind(kind: string): string | null {
  return (SOURCE_VERSIONS as Record<string, string>)[kind] ?? null;
}

export const OCI_IMAGE_ACQUISITIONS = ['registry', 'local-daemon', 'docker-archive'] as const;
export type OciImageAcquisition = (typeof OCI_IMAGE_ACQUISITIONS)[number];

export const ARTIFACT_BUILD_PLAN_KINDS = ['dockerfile', 'buildpacks'] as const;
export type ArtifactBuildPlanKind = (typeof ARTIFACT_BUILD_PLAN_KINDS)[number];

export interface ArtifactBuildPlan {
  readonly kind: ArtifactBuildPlanKind;
  readonly descriptorPath: string;
}

export const ARTIFACT_BUILD_PLAN_SCHEMA_V1 = 'artifact-build-plan.tlaic.io/v1';

/** Legacy ArtifactBuildPlan.Digest: schema-labelled sha256 of the plan wire. */
export function artifactBuildPlanDigest(plan: ArtifactBuildPlan): string {
  const descriptorPath = plan.descriptorPath.trim();
  if (
    !ARTIFACT_BUILD_PLAN_KINDS.includes(plan.kind) ||
    !safeRelativePath(descriptorPath, false) ||
    descriptorPath.length > MAX_RESOLUTION_PATH_BYTES ||
    containsSensitiveMaterial(descriptorPath)
  ) {
    invalid('unsafe artifact build plan');
  }
  return sha256(
    `${ARTIFACT_BUILD_PLAN_SCHEMA_V1}\n${stableStringify({
      schemaVersion: ARTIFACT_BUILD_PLAN_SCHEMA_V1,
      kind: plan.kind,
      descriptorPath
    })}`
  );
}

export type ConstructionSource =
  | { readonly kind: 'native'; readonly version: string; readonly native: { spec: AgentSpec } }
  | {
      readonly kind: 'git';
      readonly version: string;
      readonly git: {
        repositoryUrl: string;
        commitSha: string;
        subdirectory: string;
        buildPlan?: ArtifactBuildPlan;
        manifest?: AgentSpec;
      };
    }
  | {
      readonly kind: 'oci';
      readonly version: string;
      readonly oci: {
        reference: string;
        inputReference: string;
        acquisition: OciImageAcquisition;
        registryAuthenticationRequired: boolean;
        manifest?: AgentSpec;
        manifestDraftDigest: string;
      };
    }
  | {
      readonly kind: 'template';
      readonly version: string;
      readonly template: { revisionDigest: string; spec: AgentSpec };
    };

const normalizedAcquisition = (value: OciImageAcquisition | ''): OciImageAcquisition =>
  value === '' ? 'registry' : value;

function validateConstructionSpec(spec: AgentSpec): void {
  const issues = validateAgentSpec(spec).filter((issue) => issue.severity === 'error');
  if (issues.length > 0) {
    invalid(`construction AgentSpec is invalid: ${issues.map((issue) => issue.code).join(', ')}`);
  }
}

/** Unchecked (git/oci manifest) spec hygiene: shape + canonical encodability. */
function assertUncheckedSpec(spec: AgentSpec): void {
  const body = stableStringify(normalizeAgentSpec(spec));
  if (body.length > MAX_CONSTRUCTION_INPUT_BYTES || containsSensitiveMaterial(body)) {
    invalid('unsafe construction AgentSpec');
  }
}

function validateGitSource(source: Extract<ConstructionSource, { kind: 'git' }>['git']): void {
  if (
    source.repositoryUrl.length > 2048 ||
    source.subdirectory.length > MAX_RESOLUTION_PATH_BYTES
  ) {
    invalid('git source string boundary');
  }
  let url: URL;
  try {
    url = new URL(source.repositoryUrl.trim());
  } catch {
    return invalid('git repository URL');
  }
  if (url.username !== '' || url.password !== '') invalid('git repository URL credentials');
  if (url.protocol !== 'https:') invalid('git repository URL scheme');
  if (url.search !== '' || url.hash !== '') invalid('git repository URL');
  if (
    !GIT_COMMIT_PATTERN.test(source.commitSha) ||
    source.commitSha.length > 256 ||
    hasControl(source.commitSha) ||
    containsSensitiveMaterial(source.commitSha)
  ) {
    invalid('unsafe git commit identity');
  }
  if (!safeRelativePath(source.subdirectory, true)) invalid('git source path');
  if (source.buildPlan !== undefined) artifactBuildPlanDigest(source.buildPlan);
  if (source.manifest !== undefined) assertUncheckedSpec(source.manifest);
}

function registryQualifiedOciName(name: string): boolean {
  const slash = name.indexOf('/');
  if (slash <= 0) return false;
  const first = name.slice(0, slash);
  return first === 'localhost' || first.includes('.') || first.includes(':');
}

function validateOciSource(source: Extract<ConstructionSource, { kind: 'oci' }>['oci']): void {
  const reference = source.reference;
  const atCount = reference.split('@').length - 1;
  if (
    reference.length > 2048 ||
    !OCI_DIGEST_PATTERN.test(reference) ||
    !SAFE_OCI_REFERENCE_PATTERN.test(reference) ||
    reference.includes('://') ||
    atCount !== 1
  ) {
    invalid('unsafe OCI reference');
  }
  const at = reference.indexOf('@');
  const name = reference.slice(0, at);
  const suffix = reference.slice(at + 1);
  const nameTail = name.slice(name.lastIndexOf('/') + 1);
  if (nameTail.includes(':') || !isValidDigest(suffix)) {
    invalid('unsafe OCI reference identity');
  }
  const inputReference = source.inputReference.trim();
  if (inputReference !== '') {
    if (
      inputReference !== source.inputReference ||
      inputReference.length > 2048 ||
      hasControl(inputReference) ||
      containsSensitiveMaterial(inputReference)
    ) {
      invalid('unsafe OCI input reference');
    }
  }
  switch (normalizedAcquisition(source.acquisition)) {
    case 'registry':
      if (!registryQualifiedOciName(name)) {
        invalid('registry OCI source requires a qualified repository');
      }
      if (
        inputReference !== '' &&
        (!SAFE_OCI_REFERENCE_PATTERN.test(inputReference) || inputReference.includes('://'))
      ) {
        invalid('unsafe registry input reference');
      }
      break;
    case 'local-daemon':
    case 'docker-archive':
      if (source.registryAuthenticationRequired) {
        invalid('local OCI source cannot require registry authentication');
      }
      if (
        inputReference !== '' &&
        source.acquisition === 'local-daemon' &&
        (!SAFE_OCI_REFERENCE_PATTERN.test(inputReference) || inputReference.includes('://'))
      ) {
        invalid('unsafe local image input reference');
      }
      if (
        inputReference !== '' &&
        source.acquisition === 'docker-archive' &&
        (inputReference.includes('/') ||
          inputReference.includes('\\') ||
          inputReference === '.' ||
          inputReference === '..')
      ) {
        invalid('unsafe archive input reference');
      }
      break;
    default:
      invalid('OCI acquisition identity');
  }
  const draftDigest = source.manifestDraftDigest.trim();
  if (draftDigest !== '' && !isValidDigest(draftDigest)) invalid('unsafe manifest draft digest');
  if (source.manifest !== undefined) assertUncheckedSpec(source.manifest);
}

export function validateConstructionSource(source: ConstructionSource): void {
  const expected = sourceVersionForKind(source.kind);
  if (expected === null || source.version !== expected) invalid('construction source version');
  switch (source.kind) {
    case 'native':
      validateConstructionSpec(source.native.spec);
      return;
    case 'git':
      validateGitSource(source.git);
      return;
    case 'oci':
      validateOciSource(source.oci);
      return;
    case 'template':
      if (!isValidDigest(source.template.revisionDigest)) {
        invalid('template revision digest');
      }
      validateConstructionSpec(source.template.spec);
      return;
  }
}

// ---------------------------------------------------------------------------
// Source wire (legacy shape: spec carried as base64 canonical JSON)
// ---------------------------------------------------------------------------

const specWireSchema = z.strictObject({ canonical: z.string() });
const buildPlanWireSchema = z.strictObject({
  kind: z.enum(ARTIFACT_BUILD_PLAN_KINDS),
  descriptorPath: z.string()
});
const sourceWireSchema = z.strictObject({
  kind: z.string(),
  version: z.string(),
  native: z.strictObject({ spec: specWireSchema }).optional(),
  git: z
    .strictObject({
      repositoryUrl: z.string(),
      commitSha: z.string(),
      subdirectory: z.string(),
      buildPlan: buildPlanWireSchema.optional(),
      manifest: specWireSchema.optional()
    })
    .optional(),
  oci: z
    .strictObject({
      reference: z.string(),
      inputReference: z.string().optional(),
      acquisition: z.enum(OCI_IMAGE_ACQUISITIONS),
      registryAuthenticationRequired: z.boolean().optional(),
      manifest: specWireSchema.optional(),
      manifestDraftDigest: z.string().optional()
    })
    .optional(),
  template: z.strictObject({ revisionDigest: z.string(), spec: specWireSchema }).optional()
});

const encodeSpecWire = (canonicalJson: string): { canonical: string } => ({
  canonical: Buffer.from(canonicalJson, 'utf8').toString('base64')
});

function decodeSpecWire(wire: { canonical: string }): string {
  if (wire.canonical === '') invalid('construction AgentSpec');
  // Go rejects malformed base64; Node's Buffer.from tolerates it, so gate
  // the alphabet explicitly to keep the round-trip strict.
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(wire.canonical)) {
    invalid('construction AgentSpec encoding');
  }
  const body = Buffer.from(wire.canonical, 'base64').toString('utf8');
  if (body.length === 0 || body.length > MAX_CONSTRUCTION_INPUT_BYTES) {
    invalid('construction AgentSpec size');
  }
  return body;
}

const strictSpecFromWire = (wire: { canonical: string }): AgentSpec => {
  const body = decodeSpecWire(wire);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    invalid('decode construction AgentSpec');
  }
  const spec = agentSpecSchema.parse(parsed);
  validateConstructionSpec(spec);
  return spec;
};

const uncheckedSpecFromWire = (wire: { canonical: string }): AgentSpec => {
  const body = decodeSpecWire(wire);
  if (containsSensitiveMaterial(body)) invalid('unsafe construction AgentSpec');
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    invalid('decode construction AgentSpec');
  }
  const spec = agentSpecSchema.parse(parsed);
  assertUncheckedSpec(spec);
  return spec;
};

function sourceToWire(source: ConstructionSource): Record<string, unknown> {
  const wire: Record<string, unknown> = { kind: source.kind, version: source.version.trim() };
  switch (source.kind) {
    case 'native': {
      const canonical = canonicalizeSpec(source.native.spec);
      if (containsSensitiveMaterial(canonical.json)) invalid('unsafe construction AgentSpec');
      wire['native'] = { spec: encodeSpecWire(canonical.json) };
      break;
    }
    case 'git': {
      const git: Record<string, unknown> = {
        repositoryUrl: source.git.repositoryUrl.trim(),
        commitSha: source.git.commitSha.trim(),
        subdirectory: source.git.subdirectory.trim()
      };
      if (source.git.buildPlan !== undefined) {
        git['buildPlan'] = {
          kind: source.git.buildPlan.kind,
          descriptorPath: source.git.buildPlan.descriptorPath.trim()
        };
      }
      if (source.git.manifest !== undefined) {
        git['manifest'] = encodeSpecWire(stableStringify(normalizeAgentSpec(source.git.manifest)));
      }
      wire['git'] = git;
      break;
    }
    case 'oci': {
      const oci: Record<string, unknown> = {
        reference: source.oci.reference.trim(),
        acquisition: normalizedAcquisition(source.oci.acquisition)
      };
      const inputReference = source.oci.inputReference.trim();
      if (inputReference !== '') oci['inputReference'] = inputReference;
      if (source.oci.registryAuthenticationRequired) {
        oci['registryAuthenticationRequired'] = true;
      }
      if (source.oci.manifest !== undefined) {
        oci['manifest'] = encodeSpecWire(stableStringify(normalizeAgentSpec(source.oci.manifest)));
      }
      const draftDigest = source.oci.manifestDraftDigest.trim();
      if (draftDigest !== '') oci['manifestDraftDigest'] = draftDigest;
      wire['oci'] = oci;
      break;
    }
    case 'template': {
      const canonical = canonicalizeSpec(source.template.spec);
      if (containsSensitiveMaterial(canonical.json)) invalid('unsafe construction AgentSpec');
      wire['template'] = {
        revisionDigest: source.template.revisionDigest,
        spec: encodeSpecWire(canonical.json)
      };
      break;
    }
  }
  return wire;
}

/** Legacy MarshalConstructionSource: validate → wire → size/sensitive gate. */
export function marshalConstructionSource(source: ConstructionSource): string {
  validateConstructionSource(source);
  const body = JSON.stringify(sourceToWire(source));
  if (body.length > MAX_CONSTRUCTION_INPUT_BYTES || containsSensitiveMaterial(body)) {
    invalid('unsafe construction source wire');
  }
  return body;
}

/** Legacy UnmarshalConstructionSource: strict keys, validate, size gate. */
export function unmarshalConstructionSource(body: string): ConstructionSource {
  if (body.length === 0 || body.length > MAX_CONSTRUCTION_INPUT_BYTES) {
    invalid('construction source size');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    invalid('decode construction source');
  }
  const wire = sourceWireSchema.parse(parsed);
  const payloads = [wire.native, wire.git, wire.oci, wire.template].filter(
    (payload) => payload !== undefined
  ).length;
  if (payloads !== 1) invalid('construction source requires exactly one payload');

  const source: ConstructionSource = ((): ConstructionSource => {
    if (wire.native !== undefined) {
      return {
        kind: 'native',
        version: wire.version,
        native: { spec: strictSpecFromWire(wire.native.spec) }
      };
    }
    if (wire.git !== undefined) {
      const gitWire = wire.git;
      return {
        kind: 'git',
        version: wire.version,
        git: {
          repositoryUrl: gitWire.repositoryUrl,
          commitSha: gitWire.commitSha,
          subdirectory: gitWire.subdirectory,
          ...(gitWire.buildPlan !== undefined
            ? {
                buildPlan: {
                  kind: gitWire.buildPlan.kind,
                  descriptorPath: gitWire.buildPlan.descriptorPath
                }
              }
            : {}),
          ...(gitWire.manifest !== undefined
            ? { manifest: uncheckedSpecFromWire(gitWire.manifest) }
            : {})
        }
      };
    }
    if (wire.oci !== undefined) {
      const ociWire = wire.oci;
      // Persisted v1 inputs predate explicit acquisition identity; registry is
      // the fail-closed compatibility path (legacy comment preserved).
      return {
        kind: 'oci',
        version: wire.version,
        oci: {
          reference: ociWire.reference,
          inputReference: ociWire.inputReference ?? '',
          acquisition: ociWire.acquisition,
          registryAuthenticationRequired: ociWire.registryAuthenticationRequired ?? false,
          ...(ociWire.manifest !== undefined
            ? { manifest: uncheckedSpecFromWire(ociWire.manifest) }
            : {}),
          manifestDraftDigest: ociWire.manifestDraftDigest ?? ''
        }
      };
    }
    if (wire.template !== undefined) {
      return {
        kind: 'template',
        version: wire.version,
        template: {
          revisionDigest: wire.template.revisionDigest,
          spec: strictSpecFromWire(wire.template.spec)
        }
      };
    }
    return invalid('construction source requires exactly one payload');
  })();
  validateConstructionSource(source);
  return source;
}

// ---------------------------------------------------------------------------
// Run / input / output / step evidence
// ---------------------------------------------------------------------------

export const CONSTRUCTION_STATUSES = [
  'accepted',
  'fetching',
  'parsing',
  'converting',
  'resolving_dependencies',
  'building_artifacts',
  'validating',
  'candidate_ready',
  'succeeded',
  'needs_resolution',
  'blocked',
  'cancelled',
  'failed_permanent'
] as const;
export type ConstructionStatus = (typeof CONSTRUCTION_STATUSES)[number];

export const TERMINAL_CONSTRUCTION_STATUSES: readonly ConstructionStatus[] = [
  'succeeded',
  'needs_resolution',
  'blocked',
  'cancelled',
  'failed_permanent'
];

export const isTerminalConstructionStatus = (status: ConstructionStatus): boolean =>
  TERMINAL_CONSTRUCTION_STATUSES.includes(status);

const CONSTRUCTION_ORDER: Partial<Record<ConstructionStatus, ConstructionStatus>> = {
  accepted: 'fetching',
  fetching: 'parsing',
  parsing: 'converting',
  converting: 'resolving_dependencies',
  resolving_dependencies: 'building_artifacts',
  building_artifacts: 'validating',
  validating: 'candidate_ready'
};

/** Legacy validConstructionTransition. */
export function validConstructionTransition(
  current: ConstructionStatus,
  next: ConstructionStatus
): boolean {
  if (isTerminalConstructionStatus(next)) {
    if (next === 'succeeded') return current === 'candidate_ready';
    return true;
  }
  return CONSTRUCTION_ORDER[current] === next;
}

export interface ConstructionRun {
  readonly id: string;
  readonly tenantId: string;
  readonly agentId: string;
  readonly status: ConstructionStatus;
  readonly candidateId: string | null;
  readonly attemptCount: number;
  readonly nextAttemptAt: Date;
  readonly fenceToken: number;
  readonly lastErrorCode: string | null;
  readonly sourceSnapshotId: string | null;
  readonly idempotencyKey: string | null;
  readonly idempotencyFingerprint: string | null;
  readonly version: number;
  readonly createdBy: string;
  readonly updatedBy: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** Legacy NewConstructionRun. */
export function newConstructionRun(
  id: string,
  tenantId: string,
  agentId: string,
  actor: string,
  now: Date
): ConstructionRun {
  if ([id, tenantId, agentId, actor].some((value) => value.trim() === '')) {
    invalid('construction run identity fields are required');
  }
  return {
    id: id.trim(),
    tenantId,
    agentId,
    status: 'accepted',
    candidateId: null,
    attemptCount: 0,
    nextAttemptAt: now,
    fenceToken: 0,
    lastErrorCode: null,
    sourceSnapshotId: null,
    idempotencyKey: null,
    idempotencyFingerprint: null,
    version: 1,
    createdBy: actor.trim(),
    updatedBy: actor.trim(),
    createdAt: now,
    updatedAt: now
  };
}

export interface ConstructionInput {
  readonly id: string;
  readonly tenantId: string;
  readonly runId: string;
  readonly agentId: string;
  readonly baseDraftVersion: number;
  readonly source: ConstructionSource;
  readonly sourceDigest: string;
  readonly createdBy: string;
  readonly createdAt: Date;
}

/**
 * Legacy NewConstructionInput: marshal → digest → unmarshal, so the persisted
 * input is the immutable decoded form of the exact digested bytes.
 */
export function newConstructionInput(
  id: string,
  run: ConstructionRun,
  baseDraftVersion: number,
  source: ConstructionSource,
  actor: string,
  now: Date
): ConstructionInput {
  if ([id, run.tenantId, run.id, run.agentId, actor].some((value) => value.trim() === '')) {
    invalid('construction input identity fields are required');
  }
  if (baseDraftVersion <= 0) invalid('base draft version');
  const body = marshalConstructionSource(source);
  const immutableSource = unmarshalConstructionSource(body);
  return {
    id: id.trim(),
    tenantId: run.tenantId,
    runId: run.id,
    agentId: run.agentId,
    baseDraftVersion,
    source: immutableSource,
    sourceDigest: sha256(body),
    createdBy: actor.trim(),
    createdAt: now
  };
}

export const CONSTRUCTION_OUTPUT_OUTCOMES = ['converted', 'needs_resolution'] as const;
export type ConstructionOutputOutcome = (typeof CONSTRUCTION_OUTPUT_OUTCOMES)[number];

export type ConversionTransformation = ConversionDiagnostic;

export interface ConversionReport {
  readonly adapterKind: SourceKind;
  readonly adapterVersion: string;
  readonly transformations: readonly ConversionTransformation[];
  readonly diagnostics: readonly ConversionDiagnostic[];
  readonly digest: string;
}

export interface SourceProvenance {
  readonly sourceRevision: string;
  readonly provenanceDigest: string;
  readonly contentDigest: string;
  readonly diagnosticCodes: readonly string[];
}

export interface SourceConversion {
  readonly spec: AgentSpec;
  readonly provenance: SourceProvenance;
  readonly report: ConversionReport;
  readonly resolutionItems: readonly ResolutionItemSeed[];
  readonly canonicalDigest: string;
}

/** Adapter-produced resolution item (identity assigned at persistence). */
export interface ResolutionItemSeed {
  readonly code: string;
  readonly path: string;
  readonly sourceElementId: string;
  readonly message: string;
}

export interface ResolutionItem extends ResolutionItemSeed {
  readonly id: string;
  readonly tenantId: string;
  readonly runId: string;
  readonly createdAt: Date;
}

/** Legacy NewResolutionItem hygiene gates. */
export function newResolutionItem(
  id: string,
  tenantId: string,
  runId: string,
  seed: ResolutionItemSeed,
  now: Date
): ResolutionItem {
  const code = seed.code.trim();
  const path = seed.path.trim();
  const sourceElementId = seed.sourceElementId.trim();
  const message = seed.message.trim();
  if (
    [id, tenantId, runId, code, path, sourceElementId, message].some((value) => value.trim() === '')
  ) {
    invalid('resolution item identity fields are required');
  }
  if (
    code.length > MAX_RESOLUTION_CODE_BYTES ||
    !STABLE_CODE_PATTERN.test(code) ||
    path.length > MAX_RESOLUTION_PATH_BYTES ||
    sourceElementId.length > MAX_SOURCE_ELEMENT_ID_BYTES ||
    message.length > MAX_RESOLUTION_MESSAGE_BYTES ||
    hasControl(path) ||
    hasControl(sourceElementId) ||
    hasControl(message) ||
    containsSensitiveMaterial(path) ||
    containsSensitiveMaterial(sourceElementId) ||
    containsSensitiveMaterial(message)
  ) {
    invalid('unsafe resolution item');
  }
  return {
    id: id.trim(),
    tenantId,
    runId,
    code,
    path,
    sourceElementId,
    message,
    createdAt: now
  };
}

export function validateResolutionItem(item: ResolutionItem): void {
  validatePersistedText(item.code, MAX_RESOLUTION_CODE_BYTES, true, true);
  validatePersistedText(item.path, MAX_RESOLUTION_PATH_BYTES, true, false);
  validatePersistedText(item.sourceElementId, MAX_SOURCE_ELEMENT_ID_BYTES, true, false);
  validatePersistedText(item.message, MAX_RESOLUTION_MESSAGE_BYTES, true, false);
}

export const CONSTRUCTION_STEP_OUTCOMES = [
  'completed',
  'not_required',
  'needs_resolution',
  'blocked',
  'failed_permanent'
] as const;
export type ConstructionStepOutcome = (typeof CONSTRUCTION_STEP_OUTCOMES)[number];

export interface ConstructionStepEvidence {
  readonly id: string;
  readonly tenantId: string;
  readonly runId: string;
  readonly stage: ConstructionStatus;
  readonly outcome: ConstructionStepOutcome;
  readonly attempt: number;
  readonly fenceToken: number;
  readonly inputDigest: string;
  readonly outputDigest: string;
  readonly reasonCodes: readonly string[];
  readonly occurredAt: Date;
}

export function validateConstructionReasonCodes(codes: readonly string[]): void {
  if (codes.length > 256) invalid('too many construction reason codes');
  for (const code of codes) {
    validatePersistedText(code, MAX_RESOLUTION_CODE_BYTES, true, true);
  }
}

/** Legacy ValidateConstructionStepEvidence. */
export function validateConstructionStepEvidence(step: ConstructionStepEvidence): void {
  if ([step.tenantId, step.id, step.runId].some((value) => value.trim() === '')) {
    invalid('construction step identity fields are required');
  }
  if (!CONSTRUCTION_STATUSES.includes(step.stage)) invalid('construction step stage');
  if (!CONSTRUCTION_STEP_OUTCOMES.includes(step.outcome)) invalid('construction step outcome');
  if (
    step.attempt <= 0 ||
    step.fenceToken <= 0 ||
    !isValidDigest(step.inputDigest) ||
    !isValidDigest(step.outputDigest)
  ) {
    invalid('construction step evidence');
  }
  validateConstructionReasonCodes(step.reasonCodes);
}

function validateConversionReportItem(item: ConversionDiagnostic): void {
  validatePersistedText(item.code, MAX_RESOLUTION_CODE_BYTES, true, true);
  validatePersistedText(item.path, MAX_RESOLUTION_PATH_BYTES, false, false);
  validatePersistedText(item.sourceElementId, MAX_SOURCE_ELEMENT_ID_BYTES, false, false);
  validatePersistedText(item.message, MAX_RESOLUTION_MESSAGE_BYTES, false, false);
}

/** Legacy ValidateConversionReport. */
export function validateConversionReport(report: ConversionReport): void {
  if (!SOURCE_KINDS.includes(report.adapterKind)) invalid('conversion report adapter kind');
  validatePersistedText(report.adapterVersion, 128, true, false);
  for (const diagnostic of report.diagnostics) validateConversionReportItem(diagnostic);
  for (const transformation of report.transformations) validateConversionReportItem(transformation);
}

export interface ConstructionOutput {
  readonly id: string;
  readonly tenantId: string;
  readonly runId: string;
  readonly agentId: string;
  readonly sourceSnapshotId: string;
  readonly adapterKind: SourceKind;
  readonly adapterVersion: string;
  readonly draftSpec: AgentSpec;
  readonly canonicalDigest: string | null;
  readonly report: ConversionReport;
  readonly reportDigest: string;
  readonly outcome: ConstructionOutputOutcome;
  readonly createdBy: string;
  readonly createdAt: Date;
}

/** Output + resolution facts persisted atomically per conversion. */
export interface ConstructionConversionPersistence {
  readonly output: ConstructionOutput;
  readonly resolutionItems: readonly ResolutionItem[];
}

export interface SourceSnapshot {
  readonly id: string;
  readonly tenantId: string;
  readonly agentId: string;
  readonly sourceKind: SourceKind;
  readonly sourceVersion: string;
  readonly provenanceDigest: string;
  readonly contentDigest: string;
  readonly diagnosticCodes: readonly string[];
  readonly retrievedAt: Date;
  readonly createdBy: string;
  readonly createdAt: Date;
}

export function newSourceSnapshot(
  id: string,
  tenantId: string,
  agentId: string,
  sourceKind: SourceKind,
  sourceVersion: string,
  provenanceDigest: string,
  contentDigest: string,
  diagnosticCodes: readonly string[],
  retrievedAt: Date,
  actor: string,
  now: Date
): SourceSnapshot {
  if ([id, tenantId, agentId, actor].some((value) => value.trim() === '')) {
    invalid('source snapshot identity fields are required');
  }
  if (sourceVersionForKind(sourceKind) !== sourceVersion) invalid('source snapshot version');
  if (!isValidDigest(provenanceDigest) || !isValidDigest(contentDigest)) {
    invalid('source snapshot digest');
  }
  validateConstructionReasonCodes(diagnosticCodes);
  return {
    id: id.trim(),
    tenantId,
    agentId,
    sourceKind,
    sourceVersion,
    provenanceDigest,
    contentDigest,
    diagnosticCodes: [...diagnosticCodes],
    retrievedAt,
    createdBy: actor.trim(),
    createdAt: now
  };
}

/** Legacy sameSourceSnapshotBinding (retrievedAt waived for fresh inserts). */
export function sameSourceSnapshotBinding(
  left: SourceSnapshot,
  right: SourceSnapshot,
  rightRetrievedAtWasDefaulted: boolean
): boolean {
  return (
    left.tenantId === right.tenantId &&
    left.agentId === right.agentId &&
    left.sourceKind === right.sourceKind &&
    left.sourceVersion === right.sourceVersion &&
    left.provenanceDigest === right.provenanceDigest &&
    left.contentDigest === right.contentDigest &&
    left.diagnosticCodes.length === right.diagnosticCodes.length &&
    left.diagnosticCodes.every((code, index) => code === right.diagnosticCodes.at(index)) &&
    (rightRetrievedAtWasDefaulted || left.retrievedAt.getTime() === right.retrievedAt.getTime())
  );
}

export interface CandidateSourceBinding {
  readonly tenantId: string;
  readonly runId: string;
  readonly agentId: string;
  readonly candidateId: string;
  readonly sourceSnapshotId: string;
  readonly createdAt: Date;
}

// ---------------------------------------------------------------------------
// Artifact identity (BuildSandbox results; no container tooling here)
// ---------------------------------------------------------------------------

export interface ArtifactEvidenceDigests {
  readonly sbom: string;
  readonly provenance: string;
  readonly signature: string;
  readonly vulnerability: string;
  readonly license: string;
  readonly conformance: string;
}

export interface ArtifactInspectionCheck {
  readonly key: string;
  readonly result: string;
  readonly outcome: string;
  readonly reasonCode: string;
  readonly executor: string;
  readonly evidenceDigest: string;
  readonly findingCount: number;
  readonly metricKind: string;
  readonly metricValue: number;
  readonly summary: string;
}

export const ARTIFACT_REVISION_SCHEMA_V2 = 'artifact-revision.tlaic.io/v2';

export interface ArtifactRevision {
  readonly id: string;
  readonly tenantId: string;
  readonly agentId: string;
  /** OCI is accepted only for immutable historical artifact records. */
  readonly sourceKind: 'native' | 'git' | 'oci';
  readonly nativeBundle?: string;
  readonly sourceRevision: string;
  readonly sourceDigest: string;
  readonly buildRequestDigest: string;
  readonly buildPlanDigest: string;
  readonly artifactReference: string;
  readonly artifactDigest: string;
  readonly runtimeManifest: string;
  readonly manifestDigest: string;
  readonly evidence: ArtifactEvidenceDigests;
  readonly inspectionChecks: readonly ArtifactInspectionCheck[];
  readonly policyRevision: string;
  readonly environmentFingerprint: string;
  readonly builderIdentity: string;
  readonly revisionDigest: string;
  readonly createdBy: string;
  readonly createdAt: Date;
}

/** Legacy artifact revision identity digest (schema-labelled). */
export function artifactRevisionDigest(revision: Omit<ArtifactRevision, 'revisionDigest'>): string {
  return sha256(
    `${ARTIFACT_REVISION_SCHEMA_V2}\n${stableStringify({
      schemaVersion: ARTIFACT_REVISION_SCHEMA_V2,
      sourceKind: revision.sourceKind,
      sourceRevision: revision.sourceRevision,
      sourceDigest: revision.sourceDigest,
      buildRequestDigest: revision.buildRequestDigest,
      buildPlanDigest: revision.buildPlanDigest,
      artifactReference: revision.artifactReference,
      artifactDigest: revision.artifactDigest,
      runtimeManifest: revision.runtimeManifest,
      manifestDigest: revision.manifestDigest,
      evidence: revision.evidence,
      inspectionChecks: revision.inspectionChecks,
      policyRevision: revision.policyRevision,
      environmentFingerprint: revision.environmentFingerprint,
      builderIdentity: revision.builderIdentity
    })}`
  );
}

const evidenceValid = (evidence: ArtifactEvidenceDigests): boolean =>
  [
    evidence.sbom,
    evidence.provenance,
    evidence.signature,
    evidence.vulnerability,
    evidence.license,
    evidence.conformance
  ].every(isValidDigest);

/** Legacy NewArtifactRevision hygiene (build results are untrusted input). */
export function validateArtifactRevision(revision: ArtifactRevision): void {
  if (
    [revision.id, revision.tenantId, revision.agentId, revision.createdBy].some(
      (value) => value.trim() === ''
    )
  ) {
    invalid('artifact revision identity fields are required');
  }
  if (
    revision.sourceKind !== 'native' &&
    revision.sourceKind !== 'git' &&
    revision.sourceKind !== 'oci'
  ) {
    invalid('artifact source kind');
  }
  if (revision.sourceKind === 'git' && !GIT_COMMIT_PATTERN.test(revision.sourceRevision)) {
    invalid('artifact git source revision');
  }
  if (
    (revision.sourceKind === 'oci' || revision.sourceKind === 'native') &&
    !isValidDigest(revision.sourceRevision)
  ) {
    invalid('artifact OCI source revision');
  }
  if (revision.sourceKind === 'native') {
    if (
      !revision.nativeBundle ||
      Buffer.byteLength(revision.nativeBundle, 'utf8') >
        nativeArtifactByteLimit(revision.builderIdentity) ||
      sha256(revision.nativeBundle) !== revision.artifactDigest
    )
      invalid('native artifact bytes');
  } else if (revision.nativeBundle !== undefined)
    invalid('external artifact contains native bytes');
  if (
    !isValidDigest(revision.sourceDigest) ||
    !isValidDigest(revision.buildRequestDigest) ||
    !isValidDigest(revision.buildPlanDigest) ||
    !isValidDigest(revision.artifactDigest) ||
    !isValidDigest(revision.manifestDigest) ||
    !isValidDigest(revision.environmentFingerprint) ||
    !isValidDigest(revision.revisionDigest) ||
    !evidenceValid(revision.evidence)
  ) {
    invalid('artifact revision digest');
  }
  if (
    !OCI_DIGEST_PATTERN.test(revision.artifactReference) ||
    revision.artifactReference.slice(revision.artifactReference.indexOf('@') + 1) !==
      revision.artifactDigest
  ) {
    invalid('artifact reference identity');
  }
  if (
    revision.runtimeManifest.length === 0 ||
    revision.runtimeManifest.length > MAX_RUNTIME_MANIFEST_BYTES ||
    containsSensitiveMaterial(revision.runtimeManifest) ||
    sha256(revision.runtimeManifest) !== revision.manifestDigest
  ) {
    invalid('artifact runtime manifest');
  }
  if (
    revision.policyRevision.trim().length === 0 ||
    revision.policyRevision.length > 256 ||
    revision.builderIdentity.trim().length === 0 ||
    revision.builderIdentity.length > 256
  ) {
    invalid('artifact revision policy identity');
  }
}

/** Legacy ArtifactSupplyChainPending: blocked solely on build evidence. */
export function artifactSupplyChainPending(conversion: SourceConversion): boolean {
  return (
    conversion.resolutionItems.length === 1 &&
    conversion.resolutionItems.at(0)?.code === 'artifact_supply_chain_pending'
  );
}

export function constructionConversionDigest(conversion: SourceConversion): string {
  return digestJSON({
    spec: conversion.spec,
    provenance: conversion.provenance,
    report: conversion.report,
    resolutionItems: conversion.resolutionItems,
    canonicalDigest: conversion.canonicalDigest
  });
}

/** Canonical report digest: stable digest of the report without its digest. */
export function canonicalizeConversionReport(report: Omit<ConversionReport, 'digest'>): string {
  validateConversionReport({ ...report, digest: `sha256:${'0'.repeat(63)}1` });
  return digestJSON({
    adapterKind: report.adapterKind,
    adapterVersion: report.adapterVersion,
    transformations: report.transformations,
    diagnostics: report.diagnostics
  });
}

/** Legacy PinArtifactRevision: pin the sole artifact dependency to a built revision. */
export function pinArtifactRevision(
  conversion: SourceConversion,
  revision: ArtifactRevision
): SourceConversion {
  if (!artifactSupplyChainPending(conversion) || !isValidDigest(revision.revisionDigest)) {
    invalid('artifact supply chain is not pending');
  }
  const spec = normalizeAgentSpec(structuredClone(conversion.spec));
  let artifactIndex = -1;
  let artifactId = '';
  spec.dependencyRequirements.forEach((dependency, index) => {
    if (dependency.kind !== 'artifact') return;
    if (artifactIndex !== -1) invalid('multiple artifact dependencies');
    artifactIndex = index;
    artifactId = dependency.id;
  });
  if (artifactIndex === -1 || artifactId.trim() === '') invalid('artifact dependency missing');
  const pinned = spec.dependencyRequirements.map((dependency, index) =>
    index === artifactIndex
      ? { ...dependency, revisionDigest: revision.revisionDigest }
      : dependency
  );
  const pinnedSpec = normalizeAgentSpec({ ...spec, dependencyRequirements: pinned });
  const canonical = canonicalizeSpec(pinnedSpec);
  const reportBase = {
    adapterKind: conversion.report.adapterKind,
    adapterVersion: conversion.report.adapterVersion,
    transformations: [
      ...conversion.report.transformations,
      {
        code: 'artifact_revision_pinned',
        path: `/dependencyRequirements/${artifactId}/revisionDigest`,
        sourceElementId: 'artifact',
        message: 'Executable artifact is pinned to an immutable ArtifactRevision.'
      }
    ],
    diagnostics: conversion.report.diagnostics
  };
  const report: ConversionReport = {
    ...reportBase,
    digest: canonicalizeConversionReport(reportBase)
  };
  const provenance: SourceProvenance = {
    ...conversion.provenance,
    provenanceDigest: digestJSON({
      sourceProvenanceDigest: conversion.provenance.provenanceDigest,
      artifactRevisionDigest: revision.revisionDigest,
      canonicalDigest: canonical.digest,
      reportDigest: report.digest
    }),
    diagnosticCodes: [...conversion.provenance.diagnosticCodes]
  };
  return {
    spec: agentSpecSchema.parse(JSON.parse(canonical.json)),
    canonicalDigest: canonical.digest,
    report,
    provenance,
    resolutionItems: []
  };
}

export interface ConstructionArtifactBinding {
  readonly tenantId: string;
  readonly runId: string;
  readonly agentId: string;
  readonly buildRequestDigest: string;
  readonly artifactRevisionId: string;
  readonly artifactRevisionDigest: string;
  readonly createdAt: Date;
}

export interface CandidateArtifactBinding {
  readonly tenantId: string;
  readonly candidateId: string;
  readonly agentId: string;
  readonly artifactRevisionId: string;
  readonly artifactRevisionDigest: string;
  readonly createdAt: Date;
}

/** Legacy NewCandidateArtifactBinding. */
export function newCandidateArtifactBinding(
  candidate: { id: string; tenantId: string; agentId: string },
  revision: ArtifactRevision,
  now: Date
): CandidateArtifactBinding {
  const binding: CandidateArtifactBinding = {
    tenantId: candidate.tenantId,
    candidateId: candidate.id,
    agentId: candidate.agentId,
    artifactRevisionId: revision.id,
    artifactRevisionDigest: revision.revisionDigest,
    createdAt: now
  };
  if (
    binding.tenantId !== revision.tenantId ||
    binding.agentId !== revision.agentId ||
    !isValidDigest(binding.artifactRevisionDigest)
  ) {
    invalid('candidate artifact binding');
  }
  return binding;
}

/** Legacy constructionCompiler gate: no items + valid digest + zero issues. */
export function candidateEligible(conversion: SourceConversion): boolean {
  if (conversion.resolutionItems.length !== 0 || !isValidDigest(conversion.canonicalDigest)) {
    return false;
  }
  return (
    validateAgentSpec(conversion.spec).filter((issue) => issue.severity === 'error').length === 0
  );
}

/** Legacy sourceRequiresArtifactBuild. */
export function sourceRequiresArtifactBuild(source: ConstructionSource): boolean {
  if (source.kind === 'git') return source.git.buildPlan !== undefined;
  return false;
}

/** Legacy resolutionCodes: first-seen order, deduplicated. */
export function resolutionCodes(items: readonly { code: string }[]): string[] {
  const seen = new Set<string>();
  const codes: string[] = [];
  for (const item of items) {
    if (seen.has(item.code)) continue;
    seen.add(item.code);
    codes.push(item.code);
  }
  return codes;
}

export const CONSTRUCTION_COMPILER_VERSION = CANONICAL_COMPILER_VERSION;

// ---------------------------------------------------------------------------
// Store command types (fence-token CAS protocol; legacy postgres commands)
// ---------------------------------------------------------------------------

export interface ConstructionRunSummary {
  readonly run: ConstructionRun;
  readonly sourceKind: SourceKind;
}

export interface AdvanceConstructionCommand {
  readonly tenantId: string;
  readonly runId: string;
  readonly fenceToken: number;
  readonly fromStatus: ConstructionStatus;
  readonly toStatus: ConstructionStatus;
  readonly candidateId?: string;
  readonly now: Date;
}

export interface CompleteConstructionCommand {
  readonly tenantId: string;
  readonly runId: string;
  readonly fenceToken: number;
  readonly status: ConstructionStatus;
  readonly errorCode?: string;
  readonly candidateId?: string;
  readonly sourceSnapshotId?: string;
  readonly now: Date;
}

export interface RetryConstructionCommand {
  readonly tenantId: string;
  readonly runId: string;
  readonly fenceToken: number;
  readonly retryDelayMs: number;
  readonly errorCode: string;
  readonly now: Date;
}

/** The exact run ownership tuple an execution loop operates on. */
export interface ConstructionExecution {
  run: ConstructionRun;
  readonly input: ConstructionInput;
  readonly fenceToken: number;
}
