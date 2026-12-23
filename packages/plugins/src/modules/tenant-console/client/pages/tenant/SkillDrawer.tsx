import { skillEditors } from '@keeco/shared/pluginUI/skillEditors';
import { UnavailableSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { ChevronRight, TriangleAlert, Zap } from 'lucide-react';
import { EnterpriseDetailBack, EnterpriseDetailHeader } from './EnterpriseDetailHeader';
import { ContentLoadingIsolation } from '@keeco/components/basic/ContentLoadingBoundary';
import { canRetainQueryData } from '@keeco/components/basic/QueryState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  App,
  Button,
  Input,
  LoadFailure,
  Modal,
  QueryState,
  Select,
  Tag
} from '@keeco/components/basic';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { FieldGrid } from '@keeco/components/advanced/DetailLayout';

import {
  type ApiError,
  type SkillManifestView,
  type TenantSkillRevisionView,
  type TenantSkillView
} from '@keeco/shared/api';
import { useAssetDisplay } from '@keeco/shared/assetLocalization';
import { formatActivityDateTime, formatFullDateTime } from '@keeco/shared/format';
import { queryKeys } from '@keeco/shared/hooks';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import { useLocation, useSearchParams } from 'react-router-dom';
import remarkGfm from 'remark-gfm';
import {
  skillFiles,
  skillCatalogStatus,
  skillOrigins,
  skillSourceOwner,
  skillStates,
  skillStatusColor
} from './skillCatalog';

export default function SkillDetail({ skillId, onBack }: { skillId: string; onBack: () => void }) {
  if (!skillEditors) return <UnavailableSurface />;
  const { tenantSkillsApi } = skillEditors;

  const display = useAssetDisplay();
  const query = useQuery<TenantSkillView, ApiError>({
    queryKey: [...queryKeys.tenantSkills.skills, 'detail', skillId],
    queryFn: () => tenantSkillsApi.getSkill(skillId),
    select: display
  });
  return (
    <ContentLoadingIsolation>
      {query.data && canRetainQueryData(query.error) ? (
        <>
          {query.error && (
            <LoadFailure
              title="刷新失败，当前显示上次结果。"
              isFetching={query.isFetching}
              onRetry={query.refetch}
            />
          )}
          <SkillContent skill={query.data} onBack={onBack} />
        </>
      ) : (
        <>
          <PageHeader title="技能详情" back={{ label: '返回技能列表', onBack }} />
          <PagePanel>
            <QueryState
              isLoading={query.isPending}
              loadingLabel="正在读取技能信息…"
              error={query.error}
              data={undefined}
              isEmpty={() => false}
              onRetry={() => query.refetch()}
            >
              {() => null}
            </QueryState>
          </PagePanel>
        </>
      )}
    </ContentLoadingIsolation>
  );
}

