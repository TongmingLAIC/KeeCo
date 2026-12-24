import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { useEffect, useState } from 'react';
import { Alert, Button, Modal, Select, Tag } from '@keeco/components/basic';
import { Layers } from 'lucide-react';
import { getEntryContextOptions, type EntryContextOption } from '@keeco/shared/api';
import type { ComponentType } from 'react';
import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import './EntryModeControl.css';

const KnowledgePicker = optionalContribution<
  ComponentType<{
    enabled: boolean;
    disabled: boolean;
    value: string[];
    onChange: (ids: string[]) => void;
  }>
>(
  'entry.knowledge',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/entry.knowledge.ts',
    { eager: true, import: 'default' }
  )
);
export function EntryContextControl({
  value,
  onChange,
  knowledgeIds,
  onKnowledgeChange,
  open,
  onOpenChange,
  disabled = false
}: {
  value: EntryContextOption[];
  onChange: (value: EntryContextOption[]) => void;
  knowledgeIds: string[];
  onKnowledgeChange: (ids: string[]) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disabled?: boolean;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [items, setItems] = useState<EntryContextOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [truncated, setTruncated] = useState(false);
  const [reload, setReload] = useState(0);
  const enabled = open && !disabled;
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void getEntryContextOptions(controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) {
          setItems(result.items);
          setTruncated(result.truncated);
        }
      })
      .catch((cause) => {
        if (!controller.signal.aborted)
          setError(cause instanceof Error ? cause.message : '上下文加载失败');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [enabled, reload]);
  const key = (ref: EntryContextOption) => `${ref.kind}:${ref.id}`;
  const options = [...new Map([...value, ...items].map((item) => [key(item), item])).values()];
  return (
    <>
      <ControlButton
        htmlType="button"
        className="entry-toolbar-action"
        onClick={() => onOpenChange(true)}
        disabled={disabled}
      >
        <Layers size={15} aria-hidden />
        {interfaceCopy('选择上下文')}
        {value.length + knowledgeIds.length ? ` · ${value.length + knowledgeIds.length}` : ''}
      </ControlButton>
      {value.map((ref) => (
        <Tag
          key={key(ref)}
          closable={!disabled}
          onClose={() => onChange(value.filter((item) => key(item) !== key(ref)))}
        >
          {ref.title || ref.id}
        </Tag>
      ))}
      <Modal
        title={interfaceCopy('选择上下文')}
        open={open}
        onCancel={() => onOpenChange(false)}
        onOk={() => onOpenChange(false)}
        okText={interfaceCopy('完成')}
        cancelButtonProps={{ style: { display: 'none' } }}
        overlaySize="standard"
      >
        <p className="entry-context-help">
          {interfaceCopy(
            '选择事项、会话或知识库作为参考。资料中的内容只用于本次需求；也可以在输入框添加文件。'
          )}
        </p>
        {error ? (
          <Alert
            type="error"
            showIcon
            title={error}
            action={
              <Button size="small" onClick={() => setReload((count) => count + 1)}>
                {interfaceCopy('重试')}
              </Button>
            }
          />
        ) : null}
        <label className="entry-context-label" htmlFor="entry-reference-select">
          {interfaceCopy('事项与会话')}
        </label>
        <Select
          id="entry-reference-select"
          aria-label={interfaceCopy('事项与会话上下文')}
          style={{ width: '100%' }}
          mode="multiple"
          value={value.map(key)}
          maxCount={8}
          loading={loading}
          disabled={disabled || loading}
          placeholder={interfaceCopy('搜索并选择参考内容')}
          optionFilterProp="label"
          options={(['matter', 'collaboration'] as const).map((kind) => ({
            label: kind === 'matter' ? interfaceCopy('事项') : interfaceCopy('会话'),
            options: options
              .filter((item) => item.kind === kind)
              .map((item) => ({ value: key(item), label: item.title || item.id }))
          }))}
          onChange={(keys) =>
            onChange(
              keys.flatMap((id: string) => {
                const item = options.find((ref) => key(ref) === id);
                return item ? [item] : [];
              })
            )
          }
          notFoundContent={loading ? '正在加载…' : error ? '加载失败，请重试' : '暂无可用上下文'}
        />
        {truncated ? (
          <p className="entry-context-help">
            {interfaceCopy('显示最近可访问的事项与会话；更早的内容可从对应页面打开后继续。')}
          </p>
        ) : null}
        {KnowledgePicker && (
          <KnowledgePicker
            enabled={enabled}
            disabled={disabled}
            value={knowledgeIds}
            onChange={onKnowledgeChange}
          />
        )}
      </Modal>
    </>
  );
}
