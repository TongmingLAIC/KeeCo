import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { Button, Modal, Select } from '@keeco/components/basic';
import { TextInput } from '@keeco/components/basic/TextFields';
import type { OfficeSession } from './useOfficeSession';

export type TabStop = {
  posPt: number;
  align: 'left' | 'right' | 'center' | 'decimal' | 'bar';
  leader?: 'dot' | 'hyphen' | 'underscore';
};

const ALIGNMENTS: TabStop['align'][] = ['left', 'center', 'right', 'decimal', 'bar'];

/** Parse "36, 144, 216" into tab stops sharing one alignment. Returns undefined
 *  when any value is not a non-negative number of points. */
export function parseTabStopPositions(
  value: string,
  align: TabStop['align']
): TabStop[] | undefined {
  const parts = value
    .split(/[,，\s]+/)
    .map((part) => part.trim())
    .filter((part) => part !== '');
  const stops: TabStop[] = [];
  for (const part of parts) {
    const pos = Number(part);
    if (!Number.isFinite(pos) || pos < 0 || pos > 22 * 72) return undefined;
    stops.push({ posPt: pos, align });
  }
  return stops;
}

export function OfficeWordTabStopsDialog({
  session,
  blockId,
  current,
  locked,
  onClose
}: {
  session: OfficeSession;
  blockId: string;
  current: TabStop[];
  locked: boolean;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const [positions, setPositions] = useState(
    current
      .map((stop) => String(stop.posPt))
      .join(', ')
  );
  const [align, setAlign] = useState<TabStop['align']>(current[0]?.align ?? 'left');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const apply = async (stops: TabStop[]) => {
    if (locked || saving) return;
    setSaving(true);
    setError('');
    const success = await session.run('transact', {
      commands: [{ type: 'setParagraphStyle', blockId, tabStops: stops }]
    });
    setSaving(false);
    if (success) onClose();
    else setError(interfaceCopy('制表位未更新，请检查文档状态后重试。'));
  };
  const save = () => {
    const stops = parseTabStopPositions(positions, align);
    if (!stops) {
      setError(interfaceCopy('请输入以逗号分隔的非负制表位位置（磅），例如 36, 144。'));
      return;
    }
    void apply(stops);
  };
  return (
    <Modal
      open
      title={interfaceCopy('制表位')}
      overlaySize="compact"
      onCancel={() => onClose()}
      onOk={() => save()}
      okText={interfaceCopy('确定')}
      cancelText={interfaceCopy('取消')}
      confirmLoading={saving}
      okButtonProps={{ disabled: locked }}
      cancelButtonProps={{ disabled: saving }}
      closable={!saving}
      keyboard={!saving}
      mask={{ closable: !saving }}
    >
      <div className="office-word-bookmark-fields">
        <label>
          {interfaceCopy('位置（磅，逗号分隔）')}
          <TextInput
            aria-label={interfaceCopy('制表位位置')}
            placeholder={interfaceCopy('例如 36, 144, 216')}
            value={positions}
            disabled={locked || saving}
            onChange={(event) => {
              setPositions(event.target.value);
              setError('');
            }}
          />
        </label>
        <label>
          {interfaceCopy('对齐方式')}
          <Select
            aria-label={interfaceCopy('制表位对齐')}
            value={align}
            disabled={locked || saving}
            onChange={(value) => setAlign(value as TabStop['align'])}
            options={ALIGNMENTS.map((value) => ({ value, label: value }))}
          />
        </label>
        {error ? (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        ) : null}
        <div className="office-word-bookmark-actions">
          <Button
            type="text"
            disabled={locked || saving}
            onClick={() => void apply([])}
          >
            {interfaceCopy('清除全部')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
