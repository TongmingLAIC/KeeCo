import type { CallPresentation } from '@keeco/shared/pluginUI/callPresentation';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

export const memoryCalls: CallPresentation = {
  mcpAlias(tool, pinned, language) {
    const name = /^linkeemem_([a-z0-9_-]{1,33})_[a-f0-9]{20}$/i.exec(tool)?.[1];
    if (!name) return;
    const operation = pinned ?? name;
    if (operation === 'memory_save')
      return { operation, label: interfaceCopy('保存记忆', {}, language) };
    if (operation === 'memory_recall')
      return { operation, label: interfaceCopy('读取记忆', {}, language) };
    return { operation };
  },
  tools: {
    'memory.read': { category: 'memory', clause: 'explore' },
    'memory.write': { category: 'memory' }
  },
  category: (identity) => (identity.startsWith('memory.') ? 'memory' : undefined)
};
