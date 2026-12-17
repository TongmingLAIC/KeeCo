import { describe, expect, it } from 'vitest';
import { buildLoginHostUpdateRequest, type HostFormValues } from './loginHostForm';

const requiredValues: HostFormValues = {
  hostname: ' platform.example.org ',
  displayName: ' KeeCo ',
  isDefault: false,
  passwordEnabled: true,
  emailOtpEnabled: false,
  feishuEnabled: true,
  dingtalkEnabled: false,
  wecomEnabled: false
};

describe('buildLoginHostUpdateRequest', () => {
  it('saves login methods when the disabled SMTP section is unmounted', () => {
    expect(buildLoginHostUpdateRequest(requiredValues)).toEqual({
      hostname: 'platform.example.org',
      displayName: 'KeeCo',
      isDefault: false,
      passwordEnabled: true,
      emailOtpEnabled: false,
      feishuEnabled: true,
      dingtalkEnabled: false,
      wecomEnabled: false,
      smtpHost: '',
      smtpPort: 587,
      smtpUsername: '',
      smtpFromAddress: '',
      smtpFromName: '',
      smtpUseTls: false
    });
  });

  it('normalizes mounted SMTP values and omits a blank replacement password', () => {
    const body = buildLoginHostUpdateRequest({
      ...requiredValues,
      emailOtpEnabled: true,
      smtpHost: ' smtp.example.com ',
      smtpPort: 465,
      smtpUsername: ' sender@example.com ',
      smtpPassword: '   ',
      smtpFromAddress: ' no-reply@example.com ',
      smtpFromName: ' Platform ',
      smtpUseTls: true
    });

    expect(body).toMatchObject({
      smtpHost: 'smtp.example.com',
      smtpPort: 465,
      smtpUsername: 'sender@example.com',
      smtpFromAddress: 'no-reply@example.com',
      smtpFromName: 'Platform',
      smtpUseTls: true
    });
    expect(body).not.toHaveProperty('smtpPassword');
  });
});
