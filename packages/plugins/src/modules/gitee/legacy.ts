import {
  createRepositoryHostingPlugin,
  type RepositoryHostingOptions
} from '@keeco/repository-hosting';
import { giteeRepositoryProtocol } from './protocol.js';
export const createGiteeConnectorPlugin = (options: RepositoryHostingOptions = {}) =>
  createRepositoryHostingPlugin(giteeRepositoryProtocol, options);
