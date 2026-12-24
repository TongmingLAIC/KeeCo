import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import { AgentPlatformError } from './types.js';

/**
 * Plugin definition / provider revision / resolution domain (P12c batch 6
 * b-4b), ported from the legacy Go `agent/domain/plugin.go`:
 * - definitions are tenant-free immutable content (key + interface schema +
 *   operation vocabulary), addressed by revision digest;
 * - provider revisions pin a tenant-scoped source (platform/package/skill/
 *   agent) to a definition revision with a policy digest and an optional MCP
 *   snapshot; revocations are a separate append-only plane (P10 surface, the
 *   `revoked` flag is persisted on read models here);
 * - resolutions seal one candidate plugin binding to one provider revision
 *   after the definition-consistency, revocation and permission gates;
 * - every digest is sha256 over `<schema>\n` + the explicit-field-order JSON
 *   wire. Digests are authoritative within this platform — NOT byte-compatible
 *   with the Go backend (same documented boundary as P12a/P12b).
 */

export const PLUGIN_DEFINITION_SCHEMA_V1 = 'plugin-definition.tlaic.io/v1';
export const PLUGIN_PROVIDER_SCHEMA_V2 = 'plugin-provider.tlaic.io/v2';
export const PLUGIN_RESOLUTION_SCHEMA_V2 = 'plugin-resolution.tlaic.io/v2';
export const WORKFLOW_PLUGIN_RESOLUTION_SCHEMA_V1 = 'workflow-plugin-resolution.tlaic.io/v1';
export const DEBUG_PLUGIN_SEAL_SCHEMA_V1 = 'agent-debug-plugin-seal.tlaic.io/v1';

export const newPluginDefinitionId = () => newEntityId();
export const newPluginProviderRevisionId = () => newEntityId();
export const newPluginResolutionId = () => newEntityId();

export const PROVIDER_KINDS = ['platform', 'package', 'skill', 'agent'] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export const PROVIDER_PROTOCOLS = ['builtin', 'http', 'mcp', 'agent'] as const;
export type ProviderProtocol = (typeof PROVIDER_PROTOCOLS)[number];

export type McpTransport = 'streamable-http' | 'stdio';

/** Legacy domain.MCPProviderSnapshot (wire field order is load-bearing). */
interface McpProviderSnapshotBase {
  readonly serverIdentity: string;
  readonly authorizationPolicyRef: string;
  readonly discoverySchemaDigest: string;
  readonly allowedMethods: readonly string[];
}
export type McpProviderSnapshot = McpProviderSnapshotBase &
  (
    | { readonly transport: 'streamable-http'; readonly endpoint: string }
    | {
        readonly transport: 'stdio';
        readonly executableId: string;
        readonly isolationProfile: string;
      }
  );

export interface PluginDefinitionRecord {
  readonly id: string;
  readonly key: string;
  readonly interfaceSchemaDigest: string;
  readonly operations: readonly string[];
  readonly revisionDigest: string;
  readonly createdBy: string;
  readonly createdAt: Date;
}

export interface PluginProviderRevisionRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly pluginDefinitionId: string;
  readonly pluginKey: string;
  readonly definitionRevisionDigest: string;
  readonly kind: ProviderKind;
  readonly protocol: ProviderProtocol;
  readonly sourceId: string;
  readonly sourceRevisionId: string;
  readonly sourceRevisionDigest: string;
  readonly interfaceSchemaDigest: string;
  readonly operations: readonly string[];
  readonly policyDigest: string;
  readonly mcp: McpProviderSnapshot | null;
  readonly revisionDigest: string;
  readonly revoked: boolean;
  readonly createdBy: string;
  readonly createdAt: Date;
}

export interface PluginResolutionRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly agentId: string;
  readonly candidateId: string;
  readonly candidateDigest: string;
  readonly dependencyId: string;
  readonly bindingId: string;
  readonly pluginDefinitionId: string;
  readonly pluginKey: string;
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
  readonly resolutionDigest: string;
  readonly createdBy: string;
  readonly createdAt: Date;
}

/** A Workflow candidate owns its own sealed provider set, never an Agent row. */
export interface WorkflowPluginResolutionRecord extends Omit<PluginResolutionRecord, 'agentId'> {
  readonly workflowId: string;
}

/**
 * A debug SNAPSHOT owns its own sealed provider set (agent-development plan
 * T2): snapshots are not candidates, so the resolution rows keyed by
 * candidate cannot express them. Same sealing gates as candidate resolutions
 * (resolvedProviderFields), bound to the snapshot identity instead.
 */
export interface AgentDebugPluginSealRecord {
  readonly tenantId: string;
  readonly agentId: string;
  readonly snapshotId: string;
  readonly dependencyId: string;
  readonly bindingId: string;
  readonly pluginDefinitionId: string;
  readonly pluginKey: string;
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
  readonly sealDigest: string;
}

function pluginInvalid(message: string): never {
  throw new AgentPlatformError('plugin_invalid', message);
}

/** Legacy normalizedIdentifier: [a-z0-9] then [a-z0-9-_], ≤128 chars. */
export function isNormalizedPluginIdentifier(value: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{0,127}$/.test(value);
}

/** Legacy validDigest: sha256:<64 lowercase hex>, never all zero. */
export function isValidPluginDigest(value: string): boolean {
  return /^sha256:[0-9a-f]{64}$/.test(value) && !/^sha256:0{64}$/.test(value);
}

/** Legacy normalizedPluginOperations; null when any entry is malformed. */
export function normalizePluginOperations(values: readonly string[]): string[] | null {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of values) {
    const value = raw.trim();
    if (!isNormalizedPluginIdentifier(value)) return null;
    if (seen.has(value)) continue;
    seen.add(value);
    normalized.push(value);
  }
  return normalized.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function stringSubset(values: readonly string[], allowed: readonly string[]): boolean {
  return values.every((value) => allowed.includes(value));
}

/** Legacy providerProtocolAllowed matrix (terminal builtin vocabulary). */
export function providerProtocolAllowed(kind: ProviderKind, protocol: ProviderProtocol): boolean {
  switch (kind) {
    case 'platform':
      return protocol === 'builtin' || protocol === 'mcp';
    case 'package':
      // Native Cordis packages execute through the governed builtin target.
      return protocol === 'builtin' || protocol === 'http' || protocol === 'mcp';
    case 'skill':
      return protocol === 'builtin';
    case 'agent':
      return protocol === 'agent';
  }
}

