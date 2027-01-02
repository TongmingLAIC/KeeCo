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
      issue('PackageManifestMalformed', pointer, '禁止隐式时间戳与自定义 YAML 标签');
  }
}

function normalizeNode(node: unknown, pointer: string): NormValue {
  if (node === null || node === undefined) return null;
  if (isAlias(node)) {
    issue('PackageManifestAliasForbidden', pointer, '禁止 YAML 别名与锚点');
  }
  if (isMap(node)) {
    const map = node as YAMLMap;
    const result: NormObject = {};
    for (const pair of map.items) {
      const keyNode = pair.key;
      if (!isScalar(keyNode)) {
        issue('PackageManifestMalformed', pointer, '映射键必须是非空字符串');
      }
      const keyRaw =
        typeof keyNode.value === 'string' ? keyNode.value : String(keyNode.value ?? '');
      const keyQuoted = keyNode.type !== 'PLAIN' && keyNode.type !== undefined;
      const keyTag = typeof keyNode.tag === 'string' ? keyNode.tag : '';
      const resolvedKey = resolveScalar(keyRaw, keyTag, keyQuoted);
      if (resolvedKey.tag !== 'str' || (resolvedKey.value as string).trim() === '') {
        issue('PackageManifestMalformed', pointer, '映射键必须是非空字符串');
      }
      const key = resolvedKey.value as string;
      const childPointer = `${pointer}/${escapePointer(key)}`;
      if (key === '<<') {
        issue('PackageManifestAliasForbidden', childPointer, '禁止 YAML 合并键');
      }
      if (Object.hasOwn(result, key)) {
        issue('PackageManifestDuplicateField', childPointer, '字段被重复声明');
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
  issue('PackageManifestMalformed', pointer, '不支持的 YAML 节点');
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
      issue('PackageManifestMalformed', '/', '清单无法规范化');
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
  throw new ShapeMismatch(field, `json: 未知字段 "${field}"`);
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
    shapeFail(`json: 无法将值解析为 ${what}`);
  }
  return value as RawObject;
}

function asString(value: NormValue, what: string): string {
  if (typeof value !== 'string') shapeFail(`json: 无法将值解析为 ${what}`);
  return value;
}

function asBoolean(value: NormValue, what: string): boolean {
  if (typeof value !== 'boolean') shapeFail(`json: 无法将值解析为 ${what}`);
  return value;
}

function asInteger(value: NormValue, what: string): number {
  if (typeof value === 'bigint') {
    if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
      shapeFail(`json: 整数超出范围：${what}`);
    }
    return Number(value);
  }
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  shapeFail(`json: 无法将值解析为 ${what}`);
}

function asArray(value: NormValue, what: string): NormValue[] {
  if (!Array.isArray(value)) shapeFail(`json: 无法将值解析为 ${what}`);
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
    invalid('PackageFieldRequired', '/spec/image/ref', '需要不可变的 OCI 镜像引用');
  }
  if (!IMMUTABLE_IMAGE_REF.test(value) || value.endsWith(`@sha256:${'0'.repeat(64)}`)) {
    invalid('PackageImageDigestRequired', '/spec/image/ref', '仅接受有效的 sha256 镜像摘要');
  }
}

