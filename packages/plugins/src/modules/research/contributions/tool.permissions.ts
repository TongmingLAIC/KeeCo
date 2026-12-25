import type { ToolPermissionContribution } from '../../../composition/tool-permissions.js';

export default {
  order: 90,
  value: {
    module: 'research',
    automation: {
      effects: { 'research.fetch': 'none', 'report.html': 'idempotent' },
      allows(input, capability) {
        const consent = input as {
          permission?: string;
          researchConsent?: { htmlReports?: boolean };
        } | null;
        return (
          consent?.permission === 'scoped_research' &&
          !!consent.researchConsent &&
          (capability === 'research.fetch' ||
            (capability === 'report.html' && consent.researchConsent.htmlReports === true))
        );
      }
    }
  } satisfies ToolPermissionContribution
};
