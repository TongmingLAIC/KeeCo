import type { AccountPresentation } from '../../connections/client/AccountPresentation';
import { ConnectServiceForm } from '../../connections/client/ConnectServiceForm';
import { RepositoryAuthorization } from '../../projects/client/RepositoryAuthorization';
import { RepositoryBrowserDialog } from '../../projects/client/RepositoryBrowserDialog';
import logo from '@keeco/shared/assets/logos/communications/gitee.svg';
export const giteeAccountPresentation: AccountPresentation = {
  title: 'Gitee',
  icon: <img src={logo} alt="" />,
  connectorIds: ['gitee'],
  accessTitle: '代码仓库访问权限',
  resourceTitle: '代码仓库',
  ResourceDialog: RepositoryBrowserDialog,
  ConnectForm: (props) => <ConnectServiceForm {...props} authorization={RepositoryAuthorization} />,
  accountName: (label) => {
    const name = label.replace(/^Gitee\s*·\s*/, '').trim();
    return /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(name) ? name : 'Gitee';
  }
};