function validateProcess(process: PackageProcessSpec): void {
  if (!process.useImageDefaults && process.entrypoint.length === 0) {
    invalid(
      'PackageFieldRequired',
      '/spec/process/entrypoint',
      '禁用镜像默认配置时必须声明 entrypoint'
    );
  }
  if (process.useImageDefaults && process.entrypoint.length > 0) {
    invalid(
      'PackageValueInvalid',
      '/spec/process/entrypoint',
      '启用镜像默认配置时不能覆盖 entrypoint'
    );
  }
  if (process.workingDirectory !== '' && !safeAbsolutePath(process.workingDirectory)) {
    invalid(
      'PackageUnsafePath',
      '/spec/process/workingDirectory',
      '工作目录必须是非根用户的规范化绝对路径'
    );
  }
  const seen = new Set<string>();
  process.environment.forEach((variable, index) => {
    const fieldPath = `/spec/process/environment/${index}`;
    if (!ENVIRONMENT_NAME_PATTERN.test(variable.name)) {
      invalid('PackageValueInvalid', `${fieldPath}/name`, '环境变量名无效');
    }
    if (seen.has(variable.name)) {
      invalid('PackageDuplicateName', `${fieldPath}/name`, '环境变量名必须唯一');
    }
    seen.add(variable.name);
    switch (variable.source) {
      case 'literal':
        if (sensitiveEnvironmentName(variable.name)) {
          invalid('PackageSecretDisclosure', fieldPath, '凭据类环境变量不能包含字面量值');
        }
        if (variable.binding !== '') {
          invalid('PackageValueInvalid', `${fieldPath}/binding`, '字面量变量不能声明绑定');
        }
        break;
      case 'systemService':
      case 'managedProjection':
        if (variable.binding.trim() === '' || variable.value !== '') {
          invalid('PackageSecretDisclosure', fieldPath, '绑定变量必须提供引用，不能携带字面量值');
        }
        break;
      case 'modelEgress':
        if (!MODEL_EGRESS_SLOTS.has(variable.binding.trim()) || variable.value !== '') {
          invalid(
            'PackageValueInvalid',
            `${fieldPath}/binding`,
            '模型出站绑定只能是 baseURL、apiKey 或 defaultModel'
          );
        }
        break;
      default:
        invalid('PackageValueInvalid', `${fieldPath}/source`, '不支持该环境变量来源');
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
          'HTTP 与 WebSocket 探针需要规范化的绝对路径'
        );
      }
      break;
    case 'tcp':
      if (probe.path !== '') {
        invalid('PackageValueInvalid', `${fieldPath}/path`, 'TCP 探针不使用 HTTP 路径');
      }
      break;
    default:
      invalid('PackageValueInvalid', `${fieldPath}/kind`, '不支持该探针类型');
  }
  if (probe.timeoutSeconds < 1 || probe.timeoutSeconds > 60) {
    invalid('PackageValueInvalid', `${fieldPath}/timeoutSeconds`, '探针超时必须在 1 到 60 秒之间');
  }
}

function validateServices(items: readonly PackageServiceSpec[]): Map<string, PackageServiceSpec> {
  if (items.length === 0) {
    invalid('PackageFieldRequired', '/spec/services', '至少需要一个具名服务');
  }
  const seen = new Map<string, PackageServiceSpec>();
  let primary = 0;
  items.forEach((service, index) => {
    const fieldPath = `/spec/services/${index}`;
    if (!NAME_PATTERN.test(service.name)) {
      invalid('PackageValueInvalid', `${fieldPath}/name`, '服务名无效');
    }
    if (seen.has(service.name)) {
      invalid('PackageDuplicateName', `${fieldPath}/name`, '服务名必须唯一');
    }
    if (service.protocol !== 'http' && service.protocol !== 'tcp') {
      invalid('PackageValueInvalid', `${fieldPath}/protocol`, '服务协议必须是 http 或 tcp');
    }
    if (service.containerPort < 1 || service.containerPort > 65535) {
      invalid('PackageValueInvalid', `${fieldPath}/containerPort`, '容器端口超出 1..65535');
    }
    if (service.primary) primary += 1;
    if (service.required && service.readiness.kind === '') {
      invalid('PackageProbeRequired', `${fieldPath}/readiness`, '必需服务需要就绪依据');
    }
    validateProbe(service.readiness, `${fieldPath}/readiness`);
    validateProbe(service.liveness, `${fieldPath}/liveness`);
    validateProbe(service.transport, `${fieldPath}/transport`);
    if (service.webSocket && service.transport.kind !== 'websocket') {
      invalid(
        'PackageProbeRequired',
        `${fieldPath}/transport`,
        'WebSocket 服务需要 WebSocket 传输探针'
      );
    }
    seen.set(service.name, service);
  });
  if (primary !== 1) {
    invalid('PackageValueInvalid', '/spec/services', '必须且只能有一个主服务');
  }
  return seen;
}

