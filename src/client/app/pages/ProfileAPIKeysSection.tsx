import { Alert, Button, Skeleton } from '@keeco/components/basic';
import { GatewayKeys } from '@keeco/components/advanced/GatewayKeys';
import { gatewayAPIKeysApi } from '@keeco/shared/api';
import {
  useCreateGatewayAPIKey,
  useDeleteGatewayAPIKey,
  useGatewayAPIKeys,
  useGatewayKeyModels
} from '@keeco/shared/hooks';
import { interfaceCopy as t, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ProfilePageHeader } from './ProfilePageHeader';
import { GatewayKeyTransferButton } from './GatewayKeyTransferButton';

export default function ProfileAPIKeysSection() {
  useInterfaceLanguage();
  const keys = useGatewayAPIKeys({ retry: false });
  const models = useGatewayKeyModels();
  const create = useCreateGatewayAPIKey();
  const revoke = useDeleteGatewayAPIKey();
  return (
    <section className="profile-single-page" aria-label="API Keys">
      {keys.error || models.error ? (
        <Alert
          type="error"
          title={t('API Key 加载失败')}
          action={
            <Button
              onClick={() => {
                void keys.refetch();
                void models.refetch();
              }}
            >
              {t('重试')}
            </Button>
          }
        />
      ) : keys.isLoading || models.isLoading ? (
        <Skeleton active />
      ) : (
        <GatewayKeys
          entries={keys.data ?? []}
          models={models.data ?? []}
          header={(action) => <ProfilePageHeader title="API Keys" primaryAction={action} />}
          create={(input) => create.mutateAsync(input)}
          revoke={(id) => revoke.mutateAsync(id)}
          copy={gatewayAPIKeysApi.copy}
          renderTransfer={(key, compact) => (
            <GatewayKeyTransferButton
              key={key.id + key.tokenPreview}
              entry={key}
              compact={compact}
            />
          )}
          rotate={async (id) => {
            const next = await gatewayAPIKeysApi.rotate(id);
            await keys.refetch();
            return next;
          }}
        />
      )}
    </section>
  );
}
