import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import './SessionSkillInstall.css';
import { CapabilityRecordHeader } from '@keeco/components/advanced/market/PluginDetailLayout';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import { installedSkillCatalogKey } from '@keeco/shared/api/installedSkillCatalog';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Button,
  Checkbox,
  ContentState,
  Input,
  Modal,
  Select,
  Space
} from '@keeco/components/basic';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { skillHubApi } from './api/skillHub';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import type {
  SkillHubAcquisitionFinding,
  SkillHubAcquisitionPreview,
  SkillHubAcquisitionView,
  SkillHubDetail
} from '@keeco/shared/api/types/skillHub';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { useAssetDisplay } from '@keeco/shared/assetLocalization';
import { formatFullDateTime } from '@keeco/shared/format';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

import { queryKeys } from '@keeco/shared/hooks/queryKeys';

type Asset = { sourceKey: string; remoteAssetId: string; version?: string };
export type SkillInstallStart =
  { acquisitionIds: string[] } | { packageUrl: string } | Asset | 'search';
type Review = SkillHubAcquisitionView &
  Partial<Pick<SkillHubAcquisitionPreview, 'entryHead' | 'files'>>;

function instructionsOnly(review: Review) {
  return review.findings.find((finding) => finding.code === 'instructions_only');
}

function findingMessage(t: TFunction, finding: SkillHubAcquisitionFinding) {
  return t(
    finding.code.startsWith('hub_')
      ? `errors.${finding.code}`
      : `skillHub.findings.${finding.code}`,
    { defaultValue: finding.message, ...finding.details }
  );
}

function failureMessage(t: TFunction, failure: { code: string; message: string }) {
  return t(`errors.${failure.code}`, { defaultValue: failure.message });
}

function previewError(error: Error) {
  if (!(error instanceof ApiError) || apiProblemCode(error) !== 'hub_incompatible_platform')
    return error.message;
  const platform = (
    error.body as {
      error?: {
        platform?: {
          target: { operatingSystem: string; clientType: string };
          compatibility: SkillHubDetail['compatibility'];
        };
      };
    } | null
  )?.error?.platform;
  if (!platform?.target || !platform.compatibility) return error.message;
  const labels: Record<string, string> = {
    darwin: 'macOS',
    win32: 'Windows',
    linux: 'Linux',
    ios: 'iOS',
    android: 'Android',
    desktop: copy('桌面端'),
    mobile: copy('移动端'),
    web: 'Web'
  };
  const { operatingSystems, clientTypes } = platform.compatibility;
  const osMismatch =
    operatingSystems?.length && !operatingSystems.includes(platform.target.operatingSystem);
  const current = osMismatch ? platform.target.operatingSystem : platform.target.clientType;
  const supported = osMismatch ? operatingSystems : clientTypes;
  if (!supported?.length) return error.message;
  return copy('此版本不支持 {{current}}，仅支持 {{supported}}。请选择兼容的版本或设备。', {
    current: labels[current] ?? '其他平台',
    supported: supported.map((value) => labels[value] ?? '其他平台').join(' / ')
  });
}

interface Props {
  start: SkillInstallStart;
  scope: string;
  disabledReason?: string;
  additionalSource?: ReactNode;
  onClose(): void;
  onInstalled?(skillId: string, revisionId: string): Promise<void>;
}

