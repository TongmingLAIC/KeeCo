import { useEffect, useState } from 'react';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { Link, useLocation } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  mobileAccess,
  mobileDeviceScopes,
  mobileTrackedActions,
  type MobileDeviceAction
} from '@keeco/contracts/mobile-device';
import { Button, ContentState, Switch } from '@keeco/components/basic';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { marketDetailOrigin } from '@keeco/components/advanced/market/MarketDetailBack';
import {
  mobileDeviceCapabilities,
  performMobileDeviceAction
} from '@keeco/shared/api/mobileDevice';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useSelfExecutionModels } from '@keeco/shared/hooks';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { marketPluginsPath } from '@keeco/shared/menu/marketRoutes';
import { capabilityHref } from '../pages/capabilities/capabilityNavigation';
import {
  DeviceChoice,
  RecentAccess,
  deviceActionsOf
} from '../pages/capabilities/MobileDeviceAccess';
import { pluginInstallActive, preferredInstall } from '../pages/pluginEnablement';
import { pluginName } from '../pages/pluginLibraryPresentation';
import { usePluginCatalog } from '../pages/usePluginCatalog';
import '../pages/capabilities/MobileCapabilityDirectory.css';
import '../pages/capabilities/MobilePluginDetail.css';
import '../pages/capabilities/MobileDeviceAccess.css';

import { deviceStates, mobileDeviceState } from './mobileDeviceState';

/** Every kind of phone data in one place: which are on, which models may receive the personal
 * ones, and what was read lately. Each row leads to the plugin that owns the controls. */
export default function MobileDeviceData() {
  const language = useInterfaceLanguage();
  const location = useLocation();
  const { user } = useAuth();
  const subject = authSubjectId(user);
  const catalog = usePluginCatalog(null, false);
  const supported = useQuery({
    staleTime: 0,
    queryKey: ['mobile-device', 'capabilities', subject],
    queryFn: ({ signal }) => mobileDeviceCapabilities(signal)
  });
  const can = (action: MobileDeviceAction) => !!supported.data?.includes(action);
  const access = useQuery({
    staleTime: 0,
    queryKey: ['mobile-device', 'access', subject],
    enabled: can('access.read'),
    queryFn: async ({ signal }) =>
      mobileAccess.parse((await performMobileDeviceAction('access.read', {}, signal)).data).access
  });
  const client = useQueryClient();
  useEffect(() => {
    const returned = () => {
      if (!document.hidden)
        void client.invalidateQueries({ queryKey: ['mobile-device', 'access'] });
    };
    document.addEventListener('visibilitychange', returned);
    return () => document.removeEventListener('visibilitychange', returned);
  }, [client]);
  if (catalog.isError || supported.isError)
    return (
      <LoadFailure
        title={copy('手机数据读取失败，请重试。')}
        isFetching={catalog.isFetching || supported.isFetching}
        onRetry={() => Promise.all([catalog.refetch(), supported.refetch()])}
      />
    );
  if (!catalog.data || !supported.data) return <ContentState busy title={copy('正在读取…')} />;
  const { packages, installations } = catalog.data;
  const sources = packages
    .filter(
      (pkg, index) => packages.findIndex((item) => item.packageKey === pkg.packageKey) === index
    )
    .flatMap((pkg) => {
      const actions = deviceActionsOf(pkg);
      if (!actions.length) return [];
      const row = preferredInstall(
        installations.filter(
          (item) =>
            item.revision.packageKey === pkg.packageKey && item.revision.digest === pkg.digest
        )
      );
      const state = mobileDeviceState(
        !!row && pluginInstallActive(row.installation.observedState),
        actions.filter(can),
        androidPresentation(),
        can('access.read') && !access.isError ? access.data : undefined
      );
      return [{ pkg, row, state }];
    });
  return (
    <div className="mobile-device-data">
      <section className="mobile-plugin-members mobile-device-access">
        <h3>{copy('数据来源')}</h3>
        <div className="mobile-directory-facts mobile-plugin-facts">
          {sources.map(({ pkg, row, state }) => (
            <Link
              key={pkg.packageKey}
              to={capabilityHref(
                new URLSearchParams(),
                {
                  plugin: pkg.packageKey,
                  digest: pkg.digest,
                  installation: row?.installation.id ?? null
                },
                marketPluginsPath
              )}
              state={marketDetailOrigin(location)}
            >
              <span>{pluginName(pkg, language)}</span>
              <small data-state={state === 'on' ? 'granted' : undefined}>
                {copy(deviceStates[state])}
              </small>
            </Link>
          ))}
        </div>
        <p className="mobile-device-access-note">
          {copy('每一类数据的系统授权和读取范围在它自己的插件页面上设置。')}
        </p>
      </section>
      {can('scope.read') && <Recipients key={subject} />}
      {can('accesses.read') && <RecentAccess actions={mobileTrackedActions} />}
    </div>
  );
}

