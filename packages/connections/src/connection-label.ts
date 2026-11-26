/** SQLite domain v9. Applied migration statements are immutable. No credential reads. */
export const CONNECTION_LABEL_MIGRATION = [
  `ALTER TABLE connections ADD COLUMN display_label TEXT CHECK (display_label IS NULL OR length(display_label) BETWEEN 1 AND 500)`,
  `UPDATE connections SET display_label=(SELECT m.account_label FROM connection_legacy_migrations m
    WHERE m.connection_id=connections.id AND m.tenant_id=connections.tenant_id AND m.user_id=connections.user_id
      AND length(m.account_label) BETWEEN 1 AND 500)
    WHERE display_label IS NULL`,
  `UPDATE connections SET display_label=(SELECT a.label FROM connection_external_accounts a
    WHERE a.id=connections.external_account_id AND a.provider_id=connections.provider_id AND a.provider_app_id=connections.provider_app_id
      AND length(a.label) BETWEEN 1 AND 500)
    WHERE display_label IS NULL`
] as const;
