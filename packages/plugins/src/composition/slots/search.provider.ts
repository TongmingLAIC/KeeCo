import type { PluginRegistration } from '../mount.js';
import type { BuiltinToolContribution } from '../../modules/types.js';

import type { WebSearchOptions } from '@keeco/websearch';
import type { WebSearchToolsHost } from '../../libraries/catalog/websearch-tools.js';
export interface SearchProvider {
  register(options: WebSearchOptions): PluginRegistration;
  tools(host: WebSearchToolsHost): BuiltinToolContribution[];
}
