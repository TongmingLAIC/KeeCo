import { automationCreatorNativeTools } from '@keeco/automation';
import type { BuiltinToolContribution } from '../../types.js';

export default {
  order: 40,
  value: [
    {
      order: 40,
      create({
        automation
      }: {
        automation?: Parameters<typeof automationCreatorNativeTools>[0];
      }): BuiltinToolContribution[] {
        return automation ? automationCreatorNativeTools(automation) : [];
      }
    }
  ]
};
