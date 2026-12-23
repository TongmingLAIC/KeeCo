import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import { AgentPlatformError } from './types.js';
import { isValidPluginDigest } from './plugin-resolution.js';

/**
 * Validation evidence domain (P12c batch 6 b-4d), ported from the legacy Go
 * `agent/domain/policy.go` evidence half (ValidationFinding /
 * ValidationEvidence / NewValidationEvidence / validationEvidenceDigest /
 * normalizeValidationFindings / safeEvidenceIdentity / validPolicyCode):
 * - evidence is the immutable, digest-addressed record of one validation
 *   suite outcome for one candidate; failed/inconclusive results require
 *   findings; reason codes derive from the findings (unique + sorted);
 * - the evidence digest commits to `validation-evidence.tlaic.io/v1` over the
 *   sorted-key stable-stringify authority document (platform canonical JSON
 *   stance: authoritative within this platform, not byte-compatible with the
 *   Go backend);
 * - expiry persists at millisecond precision (JS Date); the legacy
 *   microsecond truncation for the Postgres round trip is a no-op here.
 */

export const VALIDATION_EVIDENCE_SCHEMA_V1 = 'validation-evidence.tlaic.io/v1';

export const newValidationEvidenceId = () => newEntityId();

/** Legacy validation suite vocabulary (domain/policy.go constants). */
export const VALIDATION_SUITES = [
  'workflow-static',
  'dependency-resolution',
  'policy',
  'artifact-supply-chain',
  'sandbox-conformance'
] as const;
export type ValidationSuite = (typeof VALIDATION_SUITES)[number];

export type EvidenceResult = 'passed' | 'failed' | 'inconclusive';

export interface ValidationFinding {
  readonly code: string;
  readonly path: string;
  readonly nodeId: string;
  readonly port: string;
  readonly expressionPath: string;
  readonly expected: string;
  readonly actual: string;
  readonly message: string;
}

export interface ValidationEvidenceRecord {
  readonly tenantId: string;
  readonly id: string;
  readonly agentId: string;
  readonly candidateId: string;
  readonly candidateDigest: string;
  readonly suite: string;
  readonly executor: string;
  readonly environmentFingerprint: string;
  readonly policyRevision: string;
  readonly result: EvidenceResult;
  readonly payloadDigest: string;
  readonly evidenceDigest: string;
  readonly reasonCodes: readonly string[];
  readonly findings: readonly ValidationFinding[];
  readonly expiresAt: Date | null;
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

function evidenceInvalid(message: string): never {
  throw new AgentPlatformError('validation_evidence_invalid', message);
}

/** Legacy normalizedIdentifier (lowercase dns-ish, 1..128). */
export function isNormalizedSuiteIdentifier(value: string): boolean {
  if (value === '' || value.length > 128) return false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    const ok =
      (character >= 'a' && character <= 'z') ||
      (character >= '0' && character <= '9') ||
      (index > 0 && (character === '-' || character === '_'));
    if (!ok) return false;
  }
  return true;
}

/** Legacy safeEvidenceIdentity (executor/policy revision vocabulary). */
export function isSafeEvidenceIdentity(value: string): boolean {
  if (value === '' || value.length > 256 || value.trim() !== value) return false;
  for (const character of value) {
    const ok =
      (character >= 'a' && character <= 'z') ||
      (character >= 'A' && character <= 'Z') ||
      (character >= '0' && character <= '9') ||
      '-_./:@'.includes(character);
    if (!ok) return false;
  }
  return true;
}

/** Legacy validPolicyCode. */
export function isValidPolicyCode(value: string): boolean {
  if (value === '' || value.length > 128 || value.trim() !== value) return false;
  for (const character of value) {
    const ok =
      (character >= 'a' && character <= 'z') ||
      (character >= 'A' && character <= 'Z') ||
      (character >= '0' && character <= '9') ||
      character === '-' ||
      character === '_' ||
      character === '.';
    if (!ok) return false;
  }
  return true;
}

/** Legacy containsSensitiveMaterial stance for finding text. */
const SENSITIVE_MARKERS = [/bearer/i, /token=/i, /api_key=/i, /password=/i, /secret=/i];
const containsSensitiveMaterial = (value: string): boolean =>
  SENSITIVE_MARKERS.some((marker) => marker.test(value));

/** Legacy normalizedUniqueStrings (trim, drop empty, dedupe, keep order). */
function normalizedUniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed === '' || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

const findingSortKey = (finding: ValidationFinding): string =>
  [finding.code, finding.path, finding.expected, finding.actual, finding.message].join(' ');

