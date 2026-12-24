import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { Check, ChevronRight, MessageCircle, ShieldAlert, ShieldCheck } from 'lucide-react';
import type {
  CollaborationApprovalHistoryView,
  CollaborationInputHistoryView,
  CollaborationRunApprovalRequestView,
  CollaborationRunInputRequestView,
  CollaborationRunInputResultView,
  HumanInputResult
} from '@keeco/shared/api';
import { sessionMessages } from '../plugins/sessionMessages';
import { AgentApprovalCard } from './AgentApprovalCard';
import { AgentInputRequestCard } from './AgentInputRequestCard';
import { CollaborationMessageTime } from './CollaborationMessageTime';
import type { ApprovalDecisionAction } from './agentComposerContext';
import type {
  CollaborationInteractionDisplayState,
  CollaborationPrimaryItem
} from './collaborationPrimaryProjection';
import './CollaborationInteractionMessage.css';

/**
 * One human interaction as an independent chat-body item. The card carries
 * its own durable identity; pending states render the existing interactive
 * cards, settled states render readonly history that survives refreshes.
 * Card-local draft/submitting/error state stays with the owning page.
 */
export function CollaborationInteractionMessage({
  item,
  agentName,
  goalTitle,
  goalOutcome,
  approvalPlanSteps,
  value = '',
  inputProgress,
  pending = false,
  error,
  onChange,
  onInputSubmit,
  onInputSubmitAnswer,
  onInputResult,
  onDecide
}: {
  item: Extract<CollaborationPrimaryItem, { kind: 'interaction' }>;
  agentName?: string;
  goalTitle?: string;
  goalOutcome?: string;
  approvalPlanSteps?: Parameters<typeof AgentApprovalCard>[0]['steps'];
  value?: string;
  inputProgress?: { step: number; total: number };
  pending?: boolean;
  error?: string;
  onChange?: (value: string) => void;
  onInputSubmit?: () => void;
  onInputSubmitAnswer?: (answer: string) => void;
  onInputResult?: (answer: string, result: HumanInputResult) => void;
  onDecide?: (action: ApprovalDecisionAction, approved: boolean) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const who = agentName?.trim() || '智能体';
  return (
    <section
      className="collaboration-interaction-message"
      aria-label={
        item.interactionKind === 'approval'
          ? interfaceCopy('授权卡片')
          : interfaceCopy('信息收集卡片')
      }
      data-interaction-kind={item.interactionKind}
      data-interaction-state={item.state}
      data-interaction-id={item.interactionId}
    >
      {item.interactionKind === 'approval' ? (
        <ApprovedInteractionBody
          item={item}
          pending={pending}
          error={error}
          goalTitle={goalTitle}
          goalOutcome={goalOutcome}
          approvalPlanSteps={approvalPlanSteps}
          onDecide={onDecide}
        />
      ) : (
        <InputInteractionBody
          item={item}
          who={who}
          pending={pending}
          error={error}
          value={value}
          inputProgress={inputProgress}
          onChange={onChange}
          onInputSubmit={onInputSubmit}
          onInputSubmitAnswer={onInputSubmitAnswer}
          onInputResult={onInputResult}
        />
      )}
    </section>
  );
}

function InputInteractionBody({
  item,
  who,
  pending,
  error,
  value,
  inputProgress,
  onChange,
  onInputSubmit,
  onInputSubmitAnswer,
  onInputResult
}: {
  item: Extract<CollaborationPrimaryItem, { kind: 'interaction' }>;
  who: string;
  pending: boolean;
  error?: string;
  value: string;
  inputProgress?: { step: number; total: number };
  onChange?: (value: string) => void;
  onInputSubmit?: () => void;
  onInputSubmitAnswer?: (answer: string) => void;
  onInputResult?: (answer: string, result: import('@keeco/shared/api').HumanInputResult) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  if (item.state === 'pending') {
    const request = item.request as CollaborationRunInputRequestView | undefined;
    if (!request) return null;
    return (
      <>
        <InteractionHeader
          who={request.agentName?.trim() || who}
          kind="input"
          state="pending"
          time={item.createdAt}
        />
        <AgentInputRequestCard
          request={request}
          value={value}
          pending={pending}
          error={error}
          step={inputProgress?.step}
          total={inputProgress?.total}
          onChange={(next) => onChange?.(next)}
          onSubmit={() => onInputSubmit?.()}
          onSubmitAnswer={onInputSubmitAnswer}
          onSubmitResult={onInputResult}
        />
      </>
    );
  }
  if (item.history) {
    return <InputHistoryCard history={item.history} who={who} />;
  }
  if (item.result) {
    return <InputResultCard result={item.result} who={who} state={item.state} />;
  }
  return null;
}

/** Readonly settled input: the original question, the recorded answer, its submitter and time. */
function InputHistoryCard({
  history,
  who
}: {
  history: CollaborationInputHistoryView;
  who: string;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const answered = history.state === 'submitted';
  const parsed = sessionMessages?.parseAskHumanHelpReply(history.answer);
  return (
    <section
      className="collaboration-interaction-history"
      aria-label={interfaceCopy('信息收集结果')}
      data-interaction-id={history.interactionId}
      data-interaction-state={history.state}
    >
      <InteractionHeader
        who={history.agentName?.trim() || who}
        kind="input"
        state={history.state}
        // An answered receipt dates when it was answered; an expired or
        // cancelled one still dates when it was asked rather than dropping time.
        time={answered ? history.answeredAt : history.requestedAt}
      />
      <div className="collaboration-interaction-history-body">
        {parsed && sessionMessages ? (
          <sessionMessages.AskHumanHelpCollectedCard title={parsed.title} items={parsed.items} />
        ) : (
          <>
            {history.prompt ? (
              <p className="collaboration-interaction-question">{history.prompt}</p>
            ) : null}
            {history.options.length ? (
              <ul
                className="collaboration-interaction-options"
                aria-label={interfaceCopy('当时的可选项')}
              >
                {history.options.map((option) => (
                  <li key={option} data-selected={answered && option === history.answer}>
                    {option}
                  </li>
                ))}
              </ul>
            ) : null}
            <p className="collaboration-interaction-answer">{history.answer}</p>
          </>
        )}
      </div>
      {history.answeredBy ? (
        <footer>
          <span>
            {interfaceCopy('回答人')} · {history.answeredBy}
          </span>
        </footer>
      ) : null}
    </section>
  );
}

/** Legacy host input receipt, rendered with the same readonly shape. */
function InputResultCard({
  result,
  who,
  state
}: {
  result: CollaborationRunInputResultView;
  who: string;
  state: CollaborationInteractionDisplayState;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <section
      className="collaboration-interaction-history"
      aria-label={interfaceCopy('信息收集结果')}
      data-interaction-id={result.interactionId}
      data-interaction-state={state}
    >
      <InteractionHeader who={who} kind="input" state={state} time={result.completedAt} />
      <div className="collaboration-interaction-history-body">
        {(() => {
          const parsed =
            sessionMessages?.collectedHumanInputResult(result.prompt, result.result) ??
            sessionMessages?.parseAskHumanHelpReply(result.answer);
          return parsed && sessionMessages ? (
            <sessionMessages.AskHumanHelpCollectedCard title={parsed.title} items={parsed.items} />
          ) : (
            <>
              {result.prompt ? (
                <p className="collaboration-interaction-question">{result.prompt}</p>
              ) : null}
              <p className="collaboration-interaction-answer">{result.answer}</p>
            </>
          );
        })()}
      </div>
    </section>
  );
}

function ApprovedInteractionBody({
  item,
  pending,
  error,
  goalTitle,
  goalOutcome,
  approvalPlanSteps,
  onDecide
}: {
  item: Extract<CollaborationPrimaryItem, { kind: 'interaction' }>;
  pending: boolean;
  error?: string;
  goalTitle?: string;
  goalOutcome?: string;
  approvalPlanSteps?: Parameters<typeof AgentApprovalCard>[0]['steps'];
  onDecide?: (action: ApprovalDecisionAction, approved: boolean) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  if (item.state === 'pending') {
    const request = item.request as CollaborationRunApprovalRequestView | undefined;
    if (!request || !onDecide) return null;
    return (
      <AgentApprovalCard
        request={request}
        pending={pending}
        error={error}
        goalTitle={goalTitle}
        goalOutcome={goalOutcome}
        steps={approvalPlanSteps}
        onDecide={onDecide}
      />
    );
  }
  if (!item.decision) return null;
  return <ApprovalHistoryCard decision={item.decision} />;
}

/** Readonly decided approval: the exact ask that was answered plus the decision facts. */
function ApprovalHistoryCard({ decision }: { decision: CollaborationApprovalHistoryView }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const details = decision.details ?? [];
  return (
    <section
      className="collaboration-interaction-history is-approval"
      aria-label={interfaceCopy('授权决定记录')}
      data-interaction-id={decision.interactionId}
      data-interaction-state={decision.status}
    >
      <header className="collaboration-interaction-history-heading">
        <ShieldCheck size={16} aria-hidden />
        <div>
          <p className="collaboration-interaction-history-eyebrow">
            {decision.scope === 'run' && !decision.review
              ? interfaceCopy('运行授权 · 已处理')
              : interfaceCopy('操作授权 · 已处理')}
          </p>
          <h4>{decision.title}</h4>
          {decision.description && decision.description !== decision.title ? (
            <p>{decision.description}</p>
          ) : null}
        </div>
        <span
          className={`collaboration-interaction-decision is-${decision.status}`}
          data-approved={decision.approved}
        >
          {decision.status === 'approved' ? interfaceCopy('已批准') : interfaceCopy('已拒绝')}
        </span>
      </header>
      {decision.review ? (
        <Disclosure className="collaboration-interaction-review">
          <Disclosure.Summary>
            <ChevronRight size={13} aria-hidden />
            {interfaceCopy('查看当时的具体变更')}
          </Disclosure.Summary>
          <p>
            {decision.review.operation}
            {decision.review.target ? ` · ${decision.review.target}` : ''}
          </p>
          {decision.review.preview ? <pre>{decision.review.preview}</pre> : null}
          {decision.review.previewTruncated ? (
            // The pending card notes a clipped preview; the settled history must
            // not present it as complete.
            <p className="collaboration-interaction-review-truncated">
              {interfaceCopy('预览已截断。')}
            </p>
          ) : null}
        </Disclosure>
      ) : null}
      {decision.risk ? (
        // The pending card names 操作影响 from request.risk; the settled history
        // must keep the same impact instead of dropping it.
        <p className="collaboration-interaction-history-risk">
          <span>{interfaceCopy('操作影响')}</span>
          {decision.risk}
        </p>
      ) : null}
      {details.length ? (
        <dl className="collaboration-interaction-history-facts">
          {details.map((detail) => (
            <div key={detail.label + detail.value}>
              <dt>{detail.label}</dt>
              <dd>{detail.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      <footer>
        {decision.decidedBy?.trim() ? (
          <span>
            {interfaceCopy('决定人')} · {decision.decidedBy}
          </span>
        ) : null}
        {decision.decidedAt ? (
          <time dateTime={decision.decidedAt}>
            {new Date(decision.decidedAt).toLocaleString(interfaceLocale(), { hour12: false })}
          </time>
        ) : null}
        {decision.status === 'approved' ? (
          <span className="collaboration-interaction-note">
            <Check size={12} aria-hidden />
            {interfaceCopy('批准仅确认本次操作，执行结果以实际发生为准。')}
          </span>
        ) : null}
      </footer>
    </section>
  );
}

function InteractionHeader({
  who,
  kind,
  state,
  time
}: {
  who: string;
  kind: 'input' | 'approval';
  state: CollaborationInteractionDisplayState;
  time?: string;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const label =
    kind === 'input' ? (state === 'pending' ? '需要补充信息' : '信息收集结果') : '需要你的授权';
  return (
    <header className="collaboration-interaction-heading">
      {kind === 'input' ? (
        <MessageCircle size={15} aria-hidden />
      ) : (
        <ShieldAlert size={15} aria-hidden />
      )}
      <strong>{who}</strong>
      <span>{label}</span>
      <CollaborationMessageTime value={time} />
    </header>
  );
}
