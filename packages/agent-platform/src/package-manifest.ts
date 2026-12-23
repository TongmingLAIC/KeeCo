import { historicalAssetLocalization, type AssetLocalization } from '@keeco/contracts';
/**
 * Agent Runtime Package manifest codec and contract validation
 * (P12c batch 6 b-3a). Ported from the legacy Go implementation:
 * - sandbox/integration/manifest/codec.go (YAML/JSON → AST normalization →
 *   canonical JSON → sha256 digest; aliases/merge keys/duplicate keys/custom
 *   tags rejected; admission vs authoring modes);
 * - sandbox/domain/package_validation.go (the fourteen admissibility gates
 *   with their exact codes, JSON-Pointer paths and messages);
 * - agent/integration/sandbox/manifest_codec.go (operatorConfig and resource
 *   injection extraction for the lifecycle-facing document).
 *
 * Scalar resolution replicates go.yaml.in/yaml/v3 v3.0.5 resolve.go: only
 * true/True/TRUE and false/False/FALSE are booleans (yes/no/on/off stay
 * strings), integers follow strconv.ParseInt base-0 rules (0x/0o/0b prefixes,
 * leading-zero octal, underscores) up to int64 with a uint64 fallback, floats
 * follow the YAML-1.2 core float shape plus .inf/.nan words, and timestamp
 * shapes resolve to a tag this codec then forbids.
 *
 * Documented deviations from the Go canonical form (self-consistent within
 * this platform, digests are not byte-compatible with the Go backend):
 * - strings are not HTML-escaped (Go json.Marshal escapes <, >, &);
 * - integers beyond int64/uint64 or floats that JSON cannot round-trip are
 *   rejected instead of being marshaled with Go's exact float formatting;
 * - integers are carried as bigint and must fit Number.MAX_SAFE_INTEGER when
 *   decoded into typed contract fields.
 */

import { createHash } from 'node:crypto';
import {
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  parseAllDocuments,
  type Scalar,
  type YAMLMap,
  type YAMLSeq
} from 'yaml';

const MAX_MANIFEST_BYTES = 1 << 20;

export const PACKAGE_API_VERSION = 'sandbox.tlaic.io/v1alpha1';
export const PACKAGE_KIND = 'AgentRuntimePackage';

export type PackageManifestIssueCode =
  | 'PackageManifestMalformed'
  | 'PackageManifestTooLarge'
  | 'PackageManifestUnknownField'
  | 'PackageManifestDuplicateField'
  | 'PackageManifestAliasForbidden'
  | PackageValidationCode;

export type PackageValidationCode =
  | 'PackageContractVersionUnsupported'
  | 'PackageKindInvalid'
  | 'PackageFieldRequired'
  | 'PackageValueInvalid'
  | 'PackageImageDigestRequired'
  | 'PackageDuplicateName'
  | 'PackageUnsafePath'
  | 'PackageUnsafeIdentity'
  | 'PackageSecretDisclosure'
  | 'PackageUnsafeInitialization'
  | 'PackageUnsafeMode'
  | 'PackageDataPreservationRequired'
  | 'PackageProbeRequired'
  | 'PackageWriteAuthorityConflict';

/** Decode/validation failure that surfaces as a validation-report issue. */
export class PackageManifestIssueError extends Error {
  constructor(
    readonly issueCode: PackageManifestIssueCode,
    readonly issuePath: string,
    readonly issueMessage: string
  ) {
    super(issueMessage);
    this.name = 'PackageManifestIssueError';
  }
}

function issue(code: PackageManifestIssueCode, path: string, message: string): never {
  throw new PackageManifestIssueError(code, path === '' ? '/' : path, message);
}

function escapePointer(value: string): string {
  return value.replace(/~/g, '~0').replace(/\//g, '~1');
}

// ---------------------------------------------------------------------------
// Normalized value model. Integers are bigint so the full int64/uint64 range
// survives canonicalization exactly.
// ---------------------------------------------------------------------------

type NormObject = { [key: string]: NormValue };
type NormValue = null | string | boolean | number | bigint | NormValue[] | NormObject;

type ScalarTag = 'null' | 'str' | 'bool' | 'int' | 'float' | 'timestamp' | 'merge' | 'other';

interface ResolvedScalar {
  readonly tag: ScalarTag;
  readonly value: null | string | boolean | bigint | number;
}

const NULL_WORDS = new Set(['', '~', 'null', 'Null', 'NULL']);
const TRUE_WORDS = new Set(['true', 'True', 'TRUE']);
const FALSE_WORDS = new Set(['false', 'False', 'FALSE']);
const NAN_WORDS = new Set(['.nan', '.NaN', '.NAN']);
const POS_INF_WORDS = new Set(['.inf', '.Inf', '.INF', '+.inf', '+.Inf', '+.INF']);
const NEG_INF_WORDS = new Set(['-.inf', '-.Inf', '-.INF']);

const YAML_STYLE_FLOAT = /^[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?$/;

const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;
const UINT64_MAX = (1n << 64n) - 1n;

/** strconv.ParseInt(plain, 0, 64): base-0 prefixes and leading-zero octal. */
function parseGoInt(text: string): bigint | null {
  const match = /^([+-]?)(.*)$/.exec(text);
  if (!match) return null;
  const sign = match[1] ?? '';
  const rest = match[2] ?? '';
  let digits: string;
  let base: number;
  if (/^0[xX][0-9a-fA-F]+$/.test(rest)) {
    digits = rest.slice(2);
    base = 16;
  } else if (/^0[oO][0-7]+$/.test(rest)) {
    digits = rest.slice(2);
    base = 8;
  } else if (/^0[bB][01]+$/.test(rest)) {
    digits = rest.slice(2);
    base = 2;
  } else if (/^0[0-7]+$/.test(rest)) {
    digits = rest;
    base = 8;
  } else if (/^[0-9]+$/.test(rest)) {
    digits = rest;
    base = 10;
  } else {
    return null;
  }
  const magnitude = BigInt(
    base === 10 ? digits : `${base === 16 ? '0x' : ''}${intToBase(digits, base)}`
  );
  const value = sign === '-' ? -magnitude : magnitude;
  if (value < INT64_MIN || value > INT64_MAX) return null;
  return value;
}

function intToBase(digits: string, base: number): string {
  // BigInt() only parses decimal or 0x-prefixed hex; convert via parse.
  let value = 0n;
  const radix = BigInt(base);
  for (const char of digits.toLowerCase()) {
    const digit = BigInt(parseInt(char, base));
    value = value * radix + digit;
  }
  return value.toString(10);
}

/** strconv.ParseUint(plain, 0, 64): no sign, uint64 ceiling. */
function parseGoUint(text: string): bigint | null {
  if (text.startsWith('-') || text.startsWith('+')) return null;
  const value = parseMagnitudeBase0(text);
  if (value === null || value > UINT64_MAX) return null;
  return value;
}

function parseMagnitudeBase0(rest: string): bigint | null {
  if (/^0[xX][0-9a-fA-F]+$/.test(rest)) return BigInt(`0x${rest.slice(2)}`);
  if (/^0[oO][0-7]+$/.test(rest)) return BigInt(`0o${rest.slice(2).toLowerCase()}`);
  if (/^0[bB][01]+$/.test(rest)) return BigInt(`0b${rest.slice(2)}`);
  if (/^0[0-7]+$/.test(rest)) {
    let value = 0n;
    for (const char of rest) value = value * 8n + BigInt(char.charCodeAt(0) - 48);
    return value;
  }
  if (/^[0-9]+$/.test(rest)) return BigInt(rest);
  return null;
}

function parseGoFloat(text: string): number | null {
  if (!YAML_STYLE_FLOAT.test(text)) return null;
  const value = Number(text);
  return Number.isNaN(value) ? null : value;
}

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** go-yaml parseTimestamp: four date/time formats with real calendar ranges. */
function isTimestampLike(value: string): boolean {
  if (!/^\d{4}-/.test(value)) return false;
  const dateOnly = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(value);
  const withZone =
    /^(\d{4})-(\d{1,2})-(\d{1,2})[Tt](\d{1,2}):(\d{1,2}):(\d{1,2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(
      value
    );
  const spaceNoZone = /^(\d{4})-(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{1,2}):(\d{1,2})(?:\.\d+)?$/.exec(
    value
  );
  const match = dateOnly ?? withZone ?? spaceNoZone;
  if (!match) return false;
  const year = Number(match[1]!);
  const month = Number(match[2]!);
  const day = Number(match[3]!);
  if (month < 1 || month > 12) return false;
  const days = DAYS_IN_MONTH[month - 1]! + (month === 2 && isLeapYear(year) ? 1 : 0);
  if (day < 1 || day > days) return false;
  if (dateOnly) return true;
  const hour = Number(match[4]!);
  const minute = Number(match[5]!);
  const second = Number(match[6]!);
  return hour <= 23 && minute <= 59 && second <= 59;
}

const RESOLVABLE_TAGS = new Set([
  '',
  '!!str',
  '!!bool',
  '!!int',
  '!!float',
  '!!null',
  '!!timestamp'
]);

function shortTag(tag: string): string {
  const prefix = 'tag:yaml.org,2002:';
  return tag.startsWith(prefix) ? `!!${tag.slice(prefix.length)}` : tag;
}

/**
 * go-yaml v3.0.5 resolve(): returns the tag the Go decoder would assign and
 * the normalized value. `explicit` is the tag written in the source ('' when
 * absent); quoted scalars pass quoted=true so they stay strings.
 */
function resolveScalar(raw: string, explicitTag: string, quoted: boolean): ResolvedScalar {
  const tag = shortTag(explicitTag);
  if (tag !== '' && !RESOLVABLE_TAGS.has(tag)) return { tag: 'other', value: raw };
  if (tag === '!!str') return { tag: 'str', value: raw };
  if (quoted && tag === '') return { tag: 'str', value: raw };

  const resolved = resolvePlain(raw, tag === '' || tag === '!!timestamp');
  if (tag === '' || tag === resolved.tag) return resolved;
  if (tag === '!!float' && resolved.tag === 'int') {
    return { tag: 'float', value: Number(resolved.value) };
  }
  // Go's decoder fails the document when an explicit tag cannot decode.
  return { tag: 'other', value: raw };
}

function resolvePlain(value: string, timestampAllowed: boolean): ResolvedScalar {
  if (value === '') return { tag: 'null', value: null };
  const hint = resolveHint(value);
  if (hint === 0) return { tag: 'str', value };
  if (NULL_WORDS.has(value)) return { tag: 'null', value: null };
  if (TRUE_WORDS.has(value)) return { tag: 'bool', value: true };
  if (FALSE_WORDS.has(value)) return { tag: 'bool', value: false };
  if (NAN_WORDS.has(value)) return { tag: 'float', value: Number.NaN };
  if (POS_INF_WORDS.has(value)) return { tag: 'float', value: Number.POSITIVE_INFINITY };
  if (NEG_INF_WORDS.has(value)) return { tag: 'float', value: Number.NEGATIVE_INFINITY };
  if (value === '<<') return { tag: 'merge', value: '<<' };
  switch (hint) {
    case 'M':
      return { tag: 'str', value };
    case '.': {
      const floatValue = parseLooseFloat(value);
      return floatValue === null ? { tag: 'str', value } : { tag: 'float', value: floatValue };
    }
    case 'D':
    case 'S': {
      if (timestampAllowed && isTimestampLike(value)) return { tag: 'timestamp', value };
      const plain = value.replace(/_/g, '');
      const intValue = parseGoInt(plain);
      if (intValue !== null) return { tag: 'int', value: intValue };
      const uintValue = parseGoUint(plain);
      if (uintValue !== null) return { tag: 'int', value: uintValue };
      const floatValue = parseGoFloat(plain);
      if (floatValue !== null) return { tag: 'float', value: floatValue };
      return { tag: 'str', value };
    }
    default:
      return { tag: 'str', value };
  }
}

function resolveHint(value: string): 'S' | 'D' | 'M' | '.' | 0 {
  const char = value[0]!;
  if (char === '+' || char === '-') return 'S';
  if (char >= '0' && char <= '9') return 'D';
  if ('yYnNtTfFoO~'.includes(char)) return 'M';
  if (char === '.') return '.';
  return 0;
}

/** strconv.ParseFloat for '.'-hinted values (Go also accepts hex floats; we do not). */
function parseLooseFloat(value: string): number | null {
  const plain = value.replace(/_/g, '');
  if (plain === '' || plain === '+' || plain === '-' || plain === '.') return null;
  const parsed = Number(plain);
  return Number.isNaN(parsed) ? null : parsed;
}

function normalizeScalarNode(node: Scalar, pointer: string): NormValue {
  const quoted = node.type !== 'PLAIN' && node.type !== undefined;
  const raw =
    typeof node.value === 'string' ? node.value : node.value === null ? '' : String(node.value);
  const explicit = typeof node.tag === 'string' ? node.tag : '';
  const resolved = resolveScalar(raw, explicit, quoted);
  switch (resolved.tag) {
    case 'null':
      return null;
    case 'str':
      return resolved.value as string;
    case 'bool':
      return resolved.value as boolean;
    case 'int':
      return resolved.value as bigint;
    case 'float':
      return resolved.value as number;
    default:
      issue(
        'PackageManifestMalformed',
        pointer,
        'implicit timestamps and custom YAML tags are forbidden'
      );
  }
}

function normalizeNode(node: unknown, pointer: string): NormValue {
  if (node === null || node === undefined) return null;
  if (isAlias(node)) {
    issue('PackageManifestAliasForbidden', pointer, 'YAML aliases and anchors are forbidden');
  }
  if (isMap(node)) {
    const map = node as YAMLMap;
    const result: NormObject = {};
    for (const pair of map.items) {
      const keyNode = pair.key;
      if (!isScalar(keyNode)) {
        issue('PackageManifestMalformed', pointer, 'mapping keys must be non-empty strings');
      }
      const keyRaw =
        typeof keyNode.value === 'string' ? keyNode.value : String(keyNode.value ?? '');
      const keyQuoted = keyNode.type !== 'PLAIN' && keyNode.type !== undefined;
      const keyTag = typeof keyNode.tag === 'string' ? keyNode.tag : '';
      const resolvedKey = resolveScalar(keyRaw, keyTag, keyQuoted);
      if (resolvedKey.tag !== 'str' || (resolvedKey.value as string).trim() === '') {
        issue('PackageManifestMalformed', pointer, 'mapping keys must be non-empty strings');
      }
      const key = resolvedKey.value as string;
      const childPointer = `${pointer}/${escapePointer(key)}`;
      if (key === '<<') {
        issue('PackageManifestAliasForbidden', childPointer, 'YAML merge keys are forbidden');
      }
      if (Object.hasOwn(result, key)) {
        issue('PackageManifestDuplicateField', childPointer, 'field is declared more than once');
      }
      result[key] = normalizeNode(pair.value, childPointer);
    }
    return result;
  }
  if (isSeq(node)) {
    const seq = node as YAMLSeq;
    const result: NormValue[] = [];
    for (let index = 0; index < seq.items.length; index += 1) {
      result.push(normalizeNode(seq.items[index], `${pointer}/${index}`));
    }
    return result;
  }
  if (isScalar(node)) {
    return normalizeScalarNode(node as Scalar, pointer);
  }
  issue('PackageManifestMalformed', pointer, 'unsupported YAML node');
}

// ---------------------------------------------------------------------------
// Canonical JSON (sorted keys, compact) and digest.
// ---------------------------------------------------------------------------

const textEncoder = new TextEncoder();

function compareUtf8(left: string, right: string): number {
  const a = textEncoder.encode(left);
  const b = textEncoder.encode(right);
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    if (a[index] !== b[index]) return a[index]! - b[index]!;
  }
  return a.length - b.length;
}

function canonicalize(value: NormValue): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'bigint') return value.toString(10);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      issue('PackageManifestMalformed', '/', 'manifest cannot be canonicalized');
    }
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const keys = Object.keys(value).sort(compareUtf8);
  const entries = keys.map((key) => `${JSON.stringify(key)}:${canonicalize(value[key]!)}`);
  return `{${entries.join(',')}}`;
}

