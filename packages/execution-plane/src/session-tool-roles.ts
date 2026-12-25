import { sessionToolFor } from '@keeco/plugins/composition/session-policy';
export { sessionToolRole as shippedSessionToolRole } from '@keeco/plugins/composition/session-policy';

export const skillReader = sessionToolFor('skillReader');
export const scriptReader = sessionToolFor('scriptReader');
export const catalogConsultant = sessionToolFor('catalogConsultant');
export const planExecutor = sessionToolFor('planExecutor');
export const workspaceReader = sessionToolFor('workspaceReader');
export const workspaceWriter = sessionToolFor('workspaceWriter');
export const workspaceEditor = sessionToolFor('workspaceEditor');
export const pageOpener = sessionToolFor('pageOpener');
