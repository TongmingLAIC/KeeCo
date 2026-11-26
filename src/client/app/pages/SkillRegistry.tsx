import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isLocalSkillPackage, localizedAssetField } from '@keeco/contracts';
import { Button } from '@keeco/components/basic';
import { CatalogEnableSwitch } from './PluginEnableSwitch';
import { pluginInstallActive } from './pluginEnablement';
import { apiGet, apiCommand } from '@keeco/shared/api/client';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { FrameworkSkillDisclosure } from './FrameworkSkills';

import {
  CapabilityList,
  CapabilityListItem
} from '@keeco/components/advanced/market/CapabilityList';
import type { InstalledSkillEntry } from '@keeco/contracts';
import { CapabilitySourceTag } from './CapabilitySourceTag';
import { Link } from 'react-router-dom';
import { capabilityHref } from './capabilities/capabilityNavigation';
import { PluginDetailLayout } from '@keeco/components/advanced/market/PluginDetailLayout';
import { PluginCatalogStatus } from './PluginCatalogStatus';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';

export function installedSkillRow(entry: InstalledSkillEntry, language: string) {
  const { source } = entry;
  const native = source.kind === 'standard';
  const market = source.kind === 'published';
  const remoteAssetId = native || market ? '' : source.remoteAssetId;
  const url = URL.parse(remoteAssetId);
  const sourceName = native
    ? (source.framework ?? localizedAssetField(source.publisher, 'name', language))
    : market
      ? [copy('技能市场'), source.publisher].filter(Boolean).join(' · ')
      : url?.protocol === 'https:'
        ? url.host + url.pathname
        : [source.kind === 'community' ? source.sourceKey : '', remoteAssetId]
            .filter(Boolean)
            .join(' · ');
  const plugin = native
    ? source.packageKey
    : market
      ? 'resource:' + source.itemId
      : 'skill:' + entry.skillId;
  const key = native
    ? JSON.stringify([source.installationId, source.memberKey])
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
    sourceHref,
    remoteAssetId,
    state: entry.state,
    versions: entry.versions,
    group: market ? 'other' : 'external-skills',
    slug: native ? source.slug : '',
    member: native ? source.memberKey : null,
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
            row.versions.length
              ? copy('可用版本') + ' · ' + row.versions.map((v) => v.label).join(', ')
              : copy('暂无可用版本')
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
              {row.member && (
                <>
                  {row.nativeSelection && (
                    <Link
                      to="/session"
                      state={{ launchInstalledSkill: { ...row.nativeSelection, name: row.name } }}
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
          source={
            row.sourceHref ? (
              <CapabilitySourceTag source={row.source} to={row.sourceHref} />
            ) : (
              copy('来源 {{source}}', { source: row.source })
            )
          }
        />
      ))}
    </CapabilityList>
  );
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
  return (
    <div className="plugin-record">
      <PluginDetailLayout
        resourceKind="skill"
        name={row.name}
        icon={<CapabilityCatalogMark category="skills" src={row.icon} />}
        description={row.description}
        publisher={copy('来源 {{source}}', { source: row.source })}
        titleTags={<PluginCatalogStatus state={row.state} />}
        onBack={onBack}
        backLabel={copy('返回技能目录')}
        backInlineLabel={copy('技能')}
        actions={
          onEnable &&
          installedSkillCanEnable(row) && (
            <CatalogEnableSwitch
              name={row.name}
              checked={installedSkillEnabled(row)}
              busy={busy}
              onChange={(enabled) => onEnable(row, enabled)}
            />
          )
        }
        facts={[
          {
            label: copy('可用版本'),
            value: row.versions.map((v) => v.label).join(', ') || copy('暂无可用版本')
          }
        ]}
        sections={[]}
      />
    </div>
  );
}

type Skill = {
  id: string;
  key?: string;
  name: string;
  description?: string;
  status: string;
  latestRevisionId?: string;
  latestRevisionStatus?: string;
  latestRevisionNumber: number;
  latestRevisionRevoked: boolean;
  origin: string;
  createdByCurrentUser: boolean;
};