// ---------------------------------------------------------------------------
// Contract shape decode: closed contract (unknown fields rejected), Go
// zero-value semantics for absent/null fields, type mismatch = malformed.
// ---------------------------------------------------------------------------

export interface RuntimeIdentity {
  uid: number;
  gid: number;
}

export interface PackageProbe {
  kind: string;
  path: string;
  timeoutSeconds: number;
}

export interface PackageEnvironmentVariable {
  name: string;
  source: string;
  value: string;
  binding: string;
}

export interface PackageProcessSpec {
  useImageDefaults: boolean;
  entrypoint: string[];
  arguments: string[];
  workingDirectory: string;
  environment: PackageEnvironmentVariable[];
}

export interface PackageImageSpec {
  ref: string;
}

export interface PackageServiceSpec {
  name: string;
  protocol: string;
  containerPort: number;
  primary: boolean;
  required: boolean;
  webSocket: boolean;
  readiness: PackageProbe;
  liveness: PackageProbe;
  transport: PackageProbe;
}

export interface PackageStorageSlot {
  slot: string;
  class: string;
  mountPath: string;
  owner: RuntimeIdentity;
  mode: number;
  writer: string;
  capacityMB: number;
  readOnly: boolean;
  atomicWriteRequired: boolean;
}

export interface PackageInitializationAction {
  id: string;
  kind: string;
  sourcePath: string;
  targetPaths: string[];
  revision: string;
}

export interface PackageModelEgressSpec {
  protocols: string[];
  bindingProfile: string;
  recommendedDefault: string;
  recommendedModels: string[];
}

export interface PackageOperatorConfigItem {
  name: string;
  type: string;
  required: boolean;
  default: string;
  sensitive: boolean;
  changeImpact: string;
}

export interface PackageConfigProjectionMapping {
  source: string;
  pointer: string;
  merge: string;
}

export interface PackageConfigProjectionTarget {
  name: string;
  contentTypes: string[];
  targetPath: string;
  format: string;
  strategy: string;
  mappings: PackageConfigProjectionMapping[];
}

export interface PackageInjectedFile {
  path: string;
  content: string;
  source: string;
}

export interface PackageConfigurationSpec {
  strategy: string;
  atomicWrite: boolean;
  changeImpact: string;
  sensitiveFields: string[];
}

export interface PackageLifecycleSpec {
  stopSignal: string;
  startupGraceSeconds: number;
  stopDeadlineSeconds: number;
  preserveDataOnRestart: boolean;
  preserveDataOnReplace: boolean;
  preserveDataOnRollback: boolean;
}

export interface PackageResourceRequirements {
  cpuUnits: number;
  memoryMB: number;
  pidsLimit: number;
  ephemeralStorageMB: number;
  shmSizeMB: number;
  openFilesSoftLimit: number;
  openFilesHardLimit: number;
}

export interface PackageSecurityRequirements {
  runAs: RuntimeIdentity;
  bootstrap: RuntimeIdentity | undefined;
  dropBeforeWorkload: boolean;
  noNewPrivileges: boolean;
  readOnlyRootFS: boolean;
  capabilityDrop: string[];
  capabilityAdd: string[];
  seccompProfile: string;
  userNamespace: boolean;
  additionalGroups: number[];
}

export interface PackageCompatibility {
  minPlatformVersion: string;
  maxPlatformVersion: string;
  dataSchemaVersion: string;
}

export interface PackageEnvironmentTarget {
  key: string;
  os: string;
  architecture: string;
  runtimeAPI: string;
  cgroupMode: string;
  dnsRequired: boolean;
  timezone: string;
  locale: string;
  filesystemFeatures: string[];
}

export interface PackageEnhancedSurface {
  serviceName: string;
  path: string;
}

export interface PackageEnhancedCapabilities {
  internalGateway?: PackageEnhancedSurface;
  runtimeInfo?: PackageEnhancedSurface;
  revisionAck?: PackageEnhancedSurface;
  applicationControl?: PackageEnhancedSurface;
}

export interface PackageManifestMetadata extends Omit<AssetLocalization, 'description'> {
  key: string;
  version: string;
  /** Present only in decoded historical v1 package documents. */
  displayName?: string;
  description: import('@keeco/contracts').AssetText;
}

export interface PackageSpec {
  image: PackageImageSpec;
  process: PackageProcessSpec;
  services: PackageServiceSpec[];
  storage: PackageStorageSlot[];
  initialization: PackageInitializationAction[];
  modelEgress: PackageModelEgressSpec;
  configuration: PackageConfigurationSpec;
  operatorConfig: PackageOperatorConfigItem[];
  configProjection: PackageConfigProjectionTarget[];
  injectedFiles: PackageInjectedFile[];
  lifecycle: PackageLifecycleSpec;
  resources: PackageResourceRequirements;
  security: PackageSecurityRequirements;
  compatibility: PackageCompatibility;
  environments: PackageEnvironmentTarget[];
  enhanced: PackageEnhancedCapabilities;
}

export interface PackageManifest {
  apiVersion: string;
  kind: string;
  metadata: PackageManifestMetadata;
  spec: PackageSpec;
}

class ShapeMismatch extends Error {
  constructor(
    readonly unknownField: string | null,
    detail: string
  ) {
    super(detail);
    this.name = 'ShapeMismatch';
  }
}

function shapeFail(detail: string): never {
  throw new ShapeMismatch(null, detail);
}

function unknownField(field: string): never {
  throw new ShapeMismatch(field, `json: unknown field "${field}"`);
}

type RawObject = { [key: string]: NormValue };

/** Case-insensitive key lookup (Go encoding/json fold-name matching). */
function foldEntries(object: RawObject, known: readonly string[]): Map<string, NormValue> {
  const byFold = new Map<string, string>();
  for (const key of known) byFold.set(key.toLowerCase(), key);
  const found = new Map<string, NormValue>();
  for (const [key, value] of Object.entries(object)) {
    const canonicalKey = byFold.get(key.toLowerCase());
    if (canonicalKey === undefined) unknownField(key);
    if (value !== null) found.set(canonicalKey, value);
  }
  return found;
}

