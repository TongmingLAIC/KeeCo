import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { PrimaryActionButton } from '@keeco/components/basic';
import { ReviewContent } from '@keeco/components/basic/ReviewContent';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { LoaderCircle, ShieldCheck, ShieldAlert } from 'lucide-react';
import type { AgentApprovalRequest, ApprovalDecisionAction } from './agentComposerContext';
import {
  approvalFactDetails,
  approvalPlanItems,
  approvalRiskTone,
  readableApprovalTitle,
  type ApprovalPlanStep
} from './approvalDisplay';
import './AgentApprovalCard.css';

export function AgentApprovalCard({
  request,
  pending,
  error,
  goalTitle,
  goalOutcome,
  steps,
  onDecide
}: {
  request: AgentApprovalRequest;
  pending: boolean;
  error?: string;
  goalTitle?: string;
  goalOutcome?: string;
  steps?: ApprovalPlanStep[];
  onDecide: (action: ApprovalDecisionAction, approved: boolean) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const title = readableApprovalTitle(request.title, request.details, goalTitle);
  const hostOperation = request.scope === 'run' && Boolean(request.review);
  const plan = approvalPlanItems(hostOperation ? [] : steps, request.details);
  const details = approvalFactDetails(request.details, plan.length > 0).filter(
    (item) => item.label !== '风险级别'
  );
  const isRun =
    !hostOperation &&
    (request.scope === 'run' || (!request.scope && /开始执行|批准执行本轮/.test(title)));
  const description = (request.description || (isRun ? goalOutcome : '') || '').trim();
  const riskTone = approvalRiskTone(request.details, request.risk);
  const riskLevel = request.details.find((item) => item.label === '风险级别')?.value;
  const reviewUnavailable =
    request.scope === 'operation' &&
    !request.review &&
    !details.some((item) => !['操作类型', '对象'].includes(item.label));
  return (
    <section
      className="agent-approval-card"
      aria-label={interfaceCopy('需要你的批准')}
      aria-busy={pending}
    >
      <header>
        <ShieldAlert size={20} className="agent-approval-card-icon" aria-hidden />
        <div className="agent-approval-card-heading">
          <div className="agent-approval-card-eyebrow">
            <span>{interfaceCopy('操作授权')}</span>
            {riskLevel ? (
              <span className="agent-approval-risk-level">
                {riskLevel}
                {interfaceCopy('风险')}
              </span>
            ) : null}
          </div>
          <h3>{title}</h3>
          {description && description !== title ? <p>{description}</p> : null}
        </div>
      </header>
      <dl className="agent-approval-card-facts">
        {goalTitle && !hostOperation ? (
          <div>
            <dt>{interfaceCopy('所属任务')}</dt>
            <dd className="agent-approval-card-goal" title={goalTitle}>
              {goalTitle}
            </dd>
          </div>
        ) : null}
        {plan.length ? (
          <div>
            <dt>{interfaceCopy('申请执行者')}</dt>
            <dd>{plan.map((item) => item.agentName).join('、')}</dd>
          </div>
        ) : null}
        {request.review ? (
          <>
            <div>
              <dt>{interfaceCopy('本次操作')}</dt>
              <dd>{request.review.operation}</dd>
            </div>
            {request.review.target ? (
              <div>
                <dt>{interfaceCopy('操作对象')}</dt>
                <dd>{request.review.target}</dd>
              </div>
            ) : null}
          </>
        ) : null}
        {details.map((item) => (
          <div key={item.label + '-' + item.value}>
            <dt>{item.label}</dt>
            <dd>{item.value}</dd>
          </div>
        ))}
      </dl>
      <div className="agent-approval-card-scope">
        <ShieldCheck size={17} aria-hidden />
        <div>
          <strong>
            {isRun ? interfaceCopy('授权范围：仅本轮规划') : interfaceCopy('授权范围：仅本次操作')}
          </strong>
        </div>
      </div>
      {request.risk ? (
        <p className={'agent-approval-card-risk' + (riskTone === 'warn' ? ' is-warn' : '')}>
          <span>{interfaceCopy('操作影响')}</span>
          {request.risk}
        </p>
      ) : null}
      {request.review?.preview ? (
        <ReviewContent
          label={interfaceCopy('调用内容')}
          sections={[{ content: request.review.preview }]}
          notice={request.review.previewTruncated ? interfaceCopy('预览已截断。') : undefined}
        />
      ) : null}
      {reviewUnavailable ? (
        <StatusNotice as="p" tone="warning" className="agent-approval-card-error" role="alert">
          {interfaceCopy('本次调用内容暂时无法读取，请刷新后核对再授权。')}
        </StatusNotice>
      ) : null}
      {error ? (
        <StatusNotice as="p" tone="error" className="agent-approval-card-error" role="alert">
          {error}
        </StatusNotice>
      ) : null}
      <footer>
        <div className="agent-approval-card-actions">
          <ControlButton
            htmlType="button"
            className="agent-approval-card-reject keeco-decision-cancel"
            disabled={pending}
            onClick={() => onDecide(request.reject, false)}
          >
            {isRun ? interfaceCopy('拒绝本轮规划') : interfaceCopy('拒绝本次操作')}
          </ControlButton>
          <PrimaryActionButton
            htmlType="button"
            className="agent-approval-card-approve"
            disabled={pending || reviewUnavailable}
            onClick={() => onDecide(request.approve, true)}
          >
            {pending ? (
              <LoaderCircle className="agent-home-spin" size={15} aria-hidden />
            ) : (
              <ShieldCheck size={15} aria-hidden />
            )}
            {pending
              ? interfaceCopy('正在提交决定…')
              : isRun
                ? interfaceCopy('批准本轮规划')
                : interfaceCopy('仅允许本次操作')}
          </PrimaryActionButton>
        </div>
      </footer>
    </section>
  );
}
