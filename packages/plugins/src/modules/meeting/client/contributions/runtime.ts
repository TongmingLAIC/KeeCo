import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { RuntimeFactory } from '@keeco/shared/pluginUI/runtime';
import { bundledMeetingUIPlugin } from '../runtime';

export default {
  value: [{ pluginKey: 'keeco.meeting', versions: ['0.1.0'], create: bundledMeetingUIPlugin }]
} satisfies Contribution<RuntimeFactory[]>;
