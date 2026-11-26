import { feishuCredentialAuthorization } from './credentialAuthorization';
import type {
  ResourceInstallationProvider,
  ResourceInstallationView,
  InstallationFieldProps
} from '@keeco/shared/pluginUI/resourceInstallation';
import { FeishuCalendarField } from '@keeco/plugins/feishu/client/FeishuCalendarField';

function CalendarEditor({ dependencyChanged, ...props }: InstallationFieldProps) {
  return <FeishuCalendarField {...props} credentialChanged={dependencyChanged} />;
}

const calendarView: ResourceInstallationView = {
  scopePlanToInstallation: true,
  installLabel: '连接日历来源',
  configurationTitle: '配置日历来源',
  confirmTitle: '确认连接',
  checkLabel: '检查连接配置',
  dataDeletionDescription: '此安装的本地缓存及加密密钥将被删除；飞书原始数据和外部授权保留。',
  errorMessages: {
    app_store_external_identity_mismatch: '请选择同一飞书应用、同一企业的用户授权与应用身份授权。'
  },
  field(field) {
    if (field.kind === 'secret-reference')
      return {
        authorizationProvider: 'feishu',
        authorization: feishuCredentialAuthorization,
        label: field.key === 'credential' ? '飞书账号' : undefined
      };
    if (field.kind === 'string-list' && field.key === 'calendarIds')
      return { label: '日历', dependsOn: 'credential', Editor: CalendarEditor };
  }
};

export const feishuResourceInstallation: ResourceInstallationProvider = ({
  resource,
  installation
}) =>
  resource?.brandKey === 'feishu' || installation?.actions?.feishuCalendarsAvailable
    ? calendarView
    : undefined;

/** Display names for configuration keys in immutable, previously published calendar revisions. */
export function calendarConfigurationLabel(field: { key: string; kind: string }) {
  if (field.kind === 'string-list' && field.key === 'calendarIds') return '日历 ID';
}
