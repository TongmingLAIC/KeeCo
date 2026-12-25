import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { ConfirmActionButton } from '@keeco/components/basic';
import { skillHubApi } from '@keeco/plugins/skills/client/api/skillHub';
import { useSkillHubInstalled } from '@keeco/plugins/skills/client/hooks/skillHub';
import { installedSkillCatalogKey, queryKeys } from '@keeco/shared/hooks/queryKeys';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { localizedAssetField } from '@keeco/contracts';
import { ArrowUpRight, Trash2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { CopyableText, Disclosure, Radio } from '@keeco/components/basic';
import { CatalogEnableSwitch } from './PluginEnableSwitch';
import { pluginInstallActive } from './pluginEnablement';
import { apiGet } from '@keeco/shared/api/client';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { FrameworkSkillDisclosure } from './FrameworkSkills';

import {
  CapabilityList,
  CapabilityListItem
} from '@keeco/components/advanced/market/CapabilityList';
import type { InstalledSkillEntry } from '@keeco/contracts';
import { CapabilitySourceTag } from './CapabilitySourceTag';
import { capabilityOriginLabel } from './capabilityOrigin';
import { Link } from 'react-router-dom';
import { capabilityHref } from './capabilities/capabilityNavigation';
import { hostNavigate } from '@keeco/shared/pluginUI/hostNavigate';
import { PluginDetailLayout } from '@keeco/components/advanced/market/PluginDetailLayout';
import { PluginCatalogStatus } from './PluginCatalogStatus';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import { InstalledSkillDocument } from './InstalledSkillDocument';
import './SkillRegistry.css';

export function installedSkillRow(entry: InstalledSkillEntry, language: string) {
  const { source } = entry;
  const native = source.kind === 'standard';
  const builtin = source.kind === 'builtin';
  const market = source.kind === 'published';
  const remoteAssetId = 'remoteAssetId' in source ? source.remoteAssetId : '';
  const url = URL.parse(remoteAssetId);
  const sourceName = native
    ? (source.framework ?? localizedAssetField(source.publisher, 'name', language))
    : builtin
      ? localizedAssetField(source.publisher, 'name', language)
      : market
        ? source.publisher
        : url?.protocol === 'https:'
          ? url.host + url.pathname
          : [source.kind === 'community' ? source.sourceKey : '', remoteAssetId]
              .filter(Boolean)
              .join(' · ');
  const plugin =
    native || builtin
      ? source.packageKey
      : market
        ? 'resource:' + source.itemId
        : 'skill:' + entry.skillId;
  const key = native
    ? JSON.stringify([source.installationId, source.memberKey])
    : builtin
      ? JSON.stringify([source.packageKey, source.memberKey])
      : market
        ? source.installationId
        : plugin;
  const sourceHref = native
    ? source.framework
      ? capabilityHref(
          new URLSearchParams(),
          { view: 'frameworks', origin: source.packageId },
          '/market/skills'
        )
      : null
    : market
      ? capabilityHref(new URLSearchParams(), { plugin }, '/market/skills')
      : null;
  return {
    key,
    packageId: native ? source.packageId : null,
    plugin,
    icon: entry.icon,
    source: sourceName,
    // The hub and public imports are the host's community; a publication follows who published it.
    origin:
      entry.origin ??
      (builtin
        ? 'builtin'
        : native
          ? 'user'
          : market
            ? source.enterprise
              ? 'enterprise'
              : 'user'
            : 'community'),
    sourceHref,
    remoteAssetId,
    state: entry.state,
    skillId: entry.skillId,
    // Only hub-acquired installs have a community record to uninstall.
    hubSource:
      source.kind === 'community' ||
      entry.versions.some((version) => Boolean(version.acquisitionId)),
    versions: entry.versions,
    group: builtin ? 'builtin-skills' : market ? 'skill-market' : 'external-skills',
    slug: native || builtin ? source.slug : '',
    member: native || builtin ? source.memberKey : null,
    builtin,
    installation: native || market ? source.installationId : null,
    name: localizedAssetField(entry, 'name', language),
    nativeSelection:
      native && entry.invocation?.user !== false && entry.versions[0]?.selections.length === 1
        ? entry.versions[0].selections[0]
        : undefined,
    description: localizedAssetField(entry, 'description', language)
  };
}
export type InstalledSkillRow = ReturnType<typeof installedSkillRow>;

export function installedSkillEnabled(row: InstalledSkillRow) {
  return row.plugin.startsWith('resource:')
    ? row.state === 'active'
    : pluginInstallActive(row.state);
}

/** Standard and published installations can be enabled. Community imports cannot. */
export function installedSkillCanEnable(row: InstalledSkillRow) {
  if (!row.installation) return false;
  return row.plugin.startsWith('resource:')
    ? ['active', 'unavailable', 'disabled', 'failed'].includes(row.state)
    : ['active', 'partially_active', 'installed_disabled'].includes(row.state);
}

function InstalledSkillOrigin({ row }: { row: InstalledSkillRow }) {
  const url = URL.parse(row.remoteAssetId);
  const href =
    url?.protocol === 'https:' && !url.username && !url.password
      ? url.origin + url.pathname
      : undefined;
  return (
    <div className="installed-skill-source">
      <CapabilitySourceTag origin={row.origin} to={row.sourceHref ?? undefined} />
      {!row.sourceHref &&
        row.source &&
        (href ? (
          <a
            className="installed-skill-source-link"
            href={href}
            target="_blank"
            rel="noopener noreferrer"
          >
            <span>{row.source}</span>
            <ArrowUpRight size={14} aria-hidden />
          </a>
        ) : (
          <span>{row.source}</span>
        ))}
    </div>
  );
}

function skillVersionLabel(value: string) {
  const digest = value.replace(/^sha256:/i, '');
  if (/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(digest)) return digest.slice(0, 8);
  return /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value) ? value.slice(-8) : value;
}

