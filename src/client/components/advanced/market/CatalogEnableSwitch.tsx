import { Switch } from '@keeco/components/basic';
import './CatalogEnableSwitch.css';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

export function CatalogEnableSwitch({
  name,
  checked,
  busy = false,
  disabled = false,
  onChange
}: {
  name: string;
  checked: boolean;
  busy?: boolean;
  disabled?: boolean;
  onChange?: (enabled: boolean) => void;
}) {
  return (
    <Switch
      className="keeco-catalog-enable-switch"
      aria-label={copy('启用 {{v0}}', { v0: name })}
      checked={checked}
      loading={busy}
      disabled={!onChange || busy || disabled}
      onChange={(enabled) => onChange?.(enabled)}
    />
  );
}
