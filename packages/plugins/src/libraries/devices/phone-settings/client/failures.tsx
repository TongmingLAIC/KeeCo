import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  actions: {
    'settings.set': { write_unverified: '设置可能已经更改，请先核对系统设置。' }
  },
  approval: { settings_panel_required: '需要你在系统页面里切换' }
} satisfies DeviceFailures;
