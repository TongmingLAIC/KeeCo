import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { ListRow, ListToolbar } from '@keeco/components/advanced/PageSkeletons';
import { ProPageContainer } from '@keeco/components/advanced/ProPageContainer';
import { Bot, Building2, ChevronDown, Globe, Pencil, Sparkles } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { apiGet } from '@keeco/shared/api/client';
import { creatorReviews, type EmployeeReviews } from '@keeco/shared/api/enterpriseCreatorReviews';
import { assetDisplayView } from '@keeco/shared/assetLocalization';
import { useAuth } from '@keeco/shared/auth';
import { hasPermission } from '@keeco/shared/auth/rbac';
import { authSubjectId } from '@keeco/shared/auth/subject';
import {
  Button,
  ContentState,
  Dropdown,
  GlobalTag,
  StatusNotice,
  type MenuProps
} from '@keeco/components/basic';
import { agentLifecycleApi } from '@keeco/plugins/authoring/client/api/agentLifecycle';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { marketAgentEditorHref } from '@keeco/shared/menu/marketRoutes';
import { marketDetailOrigin } from '@keeco/components/advanced/market/MarketDetailBack';
import { CapabilityCatalogHeader } from '../../workspace/CapabilitiesWorkspace';
import { capabilityHref } from '../capabilities/capabilityNavigation';
import type { CatalogInstall } from '../capabilityInventory';
import { loadAuthoredAgents } from '../authoredAgents';
import { MarketplaceTagFilter } from '../MarketplaceTagFilter';
import { PluginMark } from '../PluginLibraryMark';
import {
  localText,
  pluginDirectoryEntry,
  pluginName,
  type PluginPackage
} from '../pluginLibraryPresentation';
import { useSkillRegistry } from '../SkillRegistry';
import { readOwnSkillAsset, readOwnSkillRevision } from './creatorSkills';
import { CreatorPluginEditor } from './CreatorPluginEditor';
import {
  CreatorEnterpriseReview,
  CreatorReviewBadge,
  type CreatorEnterpriseTarget
} from './CreatorEnterpriseReview';
import { CreatorPublish, type PublishTarget } from './CreatorPublish';
import { CreatorSkillEditor, type CreatorSkillTarget } from './CreatorSkillEditor';
import { agentPackageFiles, downloadPackage, skillPackageFiles } from './workPackages';
import { loadStandardPluginPackages } from '../standardPluginPackages';
import '../capabilities/CapabilityCatalog.css';
import './CreatorCenterPage.css';

const workKinds = { agents: '智能体', skills: '技能', plugins: '插件' } as const;
const kindEmpty = {
  agents: '还没有智能体作品',
  skills: '还没有技能作品',
  plugins: '还没有插件作品'
} as const;
type WorkKind = keyof typeof workKinds;

/** Something the signed-in user made. What they only imported belongs to their source, not here. */
type Work = {
  key: string;
  kind: WorkKind;
  name: string;
  summary: string;
  detail: string;
  open?: () => void;
  export?: () => void;
  publish?: PublishTarget;
  review?: CreatorEnterpriseTarget;
  icon: ReactNode;
};

type MenuItem = NonNullable<MenuProps['items']>[number];
type EnterpriseDestination = EmployeeReviews['targets'][number];

/** The catalog returns a package's revisions in descending sequence order. */
function latestRevisions(packages: PluginPackage[]) {
  const latest = new Map<string, PluginPackage>();
  for (const pkg of packages) if (!latest.has(pkg.packageKey)) latest.set(pkg.packageKey, pkg);
  return [...latest.values()];
}

