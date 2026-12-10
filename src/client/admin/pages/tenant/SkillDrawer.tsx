import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  App,
  Button,
  Input,
  ListItemButton,
  Modal,
  QueryState,
  Select,
  Tag
} from '@keeco/components/basic';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { tenantSkillsApi } from '@keeco/plugins/skills/client/api/endpoints';
import {
  useRevokeTenantSkillRevision,
  useTenantSkillRevision
} from '@keeco/plugins/skills/client/hooks/skills';
import { SkillProfileEditor } from '@keeco/plugins/skills/client/SkillProfileEditor';
import SkillRevisionEditorModal from '@keeco/plugins/skills/client/SkillRevisionEditorModal';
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
  skillOrigins,
  skillSourceOwner,
  skillStates,
  skillStatusColor
} from './skillCatalog';

export default function SkillDetail({ skillId, onBack }: { skillId: string; onBack: () => void }) {
  const display = useAssetDisplay();
  const query = useQuery<TenantSkillView, ApiError>({
    queryKey: [...queryKeys.tenantSkills.skills, 'detail', skillId],
    queryFn: () => tenantSkillsApi.getSkill(skillId),
    select: display
  });
  if (query.data) return <SkillContent skill={query.data} onBack={onBack} />;
  return (
    <>
      <PageHeader title="技能详情" back={{ label: '返回技能列表', onBack }} />
      <PagePanel>
        <QueryState
          isLoading={query.isLoading}
          error={query.error}
          data={query.data}
          isEmpty={() => false}
          onRetry={() => query.refetch()}
        >
          {() => null}
        </QueryState>
      </PagePanel>
    </>
  );
}

