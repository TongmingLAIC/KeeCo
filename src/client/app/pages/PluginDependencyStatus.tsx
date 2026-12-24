import { useContext } from 'react';
import { useQuery } from '@tanstack/react-query';
import { pluginRuntimeCapabilitiesSchema, type PluginRuntimeCapabilities } from '@keeco/contracts';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { apiGet } from '@keeco/shared/api/client';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { ManagedPluginSnapshot } from '@keeco/shared/pluginUI/catalogManagement';
import { ClientPluginFailuresContext } from '../plugins/clientStatus';

type Dependency = PluginRuntimeCapabilities['dependencies'][number];

function dependencyStatus({ issue, provider }: Dependency) {
  switch (issue) {
    case 'missing':
      return copy('未找到提供此能力的插件，请先安装。');
    case 'incompatible':
      return copy('已安装的版本不匹配，请切换到兼容版本。');
    case 'inactive':
      return copy('请先启用提供此能力的插件。');
    case 'ambiguous':
      return copy('多个插件提供此能力，请只启用一个匹配的插件。');
    case 'blocked':
      return copy('提供此能力的插件也缺少依赖，请先检查它的安装状态。');
    case 'cycle':
      return copy('插件之间存在循环依赖，请联系插件作者调整声明。');
    default:
      return provider
        ? copy('由 {{name}} 提供', { name: provider.packageKey + ' ' + provider.version })
        : copy('暂不可用');
  }
}

function clientFailure(code: string) {
  switch (code) {
    case 'client_dependency_cycle':
      return copy('插件界面之间存在循环依赖，请联系插件作者调整声明。');
    case 'client_module_conflict':
      return copy('插件界面模块重名，请检查是否重复安装或使用了宿主保留的模块名。');
    case 'client_dependency_incompatible':
      return copy('插件界面依赖的模块版本不匹配，请切换到兼容版本。');
    case 'client_dependency_unavailable':
      return copy('插件界面依赖的模块不可用，请检查所需插件的安装和启用状态。');
    default:
      return copy('此插件的界面未能加载，请刷新页面重试。宿主功能的状态单独显示。');
  }
}

function RuntimeDependencies({ installationId }: { installationId: string }) {
  const { user } = useAuth();
  const owner = authSubjectId(user);
  const state = useQuery({
    queryKey: ['plugin-installations', owner, user?.tenantId, 'runtime-capabilities'],
    enabled: !!owner,
    queryFn: async ({ signal }) =>
      pluginRuntimeCapabilitiesSchema.parse(
        await apiGet('/api/v1/standard-plugins/runtime-capabilities', { signal })
      ),
    retry: false
  });
  if (state.isError)
    return <LoadFailure title={copy('无法读取插件依赖')} onRetry={state.refetch} />;
  const dependencies = state.data?.dependencies.filter(
    (item) => item.installationId === installationId && (item.issue || item.requires.optional)
  );
  if (!dependencies?.length) return null;
  return (
    <dl className="plugin-connection-facts" aria-label={copy('插件依赖')}>
      {dependencies.map((item) => {
        const requirement = item.requires;
        return (
          <div key={requirement.kind + ':' + requirement.id}>
            <dt>{copy(requirement.optional ? '可选能力' : '必需能力')}</dt>
            <dd>
              {requirement.id} {requirement.version}
              {item.issue && requirement.packageKey && ' · ' + requirement.packageKey}
              <StatusNotice as="div" tone={requirement.optional ? 'neutral' : 'warning'}>
                {dependencyStatus(item)}
              </StatusNotice>
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

export function PluginDependencyStatus({ row }: { row: ManagedPluginSnapshot }) {
  const failure = useContext(ClientPluginFailuresContext).get(row.installation.id);
  const descriptor = row.revision.components.find(
    (part) => part.kind === 'bundle-host'
  )?.descriptor;
  const declaration = descriptor && 'declaration' in descriptor && descriptor.declaration;
  const declared =
    declaration &&
    typeof declaration === 'object' &&
    'requires' in declaration &&
    Array.isArray(declaration.requires) &&
    declaration.requires.length > 0;
  return (
    <>
      {failure && (
        <StatusNotice as="p" tone="error" role="alert">
          {clientFailure(failure)}
        </StatusNotice>
      )}
      {declared ? <RuntimeDependencies installationId={row.installation.id} /> : null}
    </>
  );
}
