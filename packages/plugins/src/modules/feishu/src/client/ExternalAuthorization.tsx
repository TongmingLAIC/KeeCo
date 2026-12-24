import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { FeishuPhoneAuthorization } from './FeishuPhoneAuthorization';
import { Modal } from '@keeco/components/basic';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { GenericConnectionDialog } from '@keeco/shared/pluginUI/connectionAuthorization';
import type { ConnectionIndexView } from '@keeco/contracts';

// Installation binds an identity; business scopes require their own explicit grant.
const applicationScopes = ['tenant:tenant:readonly'];
const scopeNames: Record<string, string> = {
  offline_access: '保持飞书授权',
  'calendar:calendar:read': '读取日历列表',
  'calendar:calendar.event:read': '读取日程',
  'calendar:calendar.event:update': '修改日程',
  'calendar:calendar.event:delete': '删除日程',
  'calendar:calendar:readonly': '查看日历与日程',
  'calendar:calendar': '管理日历与日程',
  'approval:approval:readonly': '读取审批信息',
  'sheets:spreadsheet:readonly': '读取电子表格',
  'tenant:tenant:readonly': '读取企业基本信息'
};

export function ExternalAuthorization({
  onClose,
  onAuthorized,
  authMethod = 'oauth-pkce',
  requestedScopes,
  appId,
  connectionId
}: {
  onClose(): void;
  onAuthorized(connection: ConnectionIndexView): void;
  authMethod?: 'oauth-pkce' | 'device-code' | 'client-credentials';
  requestedScopes?: string[];
  appId?: string;
  connectionId?: string;
}) {
  const mobile = useMobileForm();
  const personal = authMethod !== 'client-credentials';
  return (
    <Modal
      open
      title={interfaceCopy('飞书授权')}
      overlaySize="compact"
      footer={null}
      onCancel={onClose}
    >
      <GenericConnectionDialog
        open
        contentOnly
        providerId="feishu"
        providerTitle="飞书"
        authMethod={authMethod}
        appId={appId}
        connectionId={connectionId}
        includeGrantedScopes={personal && !!connectionId}
        requestedScopes={
          personal
            ? [...new Set([...(requestedScopes ?? []), 'offline_access'])]
            : (requestedScopes ?? applicationScopes)
        }
        scopeTitles={Object.fromEntries(
          Object.entries(scopeNames).map(([scope, name]) => [scope, interfaceCopy(name)])
        )}
        allowAppSetup={false}
        autoOpenAuthorization={!mobile}
        renderBrowserAlternative={(url) => <FeishuPhoneAuthorization url={url} />}
        returnToKind="plugin-detail"
        onClose={onClose}
        onConnected={onAuthorized}
      />
    </Modal>
  );
}

export { ExternalAuthorization as AppStoreExternalAuthorization };
