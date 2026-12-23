import type { PluginRegistration } from '../mount.js';
import type {
  AnalysisOptions,
  AnalysisInfrastructure,
  AnalysisRuntime,
  DataSourceDependencyOptions
} from '../../libraries/analysis/ports.js';
import type { ApplicationDependencyResolver } from '../../libraries/evidence/source-scopes.js';
import type { ToolCapability } from '@keeco/agent-runtime';

export interface PersonalAnalysis {
  packageKey: string;
  matches(selection: import('@keeco/contracts').SessionPluginSelection): boolean;
  destination: string;
  capabilities: readonly ToolCapability[];
  initialize(db: AnalysisOptions['db']): Promise<void>;
  open(options: AnalysisOptions, infrastructure: AnalysisInfrastructure): Promise<AnalysisRuntime>;
  registration(runtime: AnalysisRuntime): PluginRegistration;
  dependencies(options: DataSourceDependencyOptions): ApplicationDependencyResolver;
  usesSources(capability: string): boolean;
}
