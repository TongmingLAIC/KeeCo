import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '@keeco/shared/auth';
import { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';
import { PersonalWelcomeFlow } from './PersonalWelcomeFlow';
import { checkModelReadiness, startupModelKey, dismissStartupSetup } from './modelReadiness';
import { authSubjectId } from '@keeco/shared/auth/subject';

export default function WelcomePage() {
  const { user, status } = useAuth();
  const { requestLogin } = useAuthChallenge();
  const navigate = useNavigate();
  const signedIn = status === 'authenticated' && !user?.passwordChangeRequired;
  const storageKey = authSubjectId(user) ?? 'welcome-guest';
  const finish = () => {
    dismissStartupSetup(storageKey);
    navigate('/');
  };
  const models = useQuery({
    queryKey: startupModelKey(storageKey),
    queryFn: () => checkModelReadiness(),
    enabled: signedIn,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false
  });
  return (
    <PersonalWelcomeFlow
      key={`${storageKey}:${models.data?.status === 'unavailable'}`}
      dialog
      storageKey={storageKey}
      checkingModels={models.isFetching}
      signedIn={signedIn}
      initialStep={models.data?.status === 'unavailable' ? 'model' : 'choice'}
      modelState={
        !signedIn
          ? 'empty'
          : models.isPending
            ? 'loading'
            : models.isError
              ? 'error'
              : models.data.status
      }
      onRetryModels={async () => {
        await models.refetch();
      }}
      onDismiss={finish}
      onStart={finish}
      onSignIn={() => requestLogin('manual')}
    />
  );
}
