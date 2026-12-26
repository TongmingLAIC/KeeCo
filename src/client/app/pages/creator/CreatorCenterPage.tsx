import type { CapabilityProjectSeed } from '@keeco/shared/pluginUI/sessionWorkspace';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { ListRow } from '@keeco/components/advanced/PageSkeletons';
import { ProPageContainer } from '@keeco/components/advanced/ProPageContainer';
import {
  ArrowLeft,
  Bot,
  Building2,
  ChevronDown,
  Globe,
  MessageSquareText,
  Puzzle,
  Sparkles
} from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { creatorReviews, type EmployeeReviews } from '@keeco/shared/api/enterpriseCreatorReviews';
import { assetDisplayView } from '@keeco/shared/assetLocalization';
import { sessionProjects } from '../../plugins/sessionProjects';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { useAuth } from '@keeco/shared/auth';
import { hasPermission } from '@keeco/shared/auth/rbac';
import { authSubjectId } from '@keeco/shared/auth/subject';
import {
  Button,
  ContentState,
  GlobalTag,
  IconButton,
  Modal,
  MultilineInput,
  StatusNotice
} from '@keeco/components/basic';
import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { marketAgentEditorHref } from '@keeco/shared/menu/marketRoutes';
import { marketDetailOrigin } from '@keeco/components/advanced/market/MarketDetailBack';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import worksIcon from '@keeco/shared/assets/mobile/capabilities/catalog/works.svg';
import { MobileCapabilityBanner } from '../capabilities/MobileCapabilityBanner';
import '../capabilities/MobileCapabilityWorks.css';
import { PageHeader } from '@keeco/components/advanced/PageSkeletons';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { capabilitySections } from '../../workspace/capabilitySections';
import { CapabilityCatalogHeader } from '../../workspace/CapabilitiesWorkspace';
import { CatalogAnchorBar } from '../capabilities/InstalledCapabilityManagement';
import { CapabilityChoiceMenu, type CapabilityChoice } from '../capabilities/CapabilityChoiceMenu';
import { capabilityHref } from '../capabilities/capabilityNavigation';
import { loadAuthoredAgents } from '../authoredAgents';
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
const getAgentDraft = optionalContribution<
  (id: string) => Promise<{ spec: unknown; version: number }>
>(
  'creator.agentDraft',
  import.meta.glob(
    '../../../../../packages/plugins/src/modules/**/client/contributions/creator.agentDraft.ts',
    { eager: true, import: 'default' }
  )
);
import { usePluginCatalog } from '../usePluginCatalog';
import '../capabilities/CapabilityCatalog.css';
import './CreatorCenterPage.css';

const workKinds = { agents: '智能体', skills: '技能', plugins: '插件' } as const;
type WorkKind = keyof typeof workKinds;

/** Something the signed-in user made. What they only imported belongs to their source, not here. */
type Work = {
  key: string;
  kind: WorkKind;
  name: string;
  summary: string;
  detail: string;
  open?: () => void;
  convert?: () => void;
  export?: () => void;
  publish?: PublishTarget;
  review?: CreatorEnterpriseTarget;
  icon: ReactNode;
};

type EnterpriseDestination = EmployeeReviews['targets'][number];

/** The catalog returns a package's revisions in descending sequence order. */
function latestRevisions(packages: PluginPackage[]) {
  const latest = new Map<string, PluginPackage>();
  for (const pkg of packages) if (!latest.has(pkg.packageKey)) latest.set(pkg.packageKey, pkg);
  return [...latest.values()];
}

const promptTitles = {
  agents: '使用 KeeCo 创建智能体',
  skills: '使用 KeeCo 创建技能',
  plugins: '使用 KeeCo 创建插件'
};

function promptPrefix(kind: WorkKind) {
  if (kind === 'agents') return '/agent-creator ';
  if (kind === 'skills') return '/skill-creator ';
  return copy('我想创建一个可导入 KeeCo 的插件，用来');
}

function CreatorPrompt({ kind, onBack }: { kind: WorkKind; onBack(): void }) {
  const [value, setValue] = useState(() => promptPrefix(kind));
  const go = useNavigate();
  const label = copy('会话输入');
  return (
    <ProPageContainer
      className="application-store plugin-catalog-surface"
      title={false}
      breadcrumbRender={false}
    >
      <CapabilityCatalogHeader
        title={copy(promptTitles[kind])}
        leading={
          <IconButton label={copy('返回')} icon={<ArrowLeft size={18} />} onClick={onBack} />
        }
        back={{ onBack }}
      />
      <section className="creator-prompt">
        <h2>
          <MessageSquareText size={22} aria-hidden />
          {label}
        </h2>
        <p>{copy('继续在会话中补充需求，确认后发送。')}</p>
        <MultilineInput
          rows={8}
          aria-label={label}
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
        <Button
          type="primary"
          disabled={!value.trim()}
          onClick={() => go('/session', { state: { launchPrompt: value } })}
        >
          {copy('进入会话')}
        </Button>
      </section>
    </ProPageContainer>
  );
}

