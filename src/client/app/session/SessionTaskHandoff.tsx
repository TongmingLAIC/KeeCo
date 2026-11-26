import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Button } from '@keeco/components/basic/Controls';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { JSX } from 'react';
import { taskHandoffLabel, type TaskHandoffView } from './taskHandoff';

const adoptCopy: Record<TaskHandoffView['mode'], string> = {
  plan: '制定方案',
  execute: '开始执行',
  goal: '设为目标'
};

/** Nothing starts until the person adopts the proposal. */
export function SessionTaskHandoff({
  handoff,
  disabledReason,
  onAdopt,
  onDismiss
}: {
  handoff: TaskHandoffView;
  disabledReason?: string;
  onAdopt(handoff: TaskHandoffView): void;
  onDismiss(itemId: string): void;
}): JSX.Element {
  useInterfaceLanguage();
  return (
    <StatusNotice
      as="div"
      tone="info"
      className="sess-notice sess-task-handoff"
      role="status"
      data-mode={handoff.mode}
      actions={
        <>
          <Button htmlType="button" onClick={() => onDismiss(handoff.itemId)}>
            {interfaceCopy('暂不')}
          </Button>
          <Button
            htmlType="button"
            type="primary"
            disabled={Boolean(disabledReason)}
            title={disabledReason}
            onClick={() => onAdopt(handoff)}
          >
            {interfaceCopy(adoptCopy[handoff.mode])}
          </Button>
        </>
      }
    >
      <p className="sess-task-handoff-copy">
        <span>{interfaceCopy(taskHandoffLabel(handoff.mode))}</span>
        <span className="sess-task-handoff-text">{handoff.task}</span>
      </p>
      {handoff.reason ? <p className="sess-muted">{handoff.reason}</p> : null}
    </StatusNotice>
  );
}
