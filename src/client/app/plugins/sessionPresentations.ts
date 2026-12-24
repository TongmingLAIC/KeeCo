import { discoverContributions, uniqueEntries } from '@keeco/shared/pluginUI/discovery';
import type { SessionPresentation } from '@keeco/shared/pluginUI/sessionPresentation';

// History and file recovery can run before activation. Keep live editor providers out of this catalog.
export const sessionPresentations = discoverContributions<SessionPresentation>(
  'session.presentation',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.presentation.ts',
    { eager: true, import: 'default' }
  )
);

const submissionErrors = uniqueEntries(
  'session.presentation.submissionErrors',
  sessionPresentations.flatMap((plugin) => Object.entries(plugin.submissionErrors ?? {}))
);
export function pluginSubmissionError(code?: string) {
  return code ? submissionErrors.get(code) : undefined;
}