function CreateMenu({
  onCreateSkill,
  onCreatePlugin
}: {
  onCreateSkill?: () => void;
  onCreatePlugin?: () => void;
}) {
  const { user } = useAuth();
  const go = useNavigate();
  // The editor returns to the creator center as it was left, filters included.
  const origin = marketDetailOrigin(useLocation());
  const canEditAgent =
    !!user &&
    hasPermission(user.roles, 'agent.manage') &&
    !user.unavailableFeatures?.includes('agentCatalog');
  const canAuthor = !!user && !user.unavailableFeatures?.includes('sessionAuthoring');
  const withKeeCo = (key: string, launchPrompt: string): MenuItem => ({
    key,
    label: copy('使用 KeeCo 创建'),
    icon: <Sparkles size={16} />,
    onClick: () => go('/session', { state: { launchPrompt } })
  });
  const agentItems: MenuItem[] = [];
  if (canEditAgent)
    agentItems.push({
      key: 'agent-manual',
      label: copy('手工创建'),
      icon: <Pencil size={16} />,
      onClick: () => go(marketAgentEditorHref(), { state: origin })
    });
  if (canAuthor) agentItems.push(withKeeCo('agent-kee', '/agent-creator '));
  const skillItems: MenuItem[] = [];
  if (onCreateSkill)
    skillItems.push({
      key: 'skill-manual',
      label: copy('手工创建'),
      icon: <Pencil size={16} />,
      onClick: onCreateSkill
    });
  if (canAuthor) skillItems.push(withKeeCo('skill-kee', '/skill-creator '));
  const pluginItems: MenuItem[] = [];
  if (onCreatePlugin)
    pluginItems.push({
      key: 'plugin-manual',
      label: copy('手工编写'),
      icon: <Pencil size={16} />,
      onClick: onCreatePlugin
    });
  if (canAuthor)
    pluginItems.push(withKeeCo('plugin-kee', copy('我想创建一个可导入 KeeCo 的插件，用来')));
  const items: MenuProps['items'] = (
    [
      { type: 'group', key: 'agents', label: copy(workKinds.agents), children: agentItems },
      { type: 'group', key: 'skills', label: copy(workKinds.skills), children: skillItems },
      { type: 'group', key: 'plugins', label: copy(workKinds.plugins), children: pluginItems }
    ] as const
  ).filter((group) => group.children.length);
  if (!items.length) return null;
  return (
    <Dropdown trigger={['click']} placement="bottomRight" menu={{ items }}>
      <Button type="primary" aria-haspopup="menu">
        {copy('新建')} <ChevronDown size={14} />
      </Button>
    </Dropdown>
  );
}