function SkillContent({ skill, onBack }: { skill: TenantSkillView; onBack: () => void }) {
  if (!skillEditors) return <UnavailableSurface />;
  const {
    useRevokeTenantSkillRevision,
    tenantSkillsApi,
    useTenantSkillRevision,
    SkillRevisionEditorModal,
    SkillProfileEditor
  } = skillEditors;

  const { message } = App.useApp();
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const editorOpen = params.get('edit') === 'content';
  const [revoking, setRevoking] = useState<TenantSkillRevisionView | null>(null);
  const [reason, setReason] = useState('');
  const [customReason, setCustomReason] = useState('');
  const reasonCode = reason === 'custom' ? customReason.trim() : reason;
  const validReason = /^[a-z][a-z0-9_.-]{0,127}$/.test(reasonCode);
  const revoke = useRevokeTenantSkillRevision();
  const pinned = params.get('revision');
  const history = useQuery<Pick<TenantSkillRevisionView, 'id' | 'revisionNumber'>[], ApiError>({
    queryKey: [...queryKeys.tenantSkills.skills, 'history', skill.id],
    queryFn: async () => (await tenantSkillsApi.listSkillRevisions(skill.id)).data,
    enabled: skill.latestRevisionNumber > 1 || !!pinned
  });
  const id = pinned ?? skill.latestRevisionId;
  const revisions = canRetainQueryData(history.error) ? history.data : undefined;
  const member = id === skill.latestRevisionId || revisions?.some((r) => r.id === id);
  const needsHistory = Boolean(pinned && !member);
  const revision = useTenantSkillRevision(member ? id : undefined);
  const current =
    !revision.error && revision.data?.skillId === skill.id ? revision.data : undefined;
  const [refreshing, setRefreshing] = useState(false);
  const versions = (revisions ?? []).toSorted((a, b) => b.revisionNumber - a.revisionNumber);
  const latest = !pinned || pinned === skill.latestRevisionId;
  const owner = skillSourceOwner(skill);
  const timestamp = latest ? skill.updatedAt : current?.createdAt;
  const updated = timestamp && (
    <time dateTime={timestamp} title={formatFullDateTime(timestamp)}>
      {formatActivityDateTime(timestamp)}
    </time>
  );
  const heading = useRef<HTMLDivElement>(null);
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, [skill.id, editorOpen]);
  function select(key: 'revision' | 'file' | 'edit', value?: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    if (key === 'revision') {
      next.delete('file');
      next.delete('edit');
    }
    setParams(next, { replace: true, state: location.state });
  }
  async function refresh() {
    setRefreshing(true);
    try {
      await qc.invalidateQueries({ queryKey: queryKeys.tenantSkills.skills });
    } finally {
      setRefreshing(false);
    }
  }
  async function confirmRevoke() {
    if (!revoking || !validReason || revoke.isPending) return;
    try {
      await revoke.mutateAsync({ revisionId: revoking.id, reasonCode });
      setRevoking(null);
      void message.success('内容版本已停用');
    } catch (error) {
      void message.error(error instanceof Error ? error.message : '停用失败，请重试');
    }
  }
  const revoked = current?.revoked || (latest && skill.latestRevisionRevoked);
  const state = revoked
    ? 'revoked'
    : (current?.status ?? (latest ? skillCatalogStatus(skill) : undefined));
  if (editorOpen && skill.canManage && latest && skill.status === 'active') {
    return (
      <div className="enterprise-detail-grid">
        <PagePanel>
          <EnterpriseDetailHeader
            icon={Zap}
            title={skill.name}
            meta={
              state && (
                <Tag bordered={false} color={skillStatusColor[state] ?? 'default'}>
                  {skillStates[state]}
                </Tag>
              )
            }
            description={skillOrigins[skill.origin ?? 'unrecorded'] + ' · 编辑技能正文'}
          />
          <SkillRevisionEditorModal
            key={skill.id}
            open
            inline
            skill={skill}
            onClose={() => select('edit')}
          />
        </PagePanel>
        <PagePanel title="相关信息" className="enterprise-detail-facts">
          <FieldGrid
            columns={1}
            items={[
              owner && { label: '创建者', value: owner },
              { label: '管理权限', value: '可管理' },
              skill.latestRevisionNumber > 0 && {
                label: '内容版本',
                value: '第 ' + skill.latestRevisionNumber + ' 版'
              },
              {
                label: '创建时间',
                value: (
                  <time dateTime={skill.createdAt} title={formatFullDateTime(skill.createdAt)}>
                    {formatActivityDateTime(skill.createdAt)}
                  </time>
                )
              },
              latest && { label: '更新时间', value: updated }
            ]}
          />
        </PagePanel>
      </div>
    );
  }
  return (
    <>
      <div className="enterprise-detail-grid">
        <PagePanel className="enterprise-detail-facts keeco-skill-reading">
          <div ref={heading} tabIndex={-1} className="keeco-skill-heading">
            <EnterpriseDetailHeader
              icon={Zap}
              title={skill.name}
              description={skillOrigins[skill.origin ?? 'unrecorded'] + ' · 技能详情'}
              meta={
                <>
                  {skill.status === 'archived' && (
                    <Tag bordered={false} color="default">
                      已归档
                    </Tag>
                  )}
                  {state && skill.status !== 'archived' && (
                    <Tag bordered={false} color={skillStatusColor[state] ?? 'default'}>
                      {skillStates[state]}
                    </Tag>
                  )}
                  {!latest && current && (
                    <Tag bordered={false} color="default">
                      历史版本 · 第 {current.revisionNumber} 版
                    </Tag>
                  )}
                  {skill.canManage === false && (
                    <Tag bordered={false} color="default">
                      只读
                    </Tag>
                  )}
                </>
              }
            />
          </div>
          <FieldGrid
            columns={1}
            items={[
              latest && { label: '技能信息', value: skill.description },
              latest && { label: '技能标识', value: skill.key, copy: true },
              (versions.length > 1 || current) && {
                label: '内容版本',
                value:
                  versions.length > 1 ? (
                    <Select
                      aria-label="内容版本"
                      className="keeco-skill-version"
                      value={id}
                      options={versions.map((r) => ({
                        value: r.id,
                        label:
                          '第 ' +
                          r.revisionNumber +
                          ' 版' +
                          (r.id === skill.latestRevisionId ? '（最新）' : '')
                      }))}
                      onChange={(value) =>
                        select('revision', value === skill.latestRevisionId ? undefined : value)
                      }
                    />
                  ) : (
                    current && (
                      <span className="keeco-skill-version-label">
                        第 {current.revisionNumber} 版
                      </span>
                    )
                  )
              },
              !latest && { label: '版本创建时间', value: updated }
            ]}
          />
          {!needsHistory && history.error && (
            <LoadFailure
              title="版本列表读取失败"
              isFetching={history.isFetching}
              onRetry={history.refetch}
            />
          )}
          <QueryState
            isLoading={
              (Boolean(member && id) && revision.isPending) || (needsHistory && history.isPending)
            }
            loadingLabel="正在读取技能"
            error={needsHistory ? history.error : revision.error}
            data={current}
            isEmpty={() => false}
            emptyDescription={pinned ? '此技能中没有该版本' : '该技能还没有正文'}
            emptyActions={
              latest &&
              skill.canManage &&
              skill.status === 'active' && (
                <Button type="primary" onClick={() => select('edit', 'content')}>
                  编写正文
                </Button>
              )
            }
            onRetry={() => (needsHistory ? history.refetch() : revision.refetch())}
          >
            {(data) =>
              revoked ? (
                <StatusNotice as="p" tone="warning">
                  此版本已停用，新的运行无法选用它。
                </StatusNotice>
              ) : data.manifest ? (
                <SkillReader
                  key={data.id}
                  revisionId={data.id}
                  historical={!latest}
                  manifest={data.manifest}
                  filePath={params.get('file')}
                  selectFile={(path) => select('file', path)}
                />
              ) : (
                <StatusNotice as="p" tone="neutral">
                  当前版本尚无可读正文
                </StatusNotice>
              )
            }
          </QueryState>
          <div className="enterprise-detail-actions">
            <EnterpriseDetailBack label="返回技能列表" onBack={onBack} />
            {!latest ? (
              <Button type="primary" onClick={() => select('revision')}>
                查看最新版本
              </Button>
            ) : (
              skill.canManage && (
                <Button
                  type="primary"
                  disabled={skill.status !== 'active'}
                  title={skill.status !== 'active' ? '已归档的技能不能编辑' : undefined}
                  onClick={() => select('edit', 'content')}
                >
                  编辑正文
                </Button>
              )
            )}
          </div>
        </PagePanel>
        <PagePanel title="相关信息" className="enterprise-detail-facts">
          <FieldGrid
            columns={1}
            items={[
              owner && { label: '创建者', value: owner },
              { label: '管理权限', value: skill.canManage ? '可管理' : '只读' },
              skill.latestRevisionNumber > 0 && {
                label: '内容版本',
                value: `第 ${skill.latestRevisionNumber} 版`
              },
              {
                label: '创建时间',
                value: (
                  <time dateTime={skill.createdAt} title={formatFullDateTime(skill.createdAt)}>
                    {formatActivityDateTime(skill.createdAt)}
                  </time>
                )
              },
              latest && { label: '更新时间', value: updated },
              !latest &&
                current && {
                  label: '当前查看',
                  value: `第 ${current.revisionNumber} 版（历史版本）`
                }
            ]}
          />
          <div className="keeco-skill-actions">
            {skill.canManage && <SkillProfileEditor skill={skill} />}
            {skill.canManage && current && (
              <Button
                type="text"
                danger
                disabled={revoked}
                onClick={() => {
                  setReason('');
                  setCustomReason('');
                  setRevoking(current);
                }}
              >
                停用此版本
                <ChevronRight size={16} aria-hidden />
              </Button>
            )}

            <Button type="text" loading={refreshing} onClick={() => void refresh()}>
              刷新
            </Button>
          </div>
        </PagePanel>
      </div>
      <Modal
        title={
          <span className="keeco-skill-revoke-title">
            <TriangleAlert size={20} aria-hidden />
            停用内容版本
          </span>
        }
        classNames={{ body: 'keeco-skill-revoke-body' }}
        centered
        open={!!revoking}
        overlaySize="compact"
        okText="确认停用"
        okButtonProps={{ danger: true, disabled: !validReason }}
        cancelText="取消"
        confirmLoading={revoke.isPending}
        onCancel={() => {
          if (!revoke.isPending) setRevoking(null);
        }}
        onOk={() => void confirmRevoke()}
      >
        <p>停用后，新的运行无法选用此版本。已启动的运行继续使用原有快照。</p>
        <FieldGrid
          columns={1}
          items={[
            { label: '技能', value: skill.name },
            { label: '内容版本', value: revoking && `第 ${revoking.revisionNumber} 版` }
          ]}
        />
        <label className="keeco-skill-reason">
          停用原因
          <Select
            aria-label="停用原因"
            value={reason || undefined}
            placeholder="选择原因"
            disabled={revoke.isPending}
            onChange={setReason}
            options={[
              { value: 'outdated', label: '内容已过时' },
              { value: 'incorrect', label: '内容有误' },
              { value: 'security', label: '存在安全风险' },
              { value: 'custom', label: '自定义原因代码' }
            ]}
          />
        </label>
        {reason === 'custom' && (
          <label className="keeco-skill-reason">
            原因代码
            <Input
              value={customReason}
              disabled={revoke.isPending}
              maxLength={128}
              aria-describedby="skill-reason-format"
              onChange={(e) => setCustomReason(e.target.value)}
            />
            <small id="skill-reason-format">
              以小写字母开头，可包含小写字母、数字、点、下划线或连字符。
            </small>
          </label>
        )}
      </Modal>
    </>
  );
}

