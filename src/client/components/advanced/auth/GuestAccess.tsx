import { LockKeyhole } from 'lucide-react';
import { ContentState } from '@keeco/components/basic/ContentState';
import { Button } from '@keeco/components/basic/Controls';
import { useAuth } from '@keeco/shared/auth';
import { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import '@keeco/components/advanced/auth/guestAccess.css';

export function GuestLoginButton({ variant }: { variant: 'home' | 'page' | 'rail' }) {
  useInterfaceLanguage();
  const { requestLogin } = useAuthChallenge();
  return (
    <Button
      className={variant === 'home' ? 'workspace-home-login' : undefined}
      type={variant === 'rail' ? 'link' : 'primary'}
      htmlType="button"
      aria-haspopup="dialog"
      onClick={() => requestLogin('manual')}
    >
      {interfaceCopy(variant === 'page' ? '登录 KeeCo' : '登录')}
    </Button>
  );
}

export function GuestAccessEmpty({
  description,
  hint,
  variant = 'page'
}: {
  description: string;
  hint?: string;
  variant?: 'page' | 'rail';
}) {
  const { status } = useAuth();
  if (status !== 'unauthenticated') return null;

  const compact = variant === 'rail';
  const login = <GuestLoginButton variant={variant} />;
  return (
    <div className={`guest-access-empty guest-access-empty-${variant}`}>
      {compact ? (
        <>
          <p>{description}</p>
          {login}
        </>
      ) : (
        <ContentState
          layout="fill"
          icon={<LockKeyhole size={32} />}
          title={description}
          description={hint}
          actions={login}
        />
      )}
    </div>
  );
}
