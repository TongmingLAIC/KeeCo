import type { PluginRegistration } from '../mount.js';
import type { BuiltinToolContribution } from '../../modules/types.js';
import type { StorageEngine, SqliteDatabase, ObjectStore } from '@keeco/storage';
import type {
  OfficeInvocationPort,
  OfficeExecutorBinding
} from '../../libraries/documents/authorization.js';
import type { OfficeUseTargetOptions } from '../../libraries/documents/session-authority.js';
import type {
  OfficePluginOptions,
  OfficeTemplateCatalog,
  TemplateBlobPort,
  OfficeNativeAuthorizer
} from '../../libraries/documents/runtime.js';
import type { ExecutionTarget } from '@keeco/agent-runtime';
import type {
  PluginCatalog,
  PluginBinder,
  PackageProviderSourceResolver
} from '@keeco/agent-platform';
import type { PluginPlatformService } from '@keeco/plugin-platform';
export interface DocumentRuntime {
  register(options: OfficePluginOptions): PluginRegistration;
  local(options: Omit<OfficePluginOptions, 'store'>): PluginRegistration;
  templates(
    db: SqliteDatabase,
    files?: Pick<ObjectStore, 'get' | 'put'>
  ): { catalog: OfficeTemplateCatalog; blobs: TemplateBlobPort };
  tools(
    host: OfficeInvocationPort,
    engine: StorageEngine,
    invoke: OfficeUseTargetOptions['invoke'],
    authorize?: OfficeNativeAuthorizer
  ): BuiltinToolContribution[];
  target(options: OfficeUseTargetOptions): ExecutionTarget;
  bind(host: OfficeInvocationPort): OfficeExecutorBinding;
  catalog(
    platform: PluginPlatformService,
    executor: OfficeExecutorBinding['executor'],
    active: () => boolean
  ): PluginCatalog & PackageProviderSourceResolver & PluginBinder;
}
