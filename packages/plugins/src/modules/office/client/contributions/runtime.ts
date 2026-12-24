import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { RuntimeFactory } from '@keeco/shared/pluginUI/runtime';
import { createOfficeUIPlugin, OFFICE_UI_VERSIONS } from '../plugin';

export default {
  value: [{ pluginKey: 'keeco.office', versions: OFFICE_UI_VERSIONS, create: createOfficeUIPlugin }]
} satisfies Contribution<RuntimeFactory[]>;
