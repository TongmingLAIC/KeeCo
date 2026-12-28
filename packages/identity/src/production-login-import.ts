import type { Pool } from 'pg';
import { newEntityId } from '@keeco/ids';

/** Preserve registered login origins and client identity. Ciphertext is
 * rewrapped by the trusted secrets owner for the destination's explicit AAD. */
export async function importProductionLoginHosts(
  pool: Pool,
  options: {
    sourceSchema: string;
    apply?: boolean;
    rewrapSecret: (ciphertext: string, kind: 'oauth' | 'smtp') => string;
  }
) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(options.sourceSchema)) throw new Error('源 schema 无效。');
  const source = `"${options.sourceSchema}"`;
  const client = await pool.connect();
  const report = { hosts: 0, providers: 0, alreadyMapped: 0, apply: options.apply ?? false };
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    if (
      (await client.query('SELECT current_schema() AS name')).rows[0].name === options.sourceSchema
    )
      throw new Error('源与目标不能相同。');
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext(current_schema()),hashtext('production-login-import'))"
    );
    for (const host of (
      await client.query(`SELECT * FROM ${source}.platform_login_hosts ORDER BY hostname`)
    ).rows) {
      if (
        (
          await client.query(
            'SELECT 1 FROM login_host_migration_map WHERE source_schema=$1 AND source_id=$2',
            [options.sourceSchema, host.id]
          )
        ).rowCount
      ) {
        report.alreadyMapped++;
        continue;
      }
      const existing = (
        await client.query('SELECT id FROM platform_login_hosts WHERE hostname=$1', [host.hostname])
      ).rows[0];
      const id = existing?.id ?? newEntityId();
      if (host.is_default)
        await client.query('UPDATE platform_login_hosts SET is_default=false WHERE is_default');
      await client.query(
        `INSERT INTO platform_login_hosts(id,hostname,display_name,is_default,password_enabled,email_otp_enabled,feishu_enabled,dingtalk_enabled,wecom_enabled,
        smtp_host,smtp_port,smtp_username,smtp_password_sealed,smtp_from_address,smtp_from_name,smtp_use_tls,created_at,updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
        ON CONFLICT (hostname) DO UPDATE SET display_name=EXCLUDED.display_name,is_default=EXCLUDED.is_default,
        password_enabled=EXCLUDED.password_enabled,email_otp_enabled=EXCLUDED.email_otp_enabled,feishu_enabled=EXCLUDED.feishu_enabled,
        dingtalk_enabled=EXCLUDED.dingtalk_enabled,wecom_enabled=EXCLUDED.wecom_enabled,smtp_host=EXCLUDED.smtp_host,smtp_port=EXCLUDED.smtp_port,
        smtp_username=EXCLUDED.smtp_username,smtp_password_sealed=EXCLUDED.smtp_password_sealed,smtp_from_address=EXCLUDED.smtp_from_address,
        smtp_from_name=EXCLUDED.smtp_from_name,smtp_use_tls=EXCLUDED.smtp_use_tls,updated_at=EXCLUDED.updated_at`,
        [
          id,
          host.hostname,
          host.display_name,
          host.is_default,
          host.password_enabled,
          host.email_otp_enabled,
          host.feishu_enabled,
          host.dingtalk_enabled,
          host.wecom_enabled,
          host.smtp_host,
          host.smtp_port,
          host.smtp_username,
          host.smtp_password_ciphertext
            ? options.rewrapSecret(host.smtp_password_ciphertext, 'smtp')
            : null,
          host.smtp_from_address,
          host.smtp_from_name,
          host.smtp_use_tls,
          host.created_at,
          host.updated_at
        ]
      );
      for (const provider of (
        await client.query(`SELECT * FROM ${source}.platform_enterprise_oauth WHERE host_id=$1`, [
          host.id
        ])
      ).rows) {
        await client.query(
          `INSERT INTO platform_oauth_settings(host_id,provider,enabled,client_id,client_secret_sealed,redirect_uri,scope,auth_url,token_url,user_info_url,extra_config,created_at,updated_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [
            id,
            provider.provider,
            provider.enabled,
            provider.client_id,
            provider.client_secret_ciphertext
              ? options.rewrapSecret(provider.client_secret_ciphertext, 'oauth')
              : null,
            provider.redirect_uri,
            provider.scope,
            provider.auth_url,
            provider.token_url,
            provider.user_info_url,
            JSON.stringify(provider.extra_config),
            provider.created_at,
            provider.updated_at
          ]
        );
        report.providers++;
      }
      await client.query('INSERT INTO login_host_migration_map VALUES ($1,$2,$3)', [
        options.sourceSchema,
        host.id,
        id
      ]);
      report.hosts++;
    }
    await client.query(options.apply ? 'COMMIT' : 'ROLLBACK');
    return report;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
