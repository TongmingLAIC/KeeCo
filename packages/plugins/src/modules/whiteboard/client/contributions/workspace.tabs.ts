import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import {
  savedText as text,
  type WorkspaceTabContribution
} from '@keeco/shared/pluginUI/workspaceTabs';
import { NotebookPen } from 'lucide-react';

export default {
  value: {
    kinds: ['whiteboard'],
    descriptor(value) {
      const { key, title, kind } = value;
      if (kind === 'whiteboard' && (value.boardId === undefined || text(value.boardId, 100)))
        return {
          key,
          title,
          kind,
          ...(typeof value.boardId === 'string' ? { boardId: value.boardId } : {})
        };
    },
    present: () => ({ icon: NotebookPen })
  }
} satisfies Contribution<WorkspaceTabContribution>;
