// What the conversation shows under a `run_workflow` call: the state of every node of the task
// graph, live while the call runs and final once it returns.
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@keeco/components/basic';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { apiQuery } from '@keeco/shared/api/client';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { SessionCallOwner } from '@keeco/client-ui';
import WorkflowGraph from './WorkflowGraph';
import {
  cardModel,
  isWorkflowCall,
  stateLabels,
  type Headline,
  type WorkflowProgress
} from './workflowCardModel';

const headlines: Record<Headline, [string, 'normal' | 'done' | 'attention' | 'error']> = {
  running: ['执行中', 'attention'],
  waiting_user: ['等待原网页接管', 'attention'],
  completed: ['已完成', 'done'],
  needs_review: ['已中断，请先核对页面结果', 'error'],
  failed: ['执行中断', 'error'],
  unknown: ['结果待核对', 'attention'],
  cancelled: ['已取消', 'normal'],
  waiting: ['等待确认', 'attention'],
  superseded: ['已由新输入接续', 'normal']
};

function useWorkflowProgress(owner: SessionCallOwner) {
  const running = owner.status === 'running';
  const interrupted = ['failed', 'cancelled', 'unknown', 'superseded'].includes(owner.status);
  return useQuery({
    queryKey: ['keeco.workflow.progress', owner.sessionId, owner.runId, owner.callId, running],
    enabled: isWorkflowCall(owner) && !!owner.runId && !!owner.callId && (running || interrupted),
    retry: false,
    refetchInterval: running ? 1000 : false,
    queryFn: ({ signal }) =>
      apiQuery<{ progress: WorkflowProgress | null }>(
        `/api/v1/runs/${encodeURIComponent(owner.runId!)}/calls/${encodeURIComponent(
          owner.callId!
        )}/progress`,
        { signal }
      ),
    select: (value) => value.progress ?? null
  });
}

export default function WorkflowCallCard(owner: SessionCallOwner) {
  const progress = useWorkflowProgress(owner);
  const model = cardModel(owner, progress.isError ? null : progress.data);
  // What needs the person stays open; a finished run folds to one line until asked for.
  const [chosen, choose] = useState<boolean>();
  // The ordinary call row already shows transport state when no workflow facts are available.
  if (!model || (!model.nodes.length && !model.message && !model.missing.length)) return null;
  const [label, tone] = headlines[model.headline];
  const open = chosen ?? model.headline !== 'completed';
  const finished = model.nodes.filter((node) => node.state === 'completed').length;
  const skipped = model.nodes.filter((node) => node.state === 'skipped').length;
  const count = copy('已完成 {{v0}}/{{v1}}', { v0: finished, v1: model.nodes.length });
  const status =
    model.headline === 'completed'
      ? skipped
        ? copy('已完成，跳过 {{v0}} 个节点', { v0: skipped })
        : count
      : [
          copy(
            model.headline === 'waiting_user' && model.missing.length ? '等待你在原网页填写' : label
          ),
          model.nodes.length ? count : ''
        ]
          .filter(Boolean)
          .join(' · ');
  const Chevron = open ? ChevronUp : ChevronDown;
  return (
    <section className="sess-workflow-card" aria-label={copy('工作流执行')}>
      <Button
        type="text"
        block
        className="sess-workflow-card-toggle nodrag"
        aria-expanded={open}
        onClick={() => choose(!open)}
      >
        <span className="sess-workflow-card-title">{copy('工作流图')}</span>
        <span className="sess-workflow-card-status" data-tone={tone}>
          {status}
        </span>
        <Chevron aria-hidden size={14} />
      </Button>
      {open ? (
        <div className="sess-workflow-card-body">
          {model.message ? <p className="sess-workflow-card-message">{model.message}</p> : null}
          {model.missing.length ? (
            <p className="sess-workflow-card-missing">
              {copy('还缺：{{v0}}', { v0: model.missing.join(', ') })}
            </p>
          ) : null}
          {model.nodes.length ? (
            <>
              {!model.linear ? <WorkflowGraph nodes={model.nodes} /> : null}
              {/* Historical receipts have no graph. Keep their step list visible. */}
              <ol
                className={model.linear ? 'sess-workflow-card-steps' : 'sess-sr-only'}
                aria-label={copy('节点状态')}
              >
                {model.nodes.map((node) => (
                  <li key={node.id} data-state={node.state}>
                    <strong>{node.id}</strong>
                    {node.tool ? <span>{node.tool}</span> : null}
                    <span data-tone={node.state}>{copy(stateLabels[node.state])}</span>
                  </li>
                ))}
              </ol>
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
