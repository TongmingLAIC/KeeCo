import type { Plugin } from '@keeco/cordis';
import type { RepositoryHostingOptions } from '@keeco/repository-hosting';

export interface RepositoryProvider {
  id: string;
  name: string;
  create(options: RepositoryHostingOptions): Plugin.Object;
}
