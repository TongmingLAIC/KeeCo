import type { ComponentProps, ReactNode } from 'react';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { CatalogEnableSwitch } from '@keeco/components/advanced/market/CatalogEnableSwitch';
import {
  canTogglePlugin,
  pluginInstallActive,
  type PluginInstallControl
} from './pluginEnablement';
import './PluginEnableSwitch.css';

export { CatalogEnableSwitch };

/** Enable or disable one installed plugin. Installation stays on the capability pages. */
export function PluginEnableSwitch({
  row,
  name,
  busy = false,
  catalog = false,
  confirmDetails,
  onChange
}: {
  row: PluginInstallControl;
  name: string;
  busy?: boolean;
  catalog?: boolean;
  confirmDetails?: ReactNode;
  onChange?: (enabled: boolean) => void;
}) {
  return (
    <PluginActivationSwitch
      key={row.installation.id}
      name={name}
      checked={pluginInstallActive(row.installation.observedState)}
      busy={busy}
      disabled={!canTogglePlugin(row)}
      confirmDisable={
        row.revision.components?.some((item) => item.kind === 'model-service')
          ? false
          : catalog
            ? 'catalog'
            : 'default'
      }
      confirmDetails={confirmDetails}
      {...(onChange ? { onChange } : {})}
    />
  );
}

export function PluginActivationSwitch({
  confirmDisable,
  confirmDetails,
  ...control
}: ComponentProps<typeof CatalogEnableSwitch> & {
  confirmDisable: 'catalog' | 'default' | false;
  confirmDetails?: ReactNode;
}) {
  const { name, checked, busy, disabled, onChange } = control;
  if (!checked || !onChange || !confirmDisable) return <CatalogEnableSwitch {...control} />;
  return (
    <ConfirmActionButton
      compactConfirmation={confirmDisable === 'catalog'}
      compactConfirmationPresentation={confirmDisable === 'catalog' ? 'catalog-danger' : undefined}
      mobileSheet={Boolean(confirmDetails)}
      confirmationTone="danger"
      confirmTitle={copy(confirmDisable === 'catalog' ? '停用{{name}}？' : '停用 {{name}}？', {
        name
      })}
      confirmLabel={copy('确认停用')}
      confirmContent={
        confirmDisable !== 'catalog' ? (
          <>
            {copy('停用后，相关会话暂时无法使用此插件。')}
            {confirmDetails}
          </>
        ) : (
          copy('停用后，相关会话暂时无法使用此插件。你可以随时在插件列表中重新启用。')
        )
      }
      disabled={!!busy || !!disabled}
      renderTrigger={(ask) => <CatalogEnableSwitch {...control} onChange={ask} />}
      onConfirm={() => onChange(false)}
    />
  );
}
