import type { StandardActor, StandardPluginService } from '@keeco/plugin-platform';

import providers, {
  type DecisionProvider
} from '@keeco/plugins/composition/bindings/decision.provider';

if (providers.length > 1) throw new Error('ambiguous_decision_provider');
export const decisionProvider: DecisionProvider | undefined = (
  providers as readonly DecisionProvider[]
)[0];
export const systemOnePackage = decisionProvider?.packageKey;
type Installation = Awaited<ReturnType<StandardPluginService['listInstallations']>>[number];

export async function systemOneAdmission(
  service: Pick<StandardPluginService, 'listInstallations' | 'authorizeComponent'>,
  actor: StandardActor,
  scope: 'tenant' | 'user',
  initialize: () => Promise<unknown>,
  ready: (row: Installation, resourceId: string) => boolean
) {
  if (!systemOnePackage) return;
  const read = async () =>
    (await service.listInstallations(actor, undefined, systemOnePackage)).filter(
      ({ installation }) =>
        installation.tenantId === actor.tenantId &&
        installation.scopeKind === scope &&
        installation.scopeId === (scope === 'tenant' ? null : actor.subjectId)
    );
  let rows = await read();
  // A stopped, uninstalled or independently upgraded revision is already a user choice.
  if (!rows.length) {
    await initialize();
    rows = await read();
  }
  const active = rows.filter((row) => row.installation.observedState !== 'tombstoned');
  if (active.length !== 1) return;
  const row = active[0]!;
  const { installation, revision, control, codeApproved } = row;
  if (
    !codeApproved ||
    revision.packageKey !== systemOnePackage ||
    installation.packageId !== revision.packageId ||
    installation.desiredState !== 'enabled' ||
    installation.observedState !== 'active' ||
    control.phase !== 'idle'
  )
    return;
  const acquisition = control.acquisitions.find(
    (part) =>
      part.componentId === 'host' &&
      part.packageId === revision.packageId &&
      part.controlVersion === installation.controlVersion &&
      !part.released &&
      !part.failure
  );
  if (!acquisition?.resourceId || !ready(row, acquisition.resourceId)) return;
  await service.authorizeComponent(
    actor,
    installation.id,
    'host',
    installation.controlVersion,
    revision.digest
  );
  return JSON.stringify([
    installation.id,
    revision.packageId,
    installation.controlVersion,
    acquisition.resourceId
  ]);
}