export function InstalledSkillSection({
  rows,
  href,
  context,
  busy = false,
  onEnable
}: {
  rows: InstalledSkillRow[];
  href: (row: InstalledSkillRow) => string;
  context: (key: string) => { pluginFocus: string; pluginScroll: number };
  busy?: boolean;
  onEnable?: (row: InstalledSkillRow, enabled: boolean) => void;
}) {
  return (
    <CapabilityList title={copy('已安装')}>
      {rows.map((row) => (
        <CapabilityListItem
          key={row.key}
          name={row.name}
          link={{ to: href(row), state: context(row.key) }}
          focusKey={row.key}
          icon={<CapabilityCatalogMark category="skills" src={row.icon} />}
          description={row.description}
          identifier={row.slug !== row.name ? row.slug : undefined}
          meta={
            row.versions.length === 0 ? (
              copy('暂无可用版本')
            ) : (
              <span className="installed-skill-card-source" title={row.source || undefined}>
                {row.source || capabilityOriginLabel(row.origin)}
              </span>
            )
          }
          actions={
            <>
              {onEnable && installedSkillCanEnable(row) && (
                <CatalogEnableSwitch
                  name={row.name}
                  checked={installedSkillEnabled(row)}
                  busy={busy}
                  onChange={(enabled) => onEnable(row, enabled)}
                />
              )}
              {row.member && !row.builtin && (
                <>
                  {row.nativeSelection && (
                    <Link
                      to="/session"
                      state={{ launchInstalledSkill: { ...row.nativeSelection, name: row.name } }}
                      onClick={(event) => {
                        // Inside the market main tab the private router owns no
                        // /session route; hand the launch to the host router.
                        if (hostNavigate('/session', { launchInstalledSkill: { ...row.nativeSelection, name: row.name } }))
                          event.preventDefault();
                      }}
                    >
                      {copy('在会话中使用')}
                    </Link>
                  )}
                  <Link to={href(row)} state={context(row.key)}>
                    {copy('管理')}
                  </Link>
                </>
              )}
            </>
          }
        />
      ))}
    </CapabilityList>
  );
}
/** Hub codes only; process output and remote messages are never rendered. */
function describeUninstallError(error: unknown) {
  if (error instanceof ApiError) {
    const code = apiProblemCode(error);
    if (code === 'hub_not_found' || code === 'skill_not_found')
      return copy('此技能的采集安装记录不存在，可能已被卸载。');
    if (code === 'skill_unauthorized' || code === 'skill_forbidden')
      return copy('当前账号没有卸载此技能的权限。');
  }
  return copy('卸载未完成，请检查网络后重试。');
}

