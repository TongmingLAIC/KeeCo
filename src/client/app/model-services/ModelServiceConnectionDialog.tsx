import { useEffect, useState, type ReactNode } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import { Modal } from '@keeco/components/basic';
import { useDesktopWindow } from '@keeco/components/advanced/DesktopWindowContext';
import { ProviderMark } from '@keeco/components/advanced/ProviderConnectionFields';
import { languageProviderChoices } from '@keeco/shared/modelConfiguration';
import type { SelfMaasCatalogView, SelfMaasProviderView } from '@keeco/shared/api';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import sheetModel from '@keeco/shared/assets/mobile/models/sheetModel.svg';
import { ModelSetupWizard } from '../onboarding/ModelConnectionForm';
import type { ModelServiceRouteChoice } from './connectionUi';
import './ModelServiceConnectionDialog.css';

export function ModelServiceConnectionDialog({
  choice,
  route,
  provider,
  models,
  chatSetup = false,
  leadingAction,
  hidden = false,
  onAddModel,
  onClose,
  onConnected
}: {
  choice: string;
  route?: ModelServiceRouteChoice;
  provider?: SelfMaasProviderView;
  models?: readonly SelfMaasCatalogView[];
  chatSetup?: boolean;
  leadingAction?: (busy: boolean) => ReactNode;
  /** Keeps the connection form mounted, so its unsaved input survives a dialog opened over it. */
  hidden?: boolean;
  onAddModel?: (provider: SelfMaasProviderView) => void;
  onClose(): void;
  onConnected(defaultSaved: boolean, provider?: SelfMaasProviderView): void;
}) {
  const preset = languageProviderChoices().find((entry) => entry.id === choice);
  const supported = Boolean(preset || route || choice === 'custom' || provider);
  const desktopWindow = useDesktopWindow();
  const mobile = useMobileForm();
  const foreground = desktopWindow?.foreground !== false;
  const needsFrame = Boolean(desktopWindow);
  const [busy, setBusy] = useState(false);
  const [visibleChoice, setVisibleChoice] = useState<string>();
  useEffect(() => {
    if (!needsFrame || !foreground || !supported) return;
    // A restored workspace surface must be visible before its dialog claims focus.
    const frame = requestAnimationFrame(() => setVisibleChoice(choice));
    return () => {
      cancelAnimationFrame(frame);
      setVisibleChoice(undefined);
    };
  }, [choice, foreground, needsFrame, supported]);
  if (!foreground || !supported || (needsFrame && visibleChoice !== choice)) return null;

  const title = provider?.name ?? interfaceCopy(preset?.label ?? route?.label ?? '自定义供应商');
  const address = provider?.baseUrl ?? preset?.baseUrl ?? route?.baseUrl;
  const host = address && URL.canParse(address) ? new URL(address).host : undefined;
  return (
    <Modal
      open={!hidden}
      className="model-settings-dialog"
      classNames={{ body: 'model-settings-dialog-body' }}
      overlaySize="form"
      mobileFullscreen={mobile ? false : undefined}
      footer={null}
      keyboard={!busy}
      closable={!busy}
      mask={{ closable: false }}
      onCancel={() => {
        if (!busy) onClose();
      }}
      title={
        <span className="model-settings-dialog-title">
          {mobile ? (
            <img src={sheetModel} alt="" />
          ) : address ? (
            <ProviderMark name={title} address={address} />
          ) : (
            <SlidersHorizontal size={21} aria-hidden />
          )}
          <span>
            {title}
            {host && <small>{host}</small>}
          </span>
        </span>
      }
    >
      <ModelSetupWizard
        key={provider?.id ?? choice}
        embedded
        manage
        fixedChoice={choice}
        fixedRoute={route}
        chatSetup={chatSetup}
        existingProvider={provider}
        existingModels={models}
        storageKey="model-service-settings"
        leadingAction={leadingAction?.(busy)}
        onClose={onClose}
        onBusyChange={setBusy}
        onConnected={onConnected}
        onAddModel={onAddModel}
      />
    </Modal>
  );
}
