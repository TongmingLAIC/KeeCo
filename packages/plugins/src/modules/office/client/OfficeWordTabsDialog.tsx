import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { Button, InputNumber, Modal, Select, StatusNotice } from '@keeco/components/basic';
import type { OfficeSession } from './useOfficeSession';
import './OfficeWordTabsDialog.css';

export type WordTabStop = { positionPt: number; align: string; leader?: string };

const ALIGNS: Array<{ value: string; label: string }> = [
  { value: 'left', label: '左对齐' },
  { value: 'center', label: '居中' },
  { value: 'right', label: '右对齐' },
  { value: 'decimal', label: '小数点对齐' }
];
const LEADERS: Array<{ value: string; label: string }> = [
  { value: 'none', label: '无' },
  { value: 'dot', label: '点线' },
  { value: 'hyphen', label: '虚线' },
  { value: 'underscore', label: '实线' }
];

/** Edit a paragraph's tab stops. Each row is a position/alignment/leader triple;
 *  confirming writes the whole list back (an empty list clears them). */
export function OfficeWordTabsDialog({
  session,
  blockId,
  tabs,
  locked = false,
  onClose
}: {
  session: OfficeSession;
  blockId: string;
  tabs: WordTabStop[];
  locked?: boolean;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const [rows, setRows] = useState<WordTabStop[]>(
    tabs.length ? tabs.map((tab) => ({ ...tab, leader: tab.leader ?? 'none' })) : []
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const busy = locked || saving;
  const update = (index: number, patch: Partial<WordTabStop>) =>
    setRows((previous) => previous.map((row, at) => (at === index ? { ...row, ...patch } : row)));
  const remove = (index: number) => setRows((previous) => previous.filter((_, at) => at !== index));
  const add = () =>
    setRows((previous) => [...previous, { positionPt: 36, align: 'left', leader: 'none' }]);
  const save = async () => {
    if (busy) return;
    setSaving(true);
    setError('');
    const success = await session.run('transact', {
      commands: [
        {
          type: 'setParagraphStyle',
          blockId,
          tabs: rows.map((row) => ({
            positionPt: row.positionPt,
            align: row.align,
            ...(row.leader && row.leader !== 'none' ? { leader: row.leader } : {})
          }))
        }
      ]
    });
    setSaving(false);
    if (success) onClose();
    else setError(interfaceCopy('制表位未保存，请检查文档状态后重试。'));
  };
  return (
    <Modal
      open
      title={interfaceCopy('制表位')}
      overlaySize="compact"
      centered
      destroyOnHidden
      onCancel={onClose}
      confirmLoading={saving}
      okText={interfaceCopy('确定')}
      cancelText={interfaceCopy('取消')}
      onOk={() => void save()}
      okButtonProps={{ disabled: busy }}
      cancelButtonProps={{ disabled: saving }}
      closable={!saving}
      keyboard={!saving}
      mask={{ closable: !saving }}
    >
      <div className="office-word-tabs" role="group" aria-label={interfaceCopy('制表位列表')}>
        <p className="office-word-tabs-hint">
          {interfaceCopy('位置单位为磅，按当前段落左边界计算。留空列表即清除所有制表位。')}
        </p>
        {rows.length === 0 ? (
          <p className="office-word-tabs-empty">{interfaceCopy('暂无制表位')}</p>
        ) : (
          <ul className="office-word-tabs-list">
            {rows.map((row, index) => (
              <li key={index} className="office-word-tabs-row">
                <InputNumber
                  size="small"
                  aria-label={interfaceCopy('制表位 {{v0}} 位置', { v0: index + 1 })}
                  min={0}
                  max={1584}
                  value={row.positionPt}
                  disabled={busy}
                  onChange={(value) => {
                    if (value !== null) update(index, { positionPt: Number(value) });
                  }}
                />
                <Select
                  size="small"
                  aria-label={interfaceCopy('制表位 {{v0}} 对齐方式', { v0: index + 1 })}
                  value={row.align}
                  disabled={busy}
                  options={ALIGNS.map((align) => ({
                    value: align.value,
                    label: interfaceCopy(align.label)
                  }))}
                  onChange={(value) => update(index, { align: String(value) })}
                />
                <Select
                  size="small"
                  aria-label={interfaceCopy('制表位 {{v0}} 前导符', { v0: index + 1 })}
                  value={row.leader ?? 'none'}
                  disabled={busy}
                  options={LEADERS.map((leader) => ({
                    value: leader.value,
                    label: interfaceCopy(leader.label)
                  }))}
                  onChange={(value) => update(index, { leader: String(value) })}
                />
                <Button type="text" disabled={busy} onClick={() => remove(index)}>
                  {interfaceCopy('删除')}
                </Button>
              </li>
            ))}
          </ul>
        )}
        <Button type="text" disabled={busy} onClick={add}>
          {interfaceCopy('添加制表位')}
        </Button>
        {error ? (
          <StatusNotice as="div" tone="error" role="alert">
            {error}
          </StatusNotice>
        ) : null}
      </div>
    </Modal>
  );
}
