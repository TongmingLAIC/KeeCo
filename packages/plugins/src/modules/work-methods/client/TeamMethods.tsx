import './WorkMethods.css';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { MemoryPage, type MemoryDocumentBlocks } from '@keeco/shared/pluginUI/memoryDocument';
import type { ListMemoryScopes } from '@keeco/shared/pluginUI/workspaceDirectory';
import { optionalWorkspaceService } from '@keeco/shared/pluginUI/workspaceServices';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { Button, IconButton, MultilineInput, TextInput } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { ArrowLeft, Pencil, Plus, Trash2 } from 'lucide-react';
import { memoryMethods, type MethodBlock as Block } from '@keeco/shared/pluginUI/memoryMethods';

export type TeamMethodDraft = {
  original?: Block;
  remove?: boolean;
  name: string;
  scenes: string;
  steps: string;
};

function teamMemoryView(text: string, keyword: string) {
  const blocks = memoryMethods?.teamMethodBlocks(text) ?? [];
  let body = '';
  let from = 0;
  for (const block of blocks) {
    body += text.slice(from, block.start);
    from = block.end;
  }
  return {
    body: body + text.slice(from),
    methods: blocks.filter(({ name, scenes, steps }) =>
      [name, ...scenes, steps].some((field) => field.toLocaleLowerCase().includes(keyword))
    )
  };
}

function patchTeamMethod(text: string, draft: TeamMethodDraft) {
  if (!memoryMethods) return;
  const { teamMethodBlock, splitScenes } = memoryMethods;
  const { original, remove, name, scenes, steps } = draft;
  const block = remove
    ? ''
    : teamMethodBlock({
        name,
        scenes: splitScenes(scenes),
        steps,
        professional: original?.professional ?? false
      });
  if (!remove && !block) return;
  const result = original
    ? text.slice(0, original.start) + block + text.slice(original.end)
    : text + (text && !text.endsWith('\n\n') ? (text.endsWith('\n') ? '\n' : '\n\n') : '') + block;
  if (result.length <= 1_000_000) return result;
}

// A concurrent edit may move the source range. Never reuse its old offsets against a new revision.
function rebaseTeamMethod(draft: TeamMethodDraft, text: string, latest: string) {
  const { original } = draft;
  if (!original) return draft;
  const previous = text.slice(original.start, original.end);
  if (text.indexOf(previous) !== text.lastIndexOf(previous)) return;
  if (!memoryMethods) return;
  const matches = memoryMethods
    .teamMethodBlocks(latest)
    .filter((block) => latest.slice(block.start, block.end) === previous);
  if (matches.length === 1) return { ...draft, original: matches[0]! };
}

function TeamMethods({
  methods,
  active,
  edit
}: {
  methods: Block[];
  active: boolean;
  edit: (draft: TeamMethodDraft) => void;
}) {
  if (!active && !methods.length) return null;
  return (
    <section className="memory-team-methods" aria-label={copy('团队工作方法')}>
      <div className="memory-content-head">
        <h2>{copy('团队工作方法')}</h2>
        {active && (
          <Button
            icon={<Plus size={16} />}
            onClick={() => edit({ name: '', scenes: '', steps: '' })}
          >
            {copy('添加工作方法')}
          </Button>
        )}
      </div>
      {methods.map((original) => {
        const { name, scenes, steps, start } = original;
        const draft = { original, name, scenes: scenes.join('、'), steps };
        return (
          <article key={start}>
            <header>
              <h3>{name}</h3>
              {active && (
                <>
                  <IconButton
                    label={copy('编辑{{v0}}', { v0: name })}
                    icon={<Pencil size={16} />}
                    onClick={() => edit(draft)}
                  />
                  <IconButton
                    label={copy('移除工作方法「{{v0}}」', { v0: name })}
                    icon={<Trash2 size={16} />}
                    onClick={() => edit({ ...draft, remove: true })}
                  />
                </>
              )}
            </header>
            <p className="memory-muted">{scenes.join(' · ')}</p>
            <p>{steps}</p>
          </article>
        );
      })}
    </section>
  );
}

export function TeamMethodFields({
  value,
  disabled,
  invalid,
  change
}: {
  value: TeamMethodDraft;
  disabled: boolean;
  invalid: boolean;
  change: (draft: TeamMethodDraft) => void;
}) {
  const { name, scenes, steps } = value;
  if (value.remove) return <p>{copy('从团队记忆中移除「{{v0}}」？', { v0: name })}</p>;
  return (
    <>
      <label>
        {copy('标题')}
        <TextInput
          autoFocus
          maxLength={64}
          disabled={disabled}
          value={name}
          onChange={(e) => change({ ...value, name: e.target.value })}
        />
      </label>
      <label>
        {copy('适用场景')}
        <TextInput
          disabled={disabled}
          value={scenes}
          placeholder={copy('例如，试点复盘、交接检查')}
          onChange={(e) => change({ ...value, scenes: e.target.value })}
        />
      </label>
      <label>
        {copy('具体做法')}
        <MultilineInput
          rows={5}
          maxLength={8000}
          disabled={disabled}
          value={steps}
          onChange={(e) => change({ ...value, steps: e.target.value })}
        />
      </label>
      {invalid && name.trim() && scenes.trim() && steps.trim() && (
        <StatusNotice as="p" tone="error" role="alert">
          {copy(
            '最多 8 个场景，每个限 80 字。方法总长不超过 8000 字，请勿单独一行写 ::: 或 :::keeco-method。'
          )}
        </StatusNotice>
      )}
    </>
  );
}

const blocks: MemoryDocumentBlocks<TeamMethodDraft> = {
  render(text, keyword, active, edit) {
    const { body, methods } = teamMemoryView(text, keyword);
    return {
      body,
      matched: !!methods.length,
      content: <TeamMethods methods={methods} active={active} edit={edit} />
    };
  },
  patch: patchTeamMethod,
  rebase: rebaseTeamMethod,
  title: ({ remove, original }) =>
    copy(remove ? '移除工作方法' : original ? '编辑工作方法' : '添加工作方法'),
  fields: (value, disabled, invalid, change) => (
    <TeamMethodFields value={value} disabled={disabled} invalid={invalid} change={change} />
  ),
  conflict: (rebased) =>
    copy(
      rebased
        ? '可在最新版本中保留这次方法修改。'
        : '这条方法已经变化，请保留草稿并重新打开团队记忆。'
    )
};

const listScopes = optionalWorkspaceService<ListMemoryScopes>('memory.scopes');
export function TeamWorkspace() {
  const { user } = useAuth();
  const owner = authSubjectId(user);
  const scopes = useQuery({
    queryKey: ['memory-scopes', user?.tenantId, owner],
    queryFn: listScopes ? ({ signal }) => listScopes({ signal }) : undefined,
    enabled: !!listScopes && !!owner && !!MemoryPage && !!memoryMethods,
    select: (items) => items.filter(({ kind }) => kind === 'team')
  });
  return (
    <>
      <Link to="/market/methods" className="work-method-link">
        <ArrowLeft size={15} aria-hidden />
        {copy('工作方法库')}
      </Link>
      {listScopes && MemoryPage && memoryMethods ? (
        <MemoryPage
          inPlugin
          scopes={scopes}
          blocks={blocks}
          href={(_, id) =>
            '/market/methods?section=team' + (id ? '&scope=' + encodeURIComponent(id) : '')
          }
        />
      ) : (
        <div role="status">{copy('当前入口不可用。')}</div>
      )}
    </>
  );
}
