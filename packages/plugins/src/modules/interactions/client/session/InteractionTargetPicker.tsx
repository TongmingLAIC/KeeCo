import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { TextInput } from '@keeco/components/basic/TextFields';
import { ChoiceInput } from '@keeco/components/basic/SpecialFields';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interactionNodeRoleLabel } from '@keeco/shared/interactionNodeRole';
import { useMemo, useState } from 'react';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import type {
  InteractionObservedDom,
  InteractionSemanticAction
} from '@keeco/shared/api/interactions';

/**
 * 语义目标选择器（WP06）：从最近一次观察的 DOM 节点里选目标，产出引用
 * 该观察 revision 的语义动作（activate/set_text）。坐标动作（pointer）
 * 由画面帧点击承担（InteractionView，WP07）；标注有两种目标形态——
 * dom 目标（本组件的节点单选）与 image 目标（④-4：开启画面位置模式后
 * 在帧上点选的逻辑像素坐标，经 pendingImagePoint/onAnnotateImage 二拍
 * 确认）。无帧/无观察时如实禁用，不伪造引用。
 */

/** ④-4 画面位置标注：待确认的像素位置（逻辑像素 + 点选时的变换纪元）。 */
export interface PendingImagePoint {
  x: number;
  y: number;
  transformRevision: number;
}

export interface InteractionTargetPickerProps {
  dom: InteractionObservedDom | null;
  controllerToken: string;
  onSubmit: (action: InteractionSemanticAction) => void;
  /**
   * 标注手势（§12.3）：把所选目标标记给智能体——所有主动作，不需要
   * 接管令牌；父组件负责调用 annotateTargets 并处理新鲜度拒绝。
   */
  onAnnotate?: (mark: { targetRef: string; targetName: string; note: string }) => Promise<boolean>;
  /** 标注请求在途（父组件的 annotateTargets 调用期间禁用按钮）。 */
  annotating?: boolean;
  /** 提交后服务端域答案（receipt/refused）的展示行；由父组件回填。 */
  lastOutcome?: string;
  /** 画面位置标注模式（④-4）：开启后画面点击捕获位置而非执行动作。 */
  imageMode?: boolean;
  onImageModeChange?: (active: boolean) => void;
  /** 是否有可用画面帧（无帧时如实禁用位置标注入口）。 */
  frameAvailable?: boolean;
  /** 已点选待确认的像素位置（父组件在帧点击时写入）。 */
  pendingImagePoint?: PendingImagePoint | null;
  /** 确认像素位置标注（第二拍）；父组件校验变换纪元后记录。 */
  onAnnotateImage?: (point: PendingImagePoint, note: string) => Promise<boolean>;
}

export function InteractionTargetPicker({
  dom,
  controllerToken,
  onSubmit,
  onAnnotate,
  annotating,
  lastOutcome,
  imageMode = false,
  onImageModeChange,
  frameAvailable = false,
  pendingImagePoint = null,
  onAnnotateImage
}: InteractionTargetPickerProps) {
  useInterfaceLanguage();
  const [selectedRef, setSelectedRef] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [annotationNote, setAnnotationNote] = useState('');

  const nodes = useMemo(() => dom?.nodes ?? [], [dom]);
  const selected = nodes.find((node) => node.ref === selectedRef) ?? null;
  const target =
    dom && selected
      ? { observationId: dom.observationId, targetRef: selected.ref, revision: dom.revision }
      : null;
  const disabled = !target || !controllerToken;
  const canAnnotate = Boolean(onAnnotate);
  const imageCandidate = imageMode && pendingImagePoint !== null && onAnnotateImage !== undefined;
  const annotateDisabled = imageMode ? !imageCandidate || annotating : !target || annotating;

  return (
    <div className="ix-target-picker" aria-label={interfaceCopy('目标选择')}>
      {nodes.length === 0 ? (
        <StatusNotice as="p" tone="neutral" className="ix-empty">
          {interfaceCopy('暂无可选目标——等待下一次观察。')}
        </StatusNotice>
      ) : (
        <ul className="ix-targets">
          {nodes.map((node) => (
            <li key={node.ref}>
              <ChoiceInput
                type="radio"
                presentation="card"
                name={`ix-target-${dom?.observationId ?? 'none'}`}
                value={node.ref}
                checked={selectedRef === node.ref}
                onChange={() => setSelectedRef(node.ref)}
              >
                <span className="ix-target-name">
                  {node.name || interactionNodeRoleLabel(node.role)}
                </span>
                <span className="ix-target-role">{interactionNodeRoleLabel(node.role)}</span>
              </ChoiceInput>
            </li>
          ))}
        </ul>
      )}
      {canAnnotate && onImageModeChange ? (
        <div className="ix-image-mode">
          <ControlButton
            variant="text"
            size="small"
            aria-pressed={imageMode}
            disabled={!frameAvailable && !imageMode}
            title={frameAvailable ? undefined : interfaceCopy('等待画面帧后可用')}
            onClick={() => onImageModeChange(!imageMode)}
          >
            {imageMode ? interfaceCopy('退出位置标注') : interfaceCopy('标注画面位置')}
          </ControlButton>
          {imageMode ? (
            <span className="ix-image-hint">
              {pendingImagePoint
                ? interfaceCopy('已选画面位置 ({{v0}}, {{v1}})——填写说明后标记给智能体。', {
                    v0: Math.round(pendingImagePoint.x),
                    v1: Math.round(pendingImagePoint.y)
                  })
                : interfaceCopy('点击画面选择位置（只标注，不执行动作，无需接管）。')}
            </span>
          ) : null}
        </div>
      ) : null}
      {selected || imageMode ? (
        <div className="ix-settext">
          {selected ? (
            <TextInput
              type="text"
              value={text}
              placeholder={interfaceCopy('要输入的文本（可留空，仅点击）')}
              aria-label={interfaceCopy('输入文本')}
              onChange={(event) => setText(event.target.value)}
            />
          ) : null}
          {canAnnotate ? (
            <TextInput
              type="text"
              value={annotationNote}
              placeholder={interfaceCopy('标注说明（可留空）：告诉智能体这个目标是什么')}
              aria-label={interfaceCopy('标注说明')}
              onChange={(event) => setAnnotationNote(event.target.value)}
            />
          ) : null}
        </div>
      ) : null}
      <div className="ix-picker-actions">
        <ControlButton
          variant="text"
          size="small"
          disabled={disabled}
          onClick={() => {
            if (!target) return;
            onSubmit(text ? { kind: 'set_text', target, text } : { kind: 'activate', target });
            setText('');
          }}
        >
          {interfaceCopy('执行动作')}
        </ControlButton>
        {canAnnotate ? (
          <ControlButton
            variant="text"
            size="small"
            disabled={annotateDisabled}
            onClick={async () => {
              let recorded: boolean;
              if (imageMode) {
                if (!pendingImagePoint || !onAnnotateImage) return;
                recorded = await onAnnotateImage(pendingImagePoint, annotationNote.trim());
              } else {
                if (!onAnnotate || !target || !selected) return;
                recorded = await onAnnotate({
                  targetRef: target.targetRef,
                  targetName: selected.name || selected.role,
                  note: annotationNote.trim()
                });
              }
              if (recorded)
                setAnnotationNote((current) => (current === annotationNote ? '' : current));
            }}
          >
            {interfaceCopy('标记给智能体')}
          </ControlButton>
        ) : null}
        {lastOutcome ? <span className="ix-outcome">{lastOutcome}</span> : null}
      </div>
    </div>
  );
}