function validateStorage(items: readonly PackageStorageSlot[]): Map<string, PackageStorageSlot> {
  const seenSlots = new Map<string, PackageStorageSlot>();
  const seenPaths = new Set<string>();
  items.forEach((slot, index) => {
    const fieldPath = `/spec/storage/${index}`;
    if (!NAME_PATTERN.test(slot.slot)) {
      invalid('PackageValueInvalid', `${fieldPath}/slot`, '存储槽名称无效');
    }
    if (seenSlots.has(slot.slot)) {
      invalid('PackageDuplicateName', `${fieldPath}/slot`, '存储槽名称必须唯一');
    }
    if (!safeAbsolutePath(slot.mountPath)) {
      invalid(
        'PackageUnsafePath',
        `${fieldPath}/mountPath`,
        '挂载路径必须是非根用户的规范化绝对路径'
      );
    }
    if (seenPaths.has(slot.mountPath)) {
      invalid('PackageDuplicateName', `${fieldPath}/mountPath`, '存储挂载路径必须唯一');
    }
    if (slot.owner.uid <= 0) {
      invalid('PackageUnsafeIdentity', `${fieldPath}/owner/uid`, '存储所有者 UID 不能为 root');
    }
    if (slot.owner.gid <= 0) {
      invalid('PackageUnsafeIdentity', `${fieldPath}/owner/gid`, '存储所有者 GID 不能为 root');
    }
    if (slot.mode === 0 || slot.mode > 0o777 || (slot.mode & 0o002) !== 0) {
      invalid('PackageUnsafeMode', `${fieldPath}/mode`, 'mode 必须是非所有用户可写的 POSIX 权限');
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
            '持久存储需要一个工作负载写入方、容量与原子写语义'
          );
        }
        break;
      case 'managedProjection':
      case 'secretProjection':
        if (slot.writer !== 'platform' || !slot.readOnly) {
          invalid(
            'PackageWriteAuthorityConflict',
            `${fieldPath}/writer`,
            '平台投影必须由平台写入且工作负载只读'
          );
        }
        break;
      case 'ephemeral':
        if (slot.writer !== 'workload' && slot.writer !== 'none') {
          invalid('PackageWriteAuthorityConflict', `${fieldPath}/writer`, '临时存储写入方无效');
        }
        break;
      default:
        invalid('PackageValueInvalid', `${fieldPath}/class`, '不支持该存储类别');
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
      invalid('PackageValueInvalid', `${fieldPath}/id`, '初始化 id 无效');
    }
    if (seen.has(action.id)) {
      invalid('PackageDuplicateName', `${fieldPath}/id`, '初始化 id 必须唯一');
    }
    seen.add(action.id);
    switch (action.kind) {
      case 'ensureDirectories':
      case 'copyIfAbsent':
      case 'managedProjection':
      case 'dataMigration':
        break;
      default:
        invalid('PackageUnsafeInitialization', `${fieldPath}/kind`, '仅允许结构化的幂等初始化');
    }
    if (action.revision.trim() === '') {
      invalid('PackageFieldRequired', `${fieldPath}/revision`, '需要初始化修订号');
    }
    if (action.targetPaths.length === 0) {
      invalid('PackageFieldRequired', `${fieldPath}/targetPaths`, '初始化必须声明目标路径');
    }
    action.targetPaths.forEach((target, pathIndex) => {
      if (!safeAbsolutePath(target)) {
        invalid(
          'PackageUnsafePath',
          `${fieldPath}/targetPaths/${pathIndex}`,
          '初始化目标必须是非根用户的规范化绝对路径'
        );
      }
      const slot = storageForPath(storage, target);
      if (!slot) {
        invalid(
          'PackageUnsafePath',
          `${fieldPath}/targetPaths/${pathIndex}`,
          '初始化目标必须属于已声明的存储槽'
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
          '托管投影初始化需要平台拥有的投影槽'
        );
      }
    });
    if (action.sourcePath !== '' && !safeAbsolutePath(action.sourcePath)) {
      invalid('PackageUnsafePath', `${fieldPath}/sourcePath`, '复制来源必须是规范化的镜像内路径');
    }
  });
}

