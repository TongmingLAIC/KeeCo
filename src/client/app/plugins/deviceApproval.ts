import { optionalContribution } from '@keeco/shared/pluginUI/discovery';

const device = optionalContribution<{
  deviceOutcome(tool: string, result: unknown): string | undefined;
}>(
  'session.deviceApproval',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.deviceApproval.ts',
    { eager: true, import: 'default' }
  )
);

export const deviceOutcome = device?.deviceOutcome;