function asObject(value: NormValue, what: string): RawObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    shapeFail(`json: cannot unmarshal into ${what}`);
  }
  return value as RawObject;
}

function asString(value: NormValue, what: string): string {
  if (typeof value !== 'string') shapeFail(`json: cannot unmarshal into ${what}`);
  return value;
}

function asBoolean(value: NormValue, what: string): boolean {
  if (typeof value !== 'boolean') shapeFail(`json: cannot unmarshal into ${what}`);
  return value;
}

function asInteger(value: NormValue, what: string): number {
  if (typeof value === 'bigint') {
    if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
      shapeFail(`json: cannot unmarshal out-of-range integer into ${what}`);
    }
    return Number(value);
  }
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  shapeFail(`json: cannot unmarshal into ${what}`);
}

function asArray(value: NormValue, what: string): NormValue[] {
  if (!Array.isArray(value)) shapeFail(`json: cannot unmarshal into ${what}`);
  return value;
}

function decodeIdentity(object: RawObject): RuntimeIdentity {
  const fields = foldEntries(object, ['uid', 'gid']);
  return {
    uid: fields.has('uid') ? asInteger(fields.get('uid')!, 'uid') : 0,
    gid: fields.has('gid') ? asInteger(fields.get('gid')!, 'gid') : 0
  };
}

function decodeProbe(value: NormValue | undefined): PackageProbe {
  if (value === undefined) return { kind: '', path: '', timeoutSeconds: 0 };
  const fields = foldEntries(asObject(value, 'probe'), ['kind', 'path', 'timeoutSeconds']);
  return {
    kind: fields.has('kind') ? asString(fields.get('kind')!, 'probe.kind') : '',
    path: fields.has('path') ? asString(fields.get('path')!, 'probe.path') : '',
    timeoutSeconds: fields.has('timeoutSeconds')
      ? asInteger(fields.get('timeoutSeconds')!, 'probe.timeoutSeconds')
      : 0
  };
}

function decodeEnvironmentVariable(value: NormValue): PackageEnvironmentVariable {
  const fields = foldEntries(asObject(value, 'environment variable'), [
    'name',
    'source',
    'value',
    'binding'
  ]);
  return {
    name: fields.has('name') ? asString(fields.get('name')!, 'environment.name') : '',
    source: fields.has('source') ? asString(fields.get('source')!, 'environment.source') : '',
    value: fields.has('value') ? asString(fields.get('value')!, 'environment.value') : '',
    binding: fields.has('binding') ? asString(fields.get('binding')!, 'environment.binding') : ''
  };
}

function decodeStringList(value: NormValue | undefined, what: string): string[] {
  if (value === undefined) return [];
  return asArray(value, what).map((item) => asString(item, what));
}

function decodeIntegerList(value: NormValue | undefined, what: string): number[] {
  if (value === undefined) return [];
  return asArray(value, what).map((item) => asInteger(item, what));
}