/** Both the model's receipt and manual discovery end at the same human confirmation. */
export function SessionSkillInstall({
  start,
  scope,
  disabledReason,
  additionalSource,
  onClose,
  onInstalled
}: Props) {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const [asset, setAsset] = useState<Asset | undefined>(
    typeof start === 'object' && 'sourceKey' in start ? start : undefined
  );
  const [receipts, setReceipts] = useState<Review[]>();
  const [excluded, setExcluded] = useState<string[]>([]);
  const [active, setActive] = useState('');
  const ids = typeof start === 'object' && 'acquisitionIds' in start ? start.acquisitionIds : [];
  const packageUrl =
    typeof start === 'object' && 'packageUrl' in start ? start.packageUrl : undefined;
  const lookup = useQuery<Review[]>({
    queryKey: ['session-skill-review', scope, packageUrl ?? ids],
    queryFn: async ({ signal }) =>
      packageUrl
        ? (await skillHubApi.previewPublic(packageUrl, signal)).data
        : Promise.all(ids.map(async (id) => (await skillHubApi.acquisitionStatus(id)).data)),
    enabled: !!packageUrl || ids.length > 0,
    ...(packageUrl ? { staleTime: Infinity, gcTime: 0 } : {}),
    retry: false
  });
  const reviews = receipts ?? lookup.data;
  const choices =
    reviews?.filter((r) => r.installable && r.status !== 'failed' && !excluded.includes(r.id)) ??
    [];
  const nameOf = (r: SkillHubAcquisitionView) =>
    String(r.findings.find((f) => f.code === 'skill_metadata')?.details?.name ?? r.remoteAssetId);
  const selected =
    choices.find((r) => r.id === active) ??
    choices.find((r) => nameOf(r).startsWith('using-')) ??
    choices[0];
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const preview = useMutation({
    mutationFn: async (input: Required<Asset>) =>
      (await skillHubApi.previewAcquisition(input)).data,
    onSuccess: (r) => setReceipts([r])
  });
  const publicPreview = useMutation({
    mutationFn: async (url: string) => (await skillHubApi.previewPublic(url)).data,
    onSuccess: setReceipts
  });
  const confirm = useMutation({
    mutationFn: async () => {
      if (!selected || !reviews) return;
      const ids = choices.map((record) => record.id);
      const { data } = await skillHubApi.confirmMany(ids);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.skillHub.installed }),
        queryClient.invalidateQueries({ queryKey: installedSkillCatalogKey })
      ]);
      const verified =
        data.length === ids.length &&
        data.every(
          (record, index) =>
            record.id === ids[index] &&
            ['installed', 'linked'].includes(record.status) &&
            record.localSkillId &&
            record.localRevisionId &&
            record.publicationDigest
        );
      const pin = data.find((record) => record.id === selected.id);
      if (!verified || !pin?.localSkillId || !pin.localRevisionId)
        throw new Error(copy('未取得已安装的技能版本，请重试。'));
      if (!mounted.current) return;
      setReceipts(reviews.map((r) => data.find((record) => record.id === r.id) ?? r));
      await onInstalled?.(pin.localSkillId, pin.localRevisionId);
      if (mounted.current) onClose();
    }
  });
  const close = () => {
    if (!confirm.isPending) onClose();
  };
  const error = preview.error ?? confirm.error ?? publicPreview.error;
  const installed =
    choices.length > 0 && choices.every((r) => ['installed', 'linked'].includes(r.status));
  return (
    <Modal
      open
      title={
        <CapabilityRecordHeader
          compact
          name={copy(
            reviews || ids.length || packageUrl
              ? '审核技能安装'
              : onInstalled
                ? '查找技能'
                : '外部导入'
          )}
          icon={<CapabilityCatalogMark category="skills" />}
        />
      }
      overlaySize="standard"
      onCancel={close}
      closable={!confirm.isPending}
      maskClosable={!confirm.isPending}
      footer={
        <>
          {!reviews && start === 'search' && additionalSource}
          <Button onClick={close} disabled={confirm.isPending}>
            {copy('关闭')}
          </Button>
          {reviews && (
            <Button
              type="primary"
              loading={confirm.isPending}
              disabled={!!disabledReason || !selected}
              onClick={() => confirm.mutate()}
            >
              {selected && !installed && instructionsOnly(selected)
                ? copy('仅安装 SKILL.md 指令')
                : copy(
                    onInstalled
                      ? installed
                        ? '在当前会话使用'
                        : '确认安装并在本会话使用'
                      : '确认安装'
                  )}
            </Button>
          )}
        </>
      }
    >
      {disabledReason && (
        <StatusNotice as="p" tone="warning" role="alert">
          {disabledReason}
        </StatusNotice>
      )}
      {reviews ? (
        <>
          {reviews.map((review) => {
            const metadata = review.findings.find((f) => f.code === 'skill_metadata')?.details;
            const allowed = metadata?.allowedTools;
            const restriction = instructionsOnly(review);
            const url =
              review.sourceKey === 'public.https' ? URL.parse(review.remoteAssetId) : null;
            return (
              <section key={review.id}>
                {reviews.length > 1 ? (
                  <Checkbox
                    disabled={
                      confirm.isPending || !review.installable || review.status === 'failed'
                    }
                    checked={choices.some((c) => c.id === review.id)}
                    onChange={(e) =>
                      setExcluded((prev) =>
                        e.target.checked
                          ? prev.filter((id) => id !== review.id)
                          : [...prev, review.id]
                      )
                    }
                  >
                    {nameOf(review)}
                  </Checkbox>
                ) : (
                  <h3>{nameOf(review)}</h3>
                )}
                <p>
                  {url
                    ? url.origin + url.pathname + ' · ' + decodeURIComponent(url.hash.slice(1))
                    : review.sourceKey + ' · ' + review.remoteAssetId}
                </p>
                <p>
                  {copy('版本')} {review.actualVersion ?? review.requestedVersion}
                  {['installed', 'linked'].includes(review.status) && ' · ' + copy('已安装')}
                </p>
                {restriction && (
                  <StatusNotice as="p" tone="warning" role="alert">
                    {copy(
                      '作者仅声明支持 {{supported}}。在 {{current}} 上仅安装 SKILL.md，不安装脚本、其他文件或依赖。需要这些文件的步骤无法运行。',
                      {
                        current: String(restriction.details?.current),
                        supported: String(restriction.details?.supported)
                      }
                    )}
                  </StatusNotice>
                )}
                {metadata?.description && <p>{metadata.description}</p>}
                {allowed && (
                  <p>
                    {copy('技能声明的工具')} · {String(allowed)}
                  </p>
                )}
                {review.findings
                  .filter((f) => f.code !== 'skill_metadata' && f !== restriction)
                  .map((f, i) => (
                    <p key={i}>{findingMessage(t, f)}</p>
                  ))}
                {review.failure && (
                  <StatusNotice as="p" tone="error" role="alert">
                    {failureMessage(t, review.failure)}
                  </StatusNotice>
                )}
                {review.entryHead && (
                  <Disclosure open={!!packageUrl}>
                    <Disclosure.Summary>SKILL.md</Disclosure.Summary>
                    <pre className="skill-install-instructions">{review.entryHead}</pre>
                  </Disclosure>
                )}
                {!!review.files?.length && (
                  <Disclosure>
                    <Disclosure.Summary>{copy('文件')}</Disclosure.Summary>
                    <ul>
                      {review.files.map((file) => (
                        <li key={file.path}>{file.path}</li>
                      ))}
                    </ul>
                  </Disclosure>
                )}
                {review.archiveDigest && (
                  <Disclosure>
                    <Disclosure.Summary>{copy('包摘要')}</Disclosure.Summary>
                    <code>{review.archiveDigest}</code>
                  </Disclosure>
                )}
              </section>
            );
          })}
          {onInstalled && choices.length > 1 && (
            <label>
              {copy('本轮使用的技能')}{' '}
              <Select
                aria-label={copy('本轮使用的技能')}
                value={selected?.id}
                disabled={confirm.isPending}
                onChange={setActive}
                options={choices.map((r) => ({ value: r.id, label: nameOf(r) }))}
              />
            </label>
          )}
          <p>{copy('需要 MCP 时，请在会话的「插件」中选择已授权的服务和操作。')}</p>
        </>
      ) : ids.length || packageUrl ? (
        <ContentState
          busy={lookup.isPending}
          title={lookup.error ? previewError(lookup.error) : copy('正在读取安装请求')}
          actions={
            lookup.isError &&
            !(
              lookup.error instanceof ApiError &&
              apiProblemCode(lookup.error) === 'hub_incompatible_platform'
            ) && (
              <Button variant="outlined" onClick={() => void lookup.refetch()}>
                {copy('重试')}
              </Button>
            )
          }
        />
      ) : asset ? (
        <SkillVersions
          key={JSON.stringify(asset)}
          scope={scope}
          asset={asset}
          pending={preview.isPending}
          onBack={() => {
            preview.reset();
            setAsset(undefined);
          }}
          onPreview={(version) => preview.mutate({ ...asset, version })}
        />
      ) : (
        <>
          <SkillSearch
            scope={scope}
            onSelect={setAsset}
            pending={publicPreview.isPending}
            onPublic={(url) => publicPreview.mutate(url)}
          />
        </>
      )}
      {error && (
        <StatusNotice as="p" tone="error" role="alert">
          {previewError(error)}
        </StatusNotice>
      )}
    </Modal>
  );
}

