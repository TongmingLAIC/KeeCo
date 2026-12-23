import type { ContextSelection } from '../../../composition/context-selection.js';
import { parseResourceMemoryMaterials } from '../materials/index.js';

export default {
  order: 0,
  value: {
    id: 'keeco.core-memory',
    candidates(content, principal) {
      const { scope, materials, selection } = parseResourceMemoryMaterials(JSON.parse(content));
      if (
        !selection ||
        scope.sessionId !== principal.sessionId ||
        scope.tenantId !== principal.tenantId ||
        scope.userId !== principal.userId
      )
        return [];
      return materials.flatMap((item, index) =>
        item.source.part === 'entry' ? [{ index, text: item.text }] : []
      );
    }
  } satisfies ContextSelection
};
