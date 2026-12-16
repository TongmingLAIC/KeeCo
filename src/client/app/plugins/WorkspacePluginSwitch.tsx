import { App, Switch } from '@keeco/components/basic';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useWorkspacePluginPreferences } from './workspacePluginPreferences';
import './WorkspacePluginSwitch.css';

export function WorkspacePluginSwitch({
  packageKey,
  disabled
}: {
  packageKey: string;
  disabled?: boolean;
}) {
  useInterfaceLanguage();
  const { message } = App.useApp();
  const { available, visible, setVisible } = useWorkspacePluginPreferences();
  if (!available) return null;
  const label = interfaceCopy('在工作台左下角显示');
  return (
    <label className="workspace-plugin-switch">
      <span>{label}</span>
      <Switch
        size="small"
        aria-label={label}
        disabled={disabled}
        checked={visible(packageKey)}
        onChange={(checked) => {
          try {
            setVisible(packageKey, checked);
          } catch {
            void message.error(interfaceCopy('设置未保存，请检查本机存储后重试。'));
          }
        }}
      />
    </label>
  );
}