/** HTTPS by default; explicitly approved loopback MCP endpoints may use HTTP. */
function isValidPluginEndpoint(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return (
    (parsed.protocol === 'https:' ||
      (parsed.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(parsed.hostname))) &&
    parsed.hostname !== '' &&
    parsed.username === '' &&
    parsed.password === '' &&
    parsed.hash === '' &&
    parsed.search === ''
  );
}

/** Legacy validPluginReference: printable ASCII, no credential markers. */
function isValidPluginReference(value: string): boolean {
  if (value === '' || value.length > 256) return false;
  const lower = value.toLowerCase();
  for (const marker of ['bearer ', 'token=', 'api_key=', 'password=', 'secret=']) {
    if (lower.includes(marker)) return false;
  }
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

/**
 * Explicit-field-order JSON, mirroring the legacy hand-written MarshalJSON.
 * `mcp` is appended last and only when present (legacy omitempty).
 */
function wireJson(fields: readonly (readonly [string, unknown])[]): string {
  const body = fields
    .map(([name, value]) => `${JSON.stringify(name)}:${JSON.stringify(value)}`)
    .join(',');
  return `{${body}}`;
}

function digestPluginWire(schema: string, json: string): string {
  return `sha256:${createHash('sha256').update(`${schema}\n${json}`, 'utf8').digest('hex')}`;
}

function mcpWireFields(mcp: McpProviderSnapshot): (readonly [string, unknown])[] {
  return [
    ['serverIdentity', mcp.serverIdentity],
    ['transport', mcp.transport],
    ...mcpTransportFields(mcp),
    ['authorizationPolicyRef', mcp.authorizationPolicyRef],
    ['discoverySchemaDigest', mcp.discoverySchemaDigest],
    ['allowedMethods', mcp.allowedMethods]
  ];
}

function mcpTransportFields(mcp: McpProviderSnapshot): (readonly [string, unknown])[] {
  return mcp.transport === 'streamable-http'
    ? [['endpoint', mcp.endpoint]]
    : [
        ['executableId', mcp.executableId],
        ['isolationProfile', mcp.isolationProfile]
      ];
}

function definitionWireJson(definition: {
  key: string;
  interfaceSchemaDigest: string;
  operations: readonly string[];
}): string {
  return wireJson([
    ['schemaVersion', PLUGIN_DEFINITION_SCHEMA_V1],
    ['key', definition.key],
    ['interfaceSchemaDigest', definition.interfaceSchemaDigest],
    ['operations', definition.operations]
  ]);
}

function providerWireJson(provider: {
  pluginDefinitionId: string;
  pluginKey: string;
  definitionRevisionDigest: string;
  kind: ProviderKind;
  protocol: ProviderProtocol;
  sourceId: string;
  sourceRevisionId: string;
  sourceRevisionDigest: string;
  interfaceSchemaDigest: string;
  operations: readonly string[];
  policyDigest: string;
  mcp: McpProviderSnapshot | null;
}): string {
  const fields: (readonly [string, unknown])[] = [
    ['schemaVersion', PLUGIN_PROVIDER_SCHEMA_V2],
    ['pluginDefinitionId', provider.pluginDefinitionId],
    ['pluginKey', provider.pluginKey],
    ['definitionRevisionDigest', provider.definitionRevisionDigest],
    ['kind', provider.kind],
    ['protocol', provider.protocol],
    ['sourceId', provider.sourceId],
    ['sourceRevisionId', provider.sourceRevisionId],
    ['sourceRevisionDigest', provider.sourceRevisionDigest],
    ['interfaceSchemaDigest', provider.interfaceSchemaDigest],
    ['operations', provider.operations],
    ['policyDigest', provider.policyDigest]
  ];
  if (provider.mcp !== null) fields.push(['mcp', Object.fromEntries(mcpWireFields(provider.mcp))]);
  return wireJson(fields);
}

function resolutionCommonWireFields(resolution: {
  dependencyId: string;
  bindingId: string;
  pluginDefinitionId: string;
  pluginKey: string;
  definitionRevisionDigest: string;
  providerRevisionId: string;
  providerRevisionDigest: string;
  providerKind: ProviderKind;
  providerProtocol: ProviderProtocol;
  sourceId: string;
  sourceRevisionId: string;
  sourceRevisionDigest: string;
  interfaceSchemaDigest: string;
  policyDigest: string;
  allowedOperations: readonly string[];
  mcp: McpProviderSnapshot | null;
}): (readonly [string, unknown])[] {
  const fields: (readonly [string, unknown])[] = [
    ['dependencyId', resolution.dependencyId],
    ['bindingId', resolution.bindingId],
    ['pluginDefinitionId', resolution.pluginDefinitionId],
    ['pluginKey', resolution.pluginKey],
    ['definitionRevisionDigest', resolution.definitionRevisionDigest],
    ['providerRevisionId', resolution.providerRevisionId],
    ['providerRevisionDigest', resolution.providerRevisionDigest],
    ['providerKind', resolution.providerKind],
    ['providerProtocol', resolution.providerProtocol],
    ['sourceId', resolution.sourceId],
    ['sourceRevisionId', resolution.sourceRevisionId],
    ['sourceRevisionDigest', resolution.sourceRevisionDigest],
    ['interfaceSchemaDigest', resolution.interfaceSchemaDigest],
    ['policyDigest', resolution.policyDigest],
    ['allowedOperations', resolution.allowedOperations]
  ];
  if (resolution.mcp !== null)
    fields.push(['mcp', Object.fromEntries(mcpWireFields(resolution.mcp))]);
  return fields;
}

function resolutionWireJson(
  resolution:
    | PluginResolutionRecord
    | Omit<PluginResolutionRecord, 'id' | 'resolutionDigest' | 'createdBy' | 'createdAt'>
): string {
  return wireJson([
    ['schemaVersion', PLUGIN_RESOLUTION_SCHEMA_V2],
    ['tenantId', resolution.tenantId],
    ['agentId', resolution.agentId],
    ['candidateId', resolution.candidateId],
    ['candidateDigest', resolution.candidateDigest],
    ...resolutionCommonWireFields(resolution)
  ]);
}

function workflowResolutionWireJson(
  resolution:
    | WorkflowPluginResolutionRecord
    | Omit<WorkflowPluginResolutionRecord, 'id' | 'resolutionDigest' | 'createdBy' | 'createdAt'>
): string {
  return wireJson([
    ['schemaVersion', WORKFLOW_PLUGIN_RESOLUTION_SCHEMA_V1],
    ['tenantId', resolution.tenantId],
    ['workflowId', resolution.workflowId],
    ['candidateId', resolution.candidateId],
    ['candidateDigest', resolution.candidateDigest],
    ...resolutionCommonWireFields(resolution)
  ]);
}

export function pluginDefinitionDigest(
  definition: Pick<PluginDefinitionRecord, 'key' | 'interfaceSchemaDigest' | 'operations'>
): string {
  return digestPluginWire(PLUGIN_DEFINITION_SCHEMA_V1, definitionWireJson(definition));
}

export function pluginProviderRevisionDigest(
  provider: Pick<
    PluginProviderRevisionRecord,
    | 'pluginDefinitionId'
    | 'pluginKey'
    | 'definitionRevisionDigest'
    | 'kind'
    | 'protocol'
    | 'sourceId'
    | 'sourceRevisionId'
    | 'sourceRevisionDigest'
    | 'interfaceSchemaDigest'
    | 'operations'
    | 'policyDigest'
    | 'mcp'
  >
): string {
  return digestPluginWire(PLUGIN_PROVIDER_SCHEMA_V2, providerWireJson(provider));
}

export function pluginResolutionDigest(
  resolution: Pick<
    PluginResolutionRecord,
    | 'tenantId'
    | 'agentId'
    | 'candidateId'
    | 'candidateDigest'
    | 'dependencyId'
    | 'bindingId'
    | 'pluginDefinitionId'
    | 'pluginKey'
    | 'definitionRevisionDigest'
    | 'providerRevisionId'
    | 'providerRevisionDigest'
    | 'providerKind'
    | 'providerProtocol'
    | 'sourceId'
    | 'sourceRevisionId'
    | 'sourceRevisionDigest'
    | 'interfaceSchemaDigest'
    | 'policyDigest'
    | 'allowedOperations'
    | 'mcp'
  >
): string {
  return digestPluginWire(PLUGIN_RESOLUTION_SCHEMA_V2, resolutionWireJson(resolution));
}

export function workflowPluginResolutionDigest(
  resolution: Omit<
    WorkflowPluginResolutionRecord,
    'id' | 'resolutionDigest' | 'createdBy' | 'createdAt'
  >
): string {
  return digestPluginWire(
    WORKFLOW_PLUGIN_RESOLUTION_SCHEMA_V1,
    workflowResolutionWireJson(resolution)
  );
}

/** Legacy NewPluginDefinition. Throws plugin_invalid on hygiene failure. */
export function newPluginDefinition(input: {
  id: string;
  key: string;
  interfaceSchemaDigest: string;
  operations: readonly string[];
  actor: string;
  now: Date;
}): PluginDefinitionRecord {
  const id = input.id.trim();
  const key = input.key.trim();
  const interfaceSchemaDigest = input.interfaceSchemaDigest.trim();
  const actor = input.actor.trim();
  const operations = normalizePluginOperations(input.operations);
  if (
    id === '' ||
    !isNormalizedPluginIdentifier(key) ||
    !isValidPluginDigest(interfaceSchemaDigest) ||
    operations === null ||
    operations.length === 0 ||
    actor === ''
  )
    pluginInvalid('plugin definition identity, schema digest or operations are invalid');
  return {
    id,
    key,
    interfaceSchemaDigest,
    operations,
    revisionDigest: pluginDefinitionDigest({ key, interfaceSchemaDigest, operations }),
    createdBy: actor,
    createdAt: input.now
  };
}

/** Legacy normalizeMCPProviderSnapshot. */
export function normalizeMcpProviderSnapshot(
  value: McpProviderSnapshot | null,
  protocol: ProviderProtocol,
  operations: readonly string[]
): McpProviderSnapshot | null {
  if (protocol !== 'mcp') {
    if (value !== null) pluginInvalid('MCP snapshot is only valid for the mcp protocol');
    return null;
  }
  if (value === null) pluginInvalid('mcp protocol providers require an MCP snapshot');
  const snapshot = readMcpWire(value)!;
  const normalized: McpProviderSnapshot = {
    serverIdentity: snapshot.serverIdentity.trim(),
    ...(snapshot.transport === 'stdio'
      ? {
          transport: 'stdio' as const,
          executableId: snapshot.executableId.trim(),
          isolationProfile: snapshot.isolationProfile.trim()
        }
      : { transport: snapshot.transport, endpoint: snapshot.endpoint.trim() }),
    authorizationPolicyRef: snapshot.authorizationPolicyRef.trim(),
    discoverySchemaDigest: snapshot.discoverySchemaDigest.trim(),
    allowedMethods: normalizePluginOperations(snapshot.allowedMethods) ?? []
  };
  const methodsValid = normalizePluginOperations(snapshot.allowedMethods) !== null;
  if (
    normalized.serverIdentity === '' ||
    normalized.serverIdentity.length > 256 ||
    (normalized.transport === 'stdio'
      ? !isValidPluginReference(normalized.executableId) ||
        !isValidPluginReference(normalized.isolationProfile)
      : normalized.transport !== 'streamable-http' ||
        !isValidPluginEndpoint(normalized.endpoint)) ||
    !isValidPluginReference(normalized.authorizationPolicyRef) ||
    !isValidPluginDigest(normalized.discoverySchemaDigest) ||
    !methodsValid ||
    normalized.allowedMethods.length !== operations.length ||
    !normalized.allowedMethods.every((method, index) => method === operations[index])
  )
    pluginInvalid('MCP provider snapshot is invalid');
  return normalized;
}

/** Legacy NewPluginProviderRevision. */
export function newPluginProviderRevision(input: {
  tenantId: string;
  id: string;
  definition: PluginDefinitionRecord;
  kind: ProviderKind;
  protocol: ProviderProtocol;
  sourceId: string;
  sourceRevisionId: string;
  sourceRevisionDigest: string;
  operations: readonly string[];
  policyDigest: string;
  mcp: McpProviderSnapshot | null;
  revoked: boolean;
  actor: string;
  now: Date;
}): PluginProviderRevisionRecord {
  const tenantId = input.tenantId.trim();
  const id = input.id.trim();
  const sourceId = input.sourceId.trim();
  const sourceRevisionId = input.sourceRevisionId.trim();
  const sourceRevisionDigest = input.sourceRevisionDigest.trim();
  const policyDigest = input.policyDigest.trim();
  const actor = input.actor.trim();
  const operations = normalizePluginOperations(input.operations);
  if (
    tenantId === '' ||
    id === '' ||
    input.definition.id === '' ||
    !isValidPluginDigest(input.definition.revisionDigest) ||
    !providerProtocolAllowed(input.kind, input.protocol) ||
    sourceId === '' ||
    sourceRevisionId === '' ||
    !isValidPluginDigest(sourceRevisionDigest) ||
    !isValidPluginDigest(policyDigest) ||
    actor === '' ||
    operations === null ||
    operations.length === 0 ||
    !stringSubset(operations, input.definition.operations)
  )
    pluginInvalid('plugin provider revision identity, digests or operations are invalid');
  const mcp = normalizeMcpProviderSnapshot(input.mcp, input.protocol, operations);
  const base = {
    id,
    tenantId,
    pluginDefinitionId: input.definition.id,
    pluginKey: input.definition.key,
    definitionRevisionDigest: input.definition.revisionDigest,
    kind: input.kind,
    protocol: input.protocol,
    sourceId,
    sourceRevisionId,
    sourceRevisionDigest,
    interfaceSchemaDigest: input.definition.interfaceSchemaDigest,
    operations,
    policyDigest,
    mcp
  };
  return {
    ...base,
    revisionDigest: pluginProviderRevisionDigest(base),
    revoked: input.revoked,
    createdBy: actor,
    createdAt: input.now
  };
}

/**
 * Legacy NewPluginResolution: definition consistency, revocation and
 * permission gates, then the sealed digest. The MCP snapshot is copied with
 * AllowedMethods narrowed to the granted operations.
 */
type ResolutionSource = {
  candidate: { tenantId: string; id: string; candidateDigest: string };
  dependency: { id: string; kind: string; revisionDigest: string };
  binding: {
    id: string;
    pluginDependencyId: string;
    operations: readonly string[];
    packageSource?: { installationHandle: string; componentKey: string } | undefined;
  };
  definition: PluginDefinitionRecord;
  provider: PluginProviderRevisionRecord;
};

function resolvedProviderFields(
  input: ResolutionSource
): Omit<
  PluginResolutionRecord,
  | 'id'
  | 'agentId'
  | 'candidateId'
  | 'candidateDigest'
  | 'resolutionDigest'
  | 'createdBy'
  | 'createdAt'
> {
  const { candidate, dependency, binding, definition, provider } = input;
  if (
    candidate.tenantId === '' ||
    candidate.id === '' ||
    !isValidPluginDigest(candidate.candidateDigest) ||
    dependency.kind !== 'plugin' ||
    dependency.id !== definition.key ||
    binding.pluginDependencyId !== dependency.id ||
    binding.id === ''
  )
    pluginInvalid('plugin resolution identity or binding reference is invalid');
  if (
    dependency.revisionDigest !== definition.revisionDigest ||
    provider.pluginDefinitionId !== definition.id ||
    provider.pluginKey !== definition.key ||
    provider.definitionRevisionDigest !== definition.revisionDigest ||
    provider.interfaceSchemaDigest !== definition.interfaceSchemaDigest ||
    provider.tenantId !== candidate.tenantId
  )
    throw new AgentPlatformError(
      'plugin_definition_mismatch',
      'Plugin definition or schema digest does not match the provider.'
    );
  if (provider.revoked)
    throw new AgentPlatformError(
      'plugin_provider_revoked',
      'Plugin provider revision has been revoked.'
    );
  if (
    binding.packageSource &&
    (provider.kind !== 'package' ||
      provider.sourceId !== binding.packageSource.installationHandle ||
      provider.sourceRevisionId !== binding.packageSource.componentKey)
  )
    throw new AgentPlatformError(
      'plugin_resolution_binding_conflict',
      'Provider differs from the installed component selected by the author.'
    );
  const allowed = normalizePluginOperations(binding.operations);
  if (
    allowed === null ||
    allowed.length === 0 ||
    !stringSubset(allowed, definition.operations) ||
    !stringSubset(allowed, provider.operations)
  )
    throw new AgentPlatformError(
      'plugin_operation_not_allowed',
      'Plugin provider does not allow every requested operation.'
    );
  let mcp: McpProviderSnapshot | null = null;
  if (provider.mcp !== null) mcp = { ...provider.mcp, allowedMethods: [...allowed] };
  return {
    tenantId: candidate.tenantId,
    dependencyId: dependency.id,
    bindingId: binding.id,
    pluginDefinitionId: definition.id,
    pluginKey: definition.key,
    definitionRevisionDigest: definition.revisionDigest,
    providerRevisionId: provider.id,
    providerRevisionDigest: provider.revisionDigest,
    providerKind: provider.kind,
    providerProtocol: provider.protocol,
    sourceId: provider.sourceId,
    sourceRevisionId: provider.sourceRevisionId,
    sourceRevisionDigest: provider.sourceRevisionDigest,
    interfaceSchemaDigest: provider.interfaceSchemaDigest,
    policyDigest: provider.policyDigest,
    allowedOperations: allowed,
    mcp
  };
}

export function newPluginResolution(
  input: ResolutionSource & {
    id: string;
    candidate: ResolutionSource['candidate'] & { agentId: string };
    actor: string;
    now: Date;
  }
): PluginResolutionRecord {
  const id = input.id.trim();
  const actor = input.actor.trim();
  if (id === '' || actor === '' || input.candidate.agentId.trim() === '')
    pluginInvalid('plugin resolution identity or binding reference is invalid');
  const base = {
    ...resolvedProviderFields(input),
    agentId: input.candidate.agentId,
    candidateId: input.candidate.id,
    candidateDigest: input.candidate.candidateDigest
  };
  return {
    ...base,
    id,
    resolutionDigest: pluginResolutionDigest(base),
    createdBy: actor,
    createdAt: input.now
  };
}

export function newWorkflowPluginResolution(
  input: ResolutionSource & {
    id: string;
    candidate: ResolutionSource['candidate'] & { workflowId: string };
    actor: string;
    now: Date;
  }
): WorkflowPluginResolutionRecord {
  const id = input.id.trim();
  const actor = input.actor.trim();
  if (id === '' || actor === '' || input.candidate.workflowId.trim() === '')
    pluginInvalid('workflow plugin resolution identity or binding reference is invalid');
  const base = {
    ...resolvedProviderFields(input),
    workflowId: input.candidate.workflowId,
    candidateId: input.candidate.id,
    candidateDigest: input.candidate.candidateDigest
  };
  return {
    ...base,
    id,
    resolutionDigest: workflowPluginResolutionDigest(base),
    createdBy: actor,
    createdAt: input.now
  };
}

/**
 * New debug-snapshot seal: the SAME resolvedProviderFields gates as a
 * candidate resolution (definition/provider digest match, provider not
 * revoked, operations within both grants), keyed to the snapshot that will
 * carry it. There is no candidate row and no separate resolution row — the
 * seal IS the snapshot's capability evidence.
 */
export function newAgentDebugPluginSeal(
  input: ResolutionSource & {
    agentId: string;
    snapshotId: string;
  }
): AgentDebugPluginSealRecord {
  if (input.agentId.trim() === '' || !isValidPluginDigest(input.candidate.candidateDigest))
    pluginInvalid('debug seal agent or snapshot identity is invalid');
  const base = {
    ...resolvedProviderFields(input),
    agentId: input.agentId,
    snapshotId: input.snapshotId
  };
  return { ...base, sealDigest: debugPluginSealDigest(base) };
}

/** Wire digest over the seal content (everything except the digest itself). */
export function debugPluginSealDigest(
  seal: Omit<AgentDebugPluginSealRecord, 'sealDigest'>
): string {
  return digestPluginWire(DEBUG_PLUGIN_SEAL_SCHEMA_V1, debugSealWireJson(seal));
}

function debugSealWireJson(seal: Omit<AgentDebugPluginSealRecord, 'sealDigest'>): string {
  return wireJson([
    ['schemaVersion', DEBUG_PLUGIN_SEAL_SCHEMA_V1],
    ['tenantId', seal.tenantId],
    ['agentId', seal.agentId],
    ['snapshotId', seal.snapshotId],
    ...resolutionCommonWireFields(seal)
  ]);
}

export function encodeAgentDebugPluginSeal(
  seal: AgentDebugPluginSealRecord
): Record<string, unknown> {
  if (debugPluginSealDigest(seal) !== seal.sealDigest)
    throw new AgentPlatformError(
      'plugin_definition_mismatch',
      'Agent debug plugin seal digest does not match its content.'
    );
  return {
    ...(JSON.parse(debugSealWireJson(seal)) as Record<string, unknown>),
    sealDigest: seal.sealDigest
  };
}

export function decodeAgentDebugPluginSeal(
  snapshot: unknown,
  persisted: { tenantId: string; agentId: string; snapshotId: string }
): AgentDebugPluginSealRecord {
  if (typeof snapshot !== 'object' || snapshot === null || Array.isArray(snapshot))
    pluginInvalid('agent debug plugin seal is malformed');
  const wire = snapshot as Record<string, unknown>;
  const allowedKeys = new Set([
    'schemaVersion',
    'tenantId',
    'agentId',
    'snapshotId',
    'sealDigest',
    ...RESOLUTION_WIRE_FIELDS
  ]);
  for (const key of Object.keys(wire)) {
    if (!allowedKeys.has(key) || key === 'candidateId' || key === 'candidateDigest')
      pluginInvalid(`agent debug plugin seal has unknown field '${key}'`);
  }
  if (wire['schemaVersion'] !== DEBUG_PLUGIN_SEAL_SCHEMA_V1 || 'candidateId' in wire)
    pluginInvalid('agent debug plugin seal schema mismatch');
  const content: Omit<AgentDebugPluginSealRecord, 'sealDigest'> = {
    tenantId: readWireString(wire, 'tenantId'),
    agentId: readWireString(wire, 'agentId'),
    snapshotId: readWireString(wire, 'snapshotId'),
    dependencyId: readWireString(wire, 'dependencyId'),
    bindingId: readWireString(wire, 'bindingId'),
    pluginDefinitionId: readWireString(wire, 'pluginDefinitionId'),
    pluginKey: readWireString(wire, 'pluginKey'),
    definitionRevisionDigest: readWireString(wire, 'definitionRevisionDigest'),
    providerRevisionId: readWireString(wire, 'providerRevisionId'),
    providerRevisionDigest: readWireString(wire, 'providerRevisionDigest'),
    providerKind: readWireString(wire, 'providerKind') as ProviderKind,
    providerProtocol: readWireString(wire, 'providerProtocol') as ProviderProtocol,
    sourceId: readWireString(wire, 'sourceId'),
    sourceRevisionId: readWireString(wire, 'sourceRevisionId'),
    sourceRevisionDigest: readWireString(wire, 'sourceRevisionDigest'),
    interfaceSchemaDigest: readWireString(wire, 'interfaceSchemaDigest'),
    policyDigest: readWireString(wire, 'policyDigest'),
    allowedOperations: readStringArray(wire['allowedOperations']),
    mcp: readMcpWire(wire['mcp'])
  };
  // The original v1 encoder omitted the digest from persisted JSON. Reconstruct
  // that redundant field from the same canonical bytes without rewriting IDs or
  // snapshot contents. Execution still verifies the snapshot authority digest and
  // the run's pinned seal. A present but malformed/mismatched digest fails closed.
  const seal: AgentDebugPluginSealRecord = {
    ...content,
    sealDigest:
      wire['sealDigest'] === undefined
        ? debugPluginSealDigest(content)
        : readWireString(wire, 'sealDigest')
  };
  if (
    seal.tenantId !== persisted.tenantId ||
    seal.agentId !== persisted.agentId ||
    seal.snapshotId !== persisted.snapshotId
  )
    pluginInvalid('agent debug plugin seal does not belong to this snapshot');
  if (
    !PROVIDER_KINDS.includes(seal.providerKind) ||
    !PROVIDER_PROTOCOLS.includes(seal.providerProtocol) ||
    !providerProtocolAllowed(seal.providerKind, seal.providerProtocol) ||
    !isValidPluginDigest(seal.definitionRevisionDigest) ||
    !isValidPluginDigest(seal.providerRevisionDigest) ||
    !isNormalizedPluginIdentifier(seal.pluginKey)
  )
    pluginInvalid('agent debug plugin seal content is invalid');
  if (normalizePluginOperations(seal.allowedOperations) === null)
    pluginInvalid('agent debug plugin seal operations are not normalized');
  if (debugPluginSealDigest(seal) !== seal.sealDigest)
    throw new AgentPlatformError(
      'plugin_definition_mismatch',
      'Agent debug plugin seal digest does not match its content.'
    );
  return seal;
}

export function assertProviderGate(
  resolution: PluginResolutionRecord | WorkflowPluginResolutionRecord,
  provider: PluginProviderRevisionRecord
): void {
  if (
    provider.id === '' ||
    provider.id !== resolution.providerRevisionId ||
    provider.tenantId !== resolution.tenantId
  )
    pluginInvalid('plugin provider does not match the resolution identity');
  if (provider.revoked)
    throw new AgentPlatformError(
      'plugin_provider_revoked',
      'Plugin provider revision has been revoked.'
    );
  if (
    provider.revisionDigest !== resolution.providerRevisionDigest ||
    provider.interfaceSchemaDigest !== resolution.interfaceSchemaDigest ||
    provider.definitionRevisionDigest !== resolution.definitionRevisionDigest ||
    provider.pluginKey !== resolution.pluginKey ||
    provider.pluginDefinitionId !== resolution.pluginDefinitionId
  )
    throw new AgentPlatformError(
      'plugin_definition_mismatch',
      'Plugin definition or schema digest drifted from the resolution.'
    );
  if (!stringSubset(resolution.allowedOperations, provider.operations))
    throw new AgentPlatformError(
      'plugin_operation_not_allowed',
      'Plugin provider no longer allows every resolved operation.'
    );
  if (resolution.mcp !== null) {
    if (
      provider.mcp === null ||
      resolution.mcp.discoverySchemaDigest !== provider.mcp.discoverySchemaDigest ||
      resolution.mcp.serverIdentity !== provider.mcp.serverIdentity ||
      resolution.mcp.transport !== provider.mcp.transport ||
      wireJson(mcpTransportFields(resolution.mcp)) !== wireJson(mcpTransportFields(provider.mcp)) ||
      resolution.mcp.authorizationPolicyRef !== provider.mcp.authorizationPolicyRef
    )
      throw new AgentPlatformError(
        'plugin_definition_mismatch',
        'Plugin MCP identity drifted from the resolution.'
      );
    if (
      !stringSubset(resolution.mcp.allowedMethods, provider.mcp.allowedMethods) ||
      !stringSubset(resolution.allowedOperations, resolution.mcp.allowedMethods)
    )
      throw new AgentPlatformError(
        'plugin_operation_not_allowed',
        'Plugin MCP allowed methods contracted below the resolution.'
      );
  }
}

/**
 * Snapshot encode/decode with digest recomputation (legacy
 * Encode/DecodePluginProviderRevision and Encode/DecodePluginResolution).
 * Snapshots persist as the wire object; reads re-derive the digest and reject
 * drift, unknown fields or a schema mismatch as plugin_invalid /
 * plugin_definition_mismatch exactly like the legacy closed decoder.
 */

export function encodePluginProviderRevisionSnapshot(
  provider: PluginProviderRevisionRecord
): Record<string, unknown> {
  if (pluginProviderRevisionDigest(provider) !== provider.revisionDigest)
    throw new AgentPlatformError(
      'plugin_definition_mismatch',
      'Plugin provider revision digest does not match its content.'
    );
  return JSON.parse(providerWireJson(provider)) as Record<string, unknown>;
}

function readMcpWire(value: unknown): McpProviderSnapshot | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) pluginInvalid('mcp snapshot malformed');
  const wire = value as Record<string, unknown>;
  const keys = Object.keys(wire).sort();
  const expected = [
    'allowedMethods',
    'authorizationPolicyRef',
    'discoverySchemaDigest',
    ...(wire['transport'] === 'stdio' ? ['executableId', 'isolationProfile'] : ['endpoint']),
    'serverIdentity',
    'transport'
  ].sort();
  if (keys.length !== expected.length || !keys.every((key, i) => key === expected[i]))
    pluginInvalid('mcp snapshot has unknown or missing fields');
  if (
    typeof wire['serverIdentity'] !== 'string' ||
    (wire['transport'] === 'stdio'
      ? typeof wire['executableId'] !== 'string' || typeof wire['isolationProfile'] !== 'string'
      : wire['transport'] !== 'streamable-http' || typeof wire['endpoint'] !== 'string') ||
    typeof wire['authorizationPolicyRef'] !== 'string' ||
    typeof wire['discoverySchemaDigest'] !== 'string' ||
    !Array.isArray(wire['allowedMethods']) ||
    !wire['allowedMethods'].every((method) => typeof method === 'string')
  )
    pluginInvalid('mcp snapshot field types are invalid');
  return {
    serverIdentity: wire['serverIdentity'],
    ...(wire['transport'] === 'stdio'
      ? {
          transport: 'stdio' as const,
          executableId: wire['executableId'] as string,
          isolationProfile: wire['isolationProfile'] as string
        }
      : { transport: 'streamable-http' as const, endpoint: wire['endpoint'] as string }),
    authorizationPolicyRef: wire['authorizationPolicyRef'],
    discoverySchemaDigest: wire['discoverySchemaDigest'],
    allowedMethods: wire['allowedMethods'] as string[]
  };
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string'))
    pluginInvalid('string array field is malformed');
  return value as string[];
}