function SkillReader({
  historical,
  revisionId,
  manifest,
  filePath,
  selectFile
}: {
  historical: boolean;
  revisionId: string;
  manifest: SkillManifestView;
  filePath: string | null;
  selectFile: (path: string) => void;
}) {
  if (!skillEditors) return <UnavailableSurface />;
  const { tenantSkillsApi } = skillEditors;

  const files = skillFiles(manifest);
  const selected = filePath === null ? files[0] : files.find((f) => f.path === filePath);
  const digest = selected?.digest;
  const body = useQuery<string, ApiError>({
    queryKey: [...queryKeys.tenantSkills.skills, 'file', revisionId, digest],
    queryFn: () => tenantSkillsApi.readSkillAsset(digest!, revisionId),
    retry: false,
    enabled: !!digest
  });
  return (
    <section className="keeco-skill-reader">
      <FieldGrid
        columns={1}
        items={[
          {
            label: '技能文件',
            value: (
              <Select
                aria-label="技能文件"
                placeholder="选择文件"
                value={selected?.path}
                options={files.map((f) => ({ value: f.path, label: f.path, title: f.label }))}
                onChange={selectFile}
              />
            )
          },
          {
            label: historical ? '历史正文' : '正文',
            value: (
              <article key={selected?.path} className="keeco-skill-body" aria-label="文件正文">
                <QueryState
                  isLoading={Boolean(digest) && body.isPending}
                  loadingLabel="正在读取文件正文"
                  error={body.error}
                  data={selected?.inline ?? body.data}
                  isEmpty={() => false}
                  emptyDescription={selected ? '文件正文不可用' : '此版本中没有该文件'}
                  onRetry={() => body.refetch()}
                >
                  {(content) =>
                    selected?.markdown ? (
                      <div className="keeco-skill-markdown">
                        <ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown>
                      </div>
                    ) : (
                      <pre>{content}</pre>
                    )
                  }
                </QueryState>
              </article>
            )
          }
        ]}
      />
    </section>
  );
}
