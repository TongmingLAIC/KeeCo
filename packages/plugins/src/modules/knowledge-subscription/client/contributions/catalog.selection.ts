import type { CatalogSelectionProvider } from '@keeco/shared/pluginUI/catalogSelection';
import { knowledgeSelectionEditor, useKnowledgeSessionOptions } from '../sessionOptions';

export default {
  value: {
    editor: knowledgeSelectionEditor,
    useOptions({ choices, selected, browsing, disabled, add }) {
      return useKnowledgeSessionOptions(choices, selected, browsing, disabled, add);
    }
  } satisfies CatalogSelectionProvider
};