export function InstalledSkillRecord({
  row,
  onBack,
  busy = false,
  onEnable
}: {
  row: InstalledSkillRow;
  onBack: () => void;
  busy?: boolean;
  onEnable?: (row: InstalledSkillRow, enabled: boolean) => void;
}) {
  const [revisionId, setRevisionId] = useState<string>();
  const queryClient = useQueryClient();
  const canUninstall = row.hubSource && Boolean(row.skillId);
  const hubInstalled = useSkillHubInstalled({ enabled: canUninstall });
  // The hub list corroborates the row; when it is unavailable the row evidence stands.
  const showUninstall =
    canUninstall &&
    (!hubInstalled.data || hubInstalled.data.some((item) => item.skill?.id === row.skillId));
  const uninstall = useMutation({
    mutationFn: async () => {
      await skillHubApi.uninstall(row.skillId!);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: installedSkillCatalogKey }),
        queryClient.invalidateQueries({ queryKey: queryKeys.skillHub.installed }),
        queryClient.invalidateQueries({ queryKey: queryKeys.selfSkills.skills })
      ]);
    },
    onSuccess: onBack
  });
  const version =
    row.versions.find(({ selections }) => selections[0]?.revisionId === revisionId) ??
    row.versions[0];
  const pin = version?.selections.length === 1 ? version.selections[0] : undefined;
  const shortLabel = version && skillVersionLabel(version.label);
  const abbreviated = version?.label !== shortLabel;
  const versionLabel = version ? (
    <>
      {copy('版本')} <code>{shortLabel}</code>
    </>
  ) : (
    copy('暂无可用版本')
  );
  return (
    <div className="plugin-record installed-skill-record">
      <PluginDetailLayout
        resourceKind="skill"
        name={row.name}
        icon={<CapabilityCatalogMark category="skills" src={row.icon} />}
        description={row.description}
        titleTags={<PluginCatalogStatus state={row.state} />}
        onBack={onBack}
        backLabel={copy('返回技能目录')}
        backInlineLabel={copy('技能')}
        status={
          <div className="installed-skill-meta">
            <InstalledSkillOrigin row={row} />
            {version && (abbreviated || row.versions.length > 1) ? (
              <Disclosure className="installed-skill-versions">
                <Disclosure.Summary>{versionLabel}</Disclosure.Summary>
                <div className="installed-skill-version-details">
                  {row.versions.length > 1 && (
                    <Radio.Group
                      className="installed-skill-version-options"
                      role="radiogroup"
                      aria-label={copy('选择版本')}
                      value={version.selections[0]?.revisionId}
                      onChange={(event) => setRevisionId(event.target.value)}
                      options={row.versions.map(({ label, selections }) => ({
                        value: selections[0]?.revisionId ?? label,
                        label: <code title={label}>{skillVersionLabel(label)}</code>
                      }))}
                    />
                  )}
                  {abbreviated && (
                    <CopyableText className="installed-skill-version-full" value={version.label} />
                  )}
                </div>
              </Disclosure>
            ) : (
              <span className="installed-skill-version">{versionLabel}</span>
            )}
          </div>
        }
        actions={
          showUninstall || (onEnable && installedSkillCanEnable(row)) ? (
            <>
              {onEnable && installedSkillCanEnable(row) && (
                <CatalogEnableSwitch
                  name={row.name}
                  checked={installedSkillEnabled(row)}
                  busy={busy}
                  onChange={(enabled) => onEnable(row, enabled)}
                />
              )}
              {showUninstall && (
                <ConfirmActionButton
                  type="default"
                  icon={<Trash2 size={15} aria-hidden />}
                  disabled={uninstall.isPending}
                  confirmationTone="danger"
                  confirmTitle={copy('卸载「{{name}}」？', { name: row.name })}
                  confirmLabel={copy('卸载')}
                  confirmContent={
                    <p>{copy('将移除本机安装的该技能及其采集记录，社区端的原技能不受影响。')}</p>
                  }
                  describeError={describeUninstallError}
                  onConfirm={() => uninstall.mutateAsync()}
                >
                  {uninstall.isPending ? copy('卸载中…') : copy('卸载')}
                </ConfirmActionButton>
              )}
            </>
          ) : undefined
        }
        sections={
          pin && version
            ? [
                {
                  key: 'overview',
                  children: (
                    <InstalledSkillDocument
                      pin={pin}
                      acquisitionId={version.acquisitionId}
                      name={row.name}
                    />
                  )
                }
              ]
            : []
        }
      />
    </div>
  );
}

