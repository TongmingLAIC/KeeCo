import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { Button, Input, Modal, Select } from '@keeco/components/basic';
import type { OfficeSession } from './useOfficeSession';

const OPERATORS = [
  ['greaterThan', '大于'],
  ['greaterThanOrEqual', '大于或等于'],
  ['lessThan', '小于'],
  ['lessThanOrEqual', '小于或等于'],
  ['between', '介于'],
  ['notBetween', '不介于'],
  ['equal', '等于'],
  ['notEqual', '不等于']
] as const;

type Operator = (typeof OPERATORS)[number][0];

/** Operators that compare against two values (lower and upper bounds). */
const twoBounds = (operator: Operator) => operator === 'between' || operator === 'notBetween';

/** A cellIs conditional-format rule over the selected range; also clears one. */
export function OfficeSheetConditionalFormatDialog({
  sheetId,
  range,
  session,
  disabled = false,
  onClose
}: {
  sheetId: string;
  range: { address: string };
  session: OfficeSession;
  disabled?: boolean;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const [operator, setOperator] = useState<Operator>('greaterThan');
  const [value1, setValue1] = useState('');
  const [value2, setValue2] = useState('');
  const [fill, setFill] = useState('#FFEB3B'); // token-exempt: user-facing default fill, not a style.
  const locked = Boolean(
    disabled || session.busy || session.conflict || session.uncertain || session.awaitingRefresh
  );
  const invalid =
    value1.trim() === '' ||
    (twoBounds(operator) && value2.trim() === '') ||
    !/^#[0-9A-Fa-f]{6}$/.test(fill);
  const apply = (
    rule: 'none' | { operator: Operator; value1: string; value2?: string; fill: string }
  ) => {
    if (locked) return;
    void session.run('transact', {
      commands: [{ type: 'setConditionalFormat', sheetId, range: range.address, rule }]
    });
    onClose();
  };
  return (
    <Modal
      title={interfaceCopy('条件格式')}
      open
      centered
      overlaySize="compact"
      onCancel={onClose}
      destroyOnHidden
      footer={
        <>
          <Button type="text" onClick={onClose}>
            {interfaceCopy('取消')}
          </Button>
          <Button
            type="text"
            disabled={locked}
            title={locked ? interfaceCopy('请先保存当前草稿') : undefined}
            onClick={() => apply('none')}
          >
            {interfaceCopy('清除规则')}
          </Button>
          <Button
            type="primary"
            disabled={locked || invalid}
            title={locked ? interfaceCopy('请先保存当前草稿') : undefined}
            onClick={() =>
              apply({
                operator,
                value1: value1.trim(),
                ...(twoBounds(operator) ? { value2: value2.trim() } : {}),
                fill
              })
            }
          >
            {interfaceCopy('确定')}
          </Button>
        </>
      }
    >
      <div className="office-sheet-size-dialog">
        <label className="office-sheet-size-field">
          <span>{interfaceCopy('条件')}</span>
          <Select
            aria-label={interfaceCopy('条件')}
            value={operator}
            onChange={(value) => setOperator(value as Operator)}
            options={OPERATORS.map(([key, label]) => ({ value: key, label: interfaceCopy(label) }))}
          />
        </label>
        <label className="office-sheet-size-field">
          <span>{twoBounds(operator) ? interfaceCopy('下限') : interfaceCopy('值')}</span>
          <Input
            aria-label={interfaceCopy('值')}
            value={value1}
            placeholder={interfaceCopy('例如：100')}
            onChange={(event) => setValue1(event.target.value)}
          />
        </label>
        {twoBounds(operator) ? (
          <label className="office-sheet-size-field">
            <span>{interfaceCopy('上限')}</span>
            <Input
              aria-label={interfaceCopy('上限')}
              value={value2}
              placeholder={interfaceCopy('例如：200')}
              onChange={(event) => setValue2(event.target.value)}
            />
          </label>
        ) : null}
        <label className="office-sheet-size-field">
          <span>{interfaceCopy('填充色')}</span>
          <Input
            aria-label={interfaceCopy('填充色')}
            value={fill}
            placeholder="#FFEB3B" // token-exempt: mirrors the default fill value.
            onChange={(event) => setFill(event.target.value)}
          />
        </label>
        <p className="office-sheet-size-target">
          {interfaceCopy('作用范围 · {{v0}}', { v0: range.address })}
        </p>
      </div>
    </Modal>
  );
}
