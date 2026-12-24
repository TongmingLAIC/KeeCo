import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import { AgentPlatformError } from './types.js';
import { DEPENDENCY_KINDS } from './spec.js';
import {
  isNormalizedPluginIdentifier,
  isValidPluginDigest,
  type McpProviderSnapshot,
  type ProviderKind,
  type ProviderProtocol
} from './plugin-resolution.js';

/**
 * Candidate configuration resolution domain (P12c batch 6 b-4c), ported from
 * the legacy Go `agent/domain/candidate_configuration.go` (302 行) plus the
 * DependencyPin/ModelResolution/PluginPin helpers in `deployment.go`:
 * - the resolution is the immutable, server-resolved closure of one
 *   candidate: exact dependency pins, model resolutions, plugin pins and the
 *   derived tool bindings; empty sets are persisted explicitly (never null);
 * - the closure digest commits to the full authority document
 *   (candidate-configuration.tlaic.io/v1); snapshots persist with
 *   id/closureDigest/createdBy/createdAt and decode re-derives the digest.
 * Digest note: the platform canonical JSON is the sorted-key stableStringify
 * (same stance as P12a/P12b — authoritative within this platform, not
 * byte-compatible with the Go backend).
 */

export const CANDIDATE_CONFIGURATION_SCHEMA_V1 = 'candidate-configuration.tlaic.io/v1';

export const newCandidateConfigurationId = () => newEntityId();

export type CandidateConfigurationDependencyKind = (typeof DEPENDENCY_KINDS)[number];

export interface CandidateConfigurationDependency {
  readonly id: string;
  readonly kind: CandidateConfigurationDependencyKind;
  readonly revisionId: string;
  readonly revisionDigest: string;
}

export type ModelRouteStrategy = 'native' | 'pass';

export interface CandidateConfigurationModel {
  readonly routing?: { readonly version: 1; readonly protocol: string };
  readonly dependencyId: string;
  readonly modelId: string;
  readonly catalogId: string;
  readonly providerId: string;
  readonly providerRouteId: string;
  readonly providerKey: string;
  readonly baseUrl: string;
  readonly upstreamModelId: string;
  readonly ingressProtocol: string;
  readonly upstreamProtocol: string;
  readonly routeStrategy: ModelRouteStrategy;
  readonly rpmLimit: number | null;
  readonly tpmLimit: number | null;
  readonly contextWindowTokens: number | null;
  readonly modelOutputTokens: number | null;
  readonly complianceTags: readonly string[];
  readonly revisionDigest: string;
  readonly routeRevisionDigest: string;
  readonly policyDigest: string;
}

/** Legacy domain.PluginPin. */
export interface CandidateConfigurationPlugin {
  readonly dependencyId: string;
  readonly bindingId: string;
  readonly pluginKey: string;
  readonly resolutionId: string;
  readonly resolutionDigest: string;
  readonly definitionRevisionDigest: string;
  readonly providerRevisionId: string;
  readonly providerRevisionDigest: string;
  readonly providerKind: ProviderKind;
  readonly providerProtocol: ProviderProtocol;
  readonly sourceId: string;
  readonly sourceRevisionId: string;
  readonly sourceRevisionDigest: string;
  readonly interfaceSchemaDigest: string;
  readonly policyDigest: string;
  readonly allowedOperations: readonly string[];
  readonly mcp: McpProviderSnapshot | null;
}

export interface CandidateConfigurationTool {
  readonly bindingId: string;
  readonly pluginResolutionDigest: string;
  readonly operations: readonly string[];
}

