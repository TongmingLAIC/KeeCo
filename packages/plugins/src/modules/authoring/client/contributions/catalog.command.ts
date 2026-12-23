import { authoringOperationLabel } from '@keeco/shared/authoringOperationLabel';
import type { CatalogCommand } from '@keeco/shared/pluginUI/catalogDetail';

const operationLabel = (operation: string) =>
  authoringOperationLabel(operation.replace(/^(agent|skill)_(creator|optimize)_/, ''));

export default {
  value: {
    'agent-creator': { command: '/agent-creator', operationLabel },
    'agent-optimizer': { command: '/agent-optimize', operationLabel },
    'skill-creator': { command: '/skill-creator', operationLabel },
    'skill-optimizer': { command: '/skill-optimize', operationLabel }
  } satisfies Record<string, CatalogCommand>
};
