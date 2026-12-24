import type { ChannelPermissions } from '@keeco/shared/pluginUI/integrationPermissions';
import { FeishuChannelPermissions } from '../../src/client/FeishuChannelPermissions';
const value = FeishuChannelPermissions;
export default { value: value satisfies ChannelPermissions };
