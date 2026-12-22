import type { AccountPresentation } from '../../connections/client/AccountPresentation';
import { ConnectServiceForm } from '../../connections/client/ConnectServiceForm';
import { RepositoryAuthorization } from '../../projects/client/RepositoryAuthorization';
import { RepositoryBrowserDialog } from '../../projects/client/RepositoryBrowserDialog';
import { giteeLogoUrl } from '@keeco/shared/assets/logos';
export const giteeAccountPresentation: AccountPresentation = {
  title: 'Gitee',
  icon: <img src={giteeLogoUrl} alt="" />,
  domain: 'gitee.com',
  connectorIds: ['gitee'],
  accessTitle: '代码仓库访问权限',
  connectedDescription: '按授权访问选定仓库，写入操作需逐项确认。',
  resourceTitle: '代码仓库',
  ResourceDialog: RepositoryBrowserDialog,
  ConnectForm: (props) => <ConnectServiceForm {...props} authorization={RepositoryAuthorization} />,
  accountName: (label) => {
    const name = label.replace(/^Gitee\s*·\s*/, '').trim();
    return /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(name) ? name : 'Gitee';
  }
};
