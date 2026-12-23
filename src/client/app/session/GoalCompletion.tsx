import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import './GoalCompletion.css';
import type { SessionGoalCompletion } from '@keeco/contracts';

export function GoalCompletion({ completion }: { completion?: SessionGoalCompletion | null }) {
  if (!completion) return null;
  if (completion.kind === 'user_confirmed')
    return <p className="sess-goal-completion">用户已确认目标完成。</p>;
  return (
    <div className="sess-goal-completion">
      <p>{completion.report.summary}</p>
      {completion.reviewDecisionId && <p>{interfaceCopy('会话模型已独立复核结果和证据。')}</p>}
      <Disclosure>
        <Disclosure.Summary>
          查看完成依据（{completion.report.criteria.length} 项）
        </Disclosure.Summary>
        <p>智能体依据本轮 {completion.evidence.length} 条执行记录报告完成。</p>
        {completion.report.criteria.some((criterion) => criterion.purpose === 'observation') && (
          <p>观察记录说明当时的结果，不代表修复验证通过。</p>
        )}
        <ol>
          {completion.report.criteria.map((criterion, index) => (
            <li key={index}>
              {criterion.purpose === 'observation' && <span>观察记录：</span>}
              {criterion.requirement}
            </li>
          ))}
        </ol>
      </Disclosure>
    </div>
  );
}