function decodeManifest(root: NormValue): PackageManifest {
  // Go: json null into a struct leaves the zero value without an error.
  const rootObject: RawObject = root === null ? {} : asObject(root, 'PackageManifest');
  const top = foldEntries(rootObject, ['apiVersion', 'kind', 'metadata', 'spec']);

  const metadataValue = top.has('metadata') ? asObject(top.get('metadata')!, 'metadata') : {};
  const metadata = foldEntries(metadataValue, [
    'key',
    'version',
    'displayName',
    'description',
    'name',
    'summary',
    'originalText',
    'i18n',
    'nameZh',
    'nameEn',
    'descriptionZh',
    'descriptionEn'
  ]);

  const specValue = top.has('spec') ? asObject(top.get('spec')!, 'spec') : {};
  const spec = foldEntries(specValue, [
    'image',
    'process',
    'services',
    'storage',
    'initialization',
    'modelEgress',
    'configuration',
    'operatorConfig',
    'configProjection',
    'injectedFiles',
    'injectedValues',
    'lifecycle',
    'resources',
    'security',
    'compatibility',
    'environments',
    'enhanced'
  ]);

  const imageValue = spec.has('image') ? asObject(spec.get('image')!, 'image') : {};
  const image = foldEntries(imageValue, ['ref']);

  const processValue = spec.has('process') ? asObject(spec.get('process')!, 'process') : {};
  const process = foldEntries(processValue, [
    'useImageDefaults',
    'entrypoint',
    'arguments',
    'workingDirectory',
    'environment'
  ]);

  const services = spec.has('services')
    ? asArray(spec.get('services')!, 'services').map((item) => {
        const fields = foldEntries(asObject(item, 'service'), [
          'name',
          'protocol',
          'containerPort',
          'primary',
          'required',
          'webSocket',
          'readiness',
          'liveness',
          'transport'
        ]);
        return {
          name: fields.has('name') ? asString(fields.get('name')!, 'service.name') : '',
          protocol: fields.has('protocol')
            ? asString(fields.get('protocol')!, 'service.protocol')
            : '',
          containerPort: fields.has('containerPort')
            ? asInteger(fields.get('containerPort')!, 'service.containerPort')
            : 0,
          primary: fields.has('primary')
            ? asBoolean(fields.get('primary')!, 'service.primary')
            : false,
          required: fields.has('required')
            ? asBoolean(fields.get('required')!, 'service.required')
            : false,
          webSocket: fields.has('webSocket')
            ? asBoolean(fields.get('webSocket')!, 'service.webSocket')
            : false,
          readiness: decodeProbe(fields.get('readiness')),
          liveness: decodeProbe(fields.get('liveness')),
          transport: decodeProbe(fields.get('transport'))
        };
      })
    : [];

  const storage = spec.has('storage')
    ? asArray(spec.get('storage')!, 'storage').map((item) => {
        const fields = foldEntries(asObject(item, 'storage slot'), [
          'slot',
          'class',
          'mountPath',
          'owner',
          'mode',
          'writer',
          'capacityMB',
          'readOnly',
          'atomicWriteRequired'
        ]);
        return {
          slot: fields.has('slot') ? asString(fields.get('slot')!, 'storage.slot') : '',
          class: fields.has('class') ? asString(fields.get('class')!, 'storage.class') : '',
          mountPath: fields.has('mountPath')
            ? asString(fields.get('mountPath')!, 'storage.mountPath')
            : '',
          owner: fields.has('owner')
            ? decodeIdentity(asObject(fields.get('owner')!, 'storage.owner'))
            : { uid: 0, gid: 0 },
          mode: fields.has('mode') ? asInteger(fields.get('mode')!, 'storage.mode') : 0,
          writer: fields.has('writer') ? asString(fields.get('writer')!, 'storage.writer') : '',
          capacityMB: fields.has('capacityMB')
            ? asInteger(fields.get('capacityMB')!, 'storage.capacityMB')
            : 0,
          readOnly: fields.has('readOnly')
            ? asBoolean(fields.get('readOnly')!, 'storage.readOnly')
            : false,
          atomicWriteRequired: fields.has('atomicWriteRequired')
            ? asBoolean(fields.get('atomicWriteRequired')!, 'storage.atomicWriteRequired')
            : false
        };
      })
    : [];

  const initialization = spec.has('initialization')
    ? asArray(spec.get('initialization')!, 'initialization').map((item) => {
        const fields = foldEntries(asObject(item, 'initialization action'), [
          'id',
          'kind',
          'sourcePath',
          'targetPaths',
          'revision'
        ]);
        return {
          id: fields.has('id') ? asString(fields.get('id')!, 'initialization.id') : '',
          kind: fields.has('kind') ? asString(fields.get('kind')!, 'initialization.kind') : '',
          sourcePath: fields.has('sourcePath')
            ? asString(fields.get('sourcePath')!, 'initialization.sourcePath')
            : '',
          targetPaths: decodeStringList(fields.get('targetPaths'), 'initialization.targetPaths'),
          revision: fields.has('revision')
            ? asString(fields.get('revision')!, 'initialization.revision')
            : ''
        };
      })
    : [];

  const modelEgressValue = spec.has('modelEgress')
    ? asObject(spec.get('modelEgress')!, 'modelEgress')
    : {};
  const modelEgress = foldEntries(modelEgressValue, [
    'protocols',
    'bindingProfile',
    'recommendedDefault',
    'recommendedModels'
  ]);

  const configurationValue = spec.has('configuration')
    ? asObject(spec.get('configuration')!, 'configuration')
    : {};
  const configuration = foldEntries(configurationValue, [
    'strategy',
    'atomicWrite',
    'changeImpact',
    'sensitiveFields'
  ]);

  const operatorConfig = spec.has('operatorConfig')
    ? asArray(spec.get('operatorConfig')!, 'operatorConfig').map((item) => {
        const fields = foldEntries(asObject(item, 'operatorConfig item'), [
          'name',
          'type',
          'required',
          'default',
          'sensitive',
          'changeImpact'
        ]);
        return {
          name: fields.has('name') ? asString(fields.get('name')!, 'operatorConfig.name') : '',
          type: fields.has('type') ? asString(fields.get('type')!, 'operatorConfig.type') : '',
          required: fields.has('required')
            ? asBoolean(fields.get('required')!, 'operatorConfig.required')
            : false,
          default: fields.has('default')
            ? asString(fields.get('default')!, 'operatorConfig.default')
            : '',
          sensitive: fields.has('sensitive')
            ? asBoolean(fields.get('sensitive')!, 'operatorConfig.sensitive')
            : false,
          changeImpact: fields.has('changeImpact')
            ? asString(fields.get('changeImpact')!, 'operatorConfig.changeImpact')
            : ''
        };
      })
    : [];

  const configProjection = spec.has('configProjection')
    ? asArray(spec.get('configProjection')!, 'configProjection').map((item) => {
        const fields = foldEntries(asObject(item, 'configProjection target'), [
          'name',
          'contentTypes',
          'targetPath',
          'format',
          'strategy',
          'mappings'
        ]);
        const mappings = fields.has('mappings')
          ? asArray(fields.get('mappings')!, 'configProjection.mappings').map((mapping) => {
              const mappingFields = foldEntries(asObject(mapping, 'configProjection mapping'), [
                'source',
                'pointer',
                'merge'
              ]);
              return {
                source: mappingFields.has('source')
                  ? asString(mappingFields.get('source')!, 'mapping.source')
                  : '',
                pointer: mappingFields.has('pointer')
                  ? asString(mappingFields.get('pointer')!, 'mapping.pointer')
                  : '',
                merge: mappingFields.has('merge')
                  ? asString(mappingFields.get('merge')!, 'mapping.merge')
                  : ''
              };
            })
          : [];
        return {
          name: fields.has('name') ? asString(fields.get('name')!, 'configProjection.name') : '',
          contentTypes: decodeStringList(
            fields.get('contentTypes'),
            'configProjection.contentTypes'
          ),
          targetPath: fields.has('targetPath')
            ? asString(fields.get('targetPath')!, 'configProjection.targetPath')
            : '',
          format: fields.has('format')
            ? asString(fields.get('format')!, 'configProjection.format')
            : '',
          strategy: fields.has('strategy')
            ? asString(fields.get('strategy')!, 'configProjection.strategy')
            : '',
          mappings
        };
      })
    : [];

  const injectedFiles = spec.has('injectedFiles')
    ? asArray(spec.get('injectedFiles')!, 'injectedFiles').map((item) => {
        const fields = foldEntries(asObject(item, 'injected file'), ['path', 'content', 'source']);
        return {
          path: fields.has('path') ? asString(fields.get('path')!, 'injectedFiles.path') : '',
          content: fields.has('content')
            ? asString(fields.get('content')!, 'injectedFiles.content')
            : '',
          source: fields.has('source')
            ? asString(fields.get('source')!, 'injectedFiles.source')
            : ''
        };
      })
    : [];

  const lifecycleValue = spec.has('lifecycle') ? asObject(spec.get('lifecycle')!, 'lifecycle') : {};
  const lifecycle = foldEntries(lifecycleValue, [
    'stopSignal',
    'startupGraceSeconds',
    'stopDeadlineSeconds',
    'preserveDataOnRestart',
    'preserveDataOnReplace',
    'preserveDataOnRollback'
  ]);

  const resourcesValue = spec.has('resources') ? asObject(spec.get('resources')!, 'resources') : {};
  const resources = foldEntries(resourcesValue, [
    'cpuUnits',
    'memoryMB',
    'pidsLimit',
    'ephemeralStorageMB',
    'shmSizeMB',
    'openFilesSoftLimit',
    'openFilesHardLimit'
  ]);

  const securityValue = spec.has('security') ? asObject(spec.get('security')!, 'security') : {};
  const security = foldEntries(securityValue, [
    'runAs',
    'bootstrap',
    'dropBeforeWorkload',
    'noNewPrivileges',
    'readOnlyRootFS',
    'capabilityDrop',
    'capabilityAdd',
    'seccompProfile',
    'userNamespace',
    'additionalGroups'
  ]);

  const compatibilityValue = spec.has('compatibility')
    ? asObject(spec.get('compatibility')!, 'compatibility')
    : {};
  const compatibility = foldEntries(compatibilityValue, [
    'minPlatformVersion',
    'maxPlatformVersion',
    'dataSchemaVersion'
  ]);

  const environments = spec.has('environments')
    ? asArray(spec.get('environments')!, 'environments').map((item) => {
        const fields = foldEntries(asObject(item, 'environment target'), [
          'key',
          'os',
          'architecture',
          'runtimeAPI',
          'cgroupMode',
          'dnsRequired',
          'timezone',
          'locale',
          'filesystemFeatures'
        ]);
        return {
          key: fields.has('key') ? asString(fields.get('key')!, 'environment.key') : '',
          os: fields.has('os') ? asString(fields.get('os')!, 'environment.os') : '',
          architecture: fields.has('architecture')
            ? asString(fields.get('architecture')!, 'environment.architecture')
            : '',
          runtimeAPI: fields.has('runtimeAPI')
            ? asString(fields.get('runtimeAPI')!, 'environment.runtimeAPI')
            : '',
          cgroupMode: fields.has('cgroupMode')
            ? asString(fields.get('cgroupMode')!, 'environment.cgroupMode')
            : '',
          dnsRequired: fields.has('dnsRequired')
            ? asBoolean(fields.get('dnsRequired')!, 'environment.dnsRequired')
            : false,
          timezone: fields.has('timezone')
            ? asString(fields.get('timezone')!, 'environment.timezone')
            : '',
          locale: fields.has('locale') ? asString(fields.get('locale')!, 'environment.locale') : '',
          filesystemFeatures: decodeStringList(
            fields.get('filesystemFeatures'),
            'environment.filesystemFeatures'
          )
        };
      })
    : [];

  const enhanced: PackageEnhancedCapabilities = {};
  if (spec.has('enhanced')) {
    const enhancedFields = foldEntries(asObject(spec.get('enhanced')!, 'enhanced'), [
      'internalGateway',
      'runtimeInfo',
      'revisionAck',
      'applicationControl'
    ]);
    for (const surface of [
      'internalGateway',
      'runtimeInfo',
      'revisionAck',
      'applicationControl'
    ] as const) {
      if (!enhancedFields.has(surface)) continue;
      const surfaceFields = foldEntries(asObject(enhancedFields.get(surface)!, surface), [
        'serviceName',
        'path'
      ]);
      enhanced[surface] = {
        serviceName: surfaceFields.has('serviceName')
          ? asString(surfaceFields.get('serviceName')!, `${surface}.serviceName`)
          : '',
        path: surfaceFields.has('path')
          ? asString(surfaceFields.get('path')!, `${surface}.path`)
          : ''
      };
    }
  }

  // spec.injectedValues is a string map in the Go contract; kept for the
  // closed-contract check (it is decoded but not used by validation).
  if (spec.has('injectedValues')) {
    const values = asObject(spec.get('injectedValues')!, 'injectedValues');
    for (const entry of Object.values(values)) asString(entry, 'injectedValues');
  }

  return {
    apiVersion: top.has('apiVersion') ? asString(top.get('apiVersion')!, 'apiVersion') : '',
    kind: top.has('kind') ? asString(top.get('kind')!, 'kind') : '',
    metadata: {
      ...historicalAssetLocalization(Object.fromEntries(metadata)),
      ...(typeof metadata.get('name') === 'string'
        ? { name: asString(metadata.get('name')!, 'metadata.name') }
        : {}),
      key: metadata.has('key') ? asString(metadata.get('key')!, 'metadata.key') : '',
      version: metadata.has('version')
        ? asString(metadata.get('version')!, 'metadata.version')
        : '',
      ...(metadata.has('name')
        ? {}
        : {
            displayName: metadata.has('displayName')
              ? asString(metadata.get('displayName')!, 'metadata.displayName')
              : ''
          }),
      description:
        historicalAssetLocalization(Object.fromEntries(metadata)).description ??
        (metadata.has('description')
          ? typeof metadata.get('description') === 'string'
            ? asString(metadata.get('description')!, 'metadata.description')
            : ''
          : '')
    },
    spec: {
      image: { ref: image.has('ref') ? asString(image.get('ref')!, 'image.ref') : '' },
      process: {
        useImageDefaults: process.has('useImageDefaults')
          ? asBoolean(process.get('useImageDefaults')!, 'process.useImageDefaults')
          : false,
        entrypoint: decodeStringList(process.get('entrypoint'), 'process.entrypoint'),
        arguments: decodeStringList(process.get('arguments'), 'process.arguments'),
        workingDirectory: process.has('workingDirectory')
          ? asString(process.get('workingDirectory')!, 'process.workingDirectory')
          : '',
        environment: process.has('environment')
          ? asArray(process.get('environment')!, 'process.environment').map(
              decodeEnvironmentVariable
            )
          : []
      },
      services,
      storage,
      initialization,
      modelEgress: {
        protocols: decodeStringList(modelEgress.get('protocols'), 'modelEgress.protocols'),
        bindingProfile: modelEgress.has('bindingProfile')
          ? asString(modelEgress.get('bindingProfile')!, 'modelEgress.bindingProfile')
          : '',
        recommendedDefault: modelEgress.has('recommendedDefault')
          ? asString(modelEgress.get('recommendedDefault')!, 'modelEgress.recommendedDefault')
          : '',
        recommendedModels: decodeStringList(
          modelEgress.get('recommendedModels'),
          'modelEgress.recommendedModels'
        )
      },
      configuration: {
        strategy: configuration.has('strategy')
          ? asString(configuration.get('strategy')!, 'configuration.strategy')
          : '',
        atomicWrite: configuration.has('atomicWrite')
          ? asBoolean(configuration.get('atomicWrite')!, 'configuration.atomicWrite')
          : false,
        changeImpact: configuration.has('changeImpact')
          ? asString(configuration.get('changeImpact')!, 'configuration.changeImpact')
          : '',
        sensitiveFields: decodeStringList(
          configuration.get('sensitiveFields'),
          'configuration.sensitiveFields'
        )
      },
      operatorConfig,
      configProjection,
      injectedFiles,
      lifecycle: {
        stopSignal: lifecycle.has('stopSignal')
          ? asString(lifecycle.get('stopSignal')!, 'lifecycle.stopSignal')
          : '',
        startupGraceSeconds: lifecycle.has('startupGraceSeconds')
          ? asInteger(lifecycle.get('startupGraceSeconds')!, 'lifecycle.startupGraceSeconds')
          : 0,
        stopDeadlineSeconds: lifecycle.has('stopDeadlineSeconds')
          ? asInteger(lifecycle.get('stopDeadlineSeconds')!, 'lifecycle.stopDeadlineSeconds')
          : 0,
        preserveDataOnRestart: lifecycle.has('preserveDataOnRestart')
          ? asBoolean(lifecycle.get('preserveDataOnRestart')!, 'lifecycle.preserveDataOnRestart')
          : false,
        preserveDataOnReplace: lifecycle.has('preserveDataOnReplace')
          ? asBoolean(lifecycle.get('preserveDataOnReplace')!, 'lifecycle.preserveDataOnReplace')
          : false,
        preserveDataOnRollback: lifecycle.has('preserveDataOnRollback')
          ? asBoolean(lifecycle.get('preserveDataOnRollback')!, 'lifecycle.preserveDataOnRollback')
          : false
      },
      resources: {
        cpuUnits: resources.has('cpuUnits')
          ? asInteger(resources.get('cpuUnits')!, 'resources.cpuUnits')
          : 0,
        memoryMB: resources.has('memoryMB')
          ? asInteger(resources.get('memoryMB')!, 'resources.memoryMB')
          : 0,
        pidsLimit: resources.has('pidsLimit')
          ? asInteger(resources.get('pidsLimit')!, 'resources.pidsLimit')
          : 0,
        ephemeralStorageMB: resources.has('ephemeralStorageMB')
          ? asInteger(resources.get('ephemeralStorageMB')!, 'resources.ephemeralStorageMB')
          : 0,
        shmSizeMB: resources.has('shmSizeMB')
          ? asInteger(resources.get('shmSizeMB')!, 'resources.shmSizeMB')
          : 0,
        openFilesSoftLimit: resources.has('openFilesSoftLimit')
          ? asInteger(resources.get('openFilesSoftLimit')!, 'resources.openFilesSoftLimit')
          : 0,
        openFilesHardLimit: resources.has('openFilesHardLimit')
          ? asInteger(resources.get('openFilesHardLimit')!, 'resources.openFilesHardLimit')
          : 0
      },
      security: {
        runAs: security.has('runAs')
          ? decodeIdentity(asObject(security.get('runAs')!, 'security.runAs'))
          : { uid: 0, gid: 0 },
        bootstrap: security.has('bootstrap')
          ? decodeIdentity(asObject(security.get('bootstrap')!, 'security.bootstrap'))
          : undefined,
        dropBeforeWorkload: security.has('dropBeforeWorkload')
          ? asBoolean(security.get('dropBeforeWorkload')!, 'security.dropBeforeWorkload')
          : false,
        noNewPrivileges: security.has('noNewPrivileges')
          ? asBoolean(security.get('noNewPrivileges')!, 'security.noNewPrivileges')
          : false,
        readOnlyRootFS: security.has('readOnlyRootFS')
          ? asBoolean(security.get('readOnlyRootFS')!, 'security.readOnlyRootFS')
          : false,
        capabilityDrop: decodeStringList(security.get('capabilityDrop'), 'security.capabilityDrop'),
        capabilityAdd: decodeStringList(security.get('capabilityAdd'), 'security.capabilityAdd'),
        seccompProfile: security.has('seccompProfile')
          ? asString(security.get('seccompProfile')!, 'security.seccompProfile')
          : '',
        userNamespace: security.has('userNamespace')
          ? asBoolean(security.get('userNamespace')!, 'security.userNamespace')
          : false,
        additionalGroups: decodeIntegerList(
          security.get('additionalGroups'),
          'security.additionalGroups'
        )
      },
      compatibility: {
        minPlatformVersion: compatibility.has('minPlatformVersion')
          ? asString(compatibility.get('minPlatformVersion')!, 'compatibility.minPlatformVersion')
          : '',
        maxPlatformVersion: compatibility.has('maxPlatformVersion')
          ? asString(compatibility.get('maxPlatformVersion')!, 'compatibility.maxPlatformVersion')
          : '',
        dataSchemaVersion: compatibility.has('dataSchemaVersion')
          ? asString(compatibility.get('dataSchemaVersion')!, 'compatibility.dataSchemaVersion')
          : ''
      },
      environments,
      enhanced
    }
  };
}