function SkillSearch({
  scope,
  onSelect,
  onPublic,
  pending
}: {
  scope: string;
  onSelect(asset: Asset): void;
  onPublic(url: string): void;
  pending: boolean;
}) {
  const display = useAssetDisplay();
  const sources = useQuery({
    queryKey: ['session-skill-sources', scope],
    queryFn: async () => (await skillHubApi.listSources()).data,
    retry: false
  });
  const [source, setSource] = useState('');
  const sourceKey = source || sources.data?.[0]?.key || 'github.com';
  const [input, setInput] = useState('');
  const [query, setQuery] = useState<string>();
  const [page, setPage] = useState(1);
  const result = useQuery({
    queryKey: ['session-skill-search', scope, sourceKey, query, page],
    queryFn: async () =>
      (
        await skillHubApi.search({
          sourceKey,
          ...(query ? { queryInfo: query } : {}),
          page,
          rows: 12
        })
      ).data,
    enabled: sourceKey !== 'github.com' && query !== undefined,
    retry: false
  });
  const github = useQuery({
    queryKey: ['session-skill-github', scope, query, page],
    queryFn: async () => (await skillHubApi.searchRepositories(query!, page)).data,
    enabled: sourceKey === 'github.com' && !!query,
    retry: false
  });
  return (
    <>
      <form
        className="skill-install-search"
        onSubmit={(e) => {
          e.preventDefault();
          if (input.trim().startsWith('https://')) {
            onPublic(input.trim());
            return;
          }
          setPage(1);
          setQuery(input.trim());
        }}
      >
        <Select
          className="skill-install-source"
          aria-label={copy('来源')}
          value={sourceKey}
          options={[
            ...(sources.data ?? []).map((s) => ({
              value: s.key,
              label: s.key === 'community' ? copy('灵玑社区') : s.key
            })),
            { value: 'github.com', label: 'GitHub' }
          ]}
          onChange={(key) => {
            setSource(key);
            setPage(1);
          }}
        />
        <Input
          aria-label={copy('搜索社区技能')}
          placeholder={copy('输入技能名称或公开下载链接')}
          maxLength={1024}
          value={input}
          onChange={(e) => setInput(e.target.value)}
        />
        <Button
          htmlType="submit"
          disabled={
            !input.trim() || (!input.trim().startsWith('https://') && input.trim().length > 128)
          }
          loading={pending || result.isFetching || github.isFetching}
        >
          {copy('搜索')}
        </Button>
      </form>
      {sources.isError && <LoadFailure title={sources.error.message} onRetry={sources.refetch} />}
      {github.isError && <LoadFailure title={github.error.message} onRetry={github.refetch} />}
      {github.data && (
        <>
          {!github.data.length && (
            <StatusNotice as="p" tone="neutral">
              {copy('没有匹配的结果')}
            </StatusNotice>
          )}
          <ul>
            {github.data.map((repo) => (
              <li key={repo.sourceUrl}>
                <Button type="link" disabled={pending} onClick={() => onPublic(repo.sourceUrl)}>
                  {repo.name}
                </Button>{' '}
                {repo.description}
              </li>
            ))}
          </ul>
          {page > 1 && <Button onClick={() => setPage(page - 1)}>{copy('上一页')}</Button>}
          {github.data.length === 12 && page < 83 && (
            <Button onClick={() => setPage(page + 1)}>{copy('下一页')}</Button>
          )}
        </>
      )}
      {result.isError && <LoadFailure title={result.error.message} onRetry={result.refetch} />}
      {result.data && (
        <>
          {result.data.stale && (
            <StatusNotice as="p" tone="loading" role="status">
              {copy('正在显示缓存结果')}
            </StatusNotice>
          )}
          {!result.data.items.length && (
            <StatusNotice as="p" tone="neutral">
              {copy('没有匹配的结果')}
            </StatusNotice>
          )}
          <ul>
            {result.data.items.map((item) => (
              <li key={item.remoteAssetId}>
                <Button
                  type="link"
                  onClick={() =>
                    onSelect({ sourceKey: item.sourceKey, remoteAssetId: item.remoteAssetId })
                  }
                >
                  {display(item).name}
                </Button>{' '}
                {display(item).description}
                {item.lastModifiedAt && (
                  // The detail view dates the upstream skill with 更新于; the
                  // search list must keep that freshness too.
                  <small>
                    {' · '}
                    {copy('更新于 {{time}}', {
                      time: formatFullDateTime(item.lastModifiedAt)
                    })}
                  </small>
                )}
              </li>
            ))}
          </ul>
          <Space>
            {page > 1 && <Button onClick={() => setPage(page - 1)}>{copy('上一页')}</Button>}
            {page * result.data.rows < result.data.total && (
              <Button onClick={() => setPage(page + 1)}>{copy('下一页')}</Button>
            )}
          </Space>
        </>
      )}
    </>
  );
}

