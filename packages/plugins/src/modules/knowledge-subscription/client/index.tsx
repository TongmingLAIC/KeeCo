import { SessionEntry } from '@keeco/components/advanced/market/PluginSessionWorkspace';
import { Globe, SlidersHorizontal, FileText } from 'lucide-react';
import type { CatalogDetailProvider } from '@keeco/shared/pluginUI/catalogDetail';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { Button } from '@keeco/components/basic';
import { useLocation, useSearchParams } from 'react-router-dom';
import { capabilityHref } from '@keeco/shared/pluginUI/catalogLinks';
import {
  KnowledgePlanManager,
  KnowledgeSettings,
  PlanLoadError,
  useKnowledgePlans
} from './KnowledgeSubscriptionPlans';

function KnowledgeAccess() {
  const [params] = useSearchParams();
  const plans = useKnowledgePlans();
  if (plans.isError) return <PlanLoadError retry={() => void plans.refetch()} />;
  return (
    <SessionEntry
      configured={!!plans.data?.sources.length}
      title={copy('新闻来源')}
      subtitle={copy('按订阅方案访问来源，视频制作使用本机配置。')}
      action={copy('管理来源')}
      to={capabilityHref(
        params,
        { knowledgeView: 'manage-sources', panel: null },
        '/market/plugins'
      )}
    />
  );
}

function OpenKnowledge() {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  return (
    <Button
      type="primary"
      onClick={() => {
        const next = new URLSearchParams(params);
        next.set('knowledgeView', 'plans');
        next.delete('panel');
        setParams(next, { state: location.state });
      }}
    >
      {copy('查看简报')}
    </Button>
  );
}

export const knowledgeSubscriptionCatalogDetail: CatalogDetailProvider = ({
  pkg,
  enabledId,
  matchingIds,
  localOwner,
  search,
  management
}) => {
  if ((pkg.hostKey ?? pkg.builtin) !== 'knowledge-subscription') return;
  const available = !pkg.hostRequirement && localOwner;
  if (
    available &&
    enabledId &&
    !management &&
    ['plans', 'linkee', 'schedule', 'manage-sources', 'create'].includes(
      search?.get('knowledgeView') ?? ''
    )
  )
    return { runtimeView: <KnowledgePlanManager workspace /> };
  return {
    ...(!management && {
      overview: {
        title: copy('KeeCo快内容生成'),
        summary: copy('按主题和来源生成图文简报，也可继续制作视频。'),
        ...(available &&
          enabledId &&
          search && {
            featureLinks: [
              undefined,
              capabilityHref(search, { knowledgeView: 'create', panel: null }, '/market/plugins'),
              undefined
            ]
          }),
        highlights: [
          {
            key: 'sources',
            title: copy('选择来源'),
            summary: copy('先预览新闻来源，再决定哪些加入订阅。'),
            icon: Globe,
            operations: [
              'knowledge.sources.preview',
              'knowledge.sources.add',
              'knowledge.sources.update',
              'knowledge.sources.remove'
            ]
          },
          {
            key: 'plans',
            title: copy('保存订阅'),
            summary: copy('设置关注的主题和来源，保存为订阅方案。'),
            icon: SlidersHorizontal,
            operations: ['knowledge.plans.list', 'knowledge.plans.save', 'knowledge.plans.remove']
          },
          {
            key: 'delivery',
            title: copy('制作简报'),
            summary: copy('在会话中生成带出处的简报，也能转成视频。'),
            icon: FileText
          }
        ]
      }
    }),
    accountLayout: true,
    ...(available &&
      enabledId && {
        ...(!management && search && { accounts: <KnowledgeAccess /> }),
        body:
          management || !search || search.get('knowledgeView') === 'sources' ? (
            <KnowledgePlanManager />
          ) : (
            <KnowledgeSettings />
          ),
        primaryAction: <OpenKnowledge />
      }),
    ...(available &&
      !enabledId &&
      matchingIds.length > 0 && {
        enablePrompt: {
          title: copy('订阅方案'),
          label: copy('启用知识订阅'),
          description: copy(
            '启用后，在这里选择新闻来源和关注点。生成简报时会访问所选来源的公开页面。'
          )
        }
      })
  };
};

export { useKnowledgePlans, KnowledgePlanPicker } from './KnowledgeSubscriptionPlans';

export { knowledgeSelectionEditor, useKnowledgeSessionOptions } from './sessionOptions';

export { KnowledgeDelivery } from './KnowledgeDelivery';
