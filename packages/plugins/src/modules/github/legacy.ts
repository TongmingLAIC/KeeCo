import {
  createRepositoryHostingPlugin,
  type RepositoryHostingOptions
} from '@keeco/repository-hosting';
import { githubRepositoryProtocol } from './protocol.js';
export const createGitHubConnectorPlugin = (options: RepositoryHostingOptions = {}) =>
  createRepositoryHostingPlugin(githubRepositoryProtocol, options);
