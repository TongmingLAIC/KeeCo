import { useEffect, useRef, useState } from 'react';
import { productMeasurements } from '@keeco/shared/telemetry/product';
import { Link } from 'react-router-dom';
import { ArrowUpRight, CalendarDays, CircleHelp, ShieldCheck } from 'lucide-react';
import { Button, Modal } from '@keeco/components/basic';
import { ReviewContent } from '@keeco/components/basic/ReviewContent';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import {
  answerSessionQuestions,
  decideRunApproval,
  respondConnectionRequest
} from '../session/sessionApi';
import { SessionConnectionRequiredCard } from '@keeco/shared/pluginUI/workspaceConnections';
import { ConnectionPluginSetup } from '../session/SessionPluginSetup';
import type { ConnectionInteractionView } from '@keeco/contracts';
import InteractionDock from '../genui/InteractionDock';
import type { HomeTodo } from './homeDashboardData';

export function HomeAttentionCard({
  todo,
  onChanged,
  preview = false
}: {
  todo: HomeTodo;
  preview?: boolean;
  onChanged: () => Promise<unknown>;
}) {
  useInterfaceLanguage();
  const [answerOpen, setAnswerOpen] = useState(false);
  const answerButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const approval = todo.approval;
    if (approval)
      productMeasurements.begin(
        'approval',
        `${approval.runId}:${approval.callId}:${approval.requestDigest}`,
        approval.runId
      );
    for (const question of todo.questions ?? (todo.question ? [todo.question] : [])) {
      const id = (question.payload as { questionId?: string } | null)?.questionId;
      if (id)
        productMeasurements.begin(
          'question',
          id,
          (question.payload as { askedByRun?: string } | null)?.askedByRun
        );
    }
  }, [todo]);
  const Icon =
    todo.display?.icon === 'calendar'
      ? CalendarDays
      : {
          approval: ShieldCheck,
          question: CircleHelp,
          connection: ShieldCheck
        }[todo.kind];
  const label =
    todo.display?.label ??
    {
      approval: '授权审批',
      question: '智能体提问',
      connection: '服务连接'
    }[todo.kind];
  const source =
    `/session/${encodeURIComponent(todo.sessionId)}` +
    (todo.connection ? '' : `?highlightItem=${encodeURIComponent(todo.itemId)}`);
  const decide = async (decision: 'approved' | 'rejected' | 'task', offerDigest?: string) => {
    const request = todo.approval;
    if (!request) throw new Error(interfaceCopy('授权请求已失效，请刷新后重试'));
    if (decision !== 'rejected' && request.more > 0 && !request.fileContent && !todo.approvalInput)
      throw new Error(interfaceCopy('完整请求无法读取，请刷新后重试'));
    const result = await decideRunApproval(request.runId, request.callId, {
      requestDigest: request.requestDigest,
      decision,
      ...(offerDigest ? { offerDigest } : {})
    });
    if (['stale', 'conflict'].includes(result.outcome))
      throw new Error(interfaceCopy('授权请求已变化，请刷新后重新核对'));
    productMeasurements.handled(
      'approval',
      `${request.runId}:${request.callId}:${request.requestDigest}`
    );
  };
  const facts = todo.display?.facts.map((fact) => (
    <p key={fact.label} className="home-approval-destination">
      {interfaceCopy(fact.label)}{' '}
      {'text' in fact ? (
        fact.text
      ) : (
        <>
          {new Date(fact.from).toLocaleString(interfaceLocale())} —{' '}
          {new Date(fact.to).toLocaleTimeString(interfaceLocale(), {
            hour: '2-digit',
            minute: '2-digit'
          })}
        </>
      )}
    </p>
  ));
  if (preview)
    return (
      <article className="home-attention-preview" aria-label={todo.title || interfaceCopy(label)}>
        <div>
          <strong>{todo.title || interfaceCopy(label)}</strong>
          <p>
            {interfaceCopy(label)}
            {todo.description ? ` · ${todo.description}` : ''}
          </p>
        </div>
        <Link to={source}>
          {interfaceCopy(todo.approval || todo.connection ? '查看请求' : '查看详情')}
        </Link>
      </article>
    );
  if (todo.connection)
    return (
      <HomeConnectionAttention
        todo={todo}
        request={todo.connection}
        source={source}
        onChanged={onChanged}
      />
    );
  if (todo.approval)
    return (
      <article
        className={`home-attention-card home-attention-approval home-pending-${todo.display?.icon ?? todo.kind}`}
        aria-label={todo.title}
        onClickCapture={(event) => {
          if (event.target instanceof Element && event.target.closest('a,button'))
            productMeasurements.begin('attention', todo.itemId);
        }}
      >
        {facts}
        {(todo.approval.more > 0 || todo.approval.changes.some((change) => change.includes('…'))) &&
          !todo.approval.fileContent &&
          todo.approvalInput && (
            <ReviewContent
              label={interfaceCopy('完整请求')}
              sections={[{ content: todo.approvalInput }]}
            />
          )}
        <InteractionDock
          presentation="inline"
          questions={[]}
          approvals={[todo.approval]}
          onAnswer={async () => {}}
          onDecideApproval={async (_, decision, offerDigest) => {
            await decide(decision, offerDigest);
            productMeasurements.handled('attention', todo.itemId);
            await onChanged();
          }}
        />
        <Link className="home-pending-source" to={source}>
          {interfaceCopy('来源')}：{todo.sessionTitle || interfaceCopy('未命名会话')}{' '}
          <ArrowUpRight size={13} aria-hidden />
        </Link>
        {todo.sourceQuote && <blockquote>“{todo.sourceQuote}”</blockquote>}
      </article>
    );
  return (
    <article
      className={`home-attention-card home-pending-${todo.display?.icon ?? todo.kind}`}
      aria-label={todo.title || interfaceCopy(label)}
      onClickCapture={(event) => {
        if (event.target instanceof Element && event.target.closest('a,button'))
          productMeasurements.begin('attention', todo.itemId);
      }}
    >
      <span className="home-pending-icon">
        <Icon size={23} aria-hidden />
      </span>
      <div className="home-pending-content">
        <span className="home-pending-state">{interfaceCopy(label)}</span>
        <strong>{todo.title || interfaceCopy('等待答复')}</strong>
        {facts}
        {todo.description && <p>{todo.description}</p>}
        <Link className="home-pending-source" to={source}>
          {interfaceCopy('来源')}：{todo.sessionTitle || interfaceCopy('未命名会话')}{' '}
          <ArrowUpRight size={13} aria-hidden />
        </Link>
      </div>
      <div className="home-attention-actions">
        {todo.kind === 'question' &&
          (todo.question ? (
            <Button ref={answerButton} color="primary" onClick={() => setAnswerOpen(true)}>
              {interfaceCopy('去回答')}
            </Button>
          ) : (
            <Link to={source}>{interfaceCopy('去回答')}</Link>
          ))}
      </div>
      {todo.question && (
        <Modal
          title={interfaceCopy('回答问题')}
          open={answerOpen}
          footer={null}
          overlaySize="standard"
          onCancel={() => setAnswerOpen(false)}
          afterClose={() => answerButton.current?.focus()}
        >
          <InteractionDock
            questions={todo.questions ?? [todo.question]}
            approvals={[]}
            onDecideApproval={async () => {}}
            onAnswer={async (answers) => {
              const payload = answers.map(({ item, answer }) => ({
                questionId: (item.payload as { questionId?: string }).questionId,
                answer
              }));
              if (payload.some((answer) => !answer.questionId))
                throw new Error(interfaceCopy('问题已失效，请刷新后重试'));
              await answerSessionQuestions(
                todo.sessionId,
                payload as { questionId: string; answer: string }[]
              );
              productMeasurements.handled('attention', todo.itemId);
              await onChanged();
              setAnswerOpen(false);
            }}
          />
        </Modal>
      )}
    </article>
  );
}