function readWireString(wire: Record<string, unknown>, field: string): string {
  const value = wire[field];
  if (typeof value !== 'string') pluginInvalid(`wire field '${field}' must be a string`);
  return value;
}

const PROVIDER_WIRE_FIELDS = [
  'schemaVersion',
  'pluginDefinitionId',
  'pluginKey',
  'definitionRevisionDigest',
  'kind',
  'protocol',
  'sourceId',
  'sourceRevisionId',
  'sourceRevisionDigest',
  'interfaceSchemaDigest',
  'operations',
  'policyDigest',
  'mcp'
];

export function decodePluginProviderRevisionSnapshot(
  snapshot: unknown,
  persisted: {
    tenantId: string;
    id: string;
    revisionDigest: string;
    revoked: boolean;
    createdBy: string;
    createdAt: Date;
  }
): PluginProviderRevisionRecord {
  if (typeof snapshot !== 'object' || snapshot === null || Array.isArray(snapshot))
    pluginInvalid('plugin provider snapshot is malformed');
  const wire = snapshot as Record<string, unknown>;
  for (const key of Object.keys(wire)) {
    if (!PROVIDER_WIRE_FIELDS.includes(key))
      pluginInvalid(`plugin provider snapshot has unknown field '${key}'`);
  }
  if (wire['schemaVersion'] !== PLUGIN_PROVIDER_SCHEMA_V2)
    pluginInvalid('plugin provider snapshot schema mismatch');
  const provider: PluginProviderRevisionRecord = {
    id: persisted.id.trim(),
    tenantId: persisted.tenantId.trim(),
    pluginDefinitionId: readWireString(wire, 'pluginDefinitionId'),
    pluginKey: readWireString(wire, 'pluginKey'),
    definitionRevisionDigest: readWireString(wire, 'definitionRevisionDigest'),
    kind: readWireString(wire, 'kind') as ProviderKind,
    protocol: readWireString(wire, 'protocol') as ProviderProtocol,
    sourceId: readWireString(wire, 'sourceId'),
    sourceRevisionId: readWireString(wire, 'sourceRevisionId'),
    sourceRevisionDigest: readWireString(wire, 'sourceRevisionDigest'),
    interfaceSchemaDigest: readWireString(wire, 'interfaceSchemaDigest'),
    operations: readStringArray(wire['operations']),
    policyDigest: readWireString(wire, 'policyDigest'),
    mcp: readMcpWire(wire['mcp']),
    revisionDigest: persisted.revisionDigest.trim(),
    revoked: persisted.revoked,
    createdBy: persisted.createdBy.trim(),
    createdAt: persisted.createdAt
  };
  // Legacy validatePersistedProvider: full hygiene re-check on read.
  if (
    provider.id === '' ||
    provider.tenantId === '' ||
    provider.pluginDefinitionId === '' ||
    !isNormalizedPluginIdentifier(provider.pluginKey) ||
    !isValidPluginDigest(provider.definitionRevisionDigest) ||
    !PROVIDER_KINDS.includes(provider.kind) ||
    !PROVIDER_PROTOCOLS.includes(provider.protocol) ||
    !providerProtocolAllowed(provider.kind, provider.protocol) ||
    provider.sourceId === '' ||
    provider.sourceRevisionId === '' ||
    !isValidPluginDigest(provider.sourceRevisionDigest) ||
    !isValidPluginDigest(provider.interfaceSchemaDigest) ||
    !isValidPluginDigest(provider.policyDigest) ||
    !isValidPluginDigest(provider.revisionDigest) ||
    provider.createdBy === ''
  )
    pluginInvalid('persisted plugin provider revision is invalid');
  const normalizedOperations = normalizePluginOperations(provider.operations);
  if (
    normalizedOperations === null ||
    normalizedOperations.length !== provider.operations.length ||
    !normalizedOperations.every((operation, index) => operation === provider.operations[index])
  )
    pluginInvalid('persisted plugin provider operations are not normalized');
  normalizeMcpProviderSnapshot(provider.mcp, provider.protocol, provider.operations);
  if (pluginProviderRevisionDigest(provider) !== provider.revisionDigest)
    throw new AgentPlatformError(
      'plugin_definition_mismatch',
      'Persisted plugin provider revision digest does not match its content.'
    );
  return provider;
}

