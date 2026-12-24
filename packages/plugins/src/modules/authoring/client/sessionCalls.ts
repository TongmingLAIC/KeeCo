import type { CallPresentation } from '@keeco/shared/pluginUI/callPresentation';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { authoringOperationLabel } from '@keeco/shared/authoringOperationLabel';
const providers: Record<string, string> = {
  'Agent Creator': '创建智能体',
  'Skill Creator': '创建技能',
  'Agent Optimizer': '优化智能体',
  'Skill Optimizer': '优化技能',
  'Automation Creator': '创建定时任务'
};

export const authoringCalls: CallPresentation = {
  provider(source, language) {
    if (language.startsWith('en')) return;
    if (Object.hasOwn(providers, source)) return interfaceCopy(providers[source]!, {}, language);
  },
  operation(provider, operation, language) {
    if (Object.hasOwn(providers, provider)) return authoringOperationLabel(operation, language);
  }
};
