import type { RepositoryViews } from '@keeco/shared/pluginUI/repositoryViews';
import { RepositoryAuthorization } from '../RepositoryAuthorization';
import { RepositoryBrowserDialog } from '../RepositoryBrowserDialog';
const value = { RepositoryAuthorization, RepositoryBrowserDialog };
export default { value: value satisfies RepositoryViews };
