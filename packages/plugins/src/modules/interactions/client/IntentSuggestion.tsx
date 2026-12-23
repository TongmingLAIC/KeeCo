import type { ProjectDirectory } from '@keeco/shared/pluginUI/workspaceDirectory';
import { optionalWorkspaceService } from '@keeco/shared/pluginUI/workspaceServices';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { TextInput, MultilineInput } from '@keeco/components/basic/TextFields';
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { IntentSuggestionView, IntentResolveInput, IntentDestination } from '@keeco/contracts';
import { apiCommand, apiGet } from '@keeco/shared/api';
import './intentSuggestion.css';

const projects = optionalWorkspaceService<ProjectDirectory>('project.directory');

export function intentDestinationHref(destination: IntentDestination): string {
  if (destination.kind === 'project' && destination.id && projects)
    return projects.projectHref(destination.id);
  if (destination.kind === 'session' && destination.id)
    return '/session/' + encodeURIComponent(destination.id);
  if (destination.kind === 'session_draft') {
    if (!destination.projectId) return '/session';
    if (projects) return projects.projectHref(destination.projectId) + '&compose=1';
  }
  throw new Error('目标已不可用');
}
const headings = {
  new_session: '在新对话中继续',
  new_project: '创建一个项目',
  open_project: '打开已有项目',
  open_session: '继续已有对话'
};

/** Navigation is exclusively inside the human click handler, never a read/refresh effect. */
export default function IntentSuggestion({ suggestionId }: { suggestionId: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const navigate = useNavigate();
  const [view, setView] = useState<IntentSuggestionView>();
  const [summary, setSummary] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const lock = useRef(false);
  const current = useRef(suggestionId);
  current.current = suggestionId;
  // A failed/uncertain response retries the exact submitted parameters.
  const submitted = useRef<IntentResolveInput | undefined>(undefined);
  useEffect(() => {
    let active = true;
    void apiGet<{ suggestion: IntentSuggestionView }>(
      '/api/v1/intent-suggestions/' + encodeURIComponent(suggestionId)
    )
      .then(({ suggestion }) => {
        if (!active) return;
        setView(suggestion);
        setSummary(suggestion.selection?.summary ?? suggestion.summary);
        setName(suggestion.selection?.name ?? suggestion.name);
        setDescription(suggestion.selection?.description ?? suggestion.description);
        submitted.current = suggestion.selection;
        setError('');
      })
      .catch((cause) => {
        if (active) setError(cause instanceof Error ? cause.message : '建议暂时不可用。');
      });
    return () => {
      active = false;
    };
  }, [suggestionId, reload]);
  const choose = async (candidate: number) => {
    if (
      !view ||
      lock.current ||
      (!projects &&
        (view.kind === 'new_project' ||
          view.kind === 'open_project' ||
          view.candidates[candidate]?.projectId))
    )
      return;
    lock.current = true;
    setBusy(true);
    setError('');
    const selection = submitted.current ?? {
      candidate,
      summary: view.candidates[candidate]?.shared || view.kind === 'open_project' ? '' : summary,
      ...(view.kind === 'new_project' ? { name, description } : {})
    };
    submitted.current = selection;
    try {
      const { destination } = await apiCommand<{ destination: IntentDestination }>(
        '/api/v1/intent-suggestions/' + encodeURIComponent(suggestionId) + '/resolve',
        selection
      );
      if (current.current !== suggestionId) return;
      setView({ ...view, status: 'resolved', selection, destination });
      if (view.kind === 'new_project') projects?.announceProjectsChanged();
      // The existing composer appends a launch draft; it never replaces or sends it.
      navigate(intentDestinationHref(destination), {
        state: { launchPrompt: destination.summary }
      });
    } catch (cause) {
      if (current.current === suggestionId)
        setError(cause instanceof Error ? cause.message : '结果尚待确认，可重试原操作。');
    } finally {
      lock.current = false;
      if (current.current === suggestionId) setBusy(false);
    }
  };
  if (!view)
    return (
      <section className="intent-suggestion" aria-label={interfaceCopy('去向建议')}>
        <StatusNotice as="p" tone={error ? 'error' : 'loading'} role={error ? 'alert' : 'status'}>
          {error || interfaceCopy('正在读取建议…')}
        </StatusNotice>
        {error && (
          <ControlButton onClick={() => setReload((v) => v + 1)}>
            {interfaceCopy('重新读取')}
          </ControlButton>
        )}
      </section>
    );
  const expired = view.status === 'suggested' && Date.parse(view.expiresAt) <= Date.now();
  const locked = busy || !!submitted.current || view.status !== 'suggested';
  return (
    <section className="intent-suggestion" aria-label={interfaceCopy('去向建议')}>
      <strong>{headings[view.kind]}</strong>
      {view.kind === 'new_project' && (
        <>
          <label>
            {interfaceCopy('项目名称')}
            <TextInput
              value={name}
              maxLength={120}
              disabled={locked}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label>
            {interfaceCopy('项目说明')}
            <MultilineInput
              value={description}
              maxLength={2000}
              disabled={locked}
              onChange={(e) => setDescription(e.target.value)}
            />
          </label>
        </>
      )}
      {(view.kind === 'new_session' || view.kind === 'open_session') &&
        view.candidates.some((c) => !c.shared) && (
          <label>
            {interfaceCopy('带入的摘要')}
            <MultilineInput
              value={summary}
              maxLength={2000}
              disabled={locked}
              onChange={(e) => setSummary(e.target.value)}
            />
          </label>
        )}
      <p>
        {view.kind === 'new_project'
          ? interfaceCopy('点击后创建并打开项目，不会启动任务。')
          : view.kind === 'open_project'
            ? interfaceCopy('点击后打开项目，不会创建或发送对话。')
            : interfaceCopy('点击后打开对话入口，摘要仍可编辑，不会自动发送。')}
      </p>
      {!view.candidates.length && (
        <p>{interfaceCopy('没有找到可访问的匹配项，请在对话中补充名称。')}</p>
      )}
      <div className="intent-suggestion-actions">
        {view.candidates.map((candidate, index) => (
          <div key={candidate.id ?? candidate.projectId ?? index}>
            <ControlButton
              disabled={
                busy ||
                (!projects &&
                  (view.kind === 'new_project' ||
                    view.kind === 'open_project' ||
                    !!candidate.projectId)) ||
                expired ||
                (!!submitted.current && submitted.current.candidate !== index) ||
                (view.kind === 'new_project' && !name.trim())
              }
              onClick={() => void choose(index)}
            >
              {view.status === 'resolved'
                ? interfaceCopy('打开')
                : view.kind === 'new_project'
                  ? interfaceCopy('创建并打开')
                  : view.kind === 'new_session'
                    ? interfaceCopy('打开新对话')
                    : interfaceCopy('打开')}{' '}
              · {view.kind === 'new_project' ? name : candidate.title}
            </ControlButton>
            {candidate.shared && <small>{interfaceCopy('共享会话，不带入私人摘要')}</small>}
          </div>
        ))}
      </div>
      {expired && <p>{interfaceCopy('建议已过期，请在对话中重新生成。')}</p>}
      {error && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
    </section>
  );
}
