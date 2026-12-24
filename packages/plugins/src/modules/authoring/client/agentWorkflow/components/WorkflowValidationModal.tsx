import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Alert, Button, Modal } from '@keeco/components/basic';
import { AlertCircle } from 'lucide-react';
import type { WorkflowSpec } from '@keeco/contracts/graph-definition';
import { presentWorkflowIssue } from '../model/workflowIssuePresentation';
import {
  isRemovableWorkflowEdgeIssue,
  workflowIssueTargetNodeId,
  type WorkflowValidationIssue
} from '../model/workflowValidation';
import { nodeTitle } from './NodeCatalog';

interface WorkflowValidationModalProps {
  open: boolean;
  spec: WorkflowSpec;
  issues: WorkflowValidationIssue[];
  onClose: () => void;
  onSelectIssue: (issue: WorkflowValidationIssue) => void;
}

/**
 * Check results only: the canvas status chip and the 检查工作流 action open this
 * modal. Workflow settings and schema registry surfaces were intentionally
 * removed from the check flow, so the modal never hosts tabs or editors.
 */
export function WorkflowValidationModal({
  open,
  spec,
  issues,
  onClose,
  onSelectIssue
}: WorkflowValidationModalProps) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <Modal
      open={open}
      title={interfaceCopy('校验结果')}
      overlaySize="compact"
      footer={null}
      onCancel={onClose}
      className="agent-workbench-validation-modal"
    >
      {issues.length === 0 ? (
        <Alert
          type="success"
          showIcon
          title={interfaceCopy('工作流结构校验通过')}
          description={interfaceCopy(
            '生成可发布版本后，还会继续检查依赖、运行验证和平台安全策略。'
          )}
        />
      ) : (
        <div className="agent-workbench-issue-list">
          {issues.map((issue) => (
            <WorkflowValidationIssueAction
              key={`${issue.code}:${issue.path}:${issue.message}`}
              spec={spec}
              issue={issue}
              onSelect={onSelectIssue}
            />
          ))}
        </div>
      )}
    </Modal>
  );
}

function WorkflowValidationIssueAction({
  spec,
  issue,
  onSelect
}: {
  spec: WorkflowSpec;
  issue: WorkflowValidationIssue;
  onSelect: (issue: WorkflowValidationIssue) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const targetNodeId = workflowIssueTargetNodeId(spec, issue);
  const targetNode = spec.graph.nodes.find(({ id }) => id === targetNodeId);
  const presentation = presentWorkflowIssue(issue, targetNode?.kind);
  const location = isRemovableWorkflowEdgeIssue(issue)
    ? `连线 ${issue.edgeIndex + 1} · 移除无效连线（可撤销）`
    : targetNode
      ? `${nodeTitle(targetNode.kind)} · 打开并处理`
      : issue.edgeIndex !== undefined
        ? `连线 ${issue.edgeIndex + 1} · 查看问题`
        : '图结构 · 查看问题';
  return (
    <Button type="text" className="agent-workbench-issue" onClick={() => onSelect(issue)}>
      <AlertCircle size={16} />
      <span>
        <strong>{presentation.title}</strong>
        <small>{presentation.guidance}</small>
        <small>{location}</small>
      </span>
    </Button>
  );
}
