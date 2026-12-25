import type { DataSourceDependencyOptions } from '@keeco/plugins/composition/libraries/analysis/ports';
import { personalAnalysis, requirePersonalAnalysis } from './personal-analysis.js';

export const hasDataSourceDependencies = (capability: string) =>
  personalAnalysis?.usesSources(capability) === true;
export const dataSourceDependencies = (options: DataSourceDependencyOptions) =>
  requirePersonalAnalysis().dependencies(options);
