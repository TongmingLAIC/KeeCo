import type { OutboundDelivery } from '@keeco/channels';
import type { channelRequestJson } from '@keeco/channels/delivery';
export type FeishuChannelRequest = typeof channelRequestJson;
/** Only a trusted platform router may attest this exact cross-scope mapping,
 * after checking the bound actor and this application's delivery permission.
 * It is never accepted from a delivery body or interpreted as a wildcard. */
export interface FeishuPlatformCredentialBinding {
  credentialTenantId: '';
  deliveryTenantId: string;
  provider: 'feishu';
  appId: string;
}
/** The trusted host binds installation, actor, selected destination/message,
 * current domain permissions and the original execution/outbox receipt. It
 * supplies the existing authorized egress gateway, checks every token/send
 * request at actual dispatch, and owns gateway settlement/cleanup. The adapter
 * does not turn credential presence into permission or retry unknown effects. */
export type FeishuDeliveryAuthority = <T>(
  delivery: Readonly<OutboundDelivery & { messageId?: string }>,
  task: (
    request: FeishuChannelRequest,
    platformBinding?: FeishuPlatformCredentialBinding
  ) => Promise<T>
) => Promise<T>;
