import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useLayoutEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ChevronRight, Files, MessagesSquare, Workflow } from 'lucide-react';
import { ListToolbar } from '@keeco/components/advanced/PageSkeletons';
import { MetricCard, MetricGrid } from '@keeco/components/advanced/MetricCard';
import {
  Button,
  ListItemButton,
  ContentState,
  Input,
  Modal,
  MultilineInput,
  PrimaryActionButton,
  Select
} from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import { apiCommand } from '@keeco/shared/api/client';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { experienceSchema } from '../experience';
import type { LibraryAccess } from '../public';
import type { LibraryContent } from '../library-content';
import type { Experience, ExperienceAction, ExperienceDetail, ExperienceList } from '../experience';
import './LibraryExperienceWorkspace.css';

type Request = <T>(payload: ExperienceAction, signal?: AbortSignal) => Promise<T>;
type MemorySource = { id: string; content: string };
const labels: Record<string, string> = {
  experience_busy: '记忆库正在保存另一项更改，请稍后重试',
  experience_conflict: '记录已变更，请重新打开后再提交',
  experience_not_found: '找不到这条经验',
  library_unavailable: '当前连接无权执行此操作',
  library_not_found: '当前连接无法读取此内容'
};
function errorText(error: unknown) {
  return copy(
    (error instanceof ApiError && labels[apiProblemCode(error) ?? '']) || '操作未完成，请重试'
  );
}
function ExperienceEditor({
  memory,
  request,
  onSaved,
  onClose
}: {
  memory?: MemorySource;
  request: Request;
  onSaved: (id: string) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<Experience>(() => ({
    title: '',
    context: '',
    procedure: memory?.content ?? '',
    ...(memory ? { sourceMemoryId: memory.id } : {})
  }));
  const creationKeys = useRef(new Map<string, string>());
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [error, setError] = useState('');
  const write = async () => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      const experience = experienceSchema.parse(draft);
      const payload = JSON.stringify(experience);
      const idempotencyKey =
        creationKeys.current.get(payload) ?? createClientIdempotencyKey('linkeemem-experience');
      creationKeys.current.set(payload, idempotencyKey);
      const record = await request<{ id: string }>({
        action: 'create',
        idempotencyKey,
        experience
      });
      onSaved(record.id);
    } catch (e) {
      setError(errorText(e));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };
  return (
    <Modal
      open
      title={copy('记录经验')}
      footer={null}
      onCancel={() => {
        if (!busy) onClose();
      }}
      mask={{ closable: !busy }}
      keyboard={!busy}
    >
      <form
        className="library-experience-form"
        onSubmit={(event) => {
          event.preventDefault();
          void write();
        }}
      >
        <label>
          {copy('经验名称')}
          <Input
            required
            autoFocus
            maxLength={160}
            value={draft.title}
            onChange={(e) => setDraft({ ...draft, title: e.target.value })}
          />
        </label>
        <label>
          {copy('适用场景')}
          <MultilineInput
            required
            maxLength={1200}
            value={draft.context}
            onChange={(e) => setDraft({ ...draft, context: e.target.value })}
          />
        </label>
        <label>
          {copy('操作步骤')}
          <MultilineInput
            required
            rows={5}
            maxLength={6000}
            value={draft.procedure}
            onChange={(e) => setDraft({ ...draft, procedure: e.target.value })}
          />
        </label>
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
        <div className="library-experience-actions">
          <Button disabled={busy} onClick={onClose}>
            {copy('取消')}
          </Button>
          <Button htmlType="submit" type="primary" loading={busy}>
            {copy('保存')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function LibraryExperienceWorkspace({
  access,
  identity,
  seed,
  onCancelSeed,
  installationId,
  onSettings
}: {
  access: LibraryAccess;
  identity: string;
  seed?: MemorySource;
  onCancelSeed: () => void;
  installationId: string;
  onSettings?: (() => void) | undefined;
}) {
  const client = useQueryClient();
  const base = ['linkeemem-content', identity, installationId, 'experience'];
  const [experienceId, setExperienceId] = useState('');
  const [page, setPage] = useState<string[]>([]);
  const [origin, setOrigin] = useState<'all' | 'manual' | 'memory'>('all');
  const [editor, setEditor] = useState<{ memory?: MemorySource } | null>(
    seed ? { memory: seed } : null
  );
  const heading = useRef<HTMLHeadingElement>(null);
  const lastItem = useRef('');
  const root = useRef<HTMLDivElement>(null);
  const request: Request = (payload, signal) =>
    apiCommand(
      `/api/v1/standard-plugins/mcp-registrations/${encodeURIComponent(installationId)}/experience`,
      payload,
      signal ? { signal } : {}
    );
  const before = page.at(-1);
  const options = { retry: false, gcTime: 0 };
  const list = useQuery({
    ...options,
    queryKey: [...base, 'list', origin, before],
    queryFn: ({ signal }) =>
      request<ExperienceList>(
        {
          action: 'list',
          ...(before ? { before } : {}),
          ...(origin === 'all' ? {} : { origin })
        },
        signal
      ),
    enabled: !experienceId
  });
  const detail = useQuery({
    ...options,
    queryKey: [...base, 'detail', experienceId],
    queryFn: ({ signal }) =>
      request<ExperienceDetail>({ action: 'detail', id: experienceId }, signal),
    enabled: !!experienceId
  });
  const evolution = useQuery({
    ...options,
    queryKey: [...base, 'evolutionStatus'],
    queryFn: ({ signal }) =>
      apiCommand<Extract<LibraryContent, { view: 'evolutionStatus' }>>(
        `/api/v1/standard-plugins/mcp-registrations/${encodeURIComponent(installationId)}/library-content`,
        { view: 'evolutionStatus' },
        { signal }
      ),
    enabled: access.evolutionStatus === true && !experienceId
  });
  const query = experienceId ? detail : list;
  useLayoutEffect(() => {
    if (!query.isSuccess) return;
    if (experienceId) heading.current?.focus();
    else if (lastItem.current) {
      Array.from(root.current?.querySelectorAll<HTMLButtonElement>('[data-entry]') ?? [])
        .find((el) => el.dataset.entry === lastItem.current)
        ?.focus();
      lastItem.current = '';
    }
  }, [experienceId, query.isSuccess]);
  const source = detail.data;
  return (
    <div className="library-experience" ref={root}>
      {experienceId && (
        <Button
          type="text"
          icon={<ArrowLeft size={15} aria-hidden />}
          onClick={() => {
            lastItem.current = experienceId;
            setExperienceId('');
          }}
        >
          {copy('返回经验列表')}
        </Button>
      )}
      {!experienceId &&
        access.evolutionStatus &&
        (evolution.isError ? (
          <StatusNotice
            tone="error"
            actions={<Button onClick={() => void evolution.refetch()}>{copy('重试')}</Button>}
          >
            {copy('无法读取沉淀状态')}
          </StatusNotice>
        ) : (
          <MetricGrid label={copy('经验沉淀')}>
            <MetricCard
              label={copy('自动沉淀')}
              value={
                evolution.data &&
                copy(
                  evolution.data.enabled
                    ? '已启用'
                    : evolution.data.configured
                      ? '已停用'
                      : '未配置模型'
                )
              }
              loading={evolution.isPending}
              icon={Workflow}
            />
            <MetricCard
              label={copy('待沉淀会话')}
              value={evolution.data?.pendingSessions}
              icon={MessagesSquare}
              loading={evolution.isPending}
            />
            <MetricCard
              label={copy('待沉淀资料')}
              value={evolution.data?.pendingMaterials}
              icon={Files}
              loading={evolution.isPending}
            />
          </MetricGrid>
        ))}
      {!experienceId && (
        <ListToolbar
          primaryAction={
            access.createExperience && (
              <PrimaryActionButton onClick={() => setEditor({})}>
                {copy('记录经验')}
              </PrimaryActionButton>
            )
          }
        >
          <Select<typeof origin>
            aria-label={copy('经验来源')}
            value={origin}
            onChange={(value) => {
              setOrigin(value);
              setPage([]);
            }}
            options={[
              { value: 'all', label: copy('全部来源') },
              { value: 'manual', label: copy('手动记录') },
              { value: 'memory', label: copy('由记忆整理') }
            ]}
          />
        </ListToolbar>
      )}
      {query.isError ? (
        <ContentState
          tone="error"
          title={errorText(query.error)}
          actions={
            <>
              <Button type="primary" onClick={() => void query.refetch()}>
                {copy('重试')}
              </Button>
              {onSettings && (
                <Button variant="outlined" onClick={onSettings}>
                  {copy('连接设置')}
                </Button>
              )}
            </>
          }
        />
      ) : query.isPending ? (
        <ContentState busy title={copy('加载中…')} />
      ) : !experienceId ? (
        <>
          {list.data?.items.length ? (
            <ul className="library-experience-list">
              {list.data.items.map(({ id, title, excerpt, origin: itemOrigin }) => (
                <li key={id}>
                  <ListItemButton
                    variant="navigation"
                    data-entry={id}
                    onClick={() => setExperienceId(id)}
                    aria-label={title}
                  >
                    <span className="library-experience-row">
                      <strong>{title}</strong>
                      <span className="library-experience-origin">
                        {copy(itemOrigin === 'memory' ? '由记忆整理' : '手动记录')}
                      </span>
                      <ChevronRight size={16} aria-hidden />
                    </span>
                    <span className="library-experience-excerpt">{excerpt}</span>
                  </ListItemButton>
                </li>
              ))}
            </ul>
          ) : (
            <ContentState title={copy(origin === 'all' ? '暂无经验记录' : '此来源暂无经验记录')} />
          )}
          {(page.length > 0 || list.data?.next) && (
            <div className="library-experience-actions">
              {page.length > 0 && (
                <Button onClick={() => setPage(page.slice(0, -1))}>{copy('上一页')}</Button>
              )}
              {list.data?.next && (
                <Button onClick={() => setPage([...page, list.data!.next!])}>
                  {copy('下一页')}
                </Button>
              )}
            </div>
          )}
        </>
      ) : (
        source && (
          <article>
            <h2 tabIndex={-1} ref={heading}>
              {source.title}
            </h2>
            <div className="library-experience-source">
              <span>{copy(source.sourceMemoryId ? '由记忆整理' : '手动记录')}</span>
              {source.sourceMemoryId && (
                <span>
                  {copy('来源记忆')} <code>{source.sourceMemoryId}</code>
                </span>
              )}
            </div>
            <h3>{copy('适用场景')}</h3>
            <p>{source.context}</p>
            <h3>{copy('操作步骤')}</h3>
            <p>{source.procedure}</p>
          </article>
        )
      )}
      {editor && (
        <ExperienceEditor
          memory={editor.memory}
          request={request}
          onClose={() => {
            setEditor(null);
            if (editor.memory) onCancelSeed();
          }}
          onSaved={(id) => {
            setEditor(null);
            setPage([]);
            setOrigin('all');
            void client.invalidateQueries({ queryKey: base });
            setExperienceId(id);
          }}
        />
      )}
    </div>
  );
}
