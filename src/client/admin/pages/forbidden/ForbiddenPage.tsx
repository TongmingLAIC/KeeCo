import { ShieldAlert } from 'lucide-react';
import { useAuth } from '@keeco/shared/auth';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { ContentState } from '@keeco/components/basic';
import { ManagementRouteButton } from '../ManagementRouteButton';

export default function ForbiddenPage() {
  const { logout } = useAuth();
  return (
    <ContentState
      layout="fill"
      icon={<ShieldAlert size={32} aria-hidden />}
      title="无权访问"
      description="当前账号没有此页面的访问权限。如需访问，请联系管理员授权，或换用有权限的账号登录。"
      actions={
        <>
          <ManagementRouteButton type="primary" to="/">
            返回应用
          </ManagementRouteButton>
          <ConfirmActionButton
            danger={false}
            confirmTitle="退出当前账号并重新登录？"
            confirmLabel="退出并重新登录"
            confirmContent="退出后回到登录页，可换用有权限的账号登录。"
            onConfirm={() => {
              logout();
              window.location.assign('/login');
            }}
          >
            换个账号登录
          </ConfirmActionButton>
        </>
      }
    />
  );
}
