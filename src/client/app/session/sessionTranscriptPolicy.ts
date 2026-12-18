import { dshPresentationPolicyFor } from '@keeco/session/conversation';
/** The same DSH work-detail policy drives live steps, historical groups and reasoning. */
export const transcriptPolicy = dshPresentationPolicyFor('standard', 'next-input');
