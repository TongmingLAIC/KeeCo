import type { MobileTool } from '@keeco/shared/pluginUI/mobileTools';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import modelSettings from '@keeco/shared/assets/mobile/capabilities/catalog/modelSettings.svg';
import { useUserDefaultModel } from '@keeco/shared/hooks/useUserDefaultModel';

function ModelPreview() {
  const defaults = useUserDefaultModel();
  return defaults.data?.available && defaults.isSuccess
    ? (defaults.data.displayName ?? defaults.label)
    : defaults.label;
}

export default {
  order: 90,
  value: [
    {
      id: 'model-settings',
      searchOrder: 40,
      group: 'common',
      icon: modelSettings,
      title: () => copy('模型设置'),
      to: '/settings/models',
      returnTo: 'settings',
      Description: ModelPreview
    }
  ] satisfies MobileTool[]
};
