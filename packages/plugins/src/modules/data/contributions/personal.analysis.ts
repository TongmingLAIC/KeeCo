import type { PersonalAnalysis } from '../../../composition/slots/personal.analysis.js';
import { applyDataSchema } from '@keeco/local-schema';
import { createDataPluginHost, dataChatCapabilities, isDataSelection } from '@keeco/plugins/data';
import { mountLocalDataChat } from '../host/local-data-chat.js';
import { dataSourceDependencies, hasDataSourceDependencies } from '../host/data-dependencies.js';

export default {
  order: 0,
  value: {
    packageKey: '@keeco/plugins/data',
    destination: '本机资料与数据',
    matches: isDataSelection,
    capabilities: dataChatCapabilities,
    initialize: applyDataSchema,
    open: mountLocalDataChat,
    registration(runtime) {
      return { name: this.packageKey, plugin: createDataPluginHost(runtime) };
    },
    dependencies: dataSourceDependencies,
    usesSources: hasDataSourceDependencies
  } satisfies PersonalAnalysis
};
