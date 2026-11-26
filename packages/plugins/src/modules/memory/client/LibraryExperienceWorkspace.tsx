import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useLayoutEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Button,
  Disclosure,
  ListItemButton,
  ContentState,
  Input,
  Modal,
  MultilineInput,
  PrimaryActionButton
} from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import { apiCommand } from '@keeco/shared/api/client';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { experienceSchema, experienceSkillBody } from '../experience';
import type { LibraryAccess } from '../public';
import type {
  Experience,
  ExperienceAction,
  ExperienceDetail,
  ExperienceList,
  LibrarySkill,
  LibrarySkillDetail
} from '../experience';
import './LibraryExperienceWorkspace.css';

type Request = <T>(payload: ExperienceAction, signal?: AbortSignal) => Promise<T>;
type MemorySource = { id: string; content: string };
type Editor = { kind: 'create'; memory?: MemorySource } | { kind: 'saveSkill' };
type Destination = { view: 'experience' | 'skill'; key: string };
const labels: Record<string, string> = {
  experience_busy: '记忆库正在保存另一项更改，请稍后重试',
  experience_conflict: '记录已变更，请重新打开后再提交',
  experience_not_found: '找不到这条经验',
  skill_name_in_use: '此 Skill 名称已被使用，请换一个名称',
  library_unavailable: '当前连接无权执行此操作',
  library_not_found: '当前连接无法读取此内容',
  skill_not_found: '找不到这个 Skill'
};
function errorText(error: unknown) {
  return copy(
    (error instanceof ApiError && labels[apiProblemCode(error) ?? '']) || '操作未完成，请重试'
  );
}
function back(label: string, onClick: () => void) {
  return (
    <Button type="text" icon={<ArrowLeft size={15} aria-hidden />} onClick={onClick}>
      {copy(label)}
    </Button>
  );
}
function ExperienceEditor({
  editor,
  source,
  request,
  onSaved,
  onClose
}: {
  editor: Editor;
  source: ExperienceDetail | undefined;
  request: Request;
  onSaved: (id: string, skill?: string) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<Experience>(() => ({
    title: '',
    context: '',
    procedure: editor.kind === 'create' ? (editor.memory?.content ?? '') : '',
    ...(editor.kind === 'create' && editor.memory ? { sourceMemoryId: editor.memory.id } : {})
  }));
  const creationKeys = useRef(new Map<string, string>());
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [error, setError] = useState('');
  const title = editor.kind === 'create' ? '记录经验' : '另存为 Skill';
  const write = async () => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      if (editor.kind === 'create') {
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
      } else if (source) {
        const result = await request<{ name: string }>({
          action: 'saveSkill',
          id: source.id,
          name
        });
        onSaved(source.id, result.name);
      }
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
      title={copy(title)}
      footer={null}
      onCancel={() => {
        if (!busy) onClose();
      }}
      maskClosable={!busy}
      keyboard={!busy}
    >
      <form
        className="library-experience-form"
        onSubmit={(event) => {
          event.preventDefault();
          void write();
        }}
      >
        {editor.kind === 'create' && (
          <>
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
          </>
        )}
        {editor.kind === 'saveSkill' && source && (
          <>
            <label>
              {copy('Skill 名称')}
              <Input
                autoFocus
                required
                maxLength={64}
                pattern="[a-z0-9][a-z0-9_\-]{0,63}"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="coastal-interview"
              />
            </label>
            <p className="library-meta">
              {copy('使用小写字母、数字、连字符或下划线。Skill 将保存到当前记忆库。')}
            </p>
            <Disclosure open>
              <Disclosure.Summary>SKILL.md</Disclosure.Summary>
              <pre>{experienceSkillBody(source)}</pre>
            </Disclosure>
          </>
        )}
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
            {copy(editor.kind === 'saveSkill' ? '保存到记忆库' : '保存')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function LibraryExperienceWorkspace({
  section,
  access,
  identity,
  seed,
  onCancelSeed,
  installationId,
  onSettings
}: {
  section: 'experiences' | 'skills';
  access: LibraryAccess;
  identity: string;
  seed?: MemorySource;
  onCancelSeed: () => void;
  installationId: string;
  onSettings?: (() => void) | undefined;
}) {
  const client = useQueryClient();
  const base = ['linkeemem-content', identity, installationId, 'experience'];
  const [trail, setTrail] = useState<Destination[]>([]);
  const current = trail.at(-1);
  const experienceId = current?.view === 'experience' ? current.key : '';
  const selectedSkill = current?.view === 'skill' ? current.key : '';
  const [page, setPage] = useState<string[]>([]);
  const [editor, setEditor] = useState<Editor | undefined>(() =>
    seed ? { kind: 'create', memory: seed } : undefined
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
  const skillView = current ? current.view === 'skill' : section === 'skills';
  const before = page.at(-1);
  const options = { retry: false, gcTime: 0 };
  const list = useQuery({
    ...options,
    queryKey: [...base, 'list', before],
    queryFn: ({ signal }) =>
      request<ExperienceList>({ action: 'list', ...(before ? { before } : {}) }, signal),
    enabled: !skillView && !experienceId
  });
  const detail = useQuery({
    ...options,
    queryKey: [...base, 'detail', experienceId],
    queryFn: ({ signal }) =>
      request<ExperienceDetail>({ action: 'detail', id: experienceId }, signal),
    enabled: !skillView && !!experienceId
  });
  const skills = useQuery({
    ...options,
    queryKey: [...base, 'skills'],
    queryFn: ({ signal }) => request<{ items: LibrarySkill[] }>({ action: 'skills' }, signal),
    enabled: (skillView && !selectedSkill) || (!!experienceId && access.sections.includes('skills'))
  });
  const skill = useQuery({
    ...options,
    queryKey: [...base, 'skill', selectedSkill],
    queryFn: ({ signal }) =>
      request<LibrarySkillDetail>({ action: 'skill', name: selectedSkill }, signal),
    enabled: skillView && !!selectedSkill
  });
  const query = skillView ? (selectedSkill ? skill : skills) : experienceId ? detail : list;
  useLayoutEffect(() => {
    if (!query.isSuccess) return;
    if ((skillView && selectedSkill) || (!skillView && experienceId)) heading.current?.focus();
    else if (lastItem.current) {
      Array.from(root.current?.querySelectorAll<HTMLButtonElement>('[data-entry]') ?? [])
        .find((el) => el.dataset.entry === lastItem.current)
        ?.focus();
      lastItem.current = '';
    }
  }, [experienceId, selectedSkill, skillView, query.isSuccess]);
  const source = detail.data;
  const related = skills.data?.items.filter((item) => item.experienceId === experienceId) ?? [];
  function open(view: Destination['view'], key: string) {
    const index = trail.findIndex((item) => item.view === view && item.key === key);
    setTrail(index < 0 ? [...trail, { view, key }] : trail.slice(0, index + 1));
  }
  const parent = trail.at(-2);
  const backLabel = parent
    ? parent.view === 'skill'
      ? '返回 Skill'
      : '返回经验'
    : section === 'skills'
      ? '返回 Skill 列表'
      : '返回经验列表';
  const backAction =
    current &&
    back(backLabel, () => {
      lastItem.current = current.key;
      setTrail(trail.slice(0, -1));
    });
  return (
    <div className="library-experience" ref={root}>
      {backAction}
      {query.isError ? (
        <ContentState
          tone="error"
          title={errorText(query.error)}
          actions={
            <>
              <Button onClick={() => void query.refetch()}>{copy('重试')}</Button>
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
      ) : skillView ? (
        selectedSkill && skill.data ? (
          <article>
            <h2 tabIndex={-1} ref={heading}>
              {skill.data.name}
            </h2>
            {skill.data.body.split('\n', 1)[0]?.trim() !== '# ' + skill.data.description && (
              <p>{skill.data.description}</p>
            )}
            <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{ img: () => null }}>
              {skill.data.body}
            </ReactMarkdown>
            {access.sections.includes('experiences') && skill.data.experienceId && (
              <Button
                variant="outlined"
                onClick={() => open('experience', skill.data!.experienceId!)}
              >
                {copy('查看来源经验')}
              </Button>
            )}
          </article>
        ) : (
          <ul className="library-experience-list">
            {skills.data?.items.map((s) => (
              <li key={s.name}>
                <ListItemButton
                  variant="navigation"
                  data-entry={s.name}
                  onClick={() => open('skill', s.name)}
                >
                  <strong>{s.name}</strong>
                  <span>{s.description}</span>
                </ListItemButton>
              </li>
            ))}
            {!skills.data?.items.length && <li>{copy('暂无 Skill')}</li>}
          </ul>
        )
      ) : !experienceId ? (
        <>
          {access.createExperience && (
            <div className="library-experience-actions">
              <PrimaryActionButton onClick={() => setEditor({ kind: 'create' })}>
                {copy('记录经验')}
              </PrimaryActionButton>
            </div>
          )}
          {list.data?.items.length ? (
            <ul className="library-experience-list">
              {list.data.items.map((x) => (
                <li key={x.id}>
                  <ListItemButton
                    variant="navigation"
                    data-entry={x.id}
                    onClick={() => open('experience', x.id)}
                  >
                    {x.title}
                  </ListItemButton>
                </li>
              ))}
            </ul>
          ) : (
            <ContentState title={copy('暂无经验记录')} />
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
            <h3>{copy('适用场景')}</h3>
            <p>{source.context}</p>
            <h3>{copy('操作步骤')}</h3>
            <p>{source.procedure}</p>
            {access.saveSkill && (
              <PrimaryActionButton onClick={() => setEditor({ kind: 'saveSkill' })}>
                {copy('另存为 Skill')}
              </PrimaryActionButton>
            )}
            {related.map((item) => (
              <Button key={item.name} variant="outlined" onClick={() => open('skill', item.name)}>
                {copy('查看 Skill')} · {item.name}
              </Button>
            ))}
          </article>
        )
      )}
      {editor && (
        <ExperienceEditor
          editor={editor}
          source={source}
          request={request}
          onClose={() => {
            setEditor(undefined);
            if (editor.kind === 'create' && editor.memory) onCancelSeed();
          }}
          onSaved={(id, name) => {
            setEditor(undefined);
            void client.invalidateQueries({ queryKey: base });
            if (name) open('skill', name);
            else open('experience', id);
          }}
        />
      )}
    </div>
  );
}
