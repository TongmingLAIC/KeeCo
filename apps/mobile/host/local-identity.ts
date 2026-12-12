/** Trusted mobile identity uses the same installation owner as desktop. */
import {
  LocalOwnerStore,
  openSqliteLocalOwnerStore,
  type IdentityCryptoPort,
  type OutboundCredentialSealer
} from '@keeco/identity/portable';
import { assertSqliteDriverShape, type SqliteDriverPort } from '@keeco/storage/driver';

export interface MobileLocalIdentitySettings {
  readonly sessionTtlMs: number;
  /** Retained settings wire compatibility; no local remember-me account exists. */
  readonly rememberMeTtlMs: number;
  readonly now?: () => Date;
}
export interface MobileLocalIdentityOptions extends MobileLocalIdentitySettings {
  readonly crypto: IdentityCryptoPort;
  readonly sealer: OutboundCredentialSealer;
  readonly openLegacyProviderSecret?: (reference: string) => string | null;
  readonly deviceName: string;
}
export async function openMobileLocalIdentity(
  database: SqliteDriverPort,
  options: MobileLocalIdentityOptions
): Promise<LocalOwnerStore> {
  assertSqliteDriverShape(database);
  const store = await openSqliteLocalOwnerStore(database, {
    sessionTtlMs: options.sessionTtlMs,
    crypto: options.crypto,
    sealer: options.sealer,
    ...(options.openLegacyProviderSecret
      ? { openLegacyProviderSecret: options.openLegacyProviderSecret }
      : {}),
    deviceName: options.deviceName,
    ...(options.now === undefined ? {} : { now: options.now })
  });
  await store.ensure();
  return store;
}
export function mobileLocalOwnerMetadata(input: { readonly userAgent?: string }): {
  ip: null;
  userAgent: string | null;
} {
  return { ip: null, userAgent: input.userAgent ?? null };
}
