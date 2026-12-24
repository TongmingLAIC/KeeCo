import type { AccountPresentation } from '@keeco/shared/pluginUI/connectionAccounts';
import authorization from './contributions/session.authorization';
import { RepositoryBrowserDialog } from '@keeco/shared/pluginUI/repositoryViews';
export const giteeAccountPresentation: AccountPresentation = {
  title: authorization.value.title,
  icon: authorization.value.icon,
  authorization: authorization.value,
  domain: 'gitee.com',
  connectorIds: [authorization.value.providerId],
  accessTitle: '代码仓库访问权限',
  connectedDescription: '按授权访问选定仓库，写入操作需逐项确认。',
  resourceTitle: '代码仓库',
  ResourceDialog: RepositoryBrowserDialog,
  accountName: (label) => {
    const name = label.replace(/^Gitee\s*·\s*/, '').trim();
    return /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(name) ? name : 'Gitee';
  }
};
