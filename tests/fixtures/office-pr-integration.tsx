import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { setupI18n } from '../../src/client/shared/i18n';
import { OfficeWordContent } from '../../packages/plugins/src/modules/office/client/OfficeWordContent';
import {
  OfficeWordText,
  restoreWordRange
} from '../../packages/plugins/src/modules/office/client/OfficeWordText';
import { wordParagraphStyle } from '../../packages/plugins/src/modules/office/client/OfficeWordStyle';
import { OfficeSheetEditor } from '../../packages/plugins/src/modules/office/client/OfficeStructuredEditors';
import { OfficeViewActive } from '../../packages/plugins/src/modules/office/client/officeViewState';
import type { OfficeSession } from '../../packages/plugins/src/modules/office/client/useOfficeSession';
import type { DocxBlock } from '../../src/client/shared/api/types/office';
void setupI18n('zh-CN');
const words: DocxBlock = {
  blockId: 'p1',
  type: 'paragraph',
  editable: true,
  text: '缩放字符相邻文字',
  textBaseFormat: { fontSizePt: 20, fontLatin: 'Arial' },
  runs: [
    { text: '缩放字符', format: { characterScale: 200 } },
    { text: '相邻文字', format: {} }
  ]
};
function Fixture() {
  const [value, setValue] = useState(words.text!);
  const [hidden, setHidden] = useState<string[]>([]);
  const [last, setLast] = useState<unknown>(null);
  const session = {
    document: {
      documentId: 'review-fixture',
      format: 'xlsx',
      version: hidden.length + 1,
      digest: String(hidden),
      result: {
        inspect: {
          kind: 'xlsx',
          sheets: [
            {
              sheetId: 's1',
              name: 'Sheet1',
              cells: [
                { cell: 'A1', value: 'source', format: { bold: true } },
                { cell: 'B1', value: '旋转文字', format: { textRotation: 90, fontSizePt: 18 } },
                { cell: 'C1', value: '竖排', format: { textRotation: 255 } }
              ],
              hiddenColumns: hidden,
              window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 }
            }
          ]
        }
      }
    },
    capabilities: {
      formatCapabilities: [
        { format: 'xlsx', commands: ['setColumnHidden', 'setCellStyle', 'setRangeStyle'] }
      ]
    },
    staged: {},
    values: {},
    stage: (_key: string, commands: unknown) => setLast(commands),
    run: async (
      _operation: string,
      input: { commands: Array<{ type: string; column: string; hidden: boolean }> }
    ) => {
      setLast(input.commands);
      for (const command of input.commands)
        if (command.type === 'setColumnHidden') {
          const [from, to = from] = command.column.split(':');
          const names = Array.from(
            { length: to!.charCodeAt(0) - from!.charCodeAt(0) + 1 },
            (_, i) => String.fromCharCode(from!.charCodeAt(0) + i)
          );
          setHidden((old) =>
            command.hidden
              ? [...new Set([...old, ...names])]
              : old.filter((name) => !names.includes(name))
          );
        }
      return true;
    }
  } as unknown as OfficeSession;
  return (
    <>
      <div id="word-reading" style={{ fontSize: '20pt', width: 600 }}>
        <OfficeWordContent block={words} />
      </div>
      <div id="word-wrapping" style={{ fontSize: '20pt', width: 120 }}>
        <OfficeWordContent block={words} />
      </div>
      <div
        id="distributed"
        style={{ width: 400, fontSize: 24, ...wordParagraphStyle({ align: 'distribute' }) }}
      >
        <OfficeWordContent
          block={{ ...words, text: '分散对齐', runs: [{ text: '分散对齐', format: {} }] }}
        />
      </div>
      <OfficeWordText
        block={words}
        value={value}
        label="缩放编辑"
        className="word-test"
        style={{ fontSize: '20pt', width: 600 }}
        disabled={false}
        onFocus={() => {}}
        onRange={() => {}}
        onChange={setValue}
      />
      <button
        id="select-word"
        onClick={() => {
          const node = document.querySelector<HTMLElement>('[role=textbox]')!;
          node.focus();
          restoreWordRange(node, { start: 1, count: 3 });
        }}
      >
        Select
      </button>
      <pre id="last-command">{JSON.stringify(last)}</pre>
      <div style={{ height: 500 }}>
        <OfficeViewActive.Provider value={true}>
          <OfficeSheetEditor session={session} onSelection={() => {}} />
        </OfficeViewActive.Provider>
      </div>
    </>
  );
}
createRoot(document.getElementById('root')!).render(<Fixture />);
