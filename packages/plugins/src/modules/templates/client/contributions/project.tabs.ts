import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { ProjectTabProvider } from '@keeco/shared/pluginUI/projectTabs';
import { useTemplatesProjectTab } from '../projectTab';

export default { value: useTemplatesProjectTab } satisfies Contribution<ProjectTabProvider>;
