import type { StorageEngine } from '@keeco/storage';
import type { SecretsBox } from '@keeco/secrets';
type Secrets = Pick<SecretsBox, 'encrypt' | 'decrypt'>;

async function sealedCredential(engine: StorageEngine, tenantId: string, sourceKey: string) {
  const row = (
    await engine.query(
      'SELECT credential_ref FROM skill_hub_source_credentials WHERE tenant_id = ? AND source_key = ?',
      [tenantId, sourceKey]
    )
  ).rows[0];
  return row ? String(row['credential_ref']) : null;
}

export function createSkillHubCredentialWriter(engine: StorageEngine, secretsBox: Secrets) {
  return {
    save: async (tenantId: string, sourceKey: string, apiKey: string) => {
      await engine.query(
        `INSERT INTO skill_hub_source_credentials (tenant_id, source_key, credential_ref)
                 VALUES (?, ?, ?)
               ON CONFLICT (tenant_id, source_key)
                 DO UPDATE SET credential_ref = excluded.credential_ref, updated_at = ?`,
        [tenantId, sourceKey, secretsBox.encrypt(apiKey), new Date().toISOString()]
      );
    },
    remove: async (tenantId: string, sourceKey: string) => {
      const result = await engine.query(
        'DELETE FROM skill_hub_source_credentials WHERE tenant_id = ? AND source_key = ?',
        [tenantId, sourceKey]
      );
      return result.changes === 1;
    },
    preview: async (tenantId: string, sourceKey: string) => {
      const sealed = await sealedCredential(engine, tenantId, sourceKey);
      if (sealed === null) return null;
      let plaintext: string;
      try {
        plaintext = secretsBox.decrypt(sealed);
      } catch {
        return '***';
      }
      const runes = [...plaintext];
      return runes.length <= 4
        ? '*'.repeat(runes.length)
        : `${runes.slice(0, 2).join('')}***${runes.slice(-2).join('')}`;
    }
  };
}

export function createSkillHubCredentialReader(
  engine: StorageEngine,
  secretsBox: Secrets | null,
  tenantId: string,
  unavailable: (message: string) => Error = (message) =>
    Object.assign(new Error(message), { code: 'hub_credential_unavailable' })
) {
  return {
    resolveApiKey: async (sourceKey: string) => {
      const sealed = await sealedCredential(engine, tenantId, sourceKey);
      if (sealed === null) return null;
      if (!secretsBox)
        throw unavailable('A hub credential exists but the secrets master key is not configured.');
      return secretsBox.decrypt(sealed);
    }
  };
}
