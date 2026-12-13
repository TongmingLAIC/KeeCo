import {
  openSqliteAccountIdentityStore,
  openSqliteLocalOwnerStore,
  type SqliteOwnerDatabase
} from '@keeco/identity';
import { mobileTestSecrets } from './mobile-secrets.js';

/** Real isolated identity and AES-GCM. Contains no model or network adapter. */
export async function ensureTestLocalOwner(db: SqliteOwnerDatabase) {
  return (await openTestLocalOwner(db)).ensure();
}

export async function openTestLocalOwner(db: SqliteOwnerDatabase) {
  const secrets = mobileTestSecrets(db.path);
  const store = await openSqliteLocalOwnerStore(db, {
    deviceName: 'Isolated test host',
    sessionTtlMs: 60_000,
    sealer: {
      activeKeyId: async () => secrets.activeKeyId(),
      seal: async (text, aad) => secrets.sealAad(text, Buffer.from(aad ?? []).toString('base64')),
      unseal: async (text, aad) => secrets.openAad(text, Buffer.from(aad ?? []).toString('base64'))
    }
  });
  return store;
}

/** Seed the historical account before the real owner migration on an isolated database. */
export async function seedLegacyLocalAccount(db: SqliteOwnerDatabase) {
  const legacy = await openSqliteAccountIdentityStore(db, {
    sessionTtlMs: 60_000,
    rememberMeTtlMs: 60_000
  });
  return (await legacy.localDefault({ ip: null, userAgent: null })).login.principal.authentication
    .accountId;
}
