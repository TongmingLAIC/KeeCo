import { Alert, Button, Input, Modal, Typography } from '@keeco/components/basic';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Sparkles } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { AiAssistFieldId, AiAssistFillResult } from '../model/aiAssistFill';

const { Text } = Typography;
const { TextArea } = Input;

export interface AiAssistDialogProps {
  open: boolean;
  onClose: () => void;
  /**
   * Runs the request + strict backfill mapping against the CURRENT studio
   * spec and returns the per-field outcome. Retries restricted to previously
   * failed fields carry the already-valid values implicitly: they stay in the
   * form and are not regenerated.
   */
  onGenerate: (
    description: string,
    options?: {
      signal?: AbortSignal;
      restrictToFields?: readonly AiAssistFieldId[];
    }
  ) => Promise<AiAssistFillResult>;
  /** 「描述复杂？转入会话深度创建」— caller prefills /session via launchPrompt. */
  onDeepCreate: (description: string) => void;
}

const FIELD_LABELS: Record<AiAssistFieldId, string> = {
  name: '名称',
  description: '描述',
  systemPrompt: '系统提示词',
  greeting: '欢迎语',
  suggestedQuestions: '推荐问题',
  model: '默认模型'
};

const PLACEHOLDER = [
  '示例：我想创建一个「新员工入职助手」，帮助新同事了解公司制度与常用流程：',
  '回答入职材料清单、考勤与报销制度、常用系统入口等问题；',
  '语气友好，回答后附上对应的制度文档链接。'
].join('\n');

/**
 * ✦ AI 自动创建 dialog: one description in, validated suggestions backfilled
 * onto the form. Generation result ONLY fills the form — save and publish
 * remain the user's own confirmation through the studio's ordinary buttons.
 */
export function AiAssistDialog({ open, onClose, onGenerate, onDeepCreate }: AiAssistDialogProps) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [description, setDescription] = useState('');
  const [generating, setGenerating] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [errors, setErrors] = useState<Partial<Record<AiAssistFieldId, string>>>({});
  const [failure, setFailure] = useState('');
  const abortRef = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    if (open) return;
    abortRef.current?.abort();
    setGenerating(false);
    setErrors({});
    setFailure('');
    setAttempt(0);
  }, [open]);

  useEffect(() => () => abortRef.current?.abort(), []);

  async function generate(retryFields?: readonly AiAssistFieldId[]) {
    const trimmed = description.trim();
    if (!trimmed || generating) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setGenerating(true);
    setFailure('');
    setAttempt((current) => (retryFields ? current + 1 : 1));
    try {
      const result = await onGenerate(trimmed, {
        signal: controller.signal,
        ...(retryFields ? { restrictToFields: retryFields } : {})
      });
      if (controller.signal.aborted) return;
      setErrors(result.errors);
      // Fields already backfilled stay in the form; only failures offer 重试.
      if (!Object.keys(result.errors).length) onClose();
    } catch (error) {
      if (controller.signal.aborted) return;
      setFailure(error instanceof Error ? error.message : 'AI 自动创建未完成，请稍后重试。');
    } finally {
      if (abortRef.current === controller) abortRef.current = undefined;
      setGenerating(false);
    }
  }

  const errorEntries = Object.entries(errors) as [AiAssistFieldId, string][];
  const retryFields = errorEntries.map(([field]) => field);
  const trimmed = description.trim();
  const canGenerate = Boolean(trimmed) && trimmed.length <= 2000;

  return (
    <Modal
      open={open}
      onCancel={() => (generating ? undefined : onClose())}
      title={
        <span className="agent-ai-assist-title">
          <Sparkles size={16} aria-hidden />
          {interfaceCopy('AI 自动创建')}
        </span>
      }
      width={560}
      maskClosable={false}
      footer={
        <div className="agent-ai-assist-footer">
          <Button type="text" disabled={generating} onClick={() => onDeepCreate(trimmed)}>
            {interfaceCopy('描述复杂？转入会话深度创建')}
          </Button>
          <div className="agent-ai-assist-footer-actions">
            {generating ? (
              <Button onClick={() => abortRef.current?.abort()}>{interfaceCopy('取消')}</Button>
            ) : (
              <Button onClick={onClose}>{interfaceCopy('关闭')}</Button>
            )}
            <Button
              type="primary"
              disabled={!canGenerate || generating}
              loading={generating}
              onClick={() => void generate(retryFields.length ? retryFields : undefined)}
            >
              {retryFields.length ? interfaceCopy('重试未通过字段') : interfaceCopy('生成建议')}
            </Button>
          </div>
        </div>
      }
    >
      <div className="agent-ai-assist-body">
        <p className="agent-ai-assist-notice">
          {interfaceCopy('生成结果仅回填表单，保存与发布仍由你确认。')}
        </p>
        <TextArea
          aria-label={interfaceCopy('用一段话描述你想创建的智能体')}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          placeholder={PLACEHOLDER}
          autoSize={{ minRows: 5, maxRows: 12 }}
          maxLength={2000}
          disabled={generating}
        />
        <Text type="secondary" className="agent-ai-assist-counter">
          {description.length}/2000
        </Text>
        {generating ? (
          <div className="agent-ai-assist-progress" role="status" aria-live="polite">
            <span>
              {attempt > 1
                ? interfaceCopy('正在修复未通过校验的字段…')
                : interfaceCopy('正在生成建议…')}
            </span>
          </div>
        ) : null}
        {failure ? (
          <Alert type="error" showIcon message={failure} className="agent-ai-assist-alert" />
        ) : null}
        {errorEntries.length ? (
          <div className="agent-ai-assist-errors" role="alert">
            {errorEntries.map(([field, message]) => (
              <div key={field} className="agent-ai-assist-error-row">
                <span className="agent-ai-assist-error-text">
                  <Text type="danger">
                    {FIELD_LABELS[field]}：{message}
                  </Text>
                </span>
              </div>
            ))}
            <Button size="small" onClick={() => void generate(retryFields)}>
              {interfaceCopy('重试')}
            </Button>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