// ---------------------------------------------------------------------------
// Admissibility validation (legacy sandbox/domain/package_validation.go).
// ---------------------------------------------------------------------------

const PACKAGE_KEY_PATTERN = /^[a-z0-9](?:[a-z0-9.-]{0,61}[a-z0-9])?$/;
const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/;
const NAME_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;
const ENVIRONMENT_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;
const IMMUTABLE_IMAGE_REF = /^[a-z0-9][a-z0-9._:/-]*@sha256:[0-9a-f]{64}$/;
const MAX_PLATFORM_RANGE = /^[0-9]+\.x$/;
const INJECTED_PLACEHOLDER = /\{\{\s*\.Values\.([A-Za-z_][A-Za-z0-9._-]*)\s*\}\}/g;
const AGENT_VALUE_KEY = /^agent\.[A-Za-z][A-Za-z0-9]*$/;

const MODEL_EGRESS_SLOTS = new Set(['baseURL', 'apiKey', 'defaultModel']);
const CONFIG_PROJECTION_SOURCES = new Set([
  'exchange.modelsProvider',
  'exchange.defaultModel',
  'exchange.providerDefaultModel',
  'exchange.runtimeControlToken',
  'exchange.plugins',
  'exchange.gatewayBaseUrl',
  'exchange.modelGatewayToken',
  'systemService.pluginEgressURL',
  'literal.managedMode',
  'literal.emptyObject'
]);
const CONFIG_CONTENT_TYPES = new Set(['environment', 'mcp', 'plugin', 'skill', 'hook']);
const ALLOWED_CAPABILITY_ADD = new Set(['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETUID', 'SETGID']);

function invalid(code: PackageValidationCode, path: string, message: string): never {
  issue(code, path, message);
}

/** Go path.Clean for slash-separated paths. */
function cleanPath(value: string): string {
  if (value === '') return '.';
  const absolute = value.startsWith('/');
  const parts: string[] = [];
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') {
        parts.pop();
      } else if (!absolute) {
        parts.push('..');
      }
      continue;
    }
    parts.push(segment);
  }
  const joined = parts.join('/');
  if (absolute) return joined === '' ? '/' : `/${joined}`;
  return joined === '' ? '.' : joined;
}

function safeAbsolutePath(value: string): boolean {
  return (
    value !== '' &&
    value.startsWith('/') &&
    value !== '/' &&
    cleanPath(value) === value &&
    !value.includes('\\')
  );
}

function safeHTTPPath(value: string): boolean {
  return (
    value !== '' && value.startsWith('/') && cleanPath(value) === value && !value.includes('\\')
  );
}

function sensitiveEnvironmentName(value: string): boolean {
  const normalized = value.toLowerCase().replace(/[_\-.]/g, '');
  return ['apikey', 'token', 'secret', 'password', 'credential', 'authorization'].some((marker) =>
    normalized.includes(marker)
  );
}

function storageForPath(
  storage: ReadonlyMap<string, PackageStorageSlot>,
  target: string
): PackageStorageSlot | undefined {
  const keys = [...storage.keys()].sort();
  for (const key of keys) {
    const slot = storage.get(key)!;
    if (target === slot.mountPath || target.startsWith(`${slot.mountPath}/`)) return slot;
  }
  return undefined;
}

function containsFold(items: readonly string[], want: string): boolean {
  return items.some((item) => item.toLowerCase() === want.toLowerCase());
}

function validateImage(image: PackageImageSpec): void {
  const value = image.ref.trim();
  if (value === '') {
    invalid('PackageFieldRequired', '/spec/image/ref', 'immutable OCI image reference is required');
  }
  if (!IMMUTABLE_IMAGE_REF.test(value) || value.endsWith(`@sha256:${'0'.repeat(64)}`)) {
    invalid(
      'PackageImageDigestRequired',
      '/spec/image/ref',
      'only a valid sha256 image digest is admissible'
    );
  }
}

function validateProcess(process: PackageProcessSpec): void {
  if (!process.useImageDefaults && process.entrypoint.length === 0) {
    invalid(
      'PackageFieldRequired',
      '/spec/process/entrypoint',
      'entrypoint is required when image defaults are disabled'
    );
  }
  if (process.useImageDefaults && process.entrypoint.length > 0) {
    invalid(
      'PackageValueInvalid',
      '/spec/process/entrypoint',
      'entrypoint cannot override image defaults'
    );
  }
  if (process.workingDirectory !== '' && !safeAbsolutePath(process.workingDirectory)) {
    invalid(
      'PackageUnsafePath',
      '/spec/process/workingDirectory',
      'working directory must be an absolute normalized non-root path'
    );
  }
  const seen = new Set<string>();
  process.environment.forEach((variable, index) => {
    const fieldPath = `/spec/process/environment/${index}`;
    if (!ENVIRONMENT_NAME_PATTERN.test(variable.name)) {
      invalid('PackageValueInvalid', `${fieldPath}/name`, 'environment name is invalid');
    }
    if (seen.has(variable.name)) {
      invalid('PackageDuplicateName', `${fieldPath}/name`, 'environment names must be unique');
    }
    seen.add(variable.name);
    switch (variable.source) {
      case 'literal':
        if (sensitiveEnvironmentName(variable.name)) {
          invalid(
            'PackageSecretDisclosure',
            fieldPath,
            'credential-shaped environment variables cannot contain literal values'
          );
        }
        if (variable.binding !== '') {
          invalid(
            'PackageValueInvalid',
            `${fieldPath}/binding`,
            'literal variables cannot declare a binding'
          );
        }
        break;
      case 'systemService':
      case 'managedProjection':
        if (variable.binding.trim() === '' || variable.value !== '') {
          invalid(
            'PackageSecretDisclosure',
            fieldPath,
            'bound variables require a reference and cannot carry a literal value'
          );
        }
        break;
      case 'modelEgress':
        if (!MODEL_EGRESS_SLOTS.has(variable.binding.trim()) || variable.value !== '') {
          invalid(
            'PackageValueInvalid',
            `${fieldPath}/binding`,
            'model egress binding must be baseURL, apiKey, or defaultModel'
          );
        }
        break;
      default:
        invalid(
          'PackageValueInvalid',
          `${fieldPath}/source`,
          'environment source is not supported'
        );
    }
  });
}

function validateProbe(probe: PackageProbe, fieldPath: string): void {
  if (probe.kind === '') return;
  switch (probe.kind) {
    case 'http':
    case 'websocket':
      if (!safeHTTPPath(probe.path)) {
        invalid(
          'PackageUnsafePath',
          `${fieldPath}/path`,
          'HTTP and WebSocket probes require a normalized absolute path'
        );
      }
      break;
    case 'tcp':
      if (probe.path !== '') {
        invalid('PackageValueInvalid', `${fieldPath}/path`, 'TCP probes do not use an HTTP path');
      }
      break;
    default:
      invalid('PackageValueInvalid', `${fieldPath}/kind`, 'probe kind is not supported');
  }
  if (probe.timeoutSeconds < 1 || probe.timeoutSeconds > 60) {
    invalid(
      'PackageValueInvalid',
      `${fieldPath}/timeoutSeconds`,
      'probe timeout must be between 1 and 60 seconds'
    );
  }
}

function validateServices(items: readonly PackageServiceSpec[]): Map<string, PackageServiceSpec> {
  if (items.length === 0) {
    invalid('PackageFieldRequired', '/spec/services', 'at least one named service is required');
  }
  const seen = new Map<string, PackageServiceSpec>();
  let primary = 0;
  items.forEach((service, index) => {
    const fieldPath = `/spec/services/${index}`;
    if (!NAME_PATTERN.test(service.name)) {
      invalid('PackageValueInvalid', `${fieldPath}/name`, 'service name is invalid');
    }
    if (seen.has(service.name)) {
      invalid('PackageDuplicateName', `${fieldPath}/name`, 'service names must be unique');
    }
    if (service.protocol !== 'http' && service.protocol !== 'tcp') {
      invalid(
        'PackageValueInvalid',
        `${fieldPath}/protocol`,
        'service protocol must be http or tcp'
      );
    }
    if (service.containerPort < 1 || service.containerPort > 65535) {
      invalid(
        'PackageValueInvalid',
        `${fieldPath}/containerPort`,
        'container port is outside 1..65535'
      );
    }
    if (service.primary) primary += 1;
    if (service.required && service.readiness.kind === '') {
      invalid(
        'PackageProbeRequired',
        `${fieldPath}/readiness`,
        'required services need readiness evidence'
      );
    }
    validateProbe(service.readiness, `${fieldPath}/readiness`);
    validateProbe(service.liveness, `${fieldPath}/liveness`);
    validateProbe(service.transport, `${fieldPath}/transport`);
    if (service.webSocket && service.transport.kind !== 'websocket') {
      invalid(
        'PackageProbeRequired',
        `${fieldPath}/transport`,
        'websocket service requires a websocket transport probe'
      );
    }
    seen.set(service.name, service);
  });
  if (primary !== 1) {
    invalid('PackageValueInvalid', '/spec/services', 'exactly one primary service is required');
  }
  return seen;
}