function Recipients() {
  const { user } = useAuth();
  const client = useQueryClient();
  const scopeKey = authSubjectId(user);
  const key = ['mobile-device', 'scope', scopeKey, 'recipients'];
  const parse = (data: unknown) =>
    mobileDeviceScopes.recipients.parse((data as { scope?: unknown } | undefined)?.scope);
  const scope = useQuery({
    staleTime: 0,
    gcTime: 0,
    queryKey: key,
    queryFn: async ({ signal }) =>
      parse((await performMobileDeviceAction('scope.read', { domain: 'recipients' }, signal)).data)
  });
  const save = useMutation({
    mutationFn: async (models: string[] | undefined) =>
      parse(
        (
          await performMobileDeviceAction('scope.write', {
            domain: 'recipients',
            scope: models ? { models } : {}
          })
        ).data
      ),
    onSuccess: (saved) => {
      client.setQueryData(key, saved);
      void client.invalidateQueries({ queryKey: ['mobile-device', 'accesses'] });
    }
  });
  const models = useSelfExecutionModels({ scopeKey, enabled: Boolean(scopeKey) });
  const [choosing, setChoosing] = useState(false);
  if (!scope.data) return null;
  const chosen = scope.data.models;
  return (
    <section className="mobile-plugin-members mobile-device-access">
      <h3>{copy('可接收个人数据的模型')}</h3>
      <div className="mobile-directory-facts mobile-plugin-facts">
        <div>
          <span>
            {copy('任何模型都可以接收')}
            <small>
              {copy(
                '默认不向模型提供短信、位置、系统设置等个人数据。关闭此项时，只有选中的模型可以接收。'
              )}
            </small>
          </span>
          <Switch
            aria-label={copy('任何模型都可以接收')}
            disabled={save.isPending}
            checked={!chosen}
            onChange={(any) => save.mutate(any ? undefined : [])}
          />
        </div>
        {chosen && (
          <div>
            <span>{copy('可接收的模型')}</span>
            <Button
              htmlType="button"
              type="link"
              inline
              aria-haspopup="dialog"
              disabled={save.isPending}
              onClick={() => setChoosing(true)}
            >
              {chosen.length
                ? copy('已选 {{count}} 个', { count: chosen.length })
                : copy('尚未选择')}
            </Button>
          </div>
        )}
        {save.isError && (
          <div>
            <StatusNotice tone="error">
              {save.error instanceof Error ? save.error.message : copy('手机操作未完成，请重试。')}
            </StatusNotice>
          </div>
        )}
      </div>
      {choosing && chosen && (
        <DeviceChoice
          title={copy('可接收的模型')}
          empty={copy('还没有可用的模型，请先在“模型”设置里配置。')}
          selected={chosen}
          load={async () =>
            (models.data ?? (await models.refetch()).data ?? []).map((model) => ({
              ref: model.modelCatalogId || model.modelId,
              title: model.displayName || model.modelId,
              detail: model.providerName
            }))
          }
          onClose={() => setChoosing(false)}
          onSave={(next) => {
            save.mutate(next ?? []);
            setChoosing(false);
          }}
        />
      )}
    </section>
  );
}
