import type { AccountPresentation } from '@keeco/shared/pluginUI/connectionAccounts';
import authorization from './contributions/session.authorization';
import { RepositoryBrowserDialog } from '@keeco/shared/pluginUI/repositoryViews';
export const githubAccountPresentation: AccountPresentation = {
  title: authorization.value.title,
  icon: authorization.value.icon,
  authorization: authorization.value,
  domain: 'github.com',
  connectorIds: [authorization.value.providerId],
  accessTitle: '代码仓库访问权限',
  connectedDescription: '访问已选择的仓库，推送和创建拉取请求需逐项确认。',
  resourceTitle: '代码仓库',
  ResourceDialog: RepositoryBrowserDialog,
  accountName: (label) => {
    const name = label.replace(/^GitHub\s*·\s*/, '').trim();
    return /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(name) ? name : 'GitHub';
  }
};