export function encodePluginResolutionSnapshot(
  resolution: PluginResolutionRecord
): Record<string, unknown> {
  if (pluginResolutionDigest(resolution) !== resolution.resolutionDigest)
    throw new AgentPlatformError(
      'plugin_definition_mismatch',
      'Plugin resolution digest does not match its content.'
    );
  return JSON.parse(resolutionWireJson(resolution)) as Record<string, unknown>;
}

const RESOLUTION_WIRE_FIELDS = [
  'schemaVersion',
  'tenantId',
  'agentId',
  'candidateId',
  'candidateDigest',
  'dependencyId',
  'bindingId',
  'pluginDefinitionId',
  'pluginKey',
  'definitionRevisionDigest',
  'providerRevisionId',
  'providerRevisionDigest',
  'providerKind',
  'providerProtocol',
  'sourceId',
  'sourceRevisionId',
  'sourceRevisionDigest',
  'interfaceSchemaDigest',
  'policyDigest',
  'allowedOperations',
  'mcp'
];

export function decodePluginResolutionSnapshot(
  snapshot: unknown,
  persisted: { id: string; resolutionDigest: string; createdBy: string; createdAt: Date }
): PluginResolutionRecord {
  if (typeof snapshot !== 'object' || snapshot === null || Array.isArray(snapshot))
    pluginInvalid('plugin resolution snapshot is malformed');
  const wire = snapshot as Record<string, unknown>;
  for (const key of Object.keys(wire)) {
    if (!RESOLUTION_WIRE_FIELDS.includes(key))
      pluginInvalid(`plugin resolution snapshot has unknown field '${key}'`);
  }
  if (wire['schemaVersion'] !== PLUGIN_RESOLUTION_SCHEMA_V2)
    pluginInvalid('plugin resolution snapshot schema mismatch');
  const resolution: PluginResolutionRecord = {
    id: persisted.id.trim(),
    tenantId: readWireString(wire, 'tenantId'),
    agentId: readWireString(wire, 'agentId'),
    candidateId: readWireString(wire, 'candidateId'),
    candidateDigest: readWireString(wire, 'candidateDigest'),
    dependencyId: readWireString(wire, 'dependencyId'),
    bindingId: readWireString(wire, 'bindingId'),
    pluginDefinitionId: readWireString(wire, 'pluginDefinitionId'),
    pluginKey: readWireString(wire, 'pluginKey'),
    definitionRevisionDigest: readWireString(wire, 'definitionRevisionDigest'),
    providerRevisionId: readWireString(wire, 'providerRevisionId'),
    providerRevisionDigest: readWireString(wire, 'providerRevisionDigest'),
    providerKind: readWireString(wire, 'providerKind') as ProviderKind,
    providerProtocol: readWireString(wire, 'providerProtocol') as ProviderProtocol,
    sourceId: readWireString(wire, 'sourceId'),
    sourceRevisionId: readWireString(wire, 'sourceRevisionId'),
    sourceRevisionDigest: readWireString(wire, 'sourceRevisionDigest'),
    interfaceSchemaDigest: readWireString(wire, 'interfaceSchemaDigest'),
    policyDigest: readWireString(wire, 'policyDigest'),
    allowedOperations: readStringArray(wire['allowedOperations']),
    mcp: readMcpWire(wire['mcp']),
    resolutionDigest: persisted.resolutionDigest.trim(),
    createdBy: persisted.createdBy.trim(),
    createdAt: persisted.createdAt
  };
  // Legacy validatePersistedResolution.
  if (
    resolution.id === '' ||
    resolution.tenantId === '' ||
    resolution.agentId === '' ||
    resolution.candidateId === '' ||
    !isValidPluginDigest(resolution.candidateDigest) ||
    !isNormalizedPluginIdentifier(resolution.dependencyId) ||
    !isNormalizedPluginIdentifier(resolution.bindingId) ||
    resolution.pluginDefinitionId === '' ||
    !isNormalizedPluginIdentifier(resolution.pluginKey) ||
    !isValidPluginDigest(resolution.definitionRevisionDigest) ||
    resolution.providerRevisionId === '' ||
    !isValidPluginDigest(resolution.providerRevisionDigest) ||
    !PROVIDER_KINDS.includes(resolution.providerKind) ||
    !PROVIDER_PROTOCOLS.includes(resolution.providerProtocol) ||
    !providerProtocolAllowed(resolution.providerKind, resolution.providerProtocol) ||
    resolution.sourceId === '' ||
    resolution.sourceRevisionId === '' ||
    !isValidPluginDigest(resolution.sourceRevisionDigest) ||
    !isValidPluginDigest(resolution.interfaceSchemaDigest) ||
    !isValidPluginDigest(resolution.policyDigest) ||
    !isValidPluginDigest(resolution.resolutionDigest) ||
    resolution.createdBy === ''
  )
    pluginInvalid('persisted plugin resolution is invalid');
  const normalizedAllowed = normalizePluginOperations(resolution.allowedOperations);
  if (
    normalizedAllowed === null ||
    normalizedAllowed.length !== resolution.allowedOperations.length ||
    !normalizedAllowed.every(
      (operation, index) => operation === resolution.allowedOperations[index]
    )
  )
    pluginInvalid('persisted plugin resolution operations are not normalized');
  normalizeMcpProviderSnapshot(
    resolution.mcp,
    resolution.providerProtocol,
    resolution.allowedOperations
  );
  if (pluginResolutionDigest(resolution) !== resolution.resolutionDigest)
    throw new AgentPlatformError(
      'plugin_definition_mismatch',
      'Persisted plugin resolution digest does not match its content.'
    );
  return resolution;
}