function CreateMenu({
  conversation,
  canAuthor,
  onClose,
  onConversation,
  onCreateSkill,
  onCreatePlugin,
  onProject,
  onPrompt
}: {
  conversation: boolean;
  canAuthor: boolean;
  onClose(): void;
  onConversation(open: boolean): void;
  onCreateSkill(): void;
  onCreatePlugin(): void;
  onProject?: () => void;
  onPrompt(kind: WorkKind): void;
}) {
  const { user } = useAuth();
  const go = useNavigate();
  const origin = marketDetailOrigin(useLocation());
  const canEditAgent =
    !!user &&
    hasPermission(user.roles, 'agent.manage') &&
    !user.unavailableFeatures?.includes('agentCatalog');
  const title = copy(conversation ? '使用 KeeCo 创建' : '新建作品');
  const manual = {
    agents: () => go(marketAgentEditorHref(), { state: origin }),
    skills: onCreateSkill,
    plugins: onCreatePlugin
  };
  const icons = { agents: Bot, skills: Sparkles, plugins: Puzzle };
  const choices: CapabilityChoice[] = (Object.keys(workKinds) as WorkKind[])
    .filter(
      (kind) =>
        (!onProject || kind === 'agents') && (conversation || kind !== 'agents' || canEditAgent)
    )
    .map((kind) => {
      const Icon = icons[kind];
      return {
        key: kind,
        label: copy(workKinds[kind]),
        icon: <Icon size={16} aria-hidden />,
        note: conversation
          ? kind === 'plugins'
            ? copy('描述想要导入的插件')
            : promptPrefix(kind).trim()
          : copy(kind === 'plugins' ? '手工编写' : '手工创建'),
        onClick: conversation ? () => onPrompt(kind) : manual[kind]
      };
    });
  if (onProject)
    choices.unshift({
      key: 'capability',
      label: copy('能力项目'),
      icon: <Puzzle size={16} aria-hidden />,
      note: copy('在项目文件夹里开发和调试工具、技能'),
      onClick: onProject
    });
  if (!conversation && canAuthor)
    choices.push({
      key: 'session',
      label: copy('从会话开始'),
      note: copy('使用 KeeCo 创建'),
      icon: <MessageSquareText size={16} aria-hidden />,
      onClick: () => onConversation(true)
    });
  return (
    <Modal
      open
      title={title}
      overlaySize="picker"
      onCancel={() => (conversation ? onConversation(false) : onClose())}
      footer={
        <Button type="primary" onClick={conversation ? () => go('/session') : onClose}>
          {copy(conversation ? '进入会话' : '关闭')}
        </Button>
      }
    >
      <CapabilityChoiceMenu
        title={title}
        choices={choices}
        onChoose={(choice) => {
          if (choice.key !== 'session') onClose();
          choice.onClick?.();
        }}
      />
      {conversation && <StatusNotice as="p">{copy('在新会话中补充你的具体需求。')}</StatusNotice>}
    </Modal>
  );
}