function validateStorage(items: readonly PackageStorageSlot[]): Map<string, PackageStorageSlot> {
  const seenSlots = new Map<string, PackageStorageSlot>();
  const seenPaths = new Set<string>();
  items.forEach((slot, index) => {
    const fieldPath = `/spec/storage/${index}`;
    if (!NAME_PATTERN.test(slot.slot)) {
      invalid('PackageValueInvalid', `${fieldPath}/slot`, 'storage slot name is invalid');
    }
    if (seenSlots.has(slot.slot)) {
      invalid('PackageDuplicateName', `${fieldPath}/slot`, 'storage slot names must be unique');
    }
    if (!safeAbsolutePath(slot.mountPath)) {
      invalid(
        'PackageUnsafePath',
        `${fieldPath}/mountPath`,
        'mount path must be absolute, normalized, and non-root'
      );
    }
    if (seenPaths.has(slot.mountPath)) {
      invalid(
        'PackageDuplicateName',
        `${fieldPath}/mountPath`,
        'storage mount paths must be unique'
      );
    }
    if (slot.owner.uid <= 0) {
      invalid(
        'PackageUnsafeIdentity',
        `${fieldPath}/owner/uid`,
        'storage owner UID must be non-root'
      );
    }
    if (slot.owner.gid <= 0) {
      invalid(
        'PackageUnsafeIdentity',
        `${fieldPath}/owner/gid`,
        'storage owner GID must be non-root'
      );
    }
    if (slot.mode === 0 || slot.mode > 0o777 || (slot.mode & 0o002) !== 0) {
      invalid(
        'PackageUnsafeMode',
        `${fieldPath}/mode`,
        'mode must be a non-world-writable POSIX permission'
      );
    }
    switch (slot.class) {
      case 'persistent':
        if (
          slot.writer !== 'workload' ||
          slot.readOnly ||
          slot.capacityMB <= 0 ||
          !slot.atomicWriteRequired
        ) {
          invalid(
            'PackageWriteAuthorityConflict',
            fieldPath,
            'persistent storage requires one workload writer, capacity, and atomic-write semantics'
          );
        }
        break;
      case 'managedProjection':
      case 'secretProjection':
        if (slot.writer !== 'platform' || !slot.readOnly) {
          invalid(
            'PackageWriteAuthorityConflict',
            `${fieldPath}/writer`,
            'platform projections must be platform-written and workload-read-only'
          );
        }
        break;
      case 'ephemeral':
        if (slot.writer !== 'workload' && slot.writer !== 'none') {
          invalid(
            'PackageWriteAuthorityConflict',
            `${fieldPath}/writer`,
            'ephemeral storage writer is invalid'
          );
        }
        break;
      default:
        invalid('PackageValueInvalid', `${fieldPath}/class`, 'storage class is not supported');
    }
    seenSlots.set(slot.slot, slot);
    seenPaths.add(slot.mountPath);
  });
  return seenSlots;
}

function validateInitialization(
  actions: readonly PackageInitializationAction[],
  storage: ReadonlyMap<string, PackageStorageSlot>
): void {
  const seen = new Set<string>();
  actions.forEach((action, index) => {
    const fieldPath = `/spec/initialization/${index}`;
    if (!NAME_PATTERN.test(action.id)) {
      invalid('PackageValueInvalid', `${fieldPath}/id`, 'initialization id is invalid');
    }
    if (seen.has(action.id)) {
      invalid('PackageDuplicateName', `${fieldPath}/id`, 'initialization ids must be unique');
    }
    seen.add(action.id);
    switch (action.kind) {
      case 'ensureDirectories':
      case 'copyIfAbsent':
      case 'managedProjection':
      case 'dataMigration':
        break;
      default:
        invalid(
          'PackageUnsafeInitialization',
          `${fieldPath}/kind`,
          'only structured idempotent initialization is allowed'
        );
    }
    if (action.revision.trim() === '') {
      invalid(
        'PackageFieldRequired',
        `${fieldPath}/revision`,
        'initialization revision is required'
      );
    }
    if (action.targetPaths.length === 0) {
      invalid(
        'PackageFieldRequired',
        `${fieldPath}/targetPaths`,
        'initialization must declare target paths'
      );
    }
    action.targetPaths.forEach((target, pathIndex) => {
      if (!safeAbsolutePath(target)) {
        invalid(
          'PackageUnsafePath',
          `${fieldPath}/targetPaths/${pathIndex}`,
          'initialization target must be an absolute normalized non-root path'
        );
      }
      const slot = storageForPath(storage, target);
      if (!slot) {
        invalid(
          'PackageUnsafePath',
          `${fieldPath}/targetPaths/${pathIndex}`,
          'initialization target must belong to a declared storage slot'
        );
      }
      if (
        action.kind === 'managedProjection' &&
        slot.class !== 'managedProjection' &&
        slot.class !== 'secretProjection'
      ) {
        invalid(
          'PackageWriteAuthorityConflict',
          `${fieldPath}/kind`,
          'managed projection initialization needs a platform-owned projection slot'
        );
      }
    });
    if (action.sourcePath !== '' && !safeAbsolutePath(action.sourcePath)) {
      invalid(
        'PackageUnsafePath',
        `${fieldPath}/sourcePath`,
        'copy source must be a normalized image path'
      );
    }
  });
}

function validateModelEgress(model: PackageModelEgressSpec): void {
  if (model.protocols.length === 0) {
    if (model.bindingProfile !== '') {
      invalid(
        'PackageValueInvalid',
        '/spec/modelEgress/bindingProfile',
        'binding profile requires at least one protocol'
      );
    }
    if (model.recommendedDefault.trim() !== '' || model.recommendedModels.length !== 0) {
      invalid(
        'PackageValueInvalid',
        '/spec/modelEgress/recommendedModels',
        'model recommendations require at least one protocol'
      );
    }
    return;
  }
  if (model.bindingProfile.trim() === '') {
    invalid(
      'PackageFieldRequired',
      '/spec/modelEgress/bindingProfile',
      'model egress protocols require a platform binding profile'
    );
  }
  const seen = new Set<string>();
  model.protocols.forEach((protocol, index) => {
    if (protocol !== 'openai' && protocol !== 'anthropic' && protocol !== 'gemini') {
      invalid(
        'PackageValueInvalid',
        `/spec/modelEgress/protocols/${index}`,
        'model egress protocol is unsupported'
      );
    }
    if (seen.has(protocol)) {
      invalid(
        'PackageDuplicateName',
        `/spec/modelEgress/protocols/${index}`,
        'model egress protocols must be unique'
      );
    }
    seen.add(protocol);
  });
  const recommended = new Set<string>();
  model.recommendedModels.forEach((modelId, index) => {
    const value = modelId.trim();
    if (value === '' || value.length > 256) {
      invalid(
        'PackageValueInvalid',
        `/spec/modelEgress/recommendedModels/${index}`,
        'recommended model id is invalid'
      );
    }
    if (recommended.has(value)) {
      invalid(
        'PackageDuplicateName',
        `/spec/modelEgress/recommendedModels/${index}`,
        'recommended models must be unique'
      );
    }
    recommended.add(value);
  });
  const defaultModel = model.recommendedDefault.trim();
  if (defaultModel !== '') {
    if (defaultModel.length > 256) {
      invalid(
        'PackageValueInvalid',
        '/spec/modelEgress/recommendedDefault',
        'recommended default model id is invalid'
      );
    }
    if (recommended.size !== 0 && !recommended.has(defaultModel)) {
      invalid(
        'PackageValueInvalid',
        '/spec/modelEgress/recommendedDefault',
        'recommended default must appear in recommendedModels when that list is non-empty'
      );
    }
  }
}

function validateOperatorConfigValue(kind: string, value: string): string | null {
  if (value === '' || value.length > 4096 || value.includes('\x00')) {
    return 'operatorConfig value is invalid';
  }
  switch (kind) {
    case 'string':
      return null;
    case 'number': {
      // strconv.ParseFloat: decimal/exponent forms plus inf words.
      if (YAML_STYLE_FLOAT.test(value) && !Number.isNaN(Number(value))) return null;
      if (/^[-+]?inf(inity)?$/i.test(value)) return null;
      return 'operatorConfig value must be a number';
    }
    case 'bool':
      return value === 'true' || value === 'false'
        ? null
        : 'operatorConfig value must be true or false';
    default:
      return 'operatorConfig type is unsupported';
  }
}

function validateOperatorConfig(
  items: readonly PackageOperatorConfigItem[],
  environment: readonly PackageEnvironmentVariable[]
): void {
  const seen = new Set<string>();
  const envNames = new Set(environment.map((variable) => variable.name));
  items.forEach((item, index) => {
    const fieldPath = `/spec/operatorConfig/${index}`;
    const name = item.name.trim();
    if (!ENVIRONMENT_NAME_PATTERN.test(name)) {
      invalid(
        'PackageValueInvalid',
        `${fieldPath}/name`,
        'operatorConfig name must be an environment variable identifier'
      );
    }
    if (seen.has(name)) {
      invalid('PackageDuplicateName', `${fieldPath}/name`, 'operatorConfig names must be unique');
    }
    seen.add(name);
    if (envNames.has(name)) {
      invalid(
        'PackageDuplicateName',
        `${fieldPath}/name`,
        'operatorConfig name conflicts with process.environment'
      );
    }
    if (item.type !== 'string' && item.type !== 'number' && item.type !== 'bool') {
      invalid(
        'PackageValueInvalid',
        `${fieldPath}/type`,
        'operatorConfig type must be string, number, or bool'
      );
    }
    if (item.changeImpact !== 'reload' && item.changeImpact !== 'restart') {
      invalid(
        'PackageValueInvalid',
        `${fieldPath}/changeImpact`,
        'operatorConfig changeImpact must be reload or restart'
      );
    }
    if (item.sensitive && item.default.trim() !== '') {
      invalid(
        'PackageSecretDisclosure',
        `${fieldPath}/default`,
        'sensitive operatorConfig cannot declare a plaintext default'
      );
    }
    const defaultValue = item.default.trim();
    if (defaultValue !== '') {
      const problem = validateOperatorConfigValue(item.type, defaultValue);
      if (problem !== null) invalid('PackageValueInvalid', `${fieldPath}/default`, problem);
    }
  });
}

