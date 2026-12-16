import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { WorkflowSecurityMaterial } from '@keeco/shared/api/types/agentLifecycle';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { AnchoredPanel, Button, Empty, Typography } from '@keeco/components/basic';
import { X } from 'lucide-react';
import { useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  selectCanvasCatalogMaterials,
  type WorkflowCatalogMaterialKey
} from '../components/NodeCatalog';
import { WorkflowNodeOption } from '../components/WorkflowNodeOption';
import { workflowControlPortLabel } from '../model/workflowPorts';

const { Text } = Typography;

interface FlowgramConnectionPickerProps {
  sourceTitle: string;
  sourcePort: string;
  hasDownstream?: boolean;
  position: { x: number; y: number };
  securityMaterial?: WorkflowSecurityMaterial;
  onSelect: (key: WorkflowCatalogMaterialKey) => void;
  onClose: () => void;
}

/**
 * Continuation picker opened by FlowGram's native onDragLineEnd event.
 * Selecting a material inserts it on the exact output the user dragged from.
 */
export function FlowgramConnectionPicker({
  sourceTitle,
  sourcePort,
  position,
  securityMaterial,
  onSelect,
  onClose
}: FlowgramConnectionPickerProps) {
  const interfaceLanguage = useInterfaceLanguage();
  const [keyword, setKeyword] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const visible = useMemo(() => {
    return selectCanvasCatalogMaterials(keyword, showAdvanced, securityMaterial);
  }, [keyword, showAdvanced, securityMaterial, interfaceLanguage]);

  const handleListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const list = listRef.current;
    if (!list) return;
    const page = Math.max(list.clientHeight - 32, 32);
    if (event.key === 'PageDown') list.scrollTop += page;
    else if (event.key === 'PageUp') list.scrollTop -= page;
    else if (event.key === 'Home') list.scrollTop = 0;
    else if (event.key === 'End') list.scrollTop = list.scrollHeight;
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <AnchoredPanel
      className="agent-workbench-connection-picker"
      data-flowgram-connection-picker
      data-flowgram-node-interactive
      aria-label={interfaceCopy('选择下一个节点')}
      position={position}
      overlaySize="navigation"
      onClose={onClose}
      onMouseDown={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
    >
      <header>
        <div>
          <strong>{interfaceCopy('选择下一个节点')}</strong>
          <Text type="secondary" ellipsis={{ tooltip: `${sourceTitle} · ${sourcePort}` }}>
            {sourceTitle} · {workflowControlPortLabel(sourcePort)}
          </Text>
        </div>
        <Button
          type="text"
          size="small"
          icon={<X size={15} aria-hidden />}
          aria-label={interfaceCopy('关闭下一步选择')}
          onClick={onClose}
        />
      </header>
      <UnifiedSearchInput
        autoFocus
        allowClear
        value={keyword}
        placeholder={interfaceCopy('搜索节点')}
        aria-label={interfaceCopy('搜索下一个节点')}
        onChange={(value) => setKeyword(value)}
      />
      <div
        ref={listRef}
        className="agent-workbench-connection-picker-list"
        role="list"
        aria-label={interfaceCopy('可选节点')}
        tabIndex={0}
        onKeyDown={handleListKeyDown}
      >
        {visible.length > 0 ? (
          visible.map((material) => (
            <div role="listitem" key={material.key}>
              <WorkflowNodeOption material={material} onAdd={onSelect} />
            </div>
          ))
        ) : (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={interfaceCopy('没有匹配的节点')}
          />
        )}
      </div>
      {!keyword.trim() ? (
        <footer>
          <Button
            type="link"
            size="small"
            className="agent-workbench-connection-picker-scope"
            aria-label={
              showAdvanced ? interfaceCopy('只显示常用节点') : interfaceCopy('显示高级节点')
            }
            aria-pressed={showAdvanced}
            onClick={() => setShowAdvanced((current) => !current)}
          >
            {showAdvanced ? interfaceCopy('只看常用') : interfaceCopy('高级节点')}
          </Button>
        </footer>
      ) : null}
    </AnchoredPanel>
  );
}
