import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { Button, Input, Modal, Select } from '@keeco/components/basic';
import type { OfficeSession } from './useOfficeSession';

const MAX_OPTIONS = 32;
const MAX_OPTION_LENGTH = 255;

/** Split the draft into dropdown options. Commas and line breaks both separate
 *  items, matching how Excel reads an inline list; a value therefore never
 *  contains a comma, which is what the engine's validation requires. */
function dropdownOptions(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

type RuleKind = 'list' | 'listSource' | 'whole' | 'decimal';
type RuleOperator =
  | 'between'
  | 'notBetween'
  | 'greaterThan'
  | 'lessThan'
  | 'greaterThanOrEqual'
  | 'lessThanOrEqual'
  | 'equal'
  | 'notEqual';

const operators: Array<[RuleOperator, string]> = [
  ['between', '介于'],
  ['notBetween', '不介于'],
  ['greaterThan', '大于'],
  ['lessThan', '小于'],
  ['greaterThanOrEqual', '大于或等于'],
  ['lessThanOrEqual', '小于或等于'],
  ['equal', '等于'],
  ['notEqual', '不等于']
];

const twoBounds = (operator: RuleOperator) => operator === 'between' || operator === 'notBetween';

/** Parse a numeric bound; an empty or non-finite input is invalid. */
function parseBound(text: string): number | undefined {
  const trimmed = text.trim();
  if (trimmed === '') return undefined;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : undefined;
}

/** Mirrors the engine's listSource acceptance: a plain A1 range on this sheet
 *  (`$A$1:$A$10`) or another tab (`Data!$A$1:$A$10`), optionally with `$`
 *  markers. Unions, whole rows/columns and formulas are refused upstream, so a
 *  cheap shape check here keeps the confirm button honest. */
function validListSource(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 255 || trimmed.startsWith('=')) return false;
  const sheet = String.raw`(?:'(?:[^']|'')+'|[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_.\u0080-\uFFFF]*)!`;
  const cell = String.raw`\$?[A-Za-z]{1,3}\$?[1-9]\d*`;
  return new RegExp(`^(?:${sheet})?${cell}:${cell}$`).test(trimmed);
}

/** Data validation over the selected range: a dropdown list (inline options or
 *  a cell-range source), or a numeric (whole/decimal) rule; also clears one. */
