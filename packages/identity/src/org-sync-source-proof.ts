import { createHash } from 'node:crypto';
import type { QueryResult, QueryResultRow } from 'pg';
import type { OrgSnapshot, OrgSyncInput } from './org-sync.js';

/** Facts produced by a trusted provider loader, never accepted from the sync request.
 * reference identifies the existing source authority; bindingDigest includes its
 * actual application/organization/credential/configuration revisions. No secrets. */
export interface OrgSyncSourceProof {
  version: 'keeco-org-source-v1';
  tenantId: string;
  provider: OrgSyncInput['provider'];
  externalOrgId: string;
  loginHostname: string;
  authority: string;
  reference: string;
  bindingDigest: string;
  observedAt: string;
  expiresAt: string;
}
export interface OrgSyncSourceReader {
  query<Row extends QueryResultRow = QueryResultRow>(
    sql: string,
    values?: unknown[]
  ): Promise<QueryResult<Row>>;
}
export interface OrgSyncSourceAuthority {
  /** Use this exact transaction client. Lock the original source/authorization/
   * configuration/credential rows until COMMIT, then compare the full proof.
   * Called before and after writes; do not borrow another pool connection or
   * trust the proof as permission. Verification must stay read-only and bounded;
   * this service retains ownership of the transaction. */
  verify(
    client: OrgSyncSourceReader,
    context: {
      readonly input: Readonly<OrgSyncInput>;
      readonly proof: Readonly<OrgSyncSourceProof>;
      readonly stage: 'preview' | 'apply';
    }
  ): Promise<void>;
}
const fields = [
  'version',
  'tenantId',
  'provider',
  'externalOrgId',
  'loginHostname',
  'authority',
  'reference',
  'bindingDigest',
  'observedAt',
  'expiresAt'
] as const;
export function parseOrgSyncSourceProof(value: unknown): OrgSyncSourceProof | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (
    Object.keys(row).length !== fields.length ||
    fields.some((key) => typeof row[key] !== 'string')
  )
    return null;
  if (
    row['version'] !== 'keeco-org-source-v1' ||
    !/^[a-z][a-z0-9-]{0,63}$/.test(String(row['provider'])) ||
    ['tenantId', 'externalOrgId', 'authority', 'reference'].some(
      (key) => !String(row[key]).trim() || String(row[key]).length > 512
    ) ||
    !/^sha256:[a-f0-9]{64}$/.test(String(row['bindingDigest']))
  )
    return null;
  const observed = Date.parse(String(row['observedAt'])),
    expires = Date.parse(String(row['expiresAt']));
  if (
    !Number.isFinite(observed) ||
    !Number.isFinite(expires) ||
    expires <= observed ||
    expires - observed > 3600000 ||
    new Date(observed).toISOString() !== row['observedAt'] ||
    new Date(expires).toISOString() !== row['expiresAt']
  )
    return null;
  return Object.freeze(structuredClone(row)) as unknown as OrgSyncSourceProof;
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
/** JSONB key ordering must not change the exact content approved in preview. */
export function provenOrgSnapshotDigest(input: OrgSyncInput, snapshot: OrgSnapshot): string {
  return createHash('sha256')
    .update(
      canonical({
        version: 'keeco-org-snapshot-v2',
        tenantId: input.tenantId,
        provider: input.provider,
        loginHostname: input.loginHostname ?? '',
        targetTeamId: input.targetTeamId,
        strategy: input.strategy,
        snapshot: {
          externalOrgId: snapshot.externalOrgId,
          departments: snapshot.departments,
          users: snapshot.users,
          sourceProof: snapshot.sourceProof
        }
      })
    )
    .digest('hex');
}
