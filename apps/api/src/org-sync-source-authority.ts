import { webDirectoryFor } from './composition/web/connector-catalog.js';
import { createHash } from 'node:crypto';
import {
  OrgSyncError,
  type OrgSyncInput,
  type OrgSyncSourceAuthority,
  type OrgSyncSourceProof,
  type OrgSyncSourceReader
} from '@keeco/identity';

const authority = 'keeco-enterprise-directory-v1';
type SourceInput = Pick<OrgSyncInput, 'tenantId' | 'provider' | 'loginHostname'>;
type Row = Record<string, unknown>;
interface PlatformSource {
  host: Row;
  oauth: Row;
  host_revision: string;
  oauth_revision: string;
}

function unavailable(): never {
  throw new OrgSyncError('org_provider_unavailable', '目录来源配置或凭据不可用。', 503);
}
function changed(): never {
  throw new OrgSyncError('org_source_changed', '目录来源已变化，请重新预览。', 409);
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Row)[key])}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
function hostname(value: string): string {
  try {
    const url = new URL(`http://${value}`);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash)
      return unavailable();
    return url.hostname.toLowerCase();
  } catch {
    return unavailable();
  }
}

/** Shared source selection for the provider loader and the original domain
 * transaction. No pool is owned here, and no credential is decrypted. xmin
 * binds the observed row generation even if a configuration is changed back.
 * JSONB preserves the full timestamp precision of the original records. */
async function readSource(reader: OrgSyncSourceReader, input: SourceInput, lock: boolean) {
  const result = await reader.query<{
    enterprise: Row;
    tenant: Row;
    enterprise_revision: string;
    tenant_revision: string;
    observed_at: Date;
  }>(
    `SELECT to_jsonb(e) AS enterprise, to_jsonb(t) AS tenant,
       e.xmin::text AS enterprise_revision, t.xmin::text AS tenant_revision,
       clock_timestamp() AS observed_at
     FROM enterprise_auth_settings e JOIN identity_tenants t ON t.id=e.tenant_id
     WHERE e.tenant_id=$1 AND e.provider=$2 ${lock ? 'FOR SHARE OF e,t' : ''}`,
    [input.tenantId, input.provider]
  );
  if (result.rows.length !== 1) return unavailable();
  const original = result.rows[0]!;
  const e = original.enterprise;
  if (
    e.enabled !== true ||
    original.tenant.kind !== 'organization' ||
    original.tenant.status !== 'active' ||
    typeof e.corp_id !== 'string' ||
    !e.corp_id.trim()
  )
    return unavailable();
  let clientId = e.client_id,
    sealed = e.client_secret_sealed;
  let purpose: 'enterprise-auth-secret' | 'platform-oauth-secret' = 'enterprise-auth-secret';
  let platform: PlatformSource | null = null;
  const platformLoginEnabled = webDirectoryFor(input.provider)?.directory.platformLoginEnabled;
  if (!clientId && !sealed && platformLoginEnabled) {
    const host = await reader.query<PlatformSource>(
      `SELECT to_jsonb(h) AS host, to_jsonb(o) AS oauth,
         h.xmin::text AS host_revision, o.xmin::text AS oauth_revision
       FROM platform_login_hosts h JOIN platform_oauth_settings o ON o.host_id=h.id
       WHERE h.hostname=$1 AND o.provider=$2 ${lock ? 'FOR SHARE OF h,o' : ''}`,
      [hostname(input.loginHostname ?? ''), input.provider]
    );
    if (host.rows.length !== 1) return unavailable();
    platform = host.rows[0]!;
    if (!platformLoginEnabled(platform.host) || platform.oauth.enabled !== true)
      return unavailable();
    clientId = platform.oauth.client_id;
    sealed = platform.oauth.client_secret_sealed;
    purpose = 'platform-oauth-secret';
  }
  if (typeof clientId !== 'string' || !clientId.trim() || typeof sealed !== 'string' || !sealed)
    return unavailable();
  const reference = JSON.stringify([input.tenantId, input.provider, platform?.host.id ?? null]);
  const bindingDigest = `sha256:${createHash('sha256')
    .update(
      canonical({
        authority,
        tenantId: input.tenantId,
        provider: input.provider,
        loginHostname: input.loginHostname ?? '',
        enterprise: e,
        tenant: original.tenant,
        enterpriseRevision: original.enterprise_revision,
        tenantRevision: original.tenant_revision,
        platform
      })
    )
    .digest('hex')}`;
  return {
    reference,
    bindingDigest,
    observedAt: original.observed_at.toISOString(),
    externalOrgId: e.corp_id,
    tenantName: typeof original.tenant.name === 'string' ? original.tenant.name : '',
    credentials: Object.freeze({ clientId, clientSecretSealed: sealed, purpose })
  };
}

/** Capture BEFORE requesting the provider token. The loader must use exactly
 * these credentials and complete only after that token proves the organization
 * and finishes the directory read. Completion never rereads configuration to
 * bless an old provider response. It is not itself a platform verification. */
export async function captureOrgSyncSource(reader: OrgSyncSourceReader, input: SourceInput) {
  const scope = Object.freeze({ ...input });
  const source = await readSource(reader, scope, false);
  return Object.freeze({
    credentials: source.credentials,
    externalOrgId: source.externalOrgId,
    tenantName: source.tenantName,
    complete(verifiedExternalOrgId: string): Readonly<OrgSyncSourceProof> {
      if (verifiedExternalOrgId !== source.externalOrgId) return changed();
      return Object.freeze({
        version: 'keeco-org-source-v1',
        authority,
        tenantId: scope.tenantId,
        provider: scope.provider,
        loginHostname: scope.loginHostname ?? '',
        externalOrgId: source.externalOrgId,
        reference: source.reference,
        bindingDigest: source.bindingDigest,
        observedAt: source.observedAt,
        expiresAt: new Date(Date.parse(source.observedAt) + 5 * 60_000).toISOString()
      });
    }
  });
}

/** Use only with OrgSyncService's original transaction reader. Locks survive
 * this method until the caller's COMMIT; its final verification also catches
 * configuration changes made by domain triggers in that same transaction. */
export const orgSyncSourceAuthority: OrgSyncSourceAuthority = {
  async verify(reader, { input, proof }) {
    if (
      proof.version !== 'keeco-org-source-v1' ||
      proof.authority !== authority ||
      proof.tenantId !== input.tenantId ||
      proof.provider !== input.provider ||
      proof.loginHostname !== (input.loginHostname ?? '')
    )
      return changed();
    let current: Awaited<ReturnType<typeof readSource>>;
    try {
      current = await readSource(reader, input, true);
    } catch (error) {
      if (error instanceof OrgSyncError && error.code === 'org_provider_unavailable')
        return changed();
      throw error;
    }
    if (
      proof.reference !== current.reference ||
      proof.bindingDigest !== current.bindingDigest ||
      proof.externalOrgId !== current.externalOrgId
    )
      return changed();
  }
};
