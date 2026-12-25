import { sessionComposer, type ReviewAgent } from '../plugins/sessionComposer';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useMemo, useRef, useState } from 'react';
import { Button } from '@keeco/components/basic/Controls';
import { MultilineInput } from '@keeco/components/basic/TextFields';
import { ApiError } from '@keeco/shared/api';
import { useRemoteSession, useSessionApi } from './SessionAccess';
import { Select } from '@keeco/components/basic';
import { discussionAuthor } from './discussionAuthor';
import type { SessionItemView } from './types';
import type { SessionDiscussionReference } from '@keeco/contracts';

/** A human can answer, correct or add evidence even when the Session has no configured model. */
export function SessionMemberNote({
  sessionId,
  policyRevision,
  ready,
  visibleItems,
  actorId
}: {
  sessionId: string;
  policyRevision: number;
  ready: boolean;
  visibleItems?: Readonly<Record<string, SessionItemView>> | undefined;
  actorId?: string | undefined;
}) {
  const { createSessionDraft, submitSessionInput, getSessionSubmissionStatus } = useSessionApi();
  const remote = useRemoteSession();
  const [agent, setAgent] = useState<ReviewAgent>();
  const [text, setText] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [sent, setSent] = useState(''),
    [seenPolicy, setSeenPolicy] = useState(policyRevision),
    [selection, select] = useState(() => {
      const source = new URLSearchParams(window.location.search).get('reviewInput');
      return source && !remote ? 'review:' + source : '';
    });
  const choices = useMemo(() => {
    const statements = Object.values(visibleItems ?? {})
      .filter((item) => item.sessionId === sessionId)
      .map(discussionAuthor)
      .filter((note) => note !== undefined)
      .sort((a, b) => b.inputSeq - a.inputSeq);
    const superseded = new Set(
      statements.flatMap((note) =>
        note.relation?.kind === 'correction' ? [note.relation.inputId] : []
      )
    );
    return statements.flatMap((note) => {
      if (
        !note.inputId ||
        !note.excerpt ||
        note.relation?.kind === 'review' ||
        superseded.has(note.inputId)
      )
        return [];
      const id = note.inputId;
      const actions: SessionDiscussionReference['kind'][] =
        note.id === actorId ? ['reply', 'correction'] : ['reply'];
      if (!remote) actions.push('review');
      return actions.map((kind) => ({
        value: kind + ':' + id,
        label:
          (kind === 'review'
            ? '委托智能体核对'
            : kind === 'reply'
              ? '回应' + (note.name || '成员')
              : '更正我的发言') +
          ' · ' +
          note.excerpt.slice(0, 52),
        reference: { kind, inputId: id },
        excerpt: note.excerpt
      }));
    });
  }, [visibleItems, sessionId, actorId, remote]);
  const selected = choices.find((choice) => choice.value === selection);
  const review = selected?.reference.kind === 'review';
  const selectionKey = JSON.stringify([
    selection,
    review && agent ? [agent.id, agent.installationId, agent.installationRevisionId] : null
  ]);
  const submittedMessage = review
    ? '核对请求已写入会话，可在时间线查看执行情况。'
    : '留言已写入会话。';
  const pending = useRef<{ text: string; policy: number; token: string; selection: string } | null>(
      null
    ),
    lock = useRef(false);
  const publish = async () => {
    if (
      lock.current ||
      !text.trim() ||
      !ready ||
      seenPolicy !== policyRevision ||
      (review && !agent) ||
      (selection && !selected)
    )
      return;
    lock.current = true;
    setBusy(true);
    setError('');
    setSent('');
    try {
      const prior = pending.current;
      if (prior) {
        const status = await getSessionSubmissionStatus(prior.token).catch((e) => {
          if (e instanceof ApiError && e.status === 404) return { status: 'not_found' as const };
          throw e;
        });
        if (status.status === 'accepted') {
          pending.current = null;
          if (prior.text === text.trim() && prior.selection === selectionKey) {
            setText('');
            select('');
            setSent(submittedMessage);
            return;
          }
        } else if (status.status !== 'pending') pending.current = null;
      }
      if (
        !pending.current ||
        pending.current.text !== text.trim() ||
        pending.current.policy !== policyRevision ||
        pending.current.selection !== selectionKey
      ) {
        const draft = await createSessionDraft({ sessionId });
        pending.current = {
          text: text.trim(),
          selection: selectionKey,
          policy: policyRevision,
          token: draft.submissionToken
        };
      }
      const command = pending.current;
      await submitSessionInput({
        sessionId,
        kind: review ? 'advance' : 'context',
        ...(review && agent
          ? {
              agentId: agent.id,
              ...(agent.installationId ? { agentInstallationId: agent.installationId } : {}),
              ...(agent.installationRevisionId
                ? { agentInstallationRevisionId: agent.installationRevisionId }
                : {}),
              executionOptions: { taskMode: 'ask' as const, approvalMode: 'always_ask' as const }
            }
          : {}),
        submissionToken: command.token,
        text: command.text,
        attachmentVersionIds: [],
        discussionPolicyRevision: command.policy,
        ...(selected ? { discussionReference: selected.reference } : {})
      });
      pending.current = null;
      setText('');
      select('');
      setSent(submittedMessage);
    } catch (e) {
      setError(e instanceof Error ? e.message : '发言回执尚未确认，请重试核对。');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  return (
    <form
      className="sess-member-note"
      onSubmit={(e) => {
        e.preventDefault();
        void publish();
      }}
    >
      {(choices.length > 0 || selection) && (
        <>
          <Select
            className="sess-member-note-select"
            aria-label="关联发言"
            placeholder="回应或更正已有发言"
            allowClear
            disabled={busy}
            value={selection || undefined}
            onChange={(value) => {
              select(value ?? '');
              setSent('');
            }}
            options={choices.map(({ label, value }) => ({ label, value }))}
          />
          {selected && <blockquote>{selected.excerpt}</blockquote>}
          {selection && !selected && (
            <StatusNotice as="p" tone="error" role="alert">
              所选发言已变化，请重新选择。
            </StatusNotice>
          )}
        </>
      )}
      {review && sessionComposer.ReviewerPicker && (
        <sessionComposer.ReviewerPicker
          agent={agent}
          onSelect={(next) => {
            setAgent(next);
            setSent('');
          }}
          disabled={busy}
        />
      )}
      <label>
        {review ? '请智能体核对什么' : '给会话参与方留言'}
        <MultilineInput
          value={text}
          maxLength={2000}
          disabled={busy}
          onChange={(e) => {
            if (!text.trim()) setSeenPolicy(policyRevision);
            setText(e.target.value);
            setSent('');
          }}
        />
      </label>
      {ready && text.trim() && seenPolicy !== policyRevision && (
        <Button htmlType="button" onClick={() => setSeenPolicy(policyRevision)}>
          已核对更新后的参与方
        </Button>
      )}
      <Button
        type="primary"
        htmlType="submit"
        disabled={
          !text.trim() ||
          busy ||
          !ready ||
          seenPolicy !== policyRevision ||
          (review && !agent) ||
          (!!selection && !selected)
        }
      >
        {review ? '委托核对这条发言' : '以我的身份留言'}
      </Button>
      {sent && (
        <StatusNotice as="p" tone="info" role="status">
          {sent}
        </StatusNotice>
      )}
      {error && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
    </form>
  );
}