function validateConfigProjection(targets: readonly PackageConfigProjectionTarget[]): void {
  const seenPaths = new Set<string>();
  const seenNames = new Set<string>();
  targets.forEach((target, index) => {
    const fieldPath = `/spec/configProjection/${index}`;
    const name = target.name.trim();
    if (target.name !== '') {
      if (name === '' || [...name].length > 80) {
        invalid(
          'PackageValueInvalid',
          `${fieldPath}/name`,
          'configProjection name must be 1 to 80 characters'
        );
      }
      if (seenNames.has(name)) {
        invalid('PackageDuplicateName', `${fieldPath}/name`, 'configProjection name is duplicated');
      }
      seenNames.add(name);
    }
    const seenContentTypes = new Set<string>();
    target.contentTypes.forEach((contentType, contentIndex) => {
      const contentPath = `${fieldPath}/contentTypes/${contentIndex}`;
      if (!CONFIG_CONTENT_TYPES.has(contentType)) {
        invalid(
          'PackageValueInvalid',
          contentPath,
          'configProjection content type is not supported'
        );
      }
      if (seenContentTypes.has(contentType)) {
        invalid('PackageDuplicateName', contentPath, 'configProjection content type is duplicated');
      }
      seenContentTypes.add(contentType);
    });
    const path = target.targetPath.trim();
    if (path === '' || !path.startsWith('/')) {
      invalid(
        'PackageValueInvalid',
        `${fieldPath}/targetPath`,
        'configProjection targetPath must be an absolute path'
      );
    }
    if (seenPaths.has(path)) {
      invalid(
        'PackageDuplicateName',
        `${fieldPath}/targetPath`,
        'configProjection targetPath is duplicated'
      );
    }
    seenPaths.add(path);
    if (target.format !== 'json') {
      invalid('PackageValueInvalid', `${fieldPath}/format`, 'configProjection format must be json');
    }
    if (target.strategy !== 'merge' && target.strategy !== 'replace') {
      invalid(
        'PackageValueInvalid',
        `${fieldPath}/strategy`,
        'configProjection strategy must be merge or replace'
      );
    }
    if (target.mappings.length === 0) {
      invalid(
        'PackageValueInvalid',
        `${fieldPath}/mappings`,
        'configProjection requires at least one mapping'
      );
    }
    const seenPointers = new Set<string>();
    target.mappings.forEach((mapping, mappingIndex) => {
      const mappingPath = `${fieldPath}/mappings/${mappingIndex}`;
      const source = mapping.source.trim();
      const pointer = mapping.pointer.trim();
      if (!CONFIG_PROJECTION_SOURCES.has(source)) {
        invalid('PackageValueInvalid', `${mappingPath}/source`, 'mapping source is not supported');
      }
      if (pointer === '' || !pointer.startsWith('/')) {
        invalid(
          'PackageValueInvalid',
          `${mappingPath}/pointer`,
          'mapping pointer must be a JSON Pointer'
        );
      }
      if (seenPointers.has(pointer)) {
        invalid('PackageDuplicateName', `${mappingPath}/pointer`, 'mapping pointer is duplicated');
      }
      seenPointers.add(pointer);
      const merge = mapping.merge.trim();
      if (merge !== '' && merge !== 'replace' && merge !== 'append-by-key') {
        invalid(
          'PackageValueInvalid',
          `${mappingPath}/merge`,
          'mapping merge must be replace or append-by-key'
        );
      }
    });
  });
}

function validInjectedValueKey(key: string, customKeys: ReadonlySet<string>): boolean {
  switch (key) {
    case 'model.baseUrl':
    case 'model.apiKey':
    case 'model.name':
    case 'tools.url':
    case 'plugins':
    case 'skills':
      return true;
    default:
      if (AGENT_VALUE_KEY.test(key)) return true;
      return customKeys.has(key);
  }
}

function injectedFileCoveredByStorage(
  target: string,
  storage: ReadonlyMap<string, PackageStorageSlot>
): boolean {
  for (const slot of storage.values()) {
    if (slot.class !== 'persistent' || slot.writer !== 'workload' || slot.readOnly) continue;
    const mount = slot.mountPath.replace(/\/+$/, '');
    if (target === mount || target.startsWith(`${mount}/`)) return true;
  }
  return false;
}

function validateInjectedFiles(
  files: readonly PackageInjectedFile[],
  storage: ReadonlyMap<string, PackageStorageSlot>,
  environment: readonly PackageEnvironmentVariable[],
  operatorConfig: readonly PackageOperatorConfigItem[]
): void {
  const customKeys = new Set<string>();
  for (const variable of environment) {
    if (variable.source === 'literal') customKeys.add(`env.${variable.name}`);
  }
  for (const item of operatorConfig) customKeys.add(`config.${item.name}`);
  const seen = new Set<string>();
  files.forEach((file, index) => {
    const fieldPath = `/spec/injectedFiles/${index}`;
    const path = file.path.trim();
    if (!safeAbsolutePath(path)) {
      invalid(
        'PackageUnsafePath',
        `${fieldPath}/path`,
        'injected file path must be absolute, normalized, and non-root'
      );
    }
    if (seen.has(path)) {
      invalid('PackageDuplicateName', `${fieldPath}/path`, 'injected file path is duplicated');
    }
    seen.add(path);
    if (
      file.source !== '' &&
      file.source !== 'paste' &&
      file.source !== 'upload' &&
      file.source !== 'image'
    ) {
      invalid(
        'PackageValueInvalid',
        `${fieldPath}/source`,
        'injected file source must be paste, upload, or image'
      );
    }
    if (file.content.includes('\x00') || file.content.length > 256 * 1024) {
      invalid(
        'PackageValueInvalid',
        `${fieldPath}/content`,
        'injected file must be text and at most 256KiB'
      );
    }
    for (const match of file.content.matchAll(INJECTED_PLACEHOLDER)) {
      if (!validInjectedValueKey(match[1]!, customKeys)) {
        invalid(
          'PackageValueInvalid',
          `${fieldPath}/content`,
          'injected file references an unknown .Values key'
        );
      }
    }
    if (!injectedFileCoveredByStorage(path, storage)) {
      invalid(
        'PackageWriteAuthorityConflict',
        `${fieldPath}/path`,
        'injected file must land under a writable persistent mount'
      );
    }
  });
}

function validateConfiguration(configuration: PackageConfigurationSpec): void {
  if (configuration.strategy !== 'merge' && configuration.strategy !== 'replace') {
    invalid(
      'PackageValueInvalid',
      '/spec/configuration/strategy',
      'configuration strategy must be merge or replace'
    );
  }
  if (!configuration.atomicWrite) {
    invalid(
      'PackageValueInvalid',
      '/spec/configuration/atomicWrite',
      'managed configuration must use same-directory atomic writes'
    );
  }
  if (configuration.changeImpact !== 'reload' && configuration.changeImpact !== 'restart') {
    invalid(
      'PackageValueInvalid',
      '/spec/configuration/changeImpact',
      'configuration impact must be reload or restart'
    );
  }
}

function validateLifecycle(lifecycle: PackageLifecycleSpec): void {
  if (lifecycle.stopSignal !== 'SIGTERM' && lifecycle.stopSignal !== 'SIGINT') {
    invalid(
      'PackageValueInvalid',
      '/spec/lifecycle/stopSignal',
      'graceful stop signal must be SIGTERM or SIGINT'
    );
  }
  if (lifecycle.startupGraceSeconds < 1 || lifecycle.stopDeadlineSeconds < 1) {
    invalid(
      'PackageValueInvalid',
      '/spec/lifecycle',
      'startup grace and stop deadline must be positive'
    );
  }
  if (!lifecycle.preserveDataOnRestart) {
    invalid(
      'PackageDataPreservationRequired',
      '/spec/lifecycle/preserveDataOnRestart',
      'restart must preserve attached user data'
    );
  }
  if (!lifecycle.preserveDataOnReplace) {
    invalid(
      'PackageDataPreservationRequired',
      '/spec/lifecycle/preserveDataOnReplace',
      'replacement must preserve attached user data'
    );
  }
  if (!lifecycle.preserveDataOnRollback) {
    invalid(
      'PackageDataPreservationRequired',
      '/spec/lifecycle/preserveDataOnRollback',
      'rollback must preserve attached user data'
    );
  }
}

function validSupplementalResourceLimits(
  shmSizeMB: number,
  openFilesSoftLimit: number,
  openFilesHardLimit: number
): boolean {
  if (shmSizeMB < 0 || openFilesSoftLimit < 0 || openFilesHardLimit < 0) return false;
  if (openFilesSoftLimit > 0 && openFilesHardLimit > 0 && openFilesSoftLimit > openFilesHardLimit) {
    return false;
  }
  return true;
}

function validateResources(resources: PackageResourceRequirements): void {
  if (
    resources.cpuUnits < 1 ||
    resources.memoryMB < 1 ||
    resources.pidsLimit < 1 ||
    resources.ephemeralStorageMB < 1 ||
    !validSupplementalResourceLimits(
      resources.shmSizeMB,
      resources.openFilesSoftLimit,
      resources.openFilesHardLimit
    )
  ) {
    invalid('PackageValueInvalid', '/spec/resources', 'resource limits are invalid');
  }
}

function validateSecurity(security: PackageSecurityRequirements): void {
  if (security.runAs.uid <= 0) {
    invalid('PackageUnsafeIdentity', '/spec/security/runAs/uid', 'workload UID must be non-root');
  }
  if (security.runAs.gid <= 0) {
    invalid('PackageUnsafeIdentity', '/spec/security/runAs/gid', 'workload GID must be non-root');
  }
  if (security.bootstrap !== undefined) {
    if (security.bootstrap.uid < 0 || security.bootstrap.gid < 0) {
      invalid(
        'PackageUnsafeIdentity',
        '/spec/security/bootstrap',
        'bootstrap identity cannot be negative'
      );
    }
    if (
      (security.bootstrap.uid === 0 || security.bootstrap.gid === 0) &&
      !security.dropBeforeWorkload
    ) {
      invalid(
        'PackageUnsafeIdentity',
        '/spec/security/dropBeforeWorkload',
        'root bootstrap must drop identity before the workload starts'
      );
    }
  }
  if (!security.noNewPrivileges) {
    invalid(
      'PackageValueInvalid',
      '/spec/security/noNewPrivileges',
      'no-new-privileges is mandatory'
    );
  }
  if (!containsFold(security.capabilityDrop, 'ALL')) {
    invalid(
      'PackageValueInvalid',
      '/spec/security/capabilityDrop',
      'the baseline drops all capabilities'
    );
  }
  security.capabilityAdd.forEach((capability, index) => {
    if (!ALLOWED_CAPABILITY_ADD.has(capability.toUpperCase())) {
      invalid(
        'PackageValueInvalid',
        `/spec/security/capabilityAdd/${index}`,
        'requested capability exceeds the package ceiling'
      );
    }
  });
  if (security.seccompProfile.trim() === '') {
    invalid(
      'PackageFieldRequired',
      '/spec/security/seccompProfile',
      'a seccomp profile class is required'
    );
  }
  security.additionalGroups.forEach((group, index) => {
    if (group <= 0) {
      invalid(
        'PackageUnsafeIdentity',
        `/spec/security/additionalGroups/${index}`,
        'supplemental groups must be non-root'
      );
    }
  });
}

function validateCompatibility(compatibility: PackageCompatibility): void {
  if (!VERSION_PATTERN.test(compatibility.minPlatformVersion)) {
    invalid(
      'PackageValueInvalid',
      '/spec/compatibility/minPlatformVersion',
      'minimum platform version must be semantic'
    );
  }
  if (
    compatibility.maxPlatformVersion !== '' &&
    !VERSION_PATTERN.test(compatibility.maxPlatformVersion) &&
    !MAX_PLATFORM_RANGE.test(compatibility.maxPlatformVersion)
  ) {
    invalid(
      'PackageValueInvalid',
      '/spec/compatibility/maxPlatformVersion',
      'maximum platform version must be semantic or a major.x range'
    );
  }
  if (compatibility.dataSchemaVersion.trim() === '') {
    invalid(
      'PackageFieldRequired',
      '/spec/compatibility/dataSchemaVersion',
      'data schema version is required'
    );
  }
}

