import { ExternalAuthorization } from './ExternalAuthorization';
import type { CredentialAuthorizationPresentation } from '@keeco/plugins/connections/client/CredentialReferenceField';
export const feishuCredentialAuthorization: CredentialAuthorizationPresentation = {
  Dialog: ExternalAuthorization,
  selectedLabel: '已授权飞书账号',
  unavailableLabel: '飞书授权已失效，请重新授权。',
  connectLabel: '授权飞书',
  replaceLabel: '更换飞书账号'
};
