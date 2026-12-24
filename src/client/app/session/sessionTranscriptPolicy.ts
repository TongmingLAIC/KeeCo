import { dshPresentationPolicyFor } from '@keeco/interaction-view/conversation';
/** The same DSH work-detail policy drives live steps, historical groups and reasoning. */
export const transcriptPolicy = dshPresentationPolicyFor('standard', 'next-input');
