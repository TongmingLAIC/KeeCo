import { App } from '@keeco/components/basic';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useWorkspacePluginPreferences } from './workspacePluginPreferences';

export function useWorkspacePluginShortcut(packageKey: string) {
  const { message } = App.useApp();
  const { available, visible, setVisible } = useWorkspacePluginPreferences();
  if (!available) return null;
  return {
    checked: visible(packageKey),
    onChange(checked: boolean) {
      try {
        setVisible(packageKey, checked);
      } catch {
        void message.error(interfaceCopy('设置未保存，请检查本机存储后重试。'));
      }
    }
  };
}
