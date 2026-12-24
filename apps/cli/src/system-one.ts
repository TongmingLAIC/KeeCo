import type { HarnessBootstrap } from '@keeco/execution-plane';
import { pluginKeyEnabled } from '@keeco/plugins/composition';
import providers, {
  type DecisionProvider
} from '@keeco/plugins/composition/bindings/decision.provider';
import type { Pool } from 'pg';

export async function followSystemOneControl(
  harness: HarnessBootstrap,
  pool: Pool,
  workspaceId: string
) {
  if (providers.length > 1) throw new Error('ambiguous_decision_provider');
  const provider: DecisionProvider | undefined = (providers as readonly DecisionProvider[])[0];
  const enabled = () =>
    !provider
      ? Promise.resolve(false)
      : pluginKeyEnabled(
          async (sql, values) => (await pool.query(sql, [...values])).rows,
          workspaceId,
          provider.key,
          { requireActive: true }
        );
  harness.useSystemOneGuard(enabled);
  const refresh = async () => harness.setSystemOneEnabled(await enabled());
  await refresh();
  return refresh;
}
