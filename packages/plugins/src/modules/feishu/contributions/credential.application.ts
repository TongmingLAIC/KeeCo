import type { CredentialApplication } from '../../../composition/credential-applications.js';
import { feishuCredentialApplication } from '../credential-application.js';

export default {
  order: 10,
  value: feishuCredentialApplication satisfies CredentialApplication
};
