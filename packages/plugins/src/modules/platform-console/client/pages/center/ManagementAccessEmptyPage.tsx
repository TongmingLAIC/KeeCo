import { ShieldOff } from 'lucide-react';
import { ContentState } from '@keeco/components/basic';
import { ProPageContainer } from '@keeco/components/advanced';
import { ManagementRouteButton } from '../../../../../libraries/console/client/pages/ManagementRouteButton';

export default function ManagementAccessEmptyPage() {
  return (
    <ProPageContainer surface="admin">
      <ContentState
        layout="fill"
        icon={<ShieldOff size={32} aria-hidden />}
        title="当前身份暂无可用的平台管理功能"
        description="平台管理需要平台管理员授予相应权限。如需使用，请联系平台管理员。"
        actions={
          <ManagementRouteButton variant="outlined" to="/">
            返回应用
          </ManagementRouteButton>
        }
      />
    </ProPageContainer>
  );
}
