import type { CallPresentation } from '@keeco/shared/pluginUI/callPresentation';

export const browserCalls: CallPresentation = {
  tools: {
    'browser.open': { activity: 'webOpen', label: '打开网页', temporaryLabel: '临时读取网页' },
    'browser.observe': { activity: 'webRead' },
    'browser.read': { activity: 'webRead' }
  }
};