export interface CandidateConfigurationResolutionRecord {
  readonly tenantId: string;
  readonly id: string;
  readonly agentId: string;
  readonly candidateId: string;
  readonly candidateDigest: string;
  readonly artifactRevisionId: string;
  readonly artifactRevisionDigest: string;
  readonly dependencies: readonly CandidateConfigurationDependency[];
  readonly models: readonly CandidateConfigurationModel[];
  readonly plugins: readonly CandidateConfigurationPlugin[];
  readonly tools: readonly CandidateConfigurationTool[];
  readonly closureDigest: string;
  readonly createdBy: string;
  readonly createdAt: Date;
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

const sha256 = (body: string): string =>
  `sha256:${createHash('sha256').update(body, 'utf8').digest('hex')}`;

function configurationInvalid(message: string): never {
  throw new AgentPlatformError('candidate_configuration_invalid', message);
}

/** Legacy normalizedSortedStrings (trim, drop empty, dedupe, sort). */
function normalizedSortedStrings(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter((value) => value !== ''))].sort(
    (a, b) => (a < b ? -1 : a > b ? 1 : 0)
  );
}

/** Legacy sortedUniqueStrings. */
function isSortedUniqueStrings(values: readonly string[]): boolean {
  return values.every(
    (value, index) => value.trim() !== '' && (index === 0 || values[index - 1]! < value)
  );
}

const requiredValues = (...values: readonly string[]): boolean =>
  values.every((value) => value.trim() !== '');

/** Legacy candidateToolsFromPlugins. */
export function candidateToolsFromPlugins(
  plugins: readonly CandidateConfigurationPlugin[]
): CandidateConfigurationTool[] {
  return plugins
    .map((plugin) => ({
      bindingId: plugin.bindingId,
      pluginResolutionDigest: plugin.resolutionDigest,
      operations: normalizedSortedStrings(plugin.allowedOperations)
    }))
    .sort((a, b) => (a.bindingId < b.bindingId ? -1 : a.bindingId > b.bindingId ? 1 : 0));
}

function normalizeDependencyPins(
  values: readonly CandidateConfigurationDependency[]
): CandidateConfigurationDependency[] {
  return values
    .map((value) => ({
      id: value.id.trim(),
      kind: value.kind,
      revisionId: value.revisionId.trim(),
      revisionDigest: value.revisionDigest.trim()
    }))
    .sort((a, b) =>
      a.kind === b.kind ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.kind < b.kind ? -1 : 1
    );
}

function normalizeModelResolutions(
  values: readonly CandidateConfigurationModel[]
): CandidateConfigurationModel[] {
  return values
    .map((value) => ({
      ...value,
      dependencyId: value.dependencyId.trim(),
      modelId: value.modelId.trim(),
      catalogId: value.catalogId.trim(),
      providerId: value.providerId.trim(),
      providerRouteId: value.providerRouteId.trim(),
      providerKey: value.providerKey.trim(),
      baseUrl: value.baseUrl.trim(),
      upstreamModelId: value.upstreamModelId.trim(),
      ingressProtocol: value.ingressProtocol.trim(),
      upstreamProtocol: value.upstreamProtocol.trim(),
      complianceTags: normalizedSortedStrings(value.complianceTags),
      revisionDigest: value.revisionDigest.trim(),
      routeRevisionDigest: value.routeRevisionDigest.trim(),
      policyDigest: value.policyDigest.trim()
    }))
    .sort((a, b) =>
      a.dependencyId < b.dependencyId ? -1 : a.dependencyId > b.dependencyId ? 1 : 0
    );
}

function normalizePluginPins(
  values: readonly CandidateConfigurationPlugin[]
): CandidateConfigurationPlugin[] {
  return values
    .map((value) => ({
      ...value,
      dependencyId: value.dependencyId.trim(),
      bindingId: value.bindingId.trim(),
      pluginKey: value.pluginKey.trim(),
      resolutionId: value.resolutionId.trim(),
      resolutionDigest: value.resolutionDigest.trim(),
      definitionRevisionDigest: value.definitionRevisionDigest.trim(),
      providerRevisionId: value.providerRevisionId.trim(),
      providerRevisionDigest: value.providerRevisionDigest.trim(),
      sourceId: value.sourceId.trim(),
      sourceRevisionId: value.sourceRevisionId.trim(),
      sourceRevisionDigest: value.sourceRevisionDigest.trim(),
      interfaceSchemaDigest: value.interfaceSchemaDigest.trim(),
      policyDigest: value.policyDigest.trim(),
      allowedOperations: normalizedSortedStrings(value.allowedOperations)
    }))
    .sort((a, b) => (a.bindingId < b.bindingId ? -1 : a.bindingId > b.bindingId ? 1 : 0));
}

