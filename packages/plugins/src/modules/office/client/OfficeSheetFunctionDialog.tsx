import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useMemo, useState } from 'react';
import { Button, Input, ListItemButton, Modal } from '@keeco/components/basic';
import {
  SHEET_FUNCTION_CATEGORIES,
  sheetFunctionIndex,
  type SheetFunction
} from './officeSheetFunctionCatalog';

/** The formula text a chosen function writes into the cell: a leading `=` and an
 *  open parenthesis, so the reader finishes the arguments in place. A no-argument
 *  function closes at once (`=TODAY()`). */
export function sheetFunctionDraft(fn: SheetFunction): string {
  return fn.signature ? `=${fn.name}(` : `=${fn.name}()`;
}

/** A searchable function picker (公式 → 函数库). Choosing a function inserts its
 *  stub into the cell being edited; the reader completes the arguments there,
 *  which is where Excel also leaves them. */
export function OfficeSheetFunctionDialog({
  onPick,
  onClose
}: {
  /** Insert the chosen function's draft into the active cell's editor. */
  onPick: (draft: string) => void;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const [query, setQuery] = useState('');
  const all = useMemo(() => sheetFunctionIndex(), []);
  const needle = query.trim().toUpperCase();
  const matches = needle
    ? all.filter((fn) => fn.name.toUpperCase().includes(needle) || fn.label.includes(query.trim()))
    : all;
  // A query flattens the list; otherwise keep the Excel-style categories.
  const groups = needle
    ? [{ key: 'search', label: '搜索结果', functions: matches }]
    : SHEET_FUNCTION_CATEGORIES;
  const choose = (fn: SheetFunction) => {
    onPick(sheetFunctionDraft(fn));
    onClose();
  };
  return (
    <Modal
      title={interfaceCopy('函数库')}
      open
      centered
      overlaySize="compact"
      onCancel={onClose}
      destroyOnHidden
      footer={
        <Button type="text" onClick={onClose}>
          {interfaceCopy('关闭')}
        </Button>
      }
    >
      <div className="office-sheet-size-dialog">
        <label className="office-sheet-size-field">
          <span>{interfaceCopy('搜索函数')}</span>
          <Input
            aria-label={interfaceCopy('搜索函数')}
            value={query}
            placeholder={interfaceCopy('输入函数名或说明，如 SUM 或 求和')}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <div className="office-sheet-function-list" role="list" aria-label={interfaceCopy('函数')}>
          {groups.map((group) => (
            <div key={group.key} className="office-sheet-function-group">
              <p className="office-sheet-function-category">{interfaceCopy(group.label)}</p>
              {group.functions.map((fn) => (
                <ListItemButton
                  key={fn.name}
                  variant="row"
                  className="office-sheet-function-row"
                  role="listitem"
                  onClick={() => choose(fn)}
                >
                  <strong>{fn.name}</strong>
                  <span>{interfaceCopy(fn.label)}</span>
                  {fn.signature ? <code>{fn.signature}</code> : null}
                </ListItemButton>
              ))}
            </div>
          ))}
          {matches.length === 0 ? (
            <p className="office-sheet-size-target" role="status">
              {interfaceCopy('没有匹配的函数')}
            </p>
          ) : null}
        </div>
      </div>
    </Modal>
  );
}
