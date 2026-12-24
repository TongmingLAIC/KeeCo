import { Button } from '@keeco/components/basic';
import { useId, useState, type ReactNode } from 'react';
import {
  Check,
  CircleAlert,
  GitBranch,
  GitMerge,
  Loader2,
  Pause,
  Circle,
  ShieldCheck
} from 'lucide-react';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { stateLabels, type CardNode } from './workflowCardModel';

/** Keep the graph context visible while inspecting one node at a time. */
export default function WorkflowSteps({
  nodes,
  renderDetails,
  renderAction,
  prerequisite
}: {
  nodes: readonly CardNode[];
  renderDetails?: (node: CardNode) => ReactNode;
  renderAction?: (node: CardNode) => ReactNode;
  prerequisite?: { title: string; content: ReactNode };
}) {
  const [selection, setSelection] = useState<string | null>(null);
  const [showPrerequisite, setShowPrerequisite] = useState(false);
  const panelId = useId();
  const active =
    nodes.find((node) => node.id === selection) ??
    nodes.find((node) => ['waiting_user', 'running', 'failed'].includes(node.state)) ??
    nodes[0];
  const globalSelected = !!prerequisite && (showPrerequisite || !active);
  const successors = new Map<string, string[]>();
  for (const node of nodes) {
    for (const dependency of node.depends_on) {
      successors.set(dependency, [...(successors.get(dependency) ?? []), node.id]);
    }
  }
  return (
    <div className="sess-workflow-workspace">
      <nav className="sess-workflow-navigation" aria-label={copy('执行步骤')}>
        <ol className="sess-workflow-steps" aria-label={copy('节点状态')}>
          {nodes.map((node, index) => {
            const branches = successors.get(node.id) ?? [];
            const connected = nodes[index + 1]?.depends_on.includes(node.id) ?? false;
            const selected = !globalSelected && active?.id === node.id;
            const Icon =
              node.state === 'completed'
                ? Check
                : node.state === 'running'
                  ? Loader2
                  : node.state === 'waiting_user'
                    ? Pause
                    : ['failed', 'awaiting_evidence', 'unknown'].includes(node.state)
                      ? CircleAlert
                      : Circle;
            return (
              <li key={node.id} data-state={node.state} data-connected={connected || undefined}>
                <Button
                  presentation="workflow-step"
                  className="sess-workflow-step-select"
                  aria-pressed={selected}
                  aria-controls={panelId}
                  onClick={() => {
                    setSelection(node.id);
                    setShowPrerequisite(false);
                  }}
                >
                  <span className="sess-workflow-step-mark" aria-hidden>
                    <Icon
                      size={15}
                      className={node.state === 'running' ? 'sess-spinner' : undefined}
                    />
                  </span>
                  <span className="sess-workflow-step-label">
                    <span className="sess-plan-text">{node.id}</span>
                    <span className="sess-workflow-step-meta">{copy(stateLabels[node.state])}</span>
                  </span>
                </Button>
                {node.depends_on.length ? (
                  <div className="sess-workflow-step-relation">
                    {node.depends_on.length > 1 ? <GitMerge size={12} aria-hidden /> : null}
                    <span>{copy('依赖')}</span>
                    <span>{node.depends_on.join(' · ')}</span>
                  </div>
                ) : null}
                {branches.length > 1 ? (
                  <div className="sess-workflow-step-relation">
                    <GitBranch size={12} aria-hidden />
                    <span>{copy('分支')}</span>
                    <span>{branches.join(' · ')}</span>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ol>
        {prerequisite ? (
          <div className="sess-workflow-prerequisite">
            <Button
              presentation="workflow-step"
              className="sess-workflow-step-select"
              aria-pressed={globalSelected}
              aria-controls={panelId}
              onClick={() => setShowPrerequisite(true)}
            >
              <ShieldCheck size={15} aria-hidden />
              <span className="sess-workflow-step-label">
                <span className="sess-plan-text">{prerequisite.title}</span>
                <span className="sess-workflow-step-meta">{copy('待补证')}</span>
              </span>
            </Button>
          </div>
        ) : null}
      </nav>
      <section id={panelId} className="sess-workflow-inspector" aria-label={copy('步骤详情')}>
        {globalSelected ? (
          <>
            <header className="sess-workflow-inspector-heading">
              <strong>{prerequisite!.title}</strong>
            </header>
            {prerequisite!.content}
          </>
        ) : active ? (
          <>
            <header className="sess-workflow-inspector-heading">
              <div>
                <strong>{active.id}</strong>
                {active.type ? <span>{copy(active.type === 'form' ? '表单' : '读取')}</span> : null}
              </div>
              <span className="sess-workflow-inspector-state" data-state={active.state}>
                {copy(stateLabels[active.state])}
              </span>
            </header>
            {renderDetails?.(active)}
            {active.tool || active.verify ? (
              <dl className="sess-workflow-bindings">
                {active.tool ? (
                  <div>
                    <dt>{copy('工具')}</dt>
                    <dd>{active.tool}</dd>
                  </div>
                ) : null}
                {active.verify ? (
                  <div>
                    <dt>{copy('回读')}</dt>
                    <dd>{active.verify}</dd>
                  </div>
                ) : null}
              </dl>
            ) : null}
            {renderAction?.(active)}
          </>
        ) : null}
      </section>
    </div>
  );
}