export function CreatorCenterPage() {
  const mobile = useMobileForm();
  const { user } = useAuth();
  const client = useQueryClient();
  const language = useInterfaceLanguage();
  const go = useNavigate();
  // Where the agent editor comes back to.
  const origin = marketDetailOrigin(useLocation());
  const [chooser, setChooser] = useState<'create' | 'session' | null>(null);
  const canAuthor = !!user && !user.unavailableFeatures?.includes('sessionAuthoring');
  const [params, setParams] = useSearchParams();
  const scope = JSON.stringify([authSubjectId(user), user?.tenantId]);
  const term = (params.get('q') ?? '').trim().toLocaleLowerCase();
  const change = (values: Record<string, string | null>) =>
    setParams(new URLSearchParams(capabilityHref(params, values, '').slice(1)), { replace: true });
  // Undefined closes the editor; null opens it on a new skill.
  const [editing, setEditing] = useState<CreatorSkillTarget | null | undefined>(undefined);
  const [writingPlugin, setWritingPlugin] = useState(false);
  const [creatingProject, setCreatingProject] = useState<CapabilityProjectSeed | 'empty' | null>(
    null
  );
  const ProjectDialog =
    !mobile && hostCapability('localIdentity', user)
      ? sessionProjects?.CapabilityProjectDialog
      : undefined;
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
  const exportAgent = (
    getAgentDraft: (id: string) => Promise<{ spec: unknown; version: number }>,
    agentId: string,
    name: string,
    description: string
  ) =>
    exportWork(async () => {
      const draft = await getAgentDraft(agentId);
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
  const plugins = usePluginCatalog(null, false, !!user);
  const installations = plugins.data?.installations ?? [];
  const connections = plugins.data?.connections;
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
          ...(getAgentDraft
            ? {
                export: () =>
                  void exportAgent(getAgentDraft, agent.id, view.name, view.description ?? '')
              }
            : {}),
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
        ...(ProjectDialog && skill.latestRevisionId
          ? {
              convert: () =>
                setCreatingProject({
                  title: name,
                  source: { kind: 'skill', id: skill.id, revisionId: skill.latestRevisionId! }
                })
            }
          : {}),
        ...(target.latestRevisionId
          ? {
              review: { kind: 'skill' as const, workId: skill.id, sourceId: skill.id, name },
              publish: { kind: 'skills' as const, skillId: skill.id }
            }
          : {}),
        icon: <Sparkles size={20} />
      };
    }),
    ...latestRevisions(plugins.data?.packages ?? [])
      .filter(
        (pkg) => (pkg.generatedBy || pkg.authored) && pluginDirectoryEntry(pkg, installations)
      )
      .map((pkg) => {
        const name = pluginName(pkg, language);
        const summary = localText(pkg.summary, language);
        return {
          key: 'plugin:' + pkg.packageKey,
          kind: 'plugins' as const,
          ...(ProjectDialog && pkg.packageId
            ? {
                convert: () =>
                  setCreatingProject({
                    title: name,
                    source: { kind: 'plugin', id: pkg.packageId! }
                  })
              }
            : {}),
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
  const visible = works.filter((work) =>
    [work.name, work.summary].some((text) => text.toLocaleLowerCase().includes(term))
  );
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
  const promptKind = params.get('create');
  if (
    canAuthor &&
    (promptKind === 'agents' || promptKind === 'skills' || promptKind === 'plugins')
  ) {
    return (
      <CreatorPrompt
        key={scope + promptKind}
        kind={promptKind}
        onBack={() => {
          change({ create: null });
          setChooser('session');
        }}
      />
    );
  }
  const createButton = (
    <Button
      className="mobile-work-create"
      mobileAction={mobile ? 'primary' : undefined}
      type="primary"
      aria-haspopup="dialog"
      onClick={() => setChooser('create')}
    >
      {copy(mobile ? '新建作品' : '新建')} <ChevronDown size={14} aria-hidden />
    </Button>
  );
  // A saved plugin is in the directory as well as among the works.
  const savedPlugin = (installError?: string) => {
    setWritingPlugin(false);
    setFailure(installError ?? '');
    void client.invalidateQueries({ queryKey: ['plugin-installations'] });
  };

  return (
    <ProPageContainer
      className="application-store plugin-catalog-surface"
      title={false}
      breadcrumbRender={false}
    >
      <div className="creator-center">
        <PageHeader
          className="catalog-page-header plugin-catalog-heading"
          title={copy('创作者中心')}
          description={mobile ? undefined : copy('发布、管理你的作品与创作主页')}
          actions={createButton}
        />
        {!mobile && (
          <CatalogAnchorBar
            bar={
              <>
                <ViewTabs
                  id="creator-catalog-sections"
                  label={copy('能力分类')}
                  value="creator"
                  onChange={(key) => {
                    if (key !== 'creator') go(`/market/${key}`);
                  }}
                  items={capabilitySections.map(({ key, label: sectionLabel }) => ({
                    key,
                    label: copy(sectionLabel)
                  }))}
                />
                <div className="plugin-catalog-sticky-search">
                  <div className="application-search">
                    <UnifiedSearchInput
                      presentation={mobile ? 'mobile' : 'default'}
                      aria-label={copy('搜索作品')}
                      placeholder={copy('搜索作品')}
                      value={params.get('q') ?? ''}
                      onChange={(value) => change({ q: value || null })}
                    />
                  </div>
                </div>
              </>
            }
          />
        )}
        {mobile && !reading && !failed && !term && works.length > 0 && (
          <MobileCapabilityBanner
            icon={<img src={worksIcon} alt="" />}
            title={copy('我的作品')}
            meta={copy('{{count}} 项', { count: works.length })}
            description={((listAgents ? ['agents'] : []) as WorkKind[])
              .concat(['skills', 'plugins'])
              .map(
                (value) =>
                  copy(workKinds[value]) +
                  ' ' +
                  works.filter((work) => work.kind === value).length
              )
              .join(' · ')}
          />
        )}
        {failures}
        {failure && (
          <StatusNotice as="p" tone="error" role="alert">
            {failure}
          </StatusNotice>
        )}
        {visible.length > 0 ? (
          <div
            className="creator-work-list"
            aria-label={copy('我的作品')}
            aria-busy={reading || exporting}
          >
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
              const menu: CapabilityChoice[] = [];
              const publish = work.publish;
              if (CreatorPublish && publish && connections?.community)
                menu.push({
                  key: 'community',
                  label: copy('灵玑社区'),
                  note: copy('提交社区审核'),
                  icon: <Globe aria-hidden size={16} />,
                  onClick: () => setPublishing(publish)
                });
              if (target)
                for (const destination of enterprises)
                  menu.push({
                    key: 'enterprise:' + destination.id,
                    label: destination.name,
                    note: copy('提交企业审核'),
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
            title={copy(term ? '没有匹配的结果' : '还没有作品')}
            actions={
              term ? (
                <Button type="text" onClick={() => change({ q: null })}>
                  {copy('清除筛选')}
                </Button>
              ) : undefined
            }
          />
        )}
      </div>
      {creatingProject && ProjectDialog && (
        <ProjectDialog
          canAuthor={canAuthor}
          seed={creatingProject === 'empty' ? undefined : creatingProject}
          onClose={() => setCreatingProject(null)}
        />
      )}
      {chooser && (
        <CreateMenu
          conversation={chooser === 'session' && canAuthor}
          canAuthor={canAuthor}
          onClose={() => setChooser(null)}
          onConversation={(open) => setChooser(open ? 'session' : 'create')}
          onCreateSkill={() => setEditing(null)}
          onCreatePlugin={() => setWritingPlugin(true)}
          onProject={ProjectDialog ? () => setCreatingProject('empty') : undefined}
          onPrompt={(kind) => change({ create: kind })}
        />
      )}
      {CreatorPublish && <CreatorPublish target={publishing} onClose={() => setPublishing(null)} />}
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
  menu: CapabilityChoice[];
}) {
  const [dialog, setDialog] = useState<'publish' | 'export' | null>(null);
  const close = () => setDialog(null);
  return (
    <>
      <ListRow
        role="link"
        aria-label={work.name}
        {...(work.open ? { onOpen: work.open } : {})}
        actions={
          (work.convert || work.export || menu.length > 0) && (
            <>
              {work.convert && (
                <Button variant="outlined" aria-haspopup="dialog" onClick={work.convert}>
                  {copy('转为项目')}
                </Button>
              )}
              {work.export && (
                <Button
                  variant="outlined"
                  aria-haspopup="dialog"
                  onClick={() => setDialog('export')}
                >
                  {copy('导出')}
                </Button>
              )}
              {menu.length > 0 && (
                <Button
                  variant="outlined"
                  aria-haspopup="dialog"
                  onClick={() => setDialog('publish')}
                  iconPlacement="end"
                  icon={<ChevronDown aria-hidden size={14} />}
                >
                  {copy('发布')}
                </Button>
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
          </span>
          {work.summary && <span className="creator-work-summary">{work.summary}</span>}
          {work.detail && <span className="creator-work-detail">{work.detail}</span>}
          {reviews.length > 0 && (
            <span className="creator-work-statuses">
              {reviews.map((review) => (
                <CreatorReviewBadge key={review.id} review={review} showEnterprise />
              ))}
            </span>
          )}
        </span>
      </ListRow>
      {dialog === 'publish' && menu.length > 0 && (
        <Modal
          open
          title={copy('发布作品')}
          overlaySize="picker"
          onCancel={close}
          footer={
            <Button type="primary" onClick={close}>
              {copy('取消')}
            </Button>
          }
        >
          <CapabilityChoiceMenu
            title={copy('发布作品')}
            choices={menu}
            onChoose={(choice) => {
              close();
              choice.onClick?.();
            }}
          />
        </Modal>
      )}
      {dialog === 'export' && work.export && (
        <Modal
          open
          title={copy('导出作品')}
          overlaySize="prompt"
          onCancel={close}
          okText={copy('导出')}
          cancelText={copy('取消')}
          onOk={() => {
            close();
            work.export?.();
          }}
        >
          <dl className="capability-import-facts">
            <div>
              <dt>{copy('名称')}</dt>
              <dd>{work.name}</dd>
            </div>
            <div>
              <dt>{copy('内容')}</dt>
              <dd>{copy('当前作品及其附带文件')}</dd>
            </div>
            <div>
              <dt>{copy('保存位置')}</dt>
              <dd>{copy('由系统选择')}</dd>
            </div>
          </dl>
        </Modal>
      )}
    </>
  );
}