function validateModelEgress(model: PackageModelEgressSpec): void {
  if (model.protocols.length === 0) {
    if (model.bindingProfile !== '') {
      invalid(
        'PackageValueInvalid',
        '/spec/modelEgress/bindingProfile',
        '绑定配置至少需要一个协议'
      );
    }
    if (model.recommendedDefault.trim() !== '' || model.recommendedModels.length !== 0) {
      invalid(
        'PackageValueInvalid',
        '/spec/modelEgress/recommendedModels',
        '模型推荐至少需要一个协议'
      );
    }
    return;
  }
  if (model.bindingProfile.trim() === '') {
    invalid(
      'PackageFieldRequired',
      '/spec/modelEgress/bindingProfile',
      '模型出站协议需要平台绑定配置'
    );
  }
  const seen = new Set<string>();
  model.protocols.forEach((protocol, index) => {
    if (protocol !== 'openai' && protocol !== 'anthropic' && protocol !== 'gemini') {
      invalid(
        'PackageValueInvalid',
        `/spec/modelEgress/protocols/${index}`,
        '不支持该模型出站协议'
      );
    }
    if (seen.has(protocol)) {
      invalid(
        'PackageDuplicateName',
        `/spec/modelEgress/protocols/${index}`,
        '模型出站协议必须唯一'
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
        '推荐的模型 id 无效'
      );
    }
    if (recommended.has(value)) {
      invalid(
        'PackageDuplicateName',
        `/spec/modelEgress/recommendedModels/${index}`,
        '推荐的模型必须唯一'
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
        '推荐的默认模型 id 无效'
      );
    }
    if (recommended.size !== 0 && !recommended.has(defaultModel)) {
      invalid(
        'PackageValueInvalid',
        '/spec/modelEgress/recommendedDefault',
        'recommendedModels 非空时，推荐的默认模型必须出现在其中'
      );
    }
  }
}

function validateOperatorConfigValue(kind: string, value: string): string | null {
  if (value === '' || value.length > 4096 || value.includes('\x00')) {
    return 'operatorConfig 值无效';
  }
  switch (kind) {
    case 'string':
      return null;
    case 'number': {
      // strconv.ParseFloat: decimal/exponent forms plus inf words.
      if (YAML_STYLE_FLOAT.test(value) && !Number.isNaN(Number(value))) return null;
      if (/^[-+]?inf(inity)?$/i.test(value)) return null;
      return 'operatorConfig 值必须是数字';
    }
    case 'bool':
      return value === 'true' || value === 'false' ? null : 'operatorConfig 值必须是 true 或 false';
    default:
      return '不支持该 operatorConfig 类型';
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
        'operatorConfig 名称必须是环境变量标识符'
      );
    }
    if (seen.has(name)) {
      invalid('PackageDuplicateName', `${fieldPath}/name`, 'operatorConfig 名称必须唯一');
    }
    seen.add(name);
    if (envNames.has(name)) {
      invalid(
        'PackageDuplicateName',
        `${fieldPath}/name`,
        'operatorConfig 名称与 process.environment 冲突'
      );
    }
    if (item.type !== 'string' && item.type !== 'number' && item.type !== 'bool') {
      invalid(
        'PackageValueInvalid',
        `${fieldPath}/type`,
        'operatorConfig 类型必须是 string、number 或 bool'
      );
    }
    if (item.changeImpact !== 'reload' && item.changeImpact !== 'restart') {
      invalid(
        'PackageValueInvalid',
        `${fieldPath}/changeImpact`,
        'operatorConfig changeImpact 必须是 reload 或 restart'
      );
    }
    if (item.sensitive && item.default.trim() !== '') {
      invalid(
        'PackageSecretDisclosure',
        `${fieldPath}/default`,
        '敏感 operatorConfig 不能声明明文默认值'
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
          'configProjection 名称长度必须为 1 到 80 个字符'
        );
      }
      if (seenNames.has(name)) {
        invalid('PackageDuplicateName', `${fieldPath}/name`, 'configProjection 名称重复');
      }
      seenNames.add(name);
    }
    const seenContentTypes = new Set<string>();
    target.contentTypes.forEach((contentType, contentIndex) => {
      const contentPath = `${fieldPath}/contentTypes/${contentIndex}`;
      if (!CONFIG_CONTENT_TYPES.has(contentType)) {
        invalid('PackageValueInvalid', contentPath, '不支持该 configProjection 内容类型');
      }
      if (seenContentTypes.has(contentType)) {
        invalid('PackageDuplicateName', contentPath, 'configProjection 内容类型重复');
      }
      seenContentTypes.add(contentType);
    });
    const path = target.targetPath.trim();
    if (path === '' || !path.startsWith('/')) {
      invalid(
        'PackageValueInvalid',
        `${fieldPath}/targetPath`,
        'configProjection targetPath 必须是绝对路径'
      );
    }
    if (seenPaths.has(path)) {
      invalid(
        'PackageDuplicateName',
        `${fieldPath}/targetPath`,
        'configProjection targetPath 重复'
      );
    }
    seenPaths.add(path);
    if (target.format !== 'json') {
      invalid('PackageValueInvalid', `${fieldPath}/format`, 'configProjection 格式必须是 json');
    }
    if (target.strategy !== 'merge' && target.strategy !== 'replace') {
      invalid(
        'PackageValueInvalid',
        `${fieldPath}/strategy`,
        'configProjection 策略必须是 merge 或 replace'
      );
    }
    if (target.mappings.length === 0) {
      invalid('PackageValueInvalid', `${fieldPath}/mappings`, 'configProjection 至少需要一条映射');
    }
    const seenPointers = new Set<string>();
    target.mappings.forEach((mapping, mappingIndex) => {
      const mappingPath = `${fieldPath}/mappings/${mappingIndex}`;
      const source = mapping.source.trim();
      const pointer = mapping.pointer.trim();
      if (!CONFIG_PROJECTION_SOURCES.has(source)) {
        invalid('PackageValueInvalid', `${mappingPath}/source`, '不支持该映射来源');
      }
      if (pointer === '' || !pointer.startsWith('/')) {
        invalid(
          'PackageValueInvalid',
          `${mappingPath}/pointer`,
          'mapping pointer 必须是 JSON Pointer'
        );
      }
      if (seenPointers.has(pointer)) {
        invalid('PackageDuplicateName', `${mappingPath}/pointer`, 'mapping pointer 重复');
      }
      seenPointers.add(pointer);
      const merge = mapping.merge.trim();
      if (merge !== '' && merge !== 'replace' && merge !== 'append-by-key') {
        invalid(
          'PackageValueInvalid',
          `${mappingPath}/merge`,
          'mapping 合并方式必须是 replace 或 append-by-key'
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
        '注入文件路径必须是非根用户的规范化绝对路径'
      );
    }
    if (seen.has(path)) {
      invalid('PackageDuplicateName', `${fieldPath}/path`, '注入文件路径重复');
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
        '注入文件来源必须是 paste、upload 或 image'
      );
    }
    if (file.content.includes('\x00') || file.content.length > 256 * 1024) {
      invalid('PackageValueInvalid', `${fieldPath}/content`, '注入文件必须是文本且不超过 256KiB');
    }
    for (const match of file.content.matchAll(INJECTED_PLACEHOLDER)) {
      if (!validInjectedValueKey(match[1]!, customKeys)) {
        invalid('PackageValueInvalid', `${fieldPath}/content`, '注入文件引用了未知的 .Values 键');
      }
    }
    if (!injectedFileCoveredByStorage(path, storage)) {
      invalid(
        'PackageWriteAuthorityConflict',
        `${fieldPath}/path`,
        '注入文件必须落在可写的持久挂载下'
      );
    }
  });
}

