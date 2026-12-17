import type { ReactNode } from 'react';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { CatalogEnableSwitch } from '@keeco/components/advanced/market/CatalogEnableSwitch';
import {
  canTogglePlugin,
  pluginInstallActive,
  type PluginInstallControl
} from './pluginEnablement';

export { CatalogEnableSwitch };

/** Enable or disable one installed plugin. Installation stays on the capability pages. */
export function PluginEnableSwitch({
  row,
  name,
  busy = false,
  confirmDetails,
  onChange
}: {
  row: PluginInstallControl;
  name: string;
  busy?: boolean;
  confirmDetails?: ReactNode;
  onChange?: (enabled: boolean) => void;
}) {
  const active = pluginInstallActive(row.installation.observedState);
  const toggle = (change?: (enabled: boolean) => void) => (
    <CatalogEnableSwitch
      name={name}
      checked={active}
      busy={busy}
      disabled={!canTogglePlugin(row)}
      {...(change ? { onChange: change } : {})}
    />
  );
  if (
    !active ||
    !onChange ||
    row.revision.components?.some((item) => item.kind === 'model-service')
  )
    return toggle(onChange);
  return (
    <ConfirmActionButton
      mobileSheet={Boolean(confirmDetails)}
      key={row.installation.id}
      confirmationTone="danger"
      confirmTitle={copy('停用 {{name}}？', { name })}
      confirmLabel={copy('确认停用')}
      confirmContent={
        <>
          {copy('停用后，相关会话暂时无法使用此插件。')}
          {confirmDetails}
        </>
      }
      disabled={busy || !canTogglePlugin(row)}
      renderTrigger={(ask) => toggle(ask)}
      onConfirm={() => onChange(false)}
    />
  );
}
