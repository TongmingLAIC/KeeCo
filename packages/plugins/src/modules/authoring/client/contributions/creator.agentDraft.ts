import { agentLifecycleApi } from '../api/agentLifecycle';
export default { value: (id: string) => agentLifecycleApi.getDraft(id) };