export function encodeWorkflowPluginResolutionSnapshot(
  resolution: WorkflowPluginResolutionRecord
): Record<string, unknown> {
  if (workflowPluginResolutionDigest(resolution) !== resolution.resolutionDigest)
    throw new AgentPlatformError(
      'plugin_definition_mismatch',
      'Workflow plugin resolution digest does not match its content.'
    );
  return JSON.parse(workflowResolutionWireJson(resolution)) as Record<string, unknown>;
}

export function decodeWorkflowPluginResolutionSnapshot(
  snapshot: unknown,
  persisted: { id: string; resolutionDigest: string; createdBy: string; createdAt: Date }
): WorkflowPluginResolutionRecord {
  if (typeof snapshot !== 'object' || snapshot === null || Array.isArray(snapshot))
    pluginInvalid('workflow plugin resolution snapshot is malformed');
  const wire = snapshot as Record<string, unknown>;
  for (const key of Object.keys(wire)) {
    if (key !== 'workflowId' && !RESOLUTION_WIRE_FIELDS.includes(key))
      pluginInvalid(`workflow plugin resolution snapshot has unknown field '${key}'`);
  }
  if (wire['schemaVersion'] !== WORKFLOW_PLUGIN_RESOLUTION_SCHEMA_V1 || 'agentId' in wire)
    pluginInvalid('workflow plugin resolution snapshot schema mismatch');
  const resolution: WorkflowPluginResolutionRecord = {
    id: persisted.id.trim(),
    tenantId: readWireString(wire, 'tenantId'),
    workflowId: readWireString(wire, 'workflowId'),
    candidateId: readWireString(wire, 'candidateId'),
    candidateDigest: readWireString(wire, 'candidateDigest'),
    dependencyId: readWireString(wire, 'dependencyId'),
    bindingId: readWireString(wire, 'bindingId'),
    pluginDefinitionId: readWireString(wire, 'pluginDefinitionId'),
    pluginKey: readWireString(wire, 'pluginKey'),
    definitionRevisionDigest: readWireString(wire, 'definitionRevisionDigest'),
    providerRevisionId: readWireString(wire, 'providerRevisionId'),
    providerRevisionDigest: readWireString(wire, 'providerRevisionDigest'),
    providerKind: readWireString(wire, 'providerKind') as ProviderKind,
    providerProtocol: readWireString(wire, 'providerProtocol') as ProviderProtocol,
    sourceId: readWireString(wire, 'sourceId'),
    sourceRevisionId: readWireString(wire, 'sourceRevisionId'),
    sourceRevisionDigest: readWireString(wire, 'sourceRevisionDigest'),
    interfaceSchemaDigest: readWireString(wire, 'interfaceSchemaDigest'),
    policyDigest: readWireString(wire, 'policyDigest'),
    allowedOperations: readStringArray(wire['allowedOperations']),
    mcp: readMcpWire(wire['mcp']),
    resolutionDigest: persisted.resolutionDigest.trim(),
    createdBy: persisted.createdBy.trim(),
    createdAt: persisted.createdAt
  };
  if (
    resolution.id === '' ||
    resolution.tenantId === '' ||
    resolution.workflowId === '' ||
    resolution.candidateId === '' ||
    !isValidPluginDigest(resolution.candidateDigest) ||
    !isNormalizedPluginIdentifier(resolution.dependencyId) ||
    !isNormalizedPluginIdentifier(resolution.bindingId) ||
    resolution.pluginDefinitionId === '' ||
    !isNormalizedPluginIdentifier(resolution.pluginKey) ||
    !isValidPluginDigest(resolution.definitionRevisionDigest) ||
    resolution.providerRevisionId === '' ||
    !isValidPluginDigest(resolution.providerRevisionDigest) ||
    !PROVIDER_KINDS.includes(resolution.providerKind) ||
    !PROVIDER_PROTOCOLS.includes(resolution.providerProtocol) ||
    !providerProtocolAllowed(resolution.providerKind, resolution.providerProtocol) ||
    resolution.sourceId === '' ||
    resolution.sourceRevisionId === '' ||
    !isValidPluginDigest(resolution.sourceRevisionDigest) ||
    !isValidPluginDigest(resolution.interfaceSchemaDigest) ||
    !isValidPluginDigest(resolution.policyDigest) ||
    !isValidPluginDigest(resolution.resolutionDigest) ||
    resolution.createdBy === ''
  )
    pluginInvalid('persisted workflow plugin resolution is invalid');
  const allowed = normalizePluginOperations(resolution.allowedOperations);
  if (
    allowed === null ||
    allowed.length !== resolution.allowedOperations.length ||
    !allowed.every((operation, index) => operation === resolution.allowedOperations[index])
  )
    pluginInvalid('persisted workflow plugin operations are not normalized');
  normalizeMcpProviderSnapshot(
    resolution.mcp,
    resolution.providerProtocol,
    resolution.allowedOperations
  );
  if (workflowPluginResolutionDigest(resolution) !== resolution.resolutionDigest)
    throw new AgentPlatformError(
      'plugin_definition_mismatch',
      'Persisted workflow plugin resolution digest does not match its content.'
    );
  return resolution;
}
