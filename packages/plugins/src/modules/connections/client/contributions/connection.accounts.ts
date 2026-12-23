import type { ConnectionAccounts } from '@keeco/shared/pluginUI/connectionAccounts';
import { PluginServiceAccounts } from '../PluginServiceAccounts';
import { ServiceAccountReview } from '../ServiceAccountReview';
import { ConnectionReviewDialog } from '../ConnectionReview';
const value = { PluginServiceAccounts, ServiceAccountReview, ConnectionReviewDialog };
export default { value: value satisfies ConnectionAccounts };
