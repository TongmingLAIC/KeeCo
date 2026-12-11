import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { isSkippedQuestionAnswer } from '../../genui/questionAnswer';
import { QuestionReplyBubble } from '@keeco/components/advanced/conversation/dsh/QuestionReplyView';
import '@keeco/components/advanced/conversation/dsh/host.css';

function followUpRefusalText(reason: string): string {
  switch (reason) {
    case 'unknown_side_effect':
      return interfaceCopy('回答已保存。请先核对前次操作的结果，再从输入框继续。');
    case 'continuation_authorization_unavailable':
    case 'permission_denied':
      return interfaceCopy('回答已保存。原任务的授权已失效，请检查权限后再继续。');
    case 'follow_up_deadline':
      return interfaceCopy('回答已保存。自动继续已超时，你可以从输入框继续。');
    case 'user_abandoned':
      return interfaceCopy('回答已保存。已按你的选择停止后续任务。');
    default:
      return interfaceCopy('回答已保存，后续任务未启动。你可以从输入框继续。');
  }
}

export function HostQuestionReply({
  itemId,
  question,
  answer,
  answered,
  followUpRefusal
}: {
  itemId: string;
  question: string;
  answer?: string;
  answered: boolean;
  followUpRefusal?: string;
}) {
  if (!answered)
    return (
      <StatusNotice as="p" tone="info" className="sess-notice">
        {question} · {interfaceCopy('已停止等待')}
      </StatusNotice>
    );
  return (
    <div className="sess-dsh">
      <QuestionReplyBubble
        data={{
          callId: itemId,
          outcome: 'answered',
          questions: [{ id: itemId, question }],
          answers: [
            { id: itemId, selected: answer && !isSkippedQuestionAnswer(answer) ? [answer] : [] }
          ],
          text: answer ?? ''
        }}
        t={(key) =>
          ({
            'reply.label': interfaceCopy('问题与回答'),
            'reply.skipped': interfaceCopy('已跳过'),
            'reply.answerLabel': interfaceCopy('回答：'),
            copy: interfaceCopy('复制'),
            copied: interfaceCopy('已复制')
          })[key] ?? key
        }
      />
      {followUpRefusal !== undefined && (
        <StatusNotice as="p" tone="info" role="status">
          {followUpRefusalText(followUpRefusal)}
        </StatusNotice>
      )}
    </div>
  );
}
