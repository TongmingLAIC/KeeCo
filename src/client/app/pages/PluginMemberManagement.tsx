import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { PluginDetailLayout } from '@keeco/components/advanced/market/PluginDetailLayout';
import { Button, ContentState } from '@keeco/components/basic';
import { PageErrorBoundary } from '@keeco/components/basic/PageErrorBoundary';
import {
  installedSkillCatalogKey,
  useInstalledSkillCatalog
} from '@keeco/shared/api/installedSkillCatalog';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { ResourceIconImage } from '@keeco/shared/icons/ResourceIconImage';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { pluginMemberViewKey, PluginMemberViewsContext } from '@keeco/shared/pluginUI/members';
import { useQueryClient } from '@tanstack/react-query';
import { useContext, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import {
  catalogConnectionPresentation,
  catalogMemberIdentity
} from '../plugins/catalog/managementContributions';
import { standardPluginActionFailure } from '../plugins/catalog/standardFailure';
import {
  capabilityHref,
  pluginMemberHref,
  registeredMcpHref
} from './capabilities/capabilityNavigation';
import type { CatalogInstall } from './capabilityInventory';
import { FrameworkSkills } from './FrameworkSkills';
import { describeInstall, pluginInstallActive, setPluginEnabled } from './pluginEnablement';
import { PluginEnableSwitch } from './PluginEnableSwitch';
import { PluginMark } from './PluginLibraryMark';
import {
  componentMembers,
  localText,
  pluginMembers,
  pluginName,
  type PluginPackage
} from './pluginLibraryPresentation';
import { PluginMcpSharing } from './PluginMcpSharing';
import { PluginMemberContent, PluginMemberList } from './PluginMemberList';
import { PluginMemberTags } from './PluginMemberTags';
import { installedSkillRow, SkillLinksList, useRegisteredSkillLinks } from './SkillRegistry';
import { StandardPluginManagement } from './StandardPluginManagement';

/** The catalog supplies presentation. An installed member always resolves against its own receipt. */
export function PluginMemberManagement({
  pkg,
  panel,
  memberKey,
  installations,
  installationId,
  onInstall,
  busy
}: {
  pkg: PluginPackage;
  panel: 'skill' | 'mcp' | 'sharing' | 'agent' | 'workflow';
  memberKey: string | null;
  installations: CatalogInstall[];
  installationId: string | null;
  onInstall(): void;
  busy: boolean;
}) {
  const language = useInterfaceLanguage();
  const client = useQueryClient();
  const [enabling, setEnabling] = useState(false);
  const [enableError, setEnableError] = useState('');
  const { user } = useAuth();
  const location = useLocation();
  const owner = user?.kind === 'local-owner' ? 'local-owner:' + user.ownerId : undefined;
  const links = useRegisteredSkillLinks(owner, panel === 'skill');
  const go = useNavigate();
  const matches = installations.filter(
    (row) =>
      row.revision.packageId === pkg.packageId &&
      row.revision.packageKey === pkg.packageKey &&
      row.revision.digest === pkg.digest
  );
  const install = installationId
    ? matches.find((row) => row.installation.id === installationId)
    : matches.length === 1
      ? matches[0]
      : undefined;
  const identity = catalogMemberIdentity(pkg, install);
  const parent = capabilityHref(
    new URLSearchParams(),
    {
      plugin: identity.alias?.packageKey ?? pkg.packageKey,
      digest: identity.alias ? null : pkg.digest
    },
    '/market/plugins'
  );
  const name = identity.alias?.name ?? pluginName(pkg, language);
  const skill =
    panel === 'skill' &&
    pluginMembers(pkg, 'skills').find((m) => m.key === memberKey || m.linkComponent === memberKey);
  const installedSkills = useInstalledSkillCatalog(!!skill && !!install);
  const entry =
    skill &&
    install &&
    installedSkills.data?.data.find(
      ({ source }) =>
        source.kind === 'standard' &&
        source.installationId === install.installation.id &&
        source.packageId === pkg.packageId &&
        source.memberKey === skill.key
    );
  const launch = entry && installedSkillRow(entry, language).nativeSelection;
  const server =
    panel === 'mcp' && componentMembers(pkg, ['mcp-server']).find((m) => m.key === memberKey);
  const kind = panel === 'agent' || panel === 'workflow' ? panel : undefined;
  const members = kind ? pluginMembers(pkg, kind === 'agent' ? 'agents' : 'workflows') : [];
  const selectedMember = members.find((member) => member.key === memberKey);
  const [opened, setOpened] = useState<{ mode: 'use' | 'manage'; signal: AbortSignal }>();
  const views = useContext(PluginMemberViewsContext);
  const version = install?.installation.controlVersion;
  const view =
    selectedMember &&
    kind &&
    install &&
    version &&
    pluginInstallActive(install.installation.observedState) &&
    (!install.control || install.control.phase === 'idle') &&
    views.get(
      pluginMemberViewKey(
        install.installation.id,
        pkg.packageId + ':' + version,
        pkg.packageKey,
        kind,
        selectedMember.key
      )
    );
  const mode = view && opened?.signal === view.signal ? opened.mode : undefined;
  const core = !!identity.embeddedService;
  const embedded = core && (panel === 'sharing' || (server && install && identity.embedded));
  const sharing = panel === 'sharing' && (core || pkg.sharesMcpTools);
  const origin = location.state?.memberReturn;
  const back =
    typeof origin === 'string' && /^\/market\/plugins(?:\?|$)/.test(origin) ? origin : parent;
  const returnToPlugin = () => go(back, { state: location.state?.catalogState });
  const component =
    skill &&
    (pkg.components.find(
      (c) =>
        c.kind === 'agent-skill' &&
        (c.id === skill.key || c.name === skill.key || c.id === skill.linkComponent)
    ) ??
      (skill.linkComponent
        ? { id: skill.linkComponent, name: skill.key, kind: 'agent-skill' }
        : undefined));
  const title = selectedMember
    ? localText(selectedMember.name, language)
    : skill
      ? localText(skill.name, language)
      : server
        ? localText(server.displayName, language)
        : panel === 'skill'
          ? (memberKey ?? copy('技能'))
          : panel === 'agent'
            ? copy('智能体')
            : panel === 'workflow'
              ? copy('工作流')
              : copy('管理共享');
  const linked =
    (skill ? links.data : [])?.filter(
      (row) =>
        skill &&
        row.packageKey === pkg.packageKey &&
        (row.name === skill.slug || (component && row.name === component.name)) &&
        (row.sourceVersion === pkg.packageId ||
          (entry &&
            entry.versions.some((v) =>
              v.selections.some((pin) => pin.revisionId === row.sourceVersion)
            )))
    ) ?? [];
  const installAction = core ? (
    <Link to={parent}>{copy('查看详情')}</Link>
  ) : (
    <Button disabled={busy} onClick={onInstall}>
      {copy('安装插件')}
    </Button>
  );
  let body;
  if (
    (installationId && !install) ||
    (!skill && !server && !sharing && !selectedMember && !(kind && !memberKey && members.length))
  ) {
    body = <ContentState title={copy('找不到此资源')} />;
  } else if (!installationId && matches.length > 1) {
    body = matches.map((row) => (
      <p key={row.installation.id}>
        <Link
          state={location.state}
          to={pluginMemberHref(pkg.packageKey, panel, {
            member: memberKey,
            installation: row.installation.id,
            digest: pkg.digest
          })}
        >
          {row.installation.id}
        </Link>
      </p>
    ));
  } else if (server && install?.standaloneMcp) {
    body = <Navigate replace to={registeredMcpHref(install.installation.id, server.key)} />;
  } else if (embedded || (sharing && install)) {
    const target = embedded ? identity.embeddedService! : install!.installation.id;
    body =
      user?.kind === 'local-owner' ? (
        <PluginMcpSharing
          installationId={target}
          packageKey={embedded ? identity.embeddedService! : pkg.packageKey}
          ownerKey={JSON.stringify([authSubjectId(user), user.tenantId])}
          drawer
          onComplete={returnToPlugin}
        />
      ) : !embedded && install ? (
        <StandardPluginManagement
          packageKey={pkg.packageKey}
          installationId={install.installation.id}
          digest={pkg.digest}
          registrySettings={{ publisher: pkg.publisher }}
          showConnectionEditors={false}
          hideRemove
          hideToggle
        />
      ) : (
        <ContentState title={copy('当前账号无权查看连接授权。')} />
      );
  } else if (kind && !memberKey) {
    body = (
      <PluginMemberList
        pkg={pkg}
        kind={kind}
        members={members}
        installationId={install?.installation.id}
      />
    );
  } else if (selectedMember && kind && install && !installationId) {
    body = (
      <Navigate
        replace
        state={location.state}
        to={pluginMemberHref(pkg.packageKey, kind, {
          member: selectedMember.key,
          installation: install.installation.id,
          digest: pkg.digest
        })}
      />
    );
  } else if (selectedMember && kind) {
    body = (
      <>
        {view && !view.signal.aborted && install && version ? (
          <>
            <div className="plugin-record-actions">
              <Button
                type="primary"
                onClick={() => setOpened({ mode: 'use', signal: view.signal })}
              >
                {copy(panel === 'agent' ? '使用智能体' : '运行工作流')}
              </Button>
              <Button onClick={() => setOpened({ mode: 'manage', signal: view.signal })}>
                {copy(panel === 'agent' ? '管理智能体' : '管理工作流')}
              </Button>
            </div>
            {mode && (
              <PageErrorBoundary pageLabel={title} resetKey={mode}>
                <view.View
                  key={mode}
                  mode={mode}
                  kind={kind}
                  memberId={selectedMember.key}
                  installationId={install.installation.id}
                  packageId={pkg.packageId}
                  packageDigest={pkg.digest}
                  controlVersion={version}
                  signal={view.signal}
                />
              </PageErrorBoundary>
            )}
          </>
        ) : install ? (
          <StatusNotice as="p" tone="info" role="status">
            {copy(
              pluginInstallActive(install.installation.observedState)
                ? '此安装尚无可用的成员入口。'
                : '启用插件后可使用此成员。'
            )}
          </StatusNotice>
        ) : (
          installAction
        )}
        {(!pkg.clientMembers?.some(
          (member) => member.kind === panel && member.id === selectedMember.key
        ) ||
          selectedMember.instruction ||
          selectedMember.documentArtifactId) && (
          <PluginMemberContent pkg={pkg} member={selectedMember} kind={kind} />
        )}
      </>
    );
  } else if (skill) {
    body = (
      <>
        <PluginMemberContent pkg={pkg} member={skill} kind="skill" />
        {!install && installAction}
        {launch && (
          <Link to="/session" state={{ launchInstalledSkill: { ...launch, name: title } }}>
            {copy('在会话中使用')}
          </Link>
        )}
        {component && user?.kind === 'local-owner' && (
          <section>
            <h2>{copy('链接到外部智能体')}</h2>
            <FrameworkSkills
              owner={`local-owner:${user.ownerId}`}
              detail={{ packageId: pkg.packageId, components: [component] }}
            />
          </section>
        )}
        {owner && <SkillLinksList owner={owner} links={links} rows={linked} />}
      </>
    );
  } else if (!install) {
    body = installAction;
  } else if (server) {
    body = (
      <StandardPluginManagement
        packageKey={pkg.packageKey}
        installationId={install.installation.id}
        componentId={server.key}
        digest={pkg.digest}
        hideRemove
        hideToggle
        connectionPresentation={catalogConnectionPresentation(pkg.packageKey, server.key)}
      />
    );
  }
  const member = selectedMember || skill || server || undefined;
  return (
    <div className="plugin-record">
      <PluginDetailLayout
        name={title}
        description={localText(member?.summary, language)}
        titleTags={<PluginMemberTags tags={member?.localizedTags} />}
        icon={
          <ResourceIconImage src={member?.icon} size={32} className="capability-mark">
            <PluginMark pkg={pkg} />
          </ResourceIconImage>
        }
        publisher={<Link to={parent}>{name}</Link>}
        onBack={returnToPlugin}
        backLabel={copy('返回插件详情')}
        backInlineLabel={copy('返回')}
        references={member?.references}
        facts={pkg.originalVersion ? [{ label: copy('插件版本'), value: pkg.originalVersion }] : []}
        actions={
          install && (
            <PluginEnableSwitch
              row={describeInstall(install, pkg.hostRequirement)}
              name={title}
              busy={busy || enabling}
              onChange={(enabled) => {
                setEnabling(true);
                setEnableError('');
                void setPluginEnabled(describeInstall(install, pkg.hostRequirement), enabled)
                  .then(() =>
                    Promise.all([
                      client.invalidateQueries({ queryKey: ['plugin-installations'] }),
                      client.invalidateQueries({ queryKey: installedSkillCatalogKey })
                    ])
                  )
                  .catch((cause: unknown) => setEnableError(standardPluginActionFailure(cause)))
                  .finally(() => setEnabling(false));
              }}
            />
          )
        }
      >
        {enableError && (
          <StatusNotice as="p" tone="error" role="alert">
            {enableError}
          </StatusNotice>
        )}
        {body}
      </PluginDetailLayout>
    </div>
  );
}
