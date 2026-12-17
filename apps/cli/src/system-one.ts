import type { HarnessBootstrap } from '@keeco/execution-plane';
import { pluginKeyEnabled } from '@keeco/plugins/composition';
import { systemOneProjection } from '@keeco/plugins/system-one';
import type { Pool } from 'pg';

export async function followSystemOneControl(
  harness: HarnessBootstrap,
  pool: Pool,
  workspaceId: string
) {
  const enabled = () =>
    pluginKeyEnabled(
      async (sql, values) => (await pool.query(sql, [...values])).rows,
      workspaceId,
      systemOneProjection.key,
      { requireActive: true }
    );
  harness.useSystemOneGuard(enabled);
  const refresh = async () => harness.setSystemOneEnabled(await enabled());
  await refresh();
  return refresh;
}