function SkillContent({ skill, onBack }: { skill: TenantSkillView; onBack: () => void }) {
  const { message } = App.useApp();
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const [editorOpen, setEditorOpen] = useState(false);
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
  const member = id === skill.latestRevisionId || history.data?.some((r) => r.id === id);
  const revision = useTenantSkillRevision(member ? id : undefined);
  const current = revision.data?.skillId === skill.id ? revision.data : undefined;
  const [refreshing, setRefreshing] = useState(false);
  const versions = (history.data ?? []).toSorted((a, b) => b.revisionNumber - a.revisionNumber);
  const latest = !pinned || pinned === skill.latestRevisionId;
  const owner = skillSourceOwner(skill);
  const timestamp = latest ? skill.updatedAt : current?.createdAt;
  const heading = useRef<HTMLDivElement>(null);
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, [skill.id]);
  function select(key: 'revision' | 'file', value?: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    if (key === 'revision') next.delete('file');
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
  const state = current?.revoked ? 'revoked' : current?.status;
  return (
    <>
      <div ref={heading} tabIndex={-1} className="keeco-skill-heading">
        <PageHeader
          title={skill.name}
          back={{ label: '返回技能列表', onBack }}
          meta={
            <>
              {skill.status === 'archived' && (
                <Tag bordered={false} color="default">
                  已归档
                </Tag>
              )}
              {state && (
                <Tag bordered={false} color={skillStatusColor[state] ?? 'default'}>
                  {skillStates[state]}
                </Tag>
              )}
              {skill.canManage === false && (
                <Tag bordered={false} color="default">
                  只读
                </Tag>
              )}
            </>
          }
          actions={
            <>
              <Button loading={refreshing} onClick={() => void refresh()}>
                刷新
              </Button>
              {skill.canManage && current && (
                <Button
                  danger
                  disabled={current.revoked}
                  onClick={() => {
                    setReason('');
                    setCustomReason('');
                    setRevoking(current);
                  }}
                >
                  停用此版本
                </Button>
              )}
            </>
          }
          primaryAction={
            skill.canManage && (
              <Button
                type="primary"
                disabled={skill.status !== 'active' || !latest}
                title={
                  skill.status !== 'active'
                    ? '已归档的技能不能编辑'
                    : !latest
                      ? '切换到最新版本后才能编辑'
                      : undefined
                }
                onClick={() => setEditorOpen(true)}
              >
                编辑内容
              </Button>
            )
          }
        />
      </div>
      <PagePanel title="技能信息" extra={skill.canManage && <SkillProfileEditor skill={skill} />}>
        <FieldGrid
          items={[
            { label: '简介', value: skill.description, wide: true },
            {
              label: '来源',
              value: skillOrigins[skill.origin ?? 'unrecorded'] + (owner ? ' · ' + owner : '')
            },
            {
              label: latest ? '更新时间' : '版本创建时间',
              value: timestamp && (
                <time dateTime={timestamp} title={formatFullDateTime(timestamp)}>
                  {formatActivityDateTime(timestamp)}
                </time>
              )
            },
            {
              label: '管理权限',
              value: skill.canManage === false ? '只读' : skill.canManage ? '可管理' : ''
            },
            { label: '技能标识', value: skill.key, copy: true }
          ]}
        />
      </PagePanel>
      <PagePanel
        title="正文"
        extra={
          versions.length > 1 ? (
            <Select
              aria-label="内容版本"
              className="keeco-skill-version"
              value={id}
              options={versions.map((r) => ({
                value: r.id,
                label:
                  '内容版本 ' +
                  r.revisionNumber +
                  (r.id === skill.latestRevisionId ? '（最新）' : '')
              }))}
              onChange={(value) =>
                select('revision', value === skill.latestRevisionId ? undefined : value)
              }
            />
          ) : (
            current && (
              <span className="keeco-skill-version-label">内容版本 {current.revisionNumber}</span>
            )
          )
        }
      >
        {history.error && (
          <StatusNotice as="div" tone="error" role="alert">
            版本列表读取失败
            <Button type="link" onClick={() => void history.refetch()}>
              重试
            </Button>
          </StatusNotice>
        )}
        <QueryState
          isLoading={revision.isLoading || (!!pinned && history.isLoading)}
          error={revision.error}
          data={current}
          isEmpty={() => false}
          emptyDescription={pinned ? '此技能中没有该版本' : '该技能还没有正文'}
          emptyActions={
            pinned ? (
              <Button onClick={() => select('revision')}>查看最新版本</Button>
            ) : (
              skill.canManage &&
              skill.status === 'active' && (
                <Button type="primary" onClick={() => setEditorOpen(true)}>
                  编写正文
                </Button>
              )
            )
          }
          onRetry={() => revision.refetch()}
        >
          {(data) =>
            data.revoked ? (
              <StatusNotice as="p" tone="warning">
                此版本已停用，新的运行无法选用它。
              </StatusNotice>
            ) : data.manifest ? (
              <SkillReader
                key={data.id}
                revisionId={data.id}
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
      </PagePanel>
      <SkillRevisionEditorModal
        skill={skill}
        open={editorOpen}
        onClose={() => setEditorOpen(false)}
      />
      <Modal
        title={'停用内容版本 ' + (revoking?.revisionNumber ?? '')}
        open={!!revoking}
        overlaySize="standard"
        okText="停用此版本"
        okButtonProps={{ danger: true, disabled: !validReason }}
        cancelText="取消"
        confirmLoading={revoke.isPending}
        onCancel={() => {
          if (!revoke.isPending) setRevoking(null);
        }}
        onOk={() => void confirmRevoke()}
      >
        <StatusNotice as="p" tone="warning">
          停用后，新的运行无法选用此版本。已启动的运行继续使用原有快照。
        </StatusNotice>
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
  revisionId,
  manifest,
  filePath,
  selectFile
}: {
  revisionId: string;
  manifest: SkillManifestView;
  filePath: string | null;
  selectFile: (path: string) => void;
}) {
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
      <nav className="keeco-skill-files" aria-label="技能文件">
        <h2>文件</h2>
        {files.map((file) => (
          <ListItemButton
            key={file.path}
            aria-current={file.path === selected?.path ? 'true' : undefined}
            onClick={() => selectFile(file.path)}
          >
            {file.path}
            <small>{file.label}</small>
          </ListItemButton>
        ))}
      </nav>
      <label className="keeco-skill-mobile-file">
        当前文件
        <Select
          aria-label="当前文件"
          placeholder="选择文件"
          value={selected?.path}
          options={files.map((f) => ({ value: f.path, label: f.path + ' · ' + f.label }))}
          onChange={selectFile}
        />
      </label>
      <article className="keeco-skill-body" aria-label="文件正文">
        {selected && <h2>{selected.path}</h2>}
        <QueryState
          isLoading={body.isLoading}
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
    </section>
  );
}
