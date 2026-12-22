import type { AccountPresentation } from '../../connections/client/AccountPresentation';
import { ConnectServiceForm } from '../../connections/client/ConnectServiceForm';
import { RepositoryAuthorization } from '../../projects/client/RepositoryAuthorization';
import { RepositoryBrowserDialog } from '../../projects/client/RepositoryBrowserDialog';
import { GitHubLogo } from '@keeco/shared/assets/logos/vendors';
export const githubAccountPresentation: AccountPresentation = {
  title: 'GitHub',
  icon: <GitHubLogo />,
  domain: 'github.com',
  connectorIds: ['github'],
  accessTitle: '代码仓库访问权限',
  connectedDescription: '访问已选择的仓库，推送和创建拉取请求需逐项确认。',
  resourceTitle: '代码仓库',
  ResourceDialog: RepositoryBrowserDialog,
  ConnectForm: (props) => <ConnectServiceForm {...props} authorization={RepositoryAuthorization} />,
  accountName: (label) => {
    const name = label.replace(/^GitHub\s*·\s*/, '').trim();
    return /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(name) ? name : 'GitHub';
  }
};
