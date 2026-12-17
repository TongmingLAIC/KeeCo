import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { ContentLoadingBoundary } from '@keeco/components/basic/ContentLoadingBoundary';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { CatalogDetailProvider } from '@keeco/shared/pluginUI/catalogDetail';
import { modelRoutingManagement } from '../public.js';
import { History } from 'lucide-react';
import { lazy } from 'react';
import { useSearchParams } from 'react-router-dom';

const ModelRoutingSettings = lazy(async () => ({
  default: (await import('./ModelRoutingSettings')).ModelRoutingSettings
}));
const ModelRoutingRecords = lazy(async () => ({
  default: (await import('./ModelRoutingRecords')).ModelRoutingRecords
}));

function RoutingSettings({ active }: { active: boolean }) {
  const { user } = useAuth();
  const [params] = useSearchParams();
  const records = params.get('view') === 'records';
  const subjectId = authSubjectId(user) ?? '';
  if (!active)
    return (
      <ContentLoadingBoundary layout="section">
        {records ? (
          <ModelRoutingRecords subjectId={subjectId} />
        ) : (
          <ModelRoutingSettings subjectId={subjectId} inactive />
        )}
      </ContentLoadingBoundary>
    );
  return (
    <SlotOutlet
      name="plugin.settings"
      entryKey={records ? 'model-routing-records' : 'model-routing'}
      bundledPluginKey={modelRoutingManagement.key}
      owner={{ scopeKey: subjectId }}
      fallback={<p role="status">{interfaceCopy('插件已停用或暂不可用')}</p>}
    />
  );
}

export const modelRoutingCatalogDetail: CatalogDetailProvider = ({ pkg, active, installed }) => {
  if (pkg.packageKey !== '@keeco/plugins/model-routing') return;
  return {
    menuLinks: installed
      ? [
          {
            key: 'model-routing-records',
            label: interfaceCopy('路由记录'),
            to: modelRoutingManagement.href + '&view=records',
            icon: <History size={16} />
          }
        ]
      : [],
    leadingSections: [
      {
        key: 'model-routing-settings',
        label: installed ? undefined : interfaceCopy('自动路由'),
        children: installed ? (
          <RoutingSettings active={active} />
        ) : (
          <p>{interfaceCopy('安装插件后，可配置路由策略和候选模型。')}</p>
        )
      }
    ]
  };
};