function HomeConnectionAttention({
  todo,
  request,
  source,
  onChanged
}: {
  todo: HomeTodo;
  request: ConnectionInteractionView;
  source: string;
  onChanged: () => Promise<unknown>;
}) {
  const [selected, setSelected] = useState<string>();
  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  useEffect(() => {
    setSelected(undefined);
    setConnected(false);
    setError('');
  }, [request.id, request.requestDigest]);
  return (
    <article className="home-attention-card home-attention-approval" aria-label={todo.title}>
      <ConnectionPluginSetup request={request}>
        {(pluginStep) => (
          <SessionConnectionRequiredCard
            pluginStep={pluginStep}
            request={request}
            selectedConnectionId={selected}
            selectedConnected={connected}
            busy={busy}
            error={error}
            onSelect={(id, fresh) => {
              setSelected(id);
              setConnected(fresh === true);
            }}
            onRespond={async (response) => {
              if (pending.current) return;
              pending.current = true;
              setBusy(true);
              setError('');
              try {
                const result = await respondConnectionRequest(request.runId, request.id, {
                  requestDigest: request.requestDigest,
                  expectedRevision: request.revision,
                  response
                });
                if (!result.ok) throw new Error(result.reason);
                if (
                  result.interaction.id !== request.id ||
                  result.interaction.runId !== request.runId ||
                  result.interaction.requestDigest !== request.requestDigest
                )
                  throw new Error(interfaceCopy('连接答复无效，请刷新后重试'));
                await onChanged();
              } catch (cause) {
                setError(
                  cause instanceof Error ? cause.message : interfaceCopy('操作失败，请重试')
                );
              } finally {
                pending.current = false;
                setBusy(false);
              }
            }}
          />
        )}
      </ConnectionPluginSetup>
      <Link className="home-pending-source" to={source}>
        {interfaceCopy('来源')}：{todo.sessionTitle || interfaceCopy('未命名会话')}{' '}
        <ArrowUpRight size={13} aria-hidden />
      </Link>
    </article>
  );
}
