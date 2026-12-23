import type { CallPresentation } from '@keeco/shared/pluginUI/callPresentation';

export const dataCalls: CallPresentation = {
  provider(name) {
    if (['数据', '数据插件', '灵玑 • DataMind'].includes(name)) return 'DataMind';
  }
};
