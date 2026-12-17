import { useMutation, useQueryClient } from '@tanstack/react-query';
import { pluginDigestSchema } from '@keeco/contracts';
import { entityIdSchema } from '@keeco/contracts/interaction/identity';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { apiCommand } from '@keeco/shared/api/client';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { standardPluginActionFailure } from '../../plugins/catalog/standardFailure';
import { refreshUIPlugins } from '../../plugins/uiPluginRefresh';
import { PluginMark } from '../PluginLibraryMark';
import { PluginVersion } from './MobilePluginSheet';
import { PluginEnableSwitch } from '../PluginEnableSwitch';
import { catalogStatusLabel } from '../PluginCatalogStatus';
import type { CatalogInstall } from '../capabilityInventory';
import type { PluginPackage } from '../pluginLibraryPresentation';
import {
  canTogglePlugin,
  pluginInstallActive,
  setPluginEnabled,
  type PluginInstallControl
} from '../pluginEnablement';
import './MobilePluginControl.css';

export function MobilePluginControl({
  row,
  pkg,
  name,
  busy
}: {
  row: CatalogInstall & PluginInstallControl;
  pkg: PluginPackage;
  name: string;
  busy: boolean;
}) {
  const client = useQueryClient();
  const { installation, revision } = row;
  const active = pluginInstallActive(installation.observedState);
  // The mobile host owns bundle components only. Code trust is a separate digest-bound
  // decision on this bridge, never an extra field on the enable command.
  const bundled =
    !!pkg.hostKey &&
    pkg.packageId === revision.packageId &&
    pkg.digest === revision.digest &&
    revision.components.some(({ kind, id }) => kind === 'bundle-host' && id === 'host');
  const needsReview = !active && bundled && !row.codeApproved;
  const allowed =
    canTogglePlugin(row) &&
    Number.isSafeInteger(installation.controlVersion) &&
    entityIdSchema.safeParse(installation.id).success &&
    (active ||
      (bundled &&
        entityIdSchema.safeParse(revision.packageId).success &&
        pluginDigestSchema.safeParse(revision.digest).success &&
        !revision.components.some(({ kind }) => kind === 'model-service')));
  const mutation = useMutation({
    mutationFn: async (action: 'approve' | boolean) => {
      if (!allowed || busy) return;
      if (action === 'approve') {
        if (needsReview)
          await apiCommand(
            '/api/v1/standard-plugins/packages/' + revision.packageId + '/code-approval',
            {
              digest: revision.digest,
              approved: true
            }
          );
      } else if (!needsReview && action !== active) {
        await setPluginEnabled(row, action);
      }
    },
    onSettled: () => refreshUIPlugins(client)
  });
  const pending = busy || mutation.isPending;
  const key = JSON.stringify([
    installation.id,
    installation.controlVersion,
    revision.packageId,
    revision.digest
  ]);
  return (
    <>
      {!allowed ? (
        <strong>
          {catalogStatusLabel(!active && !bundled ? 'unavailable' : installation.observedState)}
        </strong>
      ) : needsReview ? (
        <ConfirmActionButton
          mobileSheet
          key={key}
          danger={false}
          disabled={pending}
          confirmTitle={copy('允许运行 {{name}} 的此版本代码？', { name })}
          confirmLabel={copy('批准此版本')}
          confirmContent={
            <div className="mobile-plugin-confirm">
              <p>{copy('请核对来源和版本摘要。批准后仍需手动启用插件。')}</p>
              <PluginVersion pkg={pkg} />
            </div>
          }
          onConfirm={() => mutation.mutateAsync('approve')}
          describeError={standardPluginActionFailure}
        >
          {copy('审核代码')}
        </ConfirmActionButton>
      ) : (
        <PluginEnableSwitch
          key={key}
          row={row}
          name={name}
          busy={pending}
          confirmDetails={
            <div className="mobile-plugin-confirm mobile-plugin-sheet-source">
              <PluginMark pkg={pkg} />
              <strong>{name}</strong>
              <span>{pkg.originalVersion}</span>
            </div>
          }
          onChange={(enabled) => mutation.mutate(enabled)}
        />
      )}
      {mutation.isError && (
        <StatusNotice as="span" tone="error" role="alert">
          {standardPluginActionFailure(mutation.error)}
        </StatusNotice>
      )}
    </>
  );
}
