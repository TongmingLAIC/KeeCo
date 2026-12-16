import { ListItemButton } from '@keeco/components/basic/ListItemButton';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { Plus } from 'lucide-react';
import { useId } from 'react';
import type { NodeMaterial, WorkflowCatalogMaterialKey } from './NodeCatalog';
import './workflowNodePicker.css';

export function WorkflowNodeOption({
  material,
  onAdd
}: {
  material: NodeMaterial;
  onAdd: (key: WorkflowCatalogMaterialKey) => void;
}) {
  const descriptionId = useId();
  const title = interfaceCopy(material.title === '开始' ? '工作流开始节点' : material.title);
  const Icon = material.icon;
  return (
    <ListItemButton
      variant="option"
      className="workflow-node-option"
      data-family={material.group}
      aria-label={interfaceCopy('添加{{v0}}节点', { v0: title })}
      aria-describedby={descriptionId}
      disabled={Boolean(material.disabledReason)}
      onClick={() => onAdd(material.key)}
    >
      <span className="workflow-node-option-icon">
        <Icon size={17} aria-hidden />
      </span>
      <span className="workflow-node-option-copy">
        <strong>{title}</strong>
        <span id={descriptionId}>
          {material.disabledReason ?? interfaceCopy(material.description)}
        </span>
      </span>
      {!material.disabledReason && (
        <Plus className="workflow-node-option-add" size={14} aria-hidden />
      )}
    </ListItemButton>
  );
}