function SkillVersions({
  scope,
  asset,
  pending,
  onBack,
  onPreview
}: {
  scope: string;
  asset: Asset;
  pending: boolean;
  onBack(): void;
  onPreview(version: string): void;
}) {
  const display = useAssetDisplay();
  const detail = useQuery({
    queryKey: ['session-skill-detail', scope, asset.sourceKey, asset.remoteAssetId],
    queryFn: async () => (await skillHubApi.detail(asset.sourceKey, asset.remoteAssetId)).data,
    retry: false
  });
  const available =
    detail.data?.versions.filter(
      (v) => v.packageAvailable && (!asset.version || v.version === asset.version)
    ) ?? [];
  // The upstream modification time is separate from the version list: a user
  // choosing a version needs to know how stale the listing is.
  const updated = detail.data?.lastModifiedAt ?? undefined;
  const [chosen, setChosen] = useState('');
  const version = available.some((v) => v.version === chosen)
    ? chosen
    : (available.find((v) => v.version === detail.data?.latestVersion)?.version ??
      available[0]?.version);
  // What changed in the version the user is about to download.
  const chosenChangelog = available.find((v) => v.version === version)?.changelog;
  return (
    <>
      <Button type="link" disabled={pending} onClick={onBack}>
        {copy('返回搜索')}
      </Button>
      {detail.isPending || detail.isError ? (
        <ContentState
          busy={detail.isPending}
          title={detail.error?.message ?? copy('正在加载…')}
          actions={
            detail.isError && (
              <Button variant="outlined" onClick={() => void detail.refetch()}>
                {copy('重试')}
              </Button>
            )
          }
        />
      ) : (
        <>
          <h3>{display(detail.data).name}</h3>
          <p>{display(detail.data).description}</p>
          {detail.data.stale && (
            // A failed refresh serves the cached detail marked stale; the
            // search list already says so, but the version picker must too.
            <StatusNotice as="p" tone="loading" role="status">
              {copy('正在显示缓存结果')}
            </StatusNotice>
          )}
          {(detail.data.author || (detail.data.installs ?? 0) > 0) && (
            <p className="skill-install-meta">
              {[
                detail.data.author && copy('作者 {{name}}', { name: detail.data.author }),
                (detail.data.installs ?? 0) > 0 &&
                  copy('{{count}} 次安装', { count: String(detail.data.installs) })
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          )}
          {updated && (
            <p className="skill-install-updated">
              {copy('更新于 {{time}}', { time: formatFullDateTime(updated) })}
            </p>
          )}
          {available.length ? (
            <Space wrap>
              <Select
                aria-label={copy('版本')}
                value={version}
                disabled={pending}
                options={available.map((v) => ({
                  value: v.version,
                  // Each version's own publish time, distinct from the listing's
                  // last-modified time shown above.
                  label: v.publishedAt
                    ? `${v.version} · ${formatFullDateTime(v.publishedAt)}`
                    : v.version
                }))}
                onChange={setChosen}
              />
              <Button loading={pending} onClick={() => version && onPreview(version)}>
                {copy('下载并预览')}
              </Button>
            </Space>
          ) : (
            <p>{copy('此技能没有可下载的版本')}</p>
          )}
          {chosenChangelog && (
            <p className="skill-install-changelog">
              {copy('本版说明：{{text}}', { text: chosenChangelog })}
            </p>
          )}
        </>
      )}
    </>
  );
}
