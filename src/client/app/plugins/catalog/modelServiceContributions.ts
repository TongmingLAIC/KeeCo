import { discoverContributions, uniqueEntries } from '@keeco/shared/pluginUI/discovery';
import type { ModelServiceConnectionUi } from '@keeco/shared/modelServiceConnectionUi';

type ConnectionProvider = {
  id: string;
  endpoints: Readonly<Partial<Record<string, ModelServiceConnectionUi>>>;
};
const providers = discoverContributions<ConnectionProvider>(
  'catalog.modelService',
  import.meta.glob(
    '../../../../../packages/plugins/src/modules/**/client/contributions/catalog.modelService.ts',
    { eager: true, import: 'default' }
  )
);

export const modelServiceConnectionContributions = Object.fromEntries(
  uniqueEntries(
    'catalog.modelService',
    providers.map(({ id, endpoints }) => [id, endpoints])
  )
);
