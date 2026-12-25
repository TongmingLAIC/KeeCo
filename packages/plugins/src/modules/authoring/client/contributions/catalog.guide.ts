import { Sparkles, Files, CheckCheck } from 'lucide-react';
import agentCreator from '@keeco/plugins/authoring/agent-creator/icon.svg';
import agentOptimizer from '@keeco/plugins/authoring/agent-optimizer/icon.svg';
import skillCreator from '@keeco/plugins/authoring/skill-creator/icon.svg';
import skillOptimizer from '@keeco/plugins/authoring/skill-optimizer/icon.svg';
import type { CatalogGuideContribution } from '@keeco/shared/pluginUI/catalogGuides';
export default {
  value: {
    features: { 'keeco-creation': [Sparkles, Files, CheckCheck] },
    marks: {
      'agent-creator': agentCreator,
      'agent-optimizer': agentOptimizer,
      'skill-creator': skillCreator,
      'skill-optimizer': skillOptimizer
    }
  } satisfies CatalogGuideContribution
};