export function CreatorCenterPage() {
  const { user } = useAuth();
  const client = useQueryClient();
  const language = useInterfaceLanguage();
  const go = useNavigate();
  // Where the agent editor comes back to.
  const origin = marketDetailOrigin(useLocation());
  const [params, setParams] = useSearchParams();
  const scope = JSON.stringify([authSubjectId(user), user?.tenantId]);
  const requestedKind = params.get('type') ?? '';
  const kind: WorkKind | '' = requestedKind in workKinds ? (requestedKind as WorkKind) : '';
  const term = (params.get('q') ?? '').trim().toLocaleLowerCase();
  const change = (values: Record<string, string | null>) =>
    setParams(new URLSearchParams(capabilityHref(params, values, '').slice(1)), { replace: true });
  // Undefined closes the editor; null opens it on a new skill.
  const [editing, setEditing] = useState<CreatorSkillTarget | null | undefined>(undefined);
  const [writingPlugin, setWritingPlugin] = useState(false);
  // Null closes the publish drawer.
  const [publishing, setPublishing] = useState<PublishTarget | null>(null);
  const [reviewing, setReviewing] = useState<{
    work: CreatorEnterpriseTarget;
    enterprise: EnterpriseDestination;
  } | null>(null);
  const enterprise = useQuery({
    queryKey: ['employee-creator-reviews', scope],
    enabled: !!user,
    queryFn: ({ signal }) => creatorReviews.employee(undefined, signal),
    retry: false,
    refetchInterval: (query) =>
      query.state.data?.targets.length || query.state.data?.reviews.length ? 15_000 : false
  });
  const canSubmit = Boolean(enterprise.data?.desktop || enterprise.data?.targets.length);
  const [exporting, setExporting] = useState(false);
  const [failure, setFailure] = useState('');
  const exportingNow = useRef(false);
  // An export reads the work's current content, then saves it as the package KeeCo installs.
  const exportWork = async (read: () => Promise<void>) => {
    if (exportingNow.current) return;
    exportingNow.current = true;
    setExporting(true);
    setFailure('');
    try {
      await read();
    } catch {
      setFailure(copy('导出失败'));
    } finally {
      exportingNow.current = false;
      setExporting(false);
    }
  };
  const exportAgent = (agentId: string, name: string, description: string) =>
    exportWork(async () => {
      const draft = await agentLifecycleApi.getDraft(agentId);
      downloadPackage(
        name,
        agentPackageFiles({
          id: agentId,
          title: name,
          description,
          definition: draft.spec,
          version: draft.version
        })
      );
    });
  const exportSkill = (target: CreatorSkillTarget) =>
    exportWork(async () => {
      const revisionId = target.latestRevisionId;
      if (!revisionId) throw Error('Skill has no revision to export');
      const { manifest } = await readOwnSkillRevision(revisionId);
      if (!manifest?.entry && !manifest?.instructionTemplate)
        throw Error('Skill revision has no entry to export');
      const files = manifest.entry
        ? Object.fromEntries(
            await Promise.all(
              (manifest.assets ?? []).map(
                async ({ path, contentDigest }) =>
                  [path, await readOwnSkillAsset(revisionId, contentDigest)] as const
              )
            )
          )
        : undefined;
      downloadPackage(
        target.name,
        skillPackageFiles(
          {
            key: target.key,
            title: target.name,
            description: target.description,
            instruction: manifest.instructionTemplate ?? '',
            revision: target.revisionNumber
          },
          files
        )
      );
    });

  const canEditAgents = !!user && hasPermission(user.roles, 'agent.manage');
  const listAgents =
    !!user?.id &&
    (canEditAgents || canSubmit) &&
    !user.unavailableFeatures?.includes('agentCatalog');
  // The directory shows the same agents and shares this cache.
  // The editors add and change works without going through this page: read again on every visit.
  const agents = useQuery({
    queryKey: ['authored-agent-directory', authSubjectId(user), user?.tenantId, user?.id],
    enabled: listAgents,
    queryFn: ({ signal }) => loadAuthoredAgents(signal),
    staleTime: 0,
    retry: false
  });
  const skills = useSkillRegistry(!!user, scope, '');
  const plugins = useQuery({
    queryKey: ['creator-works-plugins', authSubjectId(user), user?.tenantId],
    enabled: !!user,
    staleTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const [catalog, rows] = await Promise.all([
        loadStandardPluginPackages(signal),
        apiGet<CatalogInstall[]>('/api/v1/standard-plugins/installations', { signal })
      ]);
      return {
        catalog,
        installations: rows.filter((row) => row.installation.observedState !== 'tombstoned')
      };
    }
  });
  const installations = plugins.data?.installations ?? [];
  const connections = plugins.data?.catalog.connections;
  // Web memberships already have an authenticated workspace. The desktop uses the connection plugin.
  const enterprises =
    enterprise.data && (!enterprise.data.desktop || connections?.enterprise)
      ? enterprise.data.targets.filter((target) => target.name.trim())
      : [];
  const works: Work[] = [
    ...(agents.data ?? [])
      .filter((agent) => agent.createdBy === user?.id)
      .map((agent) => {
        const view = assetDisplayView(agent, language);
        const review = {
          kind: 'agent' as const,
          workId: agent.id,
          sourceId: agent.id,
          name: view.name
        };
        return {
          key: 'agent:' + agent.id,
          kind: 'agents' as const,
          name: view.name,
          summary: view.description ?? '',
          detail:
            agent.releaseStatus && agent.releaseStatus !== 'not_released'
              ? copy('已发布')
              : copy('未发布'),
          ...(canEditAgents
            ? { open: () => go(marketAgentEditorHref(agent.id), { state: origin }) }
            : {}),
          export: () => void exportAgent(agent.id, view.name, view.description ?? ''),
          publish: {
            kind: 'agents' as const,
            sourceId: agent.id,
            key: 'agent-' + agent.id,
            name: view.name,
            summary: view.description ?? '',
            version: null
          },
          review,
          icon: <Bot size={20} />
        };
      }),
    ...skills.createdRows.map(({ skill, name, description }) => {
      const target: CreatorSkillTarget = {
        skillId: skill.id,
        latestRevisionId: skill.latestRevisionId ?? null,
        revisionNumber: skill.latestRevisionNumber,
        key: skill.key,
        name,
        description: description ?? ''
      };
      return {
        key: 'skill:' + skill.id,
        kind: 'skills' as const,
        name,
        summary: description ?? '',
        detail: copy('版本') + ' ' + skill.latestRevisionNumber,
        open: () => setEditing(target),
        export: () => void exportSkill(target),
        ...(target.latestRevisionId
          ? {
              review: { kind: 'skill' as const, workId: skill.id, sourceId: skill.id, name },
              publish: { kind: 'skills' as const, skillId: skill.id }
            }
          : {}),
        icon: <CapabilityCatalogMark category="skills" />
      };
    }),
    ...latestRevisions(plugins.data?.catalog.packages ?? [])
      .filter(
        (pkg) => (pkg.generatedBy || pkg.authored) && pluginDirectoryEntry(pkg, installations)
      )
      .map((pkg) => {
        const name = pluginName(pkg, language);
        const summary = localText(pkg.summary, language);
        return {
          key: 'plugin:' + pkg.packageKey,
          kind: 'plugins' as const,
          name,
          summary,
          detail: pkg.originalVersion ? copy('版本') + ' ' + pkg.originalVersion : '',
          ...(pkg.authored && pkg.packageId
            ? {
                review: {
                  kind: 'plugin' as const,
                  workId: pkg.packageKey,
                  sourceId: pkg.packageId,
                  name
                }
              }
            : {}),
          open: () =>
            go(
              capabilityHref(new URLSearchParams(), { plugin: pkg.packageKey }, '/market/plugins')
            ),
          publish: {
            kind: 'plugins' as const,
            name,
            key: pkg.packageKey,
            version: pkg.originalVersion,
            summary
          },
          icon: <PluginMark pkg={pkg} />
        };
      })
  ];
  const visible = works.filter(
    (work) =>
      (!kind || work.kind === kind) &&
      (!term || [work.name, work.summary].some((text) => text.toLocaleLowerCase().includes(term)))
  );
  const kindOptions = [
    { value: '', label: copy('全部') },
    ...(listAgents ? [{ value: 'agents' as const, label: copy(workKinds.agents) }] : []),
    { value: 'skills' as const, label: copy(workKinds.skills) },
    { value: 'plugins' as const, label: copy(workKinds.plugins) }
  ];
  const failures = (
    <>
      {listAgents && agents.isError && (
        <LoadFailure title={copy('无法读取我创建的智能体')} onRetry={agents.refetch} />
      )}
      {skills.created.isError && (
        <LoadFailure title={copy('无法读取 KeeCo 创建的技能')} onRetry={skills.created.refetch} />
      )}
      {plugins.isError && <LoadFailure title={copy('无法读取目录')} onRetry={plugins.refetch} />}
    </>
  );
  const reading = (listAgents && agents.isPending) || skills.created.isPending || plugins.isPending;
  const failed = agents.isError || skills.created.isError || plugins.isError;
  const createSkill = () => setEditing(null);
  // A saved plugin is in the directory as well as among the works.
  const savedPlugin = (installError?: string) => {
    setWritingPlugin(false);
    setFailure(installError ?? '');
    void client.invalidateQueries({ queryKey: ['creator-works-plugins'] });
    void client.invalidateQueries({ queryKey: ['plugin-installations'] });
  };

  return (
    <ProPageContainer
      className="application-store plugin-catalog-surface"
      title={false}
      breadcrumbRender={false}
    >
      <div className="creator-center">
        <CapabilityCatalogHeader
          title={copy('创作者中心')}
          actions={
            <>
              <div className="application-search">
                <UnifiedSearchInput
                  aria-label={copy('搜索作品')}
                  placeholder={copy('搜索作品')}
                  value={params.get('q') ?? ''}
                  onChange={(value) => change({ q: value || null })}
                />
              </div>
              <CreateMenu
                onCreateSkill={createSkill}
                onCreatePlugin={() => setWritingPlugin(true)}
              />
            </>
          }
        />
        <ListToolbar divided className="plugin-catalog-tag-bar">
          <MarketplaceTagFilter
            ariaLabel={copy('作品类型')}
            value={kind}
            options={kindOptions}
            onChange={(value) => change({ type: value || null })}
          />
        </ListToolbar>
        {failures}
        {failure && (
          <StatusNotice as="p" tone="error" role="alert">
            {failure}
          </StatusNotice>
        )}
        {visible.length > 0 ? (
          <div aria-label={copy('我的作品')} aria-busy={reading || exporting}>
            {visible.map((work) => {
              const target = work.review;
              const statuses = new Map<string, EmployeeReviews['reviews'][number]>();
              if (target) {
                for (const item of enterprise.data?.reviews ?? []) {
                  if (
                    item.kind === target.kind &&
                    item.workId === target.workId &&
                    !statuses.has(item.tenantId)
                  )
                    statuses.set(item.tenantId, item);
                }
              }
              const menu: MenuItem[] = [];
              const publish = work.publish;
              if (publish && connections?.community)
                menu.push({
                  key: 'community',
                  label: copy('灵玑社区'),
                  icon: <Globe aria-hidden size={16} />,
                  onClick: () => setPublishing(publish)
                });
              if (target)
                for (const destination of enterprises)
                  menu.push({
                    key: 'enterprise:' + destination.id,
                    label: destination.name,
                    icon: <Building2 aria-hidden size={16} />,
                    onClick: () => setReviewing({ work: target, enterprise: destination })
                  });
              return (
                <WorkRow key={work.key} work={work} reviews={[...statuses.values()]} menu={menu} />
              );
            })}
          </div>
        ) : reading ? (
          <ContentState busy title={copy('正在加载')} />
        ) : failed ? null : (
          <ContentState
            // A kind with nothing yet is not a failed search: it says what is missing and how to start.
            title={copy(term ? '没有匹配的结果' : kind ? kindEmpty[kind] : '还没有作品')}
            actions={
              term ? (
                <Button type="text" onClick={() => change({ q: null })}>
                  {copy('清除筛选')}
                </Button>
              ) : (
                <CreateMenu
                  onCreateSkill={createSkill}
                  onCreatePlugin={() => setWritingPlugin(true)}
                />
              )
            }
          />
        )}
      </div>
      <CreatorPublish target={publishing} onClose={() => setPublishing(null)} />
      {reviewing && works.some((work) => work.review?.sourceId === reviewing.work.sourceId) && (
        <CreatorEnterpriseReview
          key={scope + reviewing.work.kind + reviewing.work.workId + reviewing.enterprise.id}
          scope={scope}
          target={reviewing.work}
          enterprise={reviewing.enterprise}
          onClose={() => setReviewing(null)}
        />
      )}
      {writingPlugin && (
        <CreatorPluginEditor
          onClose={() => setWritingPlugin(false)}
          onSaved={(installError) => savedPlugin(installError)}
        />
      )}
      {editing !== undefined && (
        <CreatorSkillEditor
          key={editing?.skillId ?? 'new'}
          skill={editing}
          onClose={() => setEditing(undefined)}
          onSaved={() => setEditing(undefined)}
        />
      )}
    </ProPageContainer>
  );
}

