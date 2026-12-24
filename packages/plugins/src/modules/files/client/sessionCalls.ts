import type { CallPresentation } from '@keeco/shared/pluginUI/callPresentation';

export const filesCalls: CallPresentation = {
  tools: {
    'files.read': { category: 'read' },
    'files.scan': { category: 'search' },
    'files.write': { category: 'edit', clause: 'change', file: 'write' }
  }
};