type SkillLink = {
  key: string;
  name: string;
  framework: string;
  destination: string;
  skillId?: string;
  packageKey?: string;
  sourceVersion?: string;
};
const root = '/api/v1/standard-plugins/frameworks/links';
export function useRegisteredSkillLinks(owner: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ['registered-skill-links', owner],
    queryFn: ({ signal }) => apiGet<SkillLink[]>(root, { signal }),
    enabled: enabled && !!owner,
    retry: false
  });
}
export function useSkillRegistry(
  enabled: boolean,
  identity: string,
  owner: string | undefined,
  search: string
) {
  const language = useInterfaceLanguage();
  const created = useQuery({
    queryKey: ['authored-skill-registry', identity],
    queryFn: async ({ signal }) => {
      const { data } = await apiGet<{ data: Skill[] }>('/api/self/v1/skill', { signal });
      return data.filter(
        (s) =>
          s.createdByCurrentUser &&
          (s.origin === 'authored' || s.key?.startsWith('creator.')) &&
          s.status === 'active' &&
          s.latestRevisionId &&
          s.latestRevisionStatus === 'ready' &&
          !s.latestRevisionRevoked
      );
    },
    enabled,
    retry: false
  });
  const links = useRegisteredSkillLinks(owner, enabled);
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
  const linkedRows =
    links.data
      ?.filter((link) => !link.packageKey || isLocalSkillPackage(link.packageKey))
      .map((link) => {
        const source = link.skillId && created.data?.find((skill) => skill.id === link.skillId);
        return source ? { ...link, name: localizedAssetField(source, 'name', language) } : link;
      })
      .filter((row) =>
        [row.name, row.framework, row.destination].some((value) =>
          value.toLocaleLowerCase().includes(term)
        )
      ) ?? [];
  return { created, links, createdRows, linkedRows };
}
type Registry = ReturnType<typeof useSkillRegistry>;

export function CreatedSkills({
  registry,
  frameworkOwner
}: {
  registry: Registry;
  frameworkOwner: string | undefined;
}) {
  const { created: query, createdRows: rows } = registry;
  if (query.isError)
    return (
      <LoadFailure title={copy('无法读取 KeeCo 创建的技能')} onRetry={query.refetch} />
    );
  if (!rows.length) return null;
  return (
    <CapabilityList title={copy('KeeCo 创建的技能')}>
      {rows.map(({ skill, name, description }) => (
        <CapabilityListItem
          key={skill.id}
          name={name}
          description={description}
          icon={<CapabilityCatalogMark category="skills" />}
          meta={copy('版本') + ' ' + skill.latestRevisionNumber}
        >
          {frameworkOwner && (
            <FrameworkSkillDisclosure
              key={skill.latestRevisionId}
              owner={frameworkOwner}
              initiallyOpen={false}
              detail={{ skillId: skill.id, revisionId: skill.latestRevisionId! }}
            />
          )}
        </CapabilityListItem>
      ))}
    </CapabilityList>
  );
}

export function RegisteredSkillLinks({ registry, owner }: { registry: Registry; owner: string }) {
  const { links, linkedRows: rows } = registry;
  return <SkillLinksList owner={owner} links={links} rows={rows} />;
}

export function SkillLinksList({
  owner,
  links,
  rows
}: {
  owner: string;
  links: ReturnType<typeof useRegisteredSkillLinks>;
  rows: SkillLink[];
}) {
  const client = useQueryClient();
  const remove = useMutation({
    mutationFn: (key: string) => apiCommand(root + '/remove', { key }),
    onSettled: async () => {
      await Promise.all([
        links.refetch(),
        client.invalidateQueries({ queryKey: ['framework-link', owner] })
      ]);
    }
  });
  if (links.isError)
    return (
      <LoadFailure title={copy('无法读取技能链接')} onRetry={links.refetch} />
    );
  if (!rows.length && !remove.isError) return null;
  return (
    <CapabilityList
      title={copy('已链接到外部智能体')}
      notice={
        remove.isError && (
          <StatusNotice as="p" tone="error" role="alert">
            {remove.error.message}
          </StatusNotice>
        )
      }
    >
      {rows.map((row) => (
        <CapabilityListItem
          key={row.key}
          name={row.name}
          icon={<CapabilityCatalogMark category="skills" />}
          identifier={row.destination}
          meta={row.framework}
          actions={
            <Button
              disabled={remove.isPending}
              loading={remove.isPending && remove.variables === row.key}
              onClick={() => remove.mutate(row.key)}
            >
              {copy('移除链接')}
            </Button>
          }
        />
      ))}
    </CapabilityList>
  );
}