function validateEnvironments(
  items: readonly PackageEnvironmentTarget[],
  storage: ReadonlyMap<string, PackageStorageSlot>
): void {
  if (items.length === 0) {
    invalid(
      'PackageFieldRequired',
      '/spec/environments',
      'at least one supported environment target is required'
    );
  }
  const seen = new Set<string>();
  const requiresPersistentSemantics = [...storage.values()].some(
    (slot) => slot.class === 'persistent'
  );
  items.forEach((environment, index) => {
    const fieldPath = `/spec/environments/${index}`;
    if (!NAME_PATTERN.test(environment.key)) {
      invalid('PackageValueInvalid', `${fieldPath}/key`, 'environment key is invalid');
    }
    if (seen.has(environment.key)) {
      invalid('PackageDuplicateName', `${fieldPath}/key`, 'environment keys must be unique');
    }
    seen.add(environment.key);
    if (environment.os !== 'linux') {
      invalid('PackageValueInvalid', `${fieldPath}/os`, 'v1alpha1 admits Linux OCI workloads');
    }
    if (environment.architecture !== 'amd64' && environment.architecture !== 'arm64') {
      invalid(
        'PackageValueInvalid',
        `${fieldPath}/architecture`,
        'architecture must be amd64 or arm64'
      );
    }
    if (environment.runtimeAPI.trim() === '') {
      invalid(
        'PackageFieldRequired',
        `${fieldPath}/runtimeAPI`,
        'runtime API requirement is required'
      );
    }
    if (
      environment.cgroupMode !== 'v1' &&
      environment.cgroupMode !== 'v2' &&
      environment.cgroupMode !== 'any'
    ) {
      invalid(
        'PackageValueInvalid',
        `${fieldPath}/cgroupMode`,
        'cgroup mode must be v1, v2, or any'
      );
    }
    if (
      requiresPersistentSemantics &&
      (!environment.filesystemFeatures.includes('atomic-rename') ||
        !environment.filesystemFeatures.includes('posix-owner-mode'))
    ) {
      invalid(
        'PackageValueInvalid',
        `${fieldPath}/filesystemFeatures`,
        'persistent storage requires atomic rename and POSIX owner/mode support'
      );
    }
  });
}

function validateEnhanced(
  enhanced: PackageEnhancedCapabilities,
  services: ReadonlyMap<string, PackageServiceSpec>
): void {
  const surfaces = [
    ['internalGateway', enhanced.internalGateway],
    ['runtimeInfo', enhanced.runtimeInfo],
    ['revisionAck', enhanced.revisionAck],
    ['applicationControl', enhanced.applicationControl]
  ] as const;
  for (const [name, surface] of surfaces) {
    if (surface === undefined) continue;
    if (!services.has(surface.serviceName)) {
      invalid(
        'PackageValueInvalid',
        `/spec/enhanced/${name}/serviceName`,
        'enhanced surface must reference a declared service'
      );
    }
    if (!safeHTTPPath(surface.path)) {
      invalid(
        'PackageUnsafePath',
        `/spec/enhanced/${name}/path`,
        'enhanced surface path must be normalized'
      );
    }
  }
}

/** Legacy ValidatePackageManifest: the full admissibility chain, in order. */
export function validatePackageManifest(manifest: PackageManifest): void {
  if (manifest.apiVersion !== PACKAGE_API_VERSION) {
    invalid(
      'PackageContractVersionUnsupported',
      '/apiVersion',
      'only sandbox.tlaic.io/v1alpha1 is readable'
    );
  }
  if (manifest.kind !== PACKAGE_KIND) {
    invalid('PackageKindInvalid', '/kind', 'kind must be AgentRuntimePackage');
  }
  if (!PACKAGE_KEY_PATTERN.test(manifest.metadata.key)) {
    invalid('PackageValueInvalid', '/metadata/key', 'key must be a normalized package identifier');
  }
  if (!VERSION_PATTERN.test(manifest.metadata.version)) {
    invalid('PackageValueInvalid', '/metadata/version', 'version must be semantic');
  }
  validateImage(manifest.spec.image);
  validateProcess(manifest.spec.process);
  const services = validateServices(manifest.spec.services);
  const storage = validateStorage(manifest.spec.storage);
  validateInitialization(manifest.spec.initialization, storage);
  validateModelEgress(manifest.spec.modelEgress);
  validateConfiguration(manifest.spec.configuration);
  validateOperatorConfig(manifest.spec.operatorConfig, manifest.spec.process.environment);
  validateConfigProjection(manifest.spec.configProjection);
  validateInjectedFiles(
    manifest.spec.injectedFiles,
    storage,
    manifest.spec.process.environment,
    manifest.spec.operatorConfig
  );
  validateLifecycle(manifest.spec.lifecycle);
  validateResources(manifest.spec.resources);
  validateSecurity(manifest.spec.security);
  validateCompatibility(manifest.spec.compatibility);
  validateEnvironments(manifest.spec.environments, storage);
  validateEnhanced(manifest.spec.enhanced, services);
}

// ---------------------------------------------------------------------------
// Decode entry points and the lifecycle-facing document.
// ---------------------------------------------------------------------------

export interface PackageOperatorConfigDeclaration {
  readonly name: string;
  readonly type: string;
  readonly required: boolean;
  readonly default: string;
  readonly sensitive: boolean;
  readonly changeImpact: string;
}

/** Lifecycle-facing proof of how selected resources enter the OCI workload. */
export interface PackageResourceInjectionDeclaration {
  readonly modelEgressConfigured: boolean;
  readonly modelEnvironmentBinding: boolean;
  readonly modelConfigProjection: boolean;
  readonly pluginEnvironmentBinding: boolean;
  readonly pluginConfigProjection: boolean;
}

export interface PackageManifestDocument {
  readonly packageKey: string;
  readonly canonicalJson: string;
  readonly digest: string;
  readonly manifest: PackageManifest;
  readonly operatorConfig: readonly PackageOperatorConfigDeclaration[];
  readonly injection: PackageResourceInjectionDeclaration;
}

export type PackageManifestDecodeMode = 'admission' | 'authoring';

function normalizeBody(body: string): { normalized: NormValue; canonical: string } {
  if (body.length === 0) issue('PackageManifestMalformed', '/', 'manifest is empty');
  if (textEncoder.encode(body).length > MAX_MANIFEST_BYTES) {
    issue('PackageManifestTooLarge', '/', 'manifest exceeds 1 MiB');
  }
  let documents: ReturnType<typeof parseAllDocuments>;
  try {
    documents = parseAllDocuments(body, { schema: 'failsafe', uniqueKeys: false });
  } catch {
    issue('PackageManifestMalformed', '/', 'manifest is not valid JSON or YAML');
  }
  const documentList = documents;
  const first = documentList[0];
  if (!first || first.errors.length > 0) {
    issue('PackageManifestMalformed', '/', 'manifest is not valid JSON or YAML');
  }
  for (const extra of documentList.slice(1)) {
    if (extra.errors.length > 0) {
      issue('PackageManifestMalformed', '/', 'manifest has an invalid trailing document');
    }
    if (extra.contents !== null && isNode(extra.contents)) {
      issue('PackageManifestMalformed', '/', 'exactly one manifest document is allowed');
    }
  }
  if (first!.contents === null || first!.contents === undefined) {
    issue('PackageManifestMalformed', '/', 'manifest root is missing');
  }
  const normalized = normalizeNode(first!.contents, '');
  return { normalized, canonical: canonicalize(normalized) };
}

function decodePackage(body: string, mode: PackageManifestDecodeMode): PackageManifestDocument {
  const { normalized, canonical } = normalizeBody(body);
  let manifest: PackageManifest;
  try {
    manifest = decodeManifest(normalized);
  } catch (error) {
    if (error instanceof ShapeMismatch) {
      issue(
        error.unknownField === null ? 'PackageManifestMalformed' : 'PackageManifestUnknownField',
        '/',
        'manifest does not match the v1alpha1 contract'
      );
    }
    throw error;
  }
  if (mode === 'admission') {
    // The legacy codec additionally re-checks the OCI reference through the
    // distribution/reference parser; the domain gate (immutableImageRef regex
    // + non-zero digest) already accepts exactly the same shape, so the
    // second check is folded into validateImage.
    validatePackageManifest(manifest);
  }
  const operatorConfig: PackageOperatorConfigDeclaration[] = manifest.spec.operatorConfig.map(
    (item) => ({
      name: item.name,
      type: item.type,
      required: item.required,
      default: item.default,
      sensitive: item.sensitive,
      changeImpact: item.changeImpact
    })
  );
  const injection = deriveInjection(manifest);
  const digest = `sha256:${createHash('sha256').update(canonical, 'utf8').digest('hex')}`;
  return {
    packageKey: manifest.metadata.key,
    canonicalJson: canonical,
    digest,
    manifest,
    operatorConfig,
    injection
  };
}

/** Admission decode: shape, closed contract and the full validation chain. */
export function decodePackageManifest(body: string): PackageManifestDocument {
  return decodePackage(body, 'admission');
}

/**
 * Authoring decode: identical normalization and canonical identity, but
 * admissibility (image digest, resource bounds, …) is deferred so an
 * in-progress draft can be opened and saved. Callers must run
 * decodePackageManifest before admitting the result.
 */
export function decodeAuthoringPackageManifest(body: string): PackageManifestDocument {
  return decodePackage(body, 'authoring');
}

/** Legacy ManifestCodecAdapter.document injection extraction. */
function deriveInjection(manifest: PackageManifest): PackageResourceInjectionDeclaration {
  let modelEgressConfigured = false;
  for (const protocol of manifest.spec.modelEgress.protocols) {
    if (protocol === 'openai' && manifest.spec.modelEgress.bindingProfile === 'standard-env') {
      modelEgressConfigured = true;
      break;
    }
  }
  let pluginEnvironmentBinding = false;
  const modelSlots = new Set<string>();
  for (const variable of manifest.spec.process.environment) {
    if (variable.source === 'modelEgress') modelSlots.add(variable.binding);
    if (variable.source === 'systemService' && variable.binding === 'plugin-egress') {
      pluginEnvironmentBinding = true;
    }
  }
  const modelEnvironmentBinding =
    modelSlots.has('baseURL') && modelSlots.has('apiKey') && modelSlots.has('defaultModel');
  let modelConfigProjection = false;
  let pluginConfigProjection = false;
  for (const target of manifest.spec.configProjection) {
    let modelBaseURL = false;
    let modelAPIKey = false;
    let modelProvider = false;
    let modelDefault = false;
    for (const mapping of target.mappings) {
      switch (mapping.source) {
        case 'exchange.modelsProvider':
          modelProvider = true;
          break;
        case 'exchange.gatewayBaseUrl':
          modelBaseURL = true;
          break;
        case 'exchange.modelGatewayToken':
          modelAPIKey = true;
          break;
        case 'exchange.defaultModel':
        case 'exchange.providerDefaultModel':
          modelDefault = true;
          break;
        case 'exchange.plugins':
        case 'systemService.pluginEgressURL':
          pluginConfigProjection = true;
          break;
        default:
          break;
      }
    }
    if ((modelProvider || (modelBaseURL && modelAPIKey)) && modelDefault) {
      modelConfigProjection = true;
    }
  }
  return {
    modelEgressConfigured,
    modelEnvironmentBinding,
    modelConfigProjection,
    pluginEnvironmentBinding,
    pluginConfigProjection
  };
}