/** Legacy normalizeValidationFindings: trim, validate, sort; reason codes. */
export function normalizeValidationFindings(values: readonly ValidationFinding[]): {
  findings: ValidationFinding[];
  reasonCodes: string[];
} {
  const findings = values.map((finding) => ({
    code: finding.code.trim(),
    path: finding.path.trim(),
    nodeId: finding.nodeId.trim(),
    port: finding.port.trim(),
    expressionPath: finding.expressionPath.trim(),
    expected: finding.expected.trim(),
    actual: finding.actual.trim(),
    message: finding.message.trim()
  }));
  for (const finding of findings) {
    if (
      !isValidPolicyCode(finding.code) ||
      finding.path === '' ||
      !finding.path.startsWith('/') ||
      finding.path.length > 2048 ||
      finding.expected === '' ||
      finding.expected.length > 1024 ||
      finding.actual === '' ||
      finding.actual.length > 1024 ||
      finding.nodeId.length > 128 ||
      finding.port.length > 128 ||
      finding.expressionPath.length > 2048 ||
      finding.message.length > 2048 ||
      containsSensitiveMaterial(finding.path + finding.expected + finding.actual + finding.message)
    )
      evidenceInvalid('validation finding is invalid');
  }
  findings.sort((left, right) => {
    const a = findingSortKey(left);
    const b = findingSortKey(right);
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const reasonCodes = normalizedUniqueStrings(findings.map((finding) => finding.code)).sort();
  return { findings, reasonCodes };
}

/** Legacy validationEvidenceDigest over the authority document. */
export function validationEvidenceDigest(
  evidence: Omit<ValidationEvidenceRecord, 'evidenceDigest'>
): string {
  return sha256(
    stableStringify({
      schemaVersion: VALIDATION_EVIDENCE_SCHEMA_V1,
      tenantId: evidence.tenantId,
      agentId: evidence.agentId,
      candidateId: evidence.candidateId,
      candidateDigest: evidence.candidateDigest,
      suite: evidence.suite,
      executor: evidence.executor,
      environmentFingerprint: evidence.environmentFingerprint,
      policyRevision: evidence.policyRevision,
      result: evidence.result,
      payloadDigest: evidence.payloadDigest,
      findings: evidence.findings,
      ...(evidence.expiresAt !== null ? { expiresAt: evidence.expiresAt.toISOString() } : {})
    })
  );
}

/** Legacy NewValidationEvidence. */
export function newValidationEvidence(input: {
  id: string;
  candidate: {
    tenantId: string;
    agentId: string;
    id: string;
    candidateDigest: string;
  };
  suite: string;
  executor: string;
  environmentFingerprint: string;
  policyRevision: string;
  result: EvidenceResult;
  payloadDigest: string;
  findings: readonly ValidationFinding[];
  expiresAt: Date | null;
  actor: string;
  now: Date;
}): ValidationEvidenceRecord {
  const id = input.id.trim();
  const suite = input.suite.trim();
  const executor = input.executor.trim();
  const environmentFingerprint = input.environmentFingerprint.trim();
  const policyRevision = input.policyRevision.trim();
  const payloadDigest = input.payloadDigest.trim();
  const actor = input.actor.trim();
  const { tenantId, agentId, id: candidateId, candidateDigest } = input.candidate;
  if (
    id === '' ||
    tenantId.trim() === '' ||
    agentId.trim() === '' ||
    candidateId.trim() === '' ||
    candidateDigest.trim() === '' ||
    suite === '' ||
    executor === '' ||
    environmentFingerprint === '' ||
    policyRevision === '' ||
    payloadDigest === '' ||
    actor === ''
  )
    evidenceInvalid('validation evidence requires a complete identity');
  if (
    !isValidPluginDigest(candidateDigest) ||
    !isValidPluginDigest(environmentFingerprint) ||
    !isValidPluginDigest(payloadDigest) ||
    !isNormalizedSuiteIdentifier(suite) ||
    !isSafeEvidenceIdentity(executor) ||
    !isSafeEvidenceIdentity(policyRevision)
  )
    evidenceInvalid('validation evidence identity is invalid');
  if (input.result !== 'passed' && input.result !== 'failed' && input.result !== 'inconclusive')
    evidenceInvalid('validation evidence result is invalid');
  const { findings, reasonCodes } = normalizeValidationFindings(input.findings);
  if (input.result !== 'passed' && findings.length === 0)
    evidenceInvalid('failed validation evidence requires findings');
  let expiresAt: Date | null = null;
  if (input.expiresAt !== null) {
    const value = new Date(input.expiresAt.getTime());
    if (Number.isNaN(value.getTime()) || value.getTime() <= input.now.getTime())
      evidenceInvalid('validation evidence expiry is invalid');
    expiresAt = value;
  }
  const base = {
    tenantId: tenantId.trim(),
    id,
    agentId: agentId.trim(),
    candidateId: candidateId.trim(),
    candidateDigest: candidateDigest.trim(),
    suite,
    executor,
    environmentFingerprint,
    policyRevision,
    result: input.result,
    payloadDigest,
    reasonCodes,
    findings,
    expiresAt,
    createdBy: actor,
    createdAt: input.now
  };
  return { ...base, evidenceDigest: validationEvidenceDigest(base) };
}

/**
 * Evidence snapshots persist as a closed JSON document (platform store
 * convention); decode re-validates and re-derives the digest.
 */
export function encodeValidationEvidenceSnapshot(
  value: ValidationEvidenceRecord
): Record<string, unknown> {
  if (validationEvidenceDigest(value) !== value.evidenceDigest)
    evidenceInvalid('validation evidence snapshot does not match its digest');
  return JSON.parse(
    stableStringify({
      schemaVersion: VALIDATION_EVIDENCE_SCHEMA_V1,
      id: value.id,
      tenantId: value.tenantId,
      agentId: value.agentId,
      candidateId: value.candidateId,
      candidateDigest: value.candidateDigest,
      suite: value.suite,
      executor: value.executor,
      environmentFingerprint: value.environmentFingerprint,
      policyRevision: value.policyRevision,
      result: value.result,
      payloadDigest: value.payloadDigest,
      reasonCodes: value.reasonCodes,
      findings: value.findings,
      expiresAt: value.expiresAt === null ? null : value.expiresAt.toISOString(),
      createdBy: value.createdBy,
      createdAt: value.createdAt.toISOString()
    })
  ) as Record<string, unknown>;
}

const SNAPSHOT_KEYS = new Set([
  'schemaVersion',
  'id',
  'tenantId',
  'agentId',
  'candidateId',
  'candidateDigest',
  'suite',
  'executor',
  'environmentFingerprint',
  'policyRevision',
  'result',
  'payloadDigest',
  'reasonCodes',
  'findings',
  'expiresAt',
  'createdBy',
  'createdAt'
]);

export function decodeValidationEvidenceSnapshot(
  snapshot: unknown,
  expectedEvidenceDigest: string
): ValidationEvidenceRecord {
  if (typeof snapshot !== 'object' || snapshot === null || Array.isArray(snapshot))
    evidenceInvalid('validation evidence snapshot is malformed');
  const wire = snapshot as Record<string, unknown>;
  for (const key of Object.keys(wire)) {
    if (!SNAPSHOT_KEYS.has(key))
      evidenceInvalid(`validation evidence snapshot has unknown field '${key}'`);
  }
  if (wire['schemaVersion'] !== VALIDATION_EVIDENCE_SCHEMA_V1)
    evidenceInvalid('validation evidence snapshot schema mismatch');
  try {
    const expiresAtRaw = wire['expiresAt'];
    const expiresAt =
      expiresAtRaw === null || expiresAtRaw === undefined ? null : new Date(expiresAtRaw as string);
    if (expiresAt !== null && Number.isNaN(expiresAt.getTime()))
      evidenceInvalid('validation evidence snapshot expiresAt is invalid');
    const createdAt = new Date(wire['createdAt'] as string);
    if (typeof wire['createdAt'] !== 'string' || Number.isNaN(createdAt.getTime()))
      evidenceInvalid('validation evidence snapshot createdAt is invalid');
    const record: ValidationEvidenceRecord = {
      tenantId: wire['tenantId'] as string,
      id: wire['id'] as string,
      agentId: wire['agentId'] as string,
      candidateId: wire['candidateId'] as string,
      candidateDigest: wire['candidateDigest'] as string,
      suite: wire['suite'] as string,
      executor: wire['executor'] as string,
      environmentFingerprint: wire['environmentFingerprint'] as string,
      policyRevision: wire['policyRevision'] as string,
      result: wire['result'] as EvidenceResult,
      payloadDigest: wire['payloadDigest'] as string,
      evidenceDigest: '',
      reasonCodes: (wire['reasonCodes'] ?? []) as string[],
      findings: ((wire['findings'] ?? []) as ValidationFinding[]).map((finding) => ({
        code: finding.code,
        path: finding.path,
        nodeId: finding.nodeId,
        port: finding.port,
        expressionPath: finding.expressionPath,
        expected: finding.expected,
        actual: finding.actual,
        message: finding.message
      })),
      expiresAt,
      createdBy: wire['createdBy'] as string,
      createdAt
    };
    const digest = validationEvidenceDigest(record);
    if (digest !== expectedEvidenceDigest)
      evidenceInvalid('validation evidence snapshot digest drifted from the stored digest');
    return { ...record, evidenceDigest: digest };
  } catch (error) {
    if (error instanceof AgentPlatformError) throw error;
    evidenceInvalid('validation evidence snapshot field types are invalid');
  }
}