function WorkRow({
  work,
  reviews,
  menu
}: {
  work: Work;
  reviews: EmployeeReviews['reviews'];
  menu: MenuItem[];
}) {
  const [publishOpen, setPublishOpen] = useState(false);
  return (
    <ListRow
      role="link"
      aria-label={work.name}
      {...(work.open ? { onOpen: work.open } : {})}
      actions={
        (work.export || menu.length > 0) && (
          <>
            {work.export && <Button onClick={work.export}>{copy('导出')}</Button>}
            {menu.length > 0 && (
              <Dropdown
                trigger={['click']}
                placement="bottomRight"
                menu={{ items: menu }}
                onOpenChange={setPublishOpen}
              >
                <Button
                  aria-haspopup="menu"
                  aria-expanded={publishOpen}
                  iconPlacement="end"
                  icon={<ChevronDown aria-hidden size={14} />}
                >
                  {copy('发布')}
                </Button>
              </Dropdown>
            )}
          </>
        )
      }
    >
      <span className="creator-work-icon" aria-hidden>
        {work.icon}
      </span>
      <span className="creator-work-body">
        <span className="creator-work-heading">
          <strong title={work.name}>{work.name}</strong>
          <GlobalTag size="small" tag={copy(workKinds[work.kind])} />
          {work.detail && <span className="creator-work-detail">{work.detail}</span>}
        </span>
        {work.summary && <span className="creator-work-summary">{work.summary}</span>}
        {reviews.length > 0 && (
          <span className="creator-work-statuses">
            {reviews.map((review) => (
              <CreatorReviewBadge key={review.id} review={review} showEnterprise />
            ))}
          </span>
        )}
      </span>
    </ListRow>
  );
}
