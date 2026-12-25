import type { ApplicationStartup } from '@keeco/shared/pluginUI/applicationStartup';
import { useFeishuTodoSync } from '../useFeishuTodoSync';

export default { order: 20, value: { useStartup: useFeishuTodoSync } satisfies ApplicationStartup };
