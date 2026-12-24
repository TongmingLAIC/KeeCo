import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceFactories } from '@keeco/shared/pluginUI/workspaceServices';
import { keeTaskRequirementDraft, presentKeeTaskRequirement } from '../taskRequirement';
const services = {
  'task.requirement': () => ({
    draft: (value: string) => keeTaskRequirementDraft(value),
    present: (value: string) => presentKeeTaskRequirement(value)
  })
};
declare module '@keeco/shared/pluginUI/workspaceServices' {
  interface WorkspaceServices {
    'task.requirement': ReturnType<(typeof services)['task.requirement']>;
  }
}
export default { value: services } satisfies Contribution<WorkspaceFactories>;