function validateConfiguration(configuration: PackageConfigurationSpec): void {
  if (configuration.strategy !== 'merge' && configuration.strategy !== 'replace') {
    invalid(
      'PackageValueInvalid',
      '/spec/configuration/strategy',
      '配置策略必须是 merge 或 replace'
    );
  }
  if (!configuration.atomicWrite) {
    invalid(
      'PackageValueInvalid',
      '/spec/configuration/atomicWrite',
      '托管配置必须使用同目录原子写'
    );
  }
  if (configuration.changeImpact !== 'reload' && configuration.changeImpact !== 'restart') {
    invalid(
      'PackageValueInvalid',
      '/spec/configuration/changeImpact',
      '配置影响必须是 reload 或 restart'
    );
  }
}

function validateLifecycle(lifecycle: PackageLifecycleSpec): void {
  if (lifecycle.stopSignal !== 'SIGTERM' && lifecycle.stopSignal !== 'SIGINT') {
    invalid(
      'PackageValueInvalid',
      '/spec/lifecycle/stopSignal',
      '优雅停止信号必须是 SIGTERM 或 SIGINT'
    );
  }
  if (lifecycle.startupGraceSeconds < 1 || lifecycle.stopDeadlineSeconds < 1) {
    invalid('PackageValueInvalid', '/spec/lifecycle', '启动宽限与停止期限必须为正数');
  }
  if (!lifecycle.preserveDataOnRestart) {
    invalid(
      'PackageDataPreservationRequired',
      '/spec/lifecycle/preserveDataOnRestart',
      '重启必须保留挂载的用户数据'
    );
  }
  if (!lifecycle.preserveDataOnReplace) {
    invalid(
      'PackageDataPreservationRequired',
      '/spec/lifecycle/preserveDataOnReplace',
      '替换必须保留挂载的用户数据'
    );
  }
  if (!lifecycle.preserveDataOnRollback) {
    invalid(
      'PackageDataPreservationRequired',
      '/spec/lifecycle/preserveDataOnRollback',
      '回滚必须保留挂载的用户数据'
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
    invalid('PackageValueInvalid', '/spec/resources', '资源限制无效');
  }
}

function validateSecurity(security: PackageSecurityRequirements): void {
  if (security.runAs.uid <= 0) {
    invalid('PackageUnsafeIdentity', '/spec/security/runAs/uid', '工作负载 UID 不能为 root');
  }
  if (security.runAs.gid <= 0) {
    invalid('PackageUnsafeIdentity', '/spec/security/runAs/gid', '工作负载 GID 不能为 root');
  }
  if (security.bootstrap !== undefined) {
    if (security.bootstrap.uid < 0 || security.bootstrap.gid < 0) {
      invalid('PackageUnsafeIdentity', '/spec/security/bootstrap', '引导身份不能为负数');
    }
    if (
      (security.bootstrap.uid === 0 || security.bootstrap.gid === 0) &&
      !security.dropBeforeWorkload
    ) {
      invalid(
        'PackageUnsafeIdentity',
        '/spec/security/dropBeforeWorkload',
        '以 root 引导时必须在工作负载启动前降权'
      );
    }
  }
  if (!security.noNewPrivileges) {
    invalid('PackageValueInvalid', '/spec/security/noNewPrivileges', '必须启用 no-new-privileges');
  }
  if (!containsFold(security.capabilityDrop, 'ALL')) {
    invalid('PackageValueInvalid', '/spec/security/capabilityDrop', '基线必须丢弃全部能力');
  }
  security.capabilityAdd.forEach((capability, index) => {
    if (!ALLOWED_CAPABILITY_ADD.has(capability.toUpperCase())) {
      invalid(
        'PackageValueInvalid',
        `/spec/security/capabilityAdd/${index}`,
        '请求的能力超出包上限'
      );
    }
  });
  if (security.seccompProfile.trim() === '') {
    invalid(
      'PackageFieldRequired',
      '/spec/security/seccompProfile',
      '需要声明 seccomp 配置文件类别'
    );
  }
  security.additionalGroups.forEach((group, index) => {
    if (group <= 0) {
      invalid(
        'PackageUnsafeIdentity',
        `/spec/security/additionalGroups/${index}`,
        '附加组不能为 root'
      );
    }
  });
}

function validateCompatibility(compatibility: PackageCompatibility): void {
  if (!VERSION_PATTERN.test(compatibility.minPlatformVersion)) {
    invalid(
      'PackageValueInvalid',
      '/spec/compatibility/minPlatformVersion',
      '最低平台版本必须是语义化版本'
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
      '最高平台版本必须是语义化版本或 major.x 范围'
    );
  }
  if (compatibility.dataSchemaVersion.trim() === '') {
    invalid('PackageFieldRequired', '/spec/compatibility/dataSchemaVersion', '需要数据架构版本');
  }
}

function validateEnvironments(
  items: readonly PackageEnvironmentTarget[],
  storage: ReadonlyMap<string, PackageStorageSlot>
): void {
  if (items.length === 0) {
    invalid('PackageFieldRequired', '/spec/environments', '至少需要一个受支持的环境目标');
  }
  const seen = new Set<string>();
  const requiresPersistentSemantics = [...storage.values()].some(
    (slot) => slot.class === 'persistent'
  );
  items.forEach((environment, index) => {
    const fieldPath = `/spec/environments/${index}`;
    if (!NAME_PATTERN.test(environment.key)) {
      invalid('PackageValueInvalid', `${fieldPath}/key`, '环境键无效');
    }
    if (seen.has(environment.key)) {
      invalid('PackageDuplicateName', `${fieldPath}/key`, '环境键必须唯一');
    }
    seen.add(environment.key);
    if (environment.os !== 'linux') {
      invalid('PackageValueInvalid', `${fieldPath}/os`, 'v1alpha1 仅接受 Linux OCI 工作负载');
    }
    if (environment.architecture !== 'amd64' && environment.architecture !== 'arm64') {
      invalid('PackageValueInvalid', `${fieldPath}/architecture`, '架构必须是 amd64 或 arm64');
    }
    if (environment.runtimeAPI.trim() === '') {
      invalid('PackageFieldRequired', `${fieldPath}/runtimeAPI`, '需要运行时 API 要求');
    }
    if (
      environment.cgroupMode !== 'v1' &&
      environment.cgroupMode !== 'v2' &&
      environment.cgroupMode !== 'any'
    ) {
      invalid('PackageValueInvalid', `${fieldPath}/cgroupMode`, 'cgroup 模式必须是 v1、v2 或 any');
    }
    if (
      requiresPersistentSemantics &&
      (!environment.filesystemFeatures.includes('atomic-rename') ||
        !environment.filesystemFeatures.includes('posix-owner-mode'))
    ) {
      invalid(
        'PackageValueInvalid',
        `${fieldPath}/filesystemFeatures`,
        '持久存储需要原子重命名与 POSIX 所有者/权限支持'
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
        '增强能力面必须引用已声明的服务'
      );
    }
    if (!safeHTTPPath(surface.path)) {
      invalid('PackageUnsafePath', `/spec/enhanced/${name}/path`, '增强能力面路径必须规范化');
    }
  }
}

/** Legacy ValidatePackageManifest: the full admissibility chain, in order. */
export function validatePackageManifest(manifest: PackageManifest): void {
  if (manifest.apiVersion !== PACKAGE_API_VERSION) {
    invalid(
      'PackageContractVersionUnsupported',
      '/apiVersion',
      '仅可读取 sandbox.tlaic.io/v1alpha1'
    );
  }
  if (manifest.kind !== PACKAGE_KIND) {
    invalid('PackageKindInvalid', '/kind', 'kind 必须是 AgentRuntimePackage');
  }
  if (!PACKAGE_KEY_PATTERN.test(manifest.metadata.key)) {
    invalid('PackageValueInvalid', '/metadata/key', 'key 必须是规范化的包标识符');
  }
  if (!VERSION_PATTERN.test(manifest.metadata.version)) {
    invalid('PackageValueInvalid', '/metadata/version', '版本必须是语义化版本');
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
  if (body.length === 0) issue('PackageManifestMalformed', '/', '清单为空');
  if (textEncoder.encode(body).length > MAX_MANIFEST_BYTES) {
    issue('PackageManifestTooLarge', '/', '清单超过 1 MiB');
  }
  let documents: ReturnType<typeof parseAllDocuments>;
  try {
    documents = parseAllDocuments(body, { schema: 'failsafe', uniqueKeys: false });
  } catch {
    issue('PackageManifestMalformed', '/', '清单不是有效的 JSON 或 YAML');
  }
  const documentList = documents;
  const first = documentList[0];
  if (!first || first.errors.length > 0) {
    issue('PackageManifestMalformed', '/', '清单不是有效的 JSON 或 YAML');
  }
  for (const extra of documentList.slice(1)) {
    if (extra.errors.length > 0) {
      issue('PackageManifestMalformed', '/', '清单包含无效的尾随文档');
    }
    if (extra.contents !== null && isNode(extra.contents)) {
      issue('PackageManifestMalformed', '/', '清单只允许包含一个文档');
    }
  }
  if (first!.contents === null || first!.contents === undefined) {
    issue('PackageManifestMalformed', '/', '清单缺少根节点');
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
        '清单不符合 v1alpha1 契约'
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
