import '@keeco/components/mobile/MobileModelHero.css';
import { Link, useLocation } from 'react-router-dom';
import { Button, ContentState } from '@keeco/components/basic';
import { BrandLogoAvatar } from '@keeco/components/basic/BrandLogoAvatar';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { MobileActionBar } from '@keeco/components/mobile/MobileActionBar';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { resolveModelProviderLogo } from '@keeco/shared/brandLogos';
import { useSelfExecutionModels } from '@keeco/shared/hooks';
import { useUserDefaultModel } from '@keeco/shared/hooks/useUserDefaultModel';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import services from '@keeco/shared/assets/mobile/settings/model.svg';
import history from '@keeco/shared/assets/mobile/settings/chart.svg';
import voice from '@keeco/shared/assets/mobile/settings/audio.svg';
import next from '@keeco/shared/assets/mobile/chevronRight.svg';

function MobileDefaultModel() {
  const { user } = useAuth();
  const location = useLocation();
  const scopeKey = authSubjectId(user);
  const defaults = useUserDefaultModel();
  const models = useSelfExecutionModels({ scopeKey, enabled: Boolean(scopeKey) });
  if (defaults.isError || models.isError)
    return (
      <LoadFailure
        title={
          defaults.isError
            ? defaults.errorMessage
            : interfaceCopy('模型目录读取失败，请刷新后重试。')
        }
        isFetching={models.isFetching || defaults.isFetching}
        onRetry={() => Promise.all([models.refetch(), defaults.refetch()])}
      />
    );
  if (defaults.isPending || models.isPending)
    return <ContentState busy title={interfaceCopy('正在加载模型…')} />;
  const current = defaults.data;
  const model = models.data?.find(
    (entry) => (entry.modelCatalogId || entry.modelId) === current.effectiveModelId
  );
  const name =
    current.displayName || model?.displayName || model?.modelId || interfaceCopy('尚未选择');
  const logo = resolveModelProviderLogo(model?.upstreamModelId, name, model?.providerName);
  const status = current.available ? interfaceCopy('可用') : defaults.errorMessage;
  const provider = model?.providerName;
  const destination = {
    to: '?tab=defaults',
    state: location.state
  };
  return (
    <>
      <Link className="mobile-model-hero" {...destination}>
        <span>{interfaceCopy('默认模型')}</span>
        <strong>{name}</strong>
        <small>{[provider, status].filter(Boolean).join('  ·  ')}</small>
      </Link>
      <section>
        <h2>{interfaceCopy('当前模型')}</h2>
        <div className="mobile-model-rows">
          <Link {...destination}>
            {logo ? (
              <BrandLogoAvatar className="mobile-model-brand" label={name} logo={logo} />
            ) : (
              <img src={services} alt="" />
            )}
            <span className="mobile-model-copy">
              <strong>{name}</strong>
              <small>{provider || status}</small>
            </span>
            {current.available && (
              <small className="mobile-model-badge">
                {interfaceCopy(current.defaultModelId === 'auto' ? '自动' : '默认')}
              </small>
            )}
            <img src={next} alt="" />
          </Link>
        </div>
      </section>
    </>
  );
}

export function MobileModelOverview({
  onConfigure,
  historyAvailable
}: {
  onConfigure: () => void;
  historyAvailable: boolean;
}) {
  const location = useLocation();
  const actions = [
    {
      tab: 'services',
      icon: services,
      name: interfaceCopy('模型服务'),
      detail: interfaceCopy('管理连接与启用的模型')
    },
    {
      tab: 'history',
      icon: history,
      name: interfaceCopy('使用记录'),
      detail: interfaceCopy('按供应商和模型查看用量')
    },
    {
      tab: 'voice',
      icon: voice,
      name: interfaceCopy('语音输入'),
      detail: interfaceCopy('选择语音转写模型')
    }
  ];
  return (
    <>
      <MobileDefaultModel />
      <section>
        <h2>{interfaceCopy('模型管理')}</h2>
        <div className="mobile-model-rows">
          {actions
            .filter((action) => action.tab !== 'history' || historyAvailable)
            .map((action) => (
              <Link
                key={action.tab}
                to={'?tab=' + action.tab}
                state={
                  action.tab === 'services'
                    ? { ...location.state, fromModelOverview: true }
                    : location.state
                }
                aria-label={action.name}
              >
                <span className="mobile-model-icon">
                  <img src={action.icon} alt="" />
                </span>
                <span className="mobile-model-copy">
                  <strong>{action.name}</strong>
                  <small>{action.detail}</small>
                </span>
                <img src={next} alt="" />
              </Link>
            ))}
        </div>
      </section>
      <p>{interfaceCopy('更换默认模型后，新会话将使用新设置。')}</p>
      <MobileActionBar
        className="mobile-model-actions"
        primary={
          <Button block mobileAction="primary" onClick={onConfigure}>
            {interfaceCopy('添加模型服务')}
          </Button>
        }
      />
    </>
  );
}