type Skill = {
  id: string;
  key?: string;
  name: string;
  description?: string;
  localPath?: string;
  status: string;
  latestRevisionId?: string;
  latestRevisionStatus?: string;
  latestRevisionNumber: number;
  latestRevisionRevoked: boolean;
  origin: string;
  createdByCurrentUser: boolean;
};

export function useSkillRegistry(enabled: boolean, identity: string, search: string) {
  const language = useInterfaceLanguage();
  const created = useQuery({
    queryKey: ['authored-skill-registry', identity],
    queryFn: async ({ signal }) => {
      const { data } = await apiGet<{ data: Skill[] }>('/api/self/v1/skill', { signal });
      return data.filter(
        (s) =>
          s.createdByCurrentUser &&
          (s.origin === 'authored' || s.key?.startsWith('creator.') || Boolean(s.localPath)) &&
          s.status === 'active' &&
          s.latestRevisionId &&
          s.latestRevisionStatus === 'ready' &&
          !s.latestRevisionRevoked
      );
    },
    enabled,
    retry: false
  });
  const term = search.trim().toLocaleLowerCase();
  const createdRows =
    created.data
      ?.map((s) => ({
        skill: s,
        name: localizedAssetField(s, 'name', language),
        description: localizedAssetField(s, 'description', language)
      }))
      .filter(({ name, description }) =>
        (name + ' ' + description).toLocaleLowerCase().includes(term)
      ) ?? [];
  return { created, createdRows };
}
type Registry = ReturnType<typeof useSkillRegistry>;

export function CreatedSkills({
  registry,
  frameworkOwner,
  localOnly = false,
  authoredOnly = false,
  sectionTitle,
  controls
}: {
  registry: Registry;
  frameworkOwner: string | undefined;
  /** Three-section mode: the caller splits the two groups around the KeeCo
      内置 section, so each half renders on its own. */
  localOnly?: boolean;
  authoredOnly?: boolean;
  sectionTitle?: string;
  controls?: ReactNode;
}) {
  const { created: query, createdRows: rows } = registry;
  if (query.isError)
    return <LoadFailure title={copy('无法读取 KeeCo 创建的技能')} onRetry={query.refetch} />;
  if (!rows.length) return null;
  const authored = rows.filter(
    ({ skill }) => skill.origin === 'authored' || skill.key?.startsWith('creator.')
  );
  const local = rows.filter((row) => !authored.includes(row));
  const groups: Array<[string, typeof rows]> = localOnly
    ? [[sectionTitle ?? copy('本机技能'), local]]
    : authoredOnly
      ? [[sectionTitle ?? copy('KeeCo 创建的技能'), authored]]
      : [
          [copy('本机技能'), local],
          [copy('KeeCo 创建的技能'), authored]
        ];
  return (
    <>
      {groups.map(
        ([title, group]) =>
          group.length > 0 && (
            <CapabilityList key={title} title={title} controls={controls}>
              {group.map(({ skill, name, description }) => (
                <CapabilityListItem
                  key={skill.id}
                  name={name}
                  description={description || skill.localPath}
                  icon={<CapabilityCatalogMark category="skills" />}
                >
                  {frameworkOwner && (
                    <FrameworkSkillDisclosure
                      key={skill.latestRevisionId}
                      owner={frameworkOwner}
                      initiallyOpen={false}
                      detail={{ skillId: skill.id, revisionId: skill.latestRevisionId!, name }}
                    />
                  )}
                </CapabilityListItem>
              ))}
            </CapabilityList>
          )
      )}
    </>
  );
}