function validDependencyPins(values: readonly CandidateConfigurationDependency[]): boolean {
  const seen = new Set<string>();
  for (const value of values) {
    if (
      value.id.trim() === '' ||
      !DEPENDENCY_KINDS.includes(value.kind) ||
      value.revisionId.trim() === '' ||
      !isValidPluginDigest(value.revisionDigest)
    )
      return false;
    const key = `${value.kind} ${value.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

function validModelResolutions(values: readonly CandidateConfigurationModel[]): boolean {
  const seen = new Set<string>();
  for (const value of values) {
    if (value.routing && (value.routing.version !== 1 || !value.routing.protocol)) return false;
    if (
      !requiredValues(
        value.dependencyId,
        value.modelId,
        value.catalogId,
        value.providerId,
        value.providerRouteId,
        value.providerKey,
        value.baseUrl,
        value.upstreamModelId,
        value.ingressProtocol,
        value.upstreamProtocol
      ) ||
      !isValidPluginDigest(value.revisionDigest) ||
      !isValidPluginDigest(value.routeRevisionDigest) ||
      !isValidPluginDigest(value.policyDigest) ||
      (value.routeStrategy !== 'native' && value.routeStrategy !== 'pass') ||
      (value.rpmLimit !== null && value.rpmLimit < 0) ||
      (value.tpmLimit !== null && value.tpmLimit < 0) ||
      (value.complianceTags.length > 0 && !isSortedUniqueStrings(value.complianceTags))
    )
      return false;
    if (seen.has(value.dependencyId)) return false;
    seen.add(value.dependencyId);
  }
  return true;
}

function validPluginPins(values: readonly CandidateConfigurationPlugin[]): boolean {
  const seen = new Set<string>();
  for (const value of values) {
    if (
      !requiredValues(
        value.dependencyId,
        value.bindingId,
        value.pluginKey,
        value.resolutionId,
        value.providerRevisionId,
        value.sourceId,
        value.sourceRevisionId
      ) ||
      !isNormalizedPluginIdentifier(value.pluginKey) ||
      !isValidPluginDigest(value.resolutionDigest) ||
      !isValidPluginDigest(value.definitionRevisionDigest) ||
      !isValidPluginDigest(value.providerRevisionDigest) ||
      !isValidPluginDigest(value.sourceRevisionDigest) ||
      !isValidPluginDigest(value.interfaceSchemaDigest) ||
      !isValidPluginDigest(value.policyDigest) ||
      value.allowedOperations.length === 0 ||
      !isSortedUniqueStrings(value.allowedOperations) ||
      (value.providerProtocol === 'mcp') !== (value.mcp !== null)
    )
      return false;
    if (seen.has(value.bindingId)) return false;
    seen.add(value.bindingId);
  }
  return true;
}

function validCandidateTools(values: readonly CandidateConfigurationTool[]): boolean {
  const seen = new Set<string>();
  for (const value of values) {
    if (
      value.bindingId.trim() === '' ||
      !isValidPluginDigest(value.pluginResolutionDigest) ||
      value.operations.length === 0 ||
      !isSortedUniqueStrings(value.operations) ||
      seen.has(value.bindingId)
    )
      return false;
    seen.add(value.bindingId);
  }
  return true;
}

const toolsEqual = (
  left: readonly CandidateConfigurationTool[],
  right: readonly CandidateConfigurationTool[]
): boolean =>
  left.length === right.length &&
  left.every(
    (value, index) =>
      value.bindingId === right[index]!.bindingId &&
      value.pluginResolutionDigest === right[index]!.pluginResolutionDigest &&
      value.operations.length === right[index]!.operations.length &&
      value.operations.every((operation, i) => operation === right[index]!.operations[i])
  );

/** Legacy candidateConfigurationDigest over the authority document. */
export function candidateConfigurationClosureDigest(
  value: Pick<
    CandidateConfigurationResolutionRecord,
    | 'tenantId'
    | 'agentId'
    | 'candidateId'
    | 'candidateDigest'
    | 'artifactRevisionId'
    | 'artifactRevisionDigest'
    | 'dependencies'
    | 'models'
    | 'plugins'
    | 'tools'
  >
): string {
  return sha256(
    stableStringify({
      schemaVersion: CANDIDATE_CONFIGURATION_SCHEMA_V1,
      tenantId: value.tenantId,
      agentId: value.agentId,
      candidateId: value.candidateId,
      candidateDigest: value.candidateDigest,
      artifactRevisionId: value.artifactRevisionId,
      artifactRevisionDigest: value.artifactRevisionDigest,
      dependencies: value.dependencies,
      models: value.models,
      plugins: value.plugins,
      tools: value.tools
    })
  );
}

/** Legacy validCandidateConfigurationResolution (requireDigest flag kept). */
function isValidCandidateConfigurationResolution(
  value: CandidateConfigurationResolutionRecord,
  requireDigest: boolean
): boolean {
  if (
    !requiredValues(
      value.tenantId,
      value.id,
      value.agentId,
      value.candidateId,
      value.artifactRevisionId,
      value.createdBy
    ) ||
    !isValidPluginDigest(value.candidateDigest) ||
    !isValidPluginDigest(value.artifactRevisionDigest) ||
    !validDependencyPins(value.dependencies) ||
    !validModelResolutions(value.models) ||
    !validPluginPins(value.plugins) ||
    !validCandidateTools(value.tools) ||
    value.models.length > value.dependencies.length ||
    value.plugins.length > value.dependencies.length ||
    !toolsEqual(candidateToolsFromPlugins(value.plugins), value.tools)
  )
    return false;
  if (requireDigest)
    return (
      isValidPluginDigest(value.closureDigest) &&
      candidateConfigurationClosureDigest(value) === value.closureDigest
    );
  return value.closureDigest === '';
}

/** Legacy NewCandidateConfigurationResolution. */
export function newCandidateConfigurationResolution(input: {
  tenantId: string;
  id: string;
  agentId: string;
  candidateId: string;
  candidateDigest: string;
  artifactRevisionId: string;
  artifactRevisionDigest: string;
  dependencies: readonly CandidateConfigurationDependency[];
  models: readonly CandidateConfigurationModel[];
  plugins: readonly CandidateConfigurationPlugin[];
  actor: string;
  now: Date;
}): CandidateConfigurationResolutionRecord {
  const base = {
    tenantId: input.tenantId.trim(),
    id: input.id.trim(),
    agentId: input.agentId.trim(),
    candidateId: input.candidateId.trim(),
    candidateDigest: input.candidateDigest.trim(),
    artifactRevisionId: input.artifactRevisionId.trim(),
    artifactRevisionDigest: input.artifactRevisionDigest.trim(),
    dependencies: normalizeDependencyPins(input.dependencies),
    models: normalizeModelResolutions(input.models),
    plugins: normalizePluginPins(input.plugins),
    createdBy: input.actor.trim(),
    createdAt: input.now
  };
  const tools = candidateToolsFromPlugins(base.plugins);
  const value: CandidateConfigurationResolutionRecord = { ...base, tools, closureDigest: '' };
  if (!isValidCandidateConfigurationResolution(value, false))
    configurationInvalid('candidate configuration resolution is invalid');
  return { ...value, closureDigest: candidateConfigurationClosureDigest(value) };
}

/**
 * Legacy Encode/DecodeCandidateConfigurationResolution: the snapshot persists
 * the authority document plus id/closureDigest/createdBy/createdAt; decode
 * re-validates and re-derives the closure digest.
 */
export function encodeCandidateConfigurationSnapshot(
  value: CandidateConfigurationResolutionRecord
): Record<string, unknown> {
  if (!isValidCandidateConfigurationResolution(value, true))
    configurationInvalid('candidate configuration snapshot does not match its closure digest');
  return JSON.parse(
    stableStringify({
      id: value.id,
      closureDigest: value.closureDigest,
      createdBy: value.createdBy,
      createdAt: value.createdAt.toISOString(),
      schemaVersion: CANDIDATE_CONFIGURATION_SCHEMA_V1,
      tenantId: value.tenantId,
      agentId: value.agentId,
      candidateId: value.candidateId,
      candidateDigest: value.candidateDigest,
      artifactRevisionId: value.artifactRevisionId,
      artifactRevisionDigest: value.artifactRevisionDigest,
      dependencies: value.dependencies,
      models: value.models,
      plugins: value.plugins,
      tools: value.tools
    })
  ) as Record<string, unknown>;
}

const SNAPSHOT_KEYS = new Set([
  'id',
  'closureDigest',
  'createdBy',
  'createdAt',
  'schemaVersion',
  'tenantId',
  'agentId',
  'candidateId',
  'candidateDigest',
  'artifactRevisionId',
  'artifactRevisionDigest',
  'dependencies',
  'models',
  'plugins',
  'tools'
]);

export function decodeCandidateConfigurationSnapshot(
  snapshot: unknown
): CandidateConfigurationResolutionRecord {
  if (typeof snapshot !== 'object' || snapshot === null || Array.isArray(snapshot))
    configurationInvalid('candidate configuration snapshot is malformed');
  const wire = snapshot as Record<string, unknown>;
  for (const key of Object.keys(wire)) {
    if (!SNAPSHOT_KEYS.has(key))
      configurationInvalid(`candidate configuration snapshot has unknown field '${key}'`);
  }
  if (wire['schemaVersion'] !== CANDIDATE_CONFIGURATION_SCHEMA_V1)
    configurationInvalid('candidate configuration snapshot schema mismatch');
  const createdAt = new Date(wire['createdAt'] as string);
  if (typeof wire['createdAt'] !== 'string' || Number.isNaN(createdAt.getTime()))
    configurationInvalid('candidate configuration snapshot createdAt is invalid');
  try {
    const value: CandidateConfigurationResolutionRecord = {
      tenantId: wire['tenantId'] as string,
      id: wire['id'] as string,
      agentId: wire['agentId'] as string,
      candidateId: wire['candidateId'] as string,
      candidateDigest: wire['candidateDigest'] as string,
      artifactRevisionId: wire['artifactRevisionId'] as string,
      artifactRevisionDigest: wire['artifactRevisionDigest'] as string,
      dependencies: normalizeDependencyPins(
        (wire['dependencies'] ?? []) as CandidateConfigurationDependency[]
      ),
      models: normalizeModelResolutions((wire['models'] ?? []) as CandidateConfigurationModel[]),
      plugins: normalizePluginPins((wire['plugins'] ?? []) as CandidateConfigurationPlugin[]),
      tools: ((wire['tools'] ?? []) as CandidateConfigurationTool[]).map((tool) => ({
        bindingId: tool.bindingId,
        pluginResolutionDigest: tool.pluginResolutionDigest,
        operations: [...tool.operations]
      })),
      closureDigest: wire['closureDigest'] as string,
      createdBy: wire['createdBy'] as string,
      createdAt
    };
    if (!isValidCandidateConfigurationResolution(value, true))
      configurationInvalid('persisted candidate configuration resolution is invalid');
    return value;
  } catch (error) {
    if (error instanceof AgentPlatformError) throw error;
    configurationInvalid('candidate configuration snapshot field types are invalid');
  }
}
