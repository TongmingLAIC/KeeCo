import { createHash } from 'node:crypto';
import { AgentPlatformError } from './types.js';
import { isValidPluginDigest } from './plugin-resolution.js';
import type { PackageOperatorConfigDeclaration } from './package-manifest.js';

/**
 * Installation desired-configuration domain (P12c batch 6 b-4e), ported from
 * the legacy Go `agent/service/installation_configuration.go` (640 行) pure
 * half: normalizeInstallationConfiguration, validateInstallationLiteral,
 * installationConfigurationDigest, virtualInstallationConfiguration and
 * validateStoredInstallationConfiguration.
 *
 * - the desired configuration is the mutable, CAS-controlled desired state
 *   for one (installation, environment); the spec digest commits to
 *   `agent-installation-configuration.tlaic.io/v1` over the sorted binding
 *   wire (platform canonical JSON stance: authoritative within this
 *   platform, not byte-compatible with the Go backend);
 * - plain values and governed secret references are mutually exclusive;
 *   sensitive declarations only accept `secret://` references;
 * - legacy persisted PostgreSQL microsecond timestamps; JS Date millisecond
 *   precision needs no truncation (same stance as b-4d).
 */

export const INSTALLATION_CONFIGURATION_SCHEMA_V1 = 'agent-installation-configuration.tlaic.io/v1';

/** Legacy installationSecretRefPattern. */
const SECRET_REF_PATTERN = /^secret:\/\/[a-z0-9][a-z0-9_-]{0,127}(\/[a-z0-9][a-z0-9_-]{0,127})+$/;

export interface InstallationConfigurationBinding {
  readonly name: string;
  readonly value: string;
  readonly secretRef: string;
}

export interface InstallationDesiredConfigurationRecord {
  readonly tenantId: string;
  readonly installationId: string;
  readonly environmentId: string;
  readonly generation: number;
  readonly specDigest: string;
  readonly configuration: readonly InstallationConfigurationBinding[];
  readonly createdBy: string;
  readonly updatedBy: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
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

function configurationInvalid(code: string, message: string): never {
  throw new AgentPlatformError(code as never, message);
}

/** Legacy bindingsWire: empty value/secretRef keys are omitted. */
function bindingsWire(
  bindings: readonly InstallationConfigurationBinding[]
): Record<string, unknown>[] {
  return bindings.map((binding) => ({
    name: binding.name,
    ...(binding.value !== '' ? { value: binding.value } : {}),
    ...(binding.secretRef !== '' ? { secretRef: binding.secretRef } : {})
  }));
}

/** Legacy installationConfigurationDigest (payload pre-sorted by name). */
export function installationConfigurationDigest(
  desired: Pick<
    InstallationDesiredConfigurationRecord,
    'installationId' | 'environmentId' | 'configuration'
  >
): string {
  const payload = [...desired.configuration].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  );
  return sha256(
    stableStringify({
      schemaVersion: INSTALLATION_CONFIGURATION_SCHEMA_V1,
      installationId: desired.installationId.trim(),
      environmentId: desired.environmentId.trim(),
      configuration: bindingsWire(payload)
    })
  );
}

/** Legacy validateInstallationLiteral. */
function validateInstallationLiteral(kind: string, value: string): string | null {
  if (value === '' || value.length > 4096 || value.includes(String.fromCharCode(0)))
    return 'has an invalid value.';
  switch (kind.trim()) {
    case 'string':
      return null;
    case 'number':
      return Number.isNaN(Number(value)) || value.trim() === '' ? 'must be a number.' : null;
    case 'bool':
      return value === 'true' || value === 'false' ? null : 'must be true or false.';
    default:
      return 'uses an unsupported type.';
  }
}

/** Legacy normalizeInstallationConfiguration. */
export function normalizeInstallationConfiguration(
  bindings: readonly InstallationConfigurationBinding[],
  schema: readonly PackageOperatorConfigDeclaration[]
): InstallationConfigurationBinding[] {
  const declarations = new Map<string, PackageOperatorConfigDeclaration>();
  for (const declaration of schema) declarations.set(declaration.name.trim(), declaration);
  const seen = new Set<string>();
  const result: InstallationConfigurationBinding[] = [];
  for (const raw of bindings) {
    const binding = {
      name: raw.name.trim(),
      value: raw.value.trim(),
      secretRef: raw.secretRef.trim()
    };
    const declaration = declarations.get(binding.name);
    if (!declaration)
      configurationInvalid(
        'installation_configuration_unknown',
        `Configuration "${binding.name}" is not declared by the installed package.`
      );
    if (seen.has(binding.name))
      configurationInvalid(
        'installation_configuration_duplicate',
        `Configuration "${binding.name}" is duplicated.`
      );
    seen.add(binding.name);
    if ((binding.value === '') === (binding.secretRef === ''))
      configurationInvalid(
        'installation_configuration_value_invalid',
        `Configuration "${binding.name}" must contain either value or secretRef.`
      );
    if (declaration.sensitive) {
      if (binding.value !== '' || !SECRET_REF_PATTERN.test(binding.secretRef))
        configurationInvalid(
          'installation_configuration_secret_invalid',
          `Sensitive configuration "${binding.name}" must use a governed secretRef.`
        );
    } else if (binding.secretRef !== '') {
      if (!SECRET_REF_PATTERN.test(binding.secretRef))
        configurationInvalid(
          'installation_configuration_secret_invalid',
          `Configuration "${binding.name}" has an invalid secretRef.`
        );
    } else {
      const problem = validateInstallationLiteral(declaration.type, binding.value);
      if (problem !== null)
        configurationInvalid(
          'installation_configuration_value_invalid',
          `Configuration "${binding.name}" ${problem}`
        );
    }
    result.push(binding);
  }
  return result.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Legacy virtualInstallationConfiguration (generation 0, empty overrides). */
export function virtualInstallationConfiguration(
  tenantId: string,
  installationId: string,
  environmentId: string
): InstallationDesiredConfigurationRecord {
  const base = {
    tenantId,
    installationId,
    environmentId,
    generation: 0,
    configuration: [] as InstallationConfigurationBinding[]
  };
  return {
    ...base,
    specDigest: installationConfigurationDigest(base),
    createdBy: '',
    updatedBy: '',
    createdAt: new Date(0),
    updatedAt: new Date(0)
  };
}

/** Legacy validateStoredInstallationConfiguration (409 on identity drift). */
export function assertStoredInstallationConfiguration(
  desired: InstallationDesiredConfigurationRecord,
  tenantId: string,
  installationId: string,
  environmentId: string
): void {
  if (
    desired.tenantId !== tenantId ||
    desired.installationId !== installationId ||
    desired.environmentId !== environmentId ||
    desired.generation < 0 ||
    !isValidPluginDigest(desired.specDigest) ||
    installationConfigurationDigest(desired) !== desired.specDigest
  )
    throw new AgentPlatformError(
      'installation_configuration_corrupt',
      'Installation desired configuration does not match its stored identity.'
    );
}
