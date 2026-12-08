import type { UpdateLoginHostRequest } from '@keeco/shared/api';

/** Shown beside login settings the login flow does not read. */
export const UNSUPPORTED_REASON = '当前版本暂不支持';

export interface HostFormValues {
  hostname: string;
  displayName: string;
  isDefault: boolean;
  passwordEnabled: boolean;
  emailOtpEnabled: boolean;
  feishuEnabled: boolean;
  dingtalkEnabled: boolean;
  wecomEnabled: boolean;
  smtpHost?: string;
  smtpPort?: number;
  smtpUsername?: string;
  smtpPassword?: string;
  smtpFromAddress?: string;
  smtpFromName?: string;
  smtpUseTls?: boolean;
}

export function buildLoginHostUpdateRequest(values: HostFormValues): UpdateLoginHostRequest {
  const body: UpdateLoginHostRequest = {
    hostname: values.hostname.trim(),
    displayName: values.displayName.trim(),
    isDefault: values.isDefault,
    passwordEnabled: values.passwordEnabled,
    emailOtpEnabled: values.emailOtpEnabled,
    feishuEnabled: values.feishuEnabled,
    dingtalkEnabled: values.dingtalkEnabled,
    wecomEnabled: values.wecomEnabled,
    smtpHost: values.smtpHost?.trim() ?? '',
    smtpPort: values.smtpPort ?? 587,
    smtpUsername: values.smtpUsername?.trim() ?? '',
    smtpFromAddress: values.smtpFromAddress?.trim() ?? '',
    smtpFromName: values.smtpFromName?.trim() ?? '',
    smtpUseTls: Boolean(values.smtpUseTls)
  };
  const password = values.smtpPassword?.trim();
  if (password) body.smtpPassword = password;
  return body;
}