export function OfficeSheetDataValidationDialog({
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
  const [kind, setKind] = useState<RuleKind>('list');
  const [text, setText] = useState('');
  const [source, setSource] = useState('');
  const [operator, setOperator] = useState<RuleOperator>('between');
  const [value1, setValue1] = useState('');
  const [value2, setValue2] = useState('');
  const locked = Boolean(
    disabled || session.busy || session.conflict || session.uncertain || session.awaitingRefresh
  );
  const options = dropdownOptions(text);
  const tooMany = options.length > MAX_OPTIONS;
  const tooLong = options.some((option) => [...option].length > MAX_OPTION_LENGTH);
  const listInvalid = !options.length || tooMany || tooLong;
  const sourceInvalid = !validListSource(source);
  const bound1 = parseBound(value1);
  const bound2 = parseBound(value2);
  const numericInvalid = bound1 === undefined || (twoBounds(operator) && bound2 === undefined);
  const invalid =
    kind === 'list' ? listInvalid : kind === 'listSource' ? sourceInvalid : numericInvalid;
  const apply = (next: 'none' | RuleKind) => {
    if (locked) return;
    if (next !== 'none' && invalid) return;
    void session.run('transact', {
      commands: [
        {
          type: 'setDataValidation',
          sheetId,
          range: range.address,
          kind: next,
          ...(next === 'list' ? { values: options } : {}),
          ...(next === 'listSource' ? { source: source.trim() } : {}),
          ...(next === 'whole' || next === 'decimal'
            ? {
                operator,
                value1: bound1!,
                ...(twoBounds(operator) ? { value2: bound2! } : {})
              }
            : {})
        }
      ]
    });
    onClose();
  };
  const hint =
    kind === 'list'
      ? tooMany
        ? interfaceCopy('最多 {{v0}} 个选项', { v0: MAX_OPTIONS })
        : tooLong
          ? interfaceCopy('每个选项最多 {{v0}} 个字符', { v0: MAX_OPTION_LENGTH })
          : interfaceCopy('每行一个选项，或用逗号分隔')
      : kind === 'listSource'
        ? interfaceCopy('引用单元格区域，例如 $A$1:$A$10 或 数据!$A$1:$A$10')
        : interfaceCopy('输入数值边界；介于需要上下两个边界');
  return (
    <Modal
      title={interfaceCopy('数据验证')}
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
            {interfaceCopy('清除验证')}
          </Button>
          <Button
            type="primary"
            disabled={locked || invalid}
            title={locked ? interfaceCopy('请先保存当前草稿') : undefined}
            onClick={() => apply(kind)}
          >
            {interfaceCopy('确定')}
          </Button>
        </>
      }
    >
      <div className="office-sheet-size-dialog">
        <label className="office-sheet-size-field">
          <span>{interfaceCopy('类型')}</span>
          <Select
            aria-label={interfaceCopy('类型')}
            value={kind}
            disabled={locked}
            onChange={(value) => setKind(value as RuleKind)}
            options={[
              { value: 'list', label: interfaceCopy('下拉列表') },
              { value: 'listSource', label: interfaceCopy('区域来源') },
              { value: 'whole', label: interfaceCopy('整数') },
              { value: 'decimal', label: interfaceCopy('小数') }
            ]}
          />
        </label>
        {kind === 'list' ? (
          <label className="office-sheet-size-field">
            <span>{interfaceCopy('选项')}</span>
            <Input.TextArea
              aria-label={interfaceCopy('下拉选项')}
              value={text}
              autoSize={{ minRows: 4, maxRows: 8 }}
              placeholder={interfaceCopy('例如：是、否、待定')}
              onChange={(event) => setText(event.target.value)}
            />
          </label>
        ) : kind === 'listSource' ? (
          <label className="office-sheet-size-field">
            <span>{interfaceCopy('来源区域')}</span>
            <Input
              aria-label={interfaceCopy('来源区域')}
              value={source}
              placeholder={interfaceCopy('例如：$A$1:$A$10')}
              onChange={(event) => setSource(event.target.value)}
            />
          </label>
        ) : (
          <>
            <label className="office-sheet-size-field">
              <span>{interfaceCopy('条件')}</span>
              <Select
                aria-label={interfaceCopy('条件')}
                value={operator}
                disabled={locked}
                onChange={(value) => setOperator(value as RuleOperator)}
                options={operators.map(([value, label]) => ({
                  value,
                  label: interfaceCopy(label)
                }))}
              />
            </label>
            <label className="office-sheet-size-field">
              <span>{twoBounds(operator) ? interfaceCopy('最小值') : interfaceCopy('数值')}</span>
              <Input
                aria-label={interfaceCopy('数值')}
                value={value1}
                disabled={locked}
                inputMode="decimal"
                onChange={(event) => setValue1(event.target.value)}
              />
            </label>
            {twoBounds(operator) ? (
              <label className="office-sheet-size-field">
                <span>{interfaceCopy('最大值')}</span>
                <Input
                  aria-label={interfaceCopy('最大值')}
                  value={value2}
                  disabled={locked}
                  inputMode="decimal"
                  onChange={(event) => setValue2(event.target.value)}
                />
              </label>
            ) : null}
          </>
        )}
        <p className="office-sheet-size-target" role="status">
          {hint}
        </p>
        <p className="office-sheet-size-target">
          {interfaceCopy('作用范围 · {{v0}}', { v0: range.address })}
        </p>
      </div>
    </Modal>
  );
}
