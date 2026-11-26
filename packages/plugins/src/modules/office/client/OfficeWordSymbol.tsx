import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@keeco/components/basic';
import type { OfficeCommand } from '@keeco/shared/api/types/office';
import type { OfficeSession } from './useOfficeSession';
import { wordDraftBlock, wordStructuralDraft } from './officeWordEditing';
import type { WordTextRange } from './OfficeWordText';

/** Curated symbol groups Word users insert most often. Each glyph is a plain
 * Unicode scalar so it round-trips through replaceTextRange without a font
 * dependency; the picker never writes a private-use or surrogate code point. */
const SYMBOL_GROUPS = [
  {
    label: '常用符号',
    symbols: ['©', '®', '™', '°', '±', '×', '÷', '≈', '≠', '≤', '≥', '∞', 'µ', 'π', '√', '∑']
  },
  {
    label: '标点与货币',
    symbols: ['—', '–', '…', '·', '§', '¶', '†', '‡', '€', '£', '¥', '¢', '‰', '′', '″', '¿']
  },
  {
    label: '箭头与几何',
    symbols: ['←', '→', '↑', '↓', '↔', '↕', '⇒', '⇐', '■', '□', '▲', '△', '●', '○', '◆', '◇']
  },
  {
    label: '希腊字母',
    symbols: ['α', 'β', 'γ', 'δ', 'ε', 'θ', 'λ', 'µ', 'π', 'σ', 'φ', 'ω', 'Ω', 'Δ', 'Σ', 'Φ']
  }
] as const;

export interface WordSymbolSelection extends WordTextRange {
  blockId: string;
  paragraphText: string;
}

/** Require one printable Unicode scalar, excluding standalone invisible input. */
export function validSymbolGlyph(value: string): boolean {
  if (!value) return false;
  const scalars = [...value];
  if (scalars.length !== 1) return false;
  // Unicode categories also cover C1 controls, formatting controls and lone
  // UTF-16 surrogates. Default-ignorable characters include variation selectors.
  return !/[\s\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/u.test(value);
}

export function OfficeWordSymbolDialog({
  session,
  selection,
  locked,
  onInsert,
  onClose
}: {
  session: OfficeSession;
  selection: WordSymbolSelection;
  locked: boolean;
  onInsert: (target: WordSymbolSelection, next: WordSymbolSelection) => void;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const firstSymbol = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  useEffect(() => {
    firstSymbol.current?.focus();
  }, []);
  const save = async (value: string) => {
    if (locked || saving) return;
    if (!validSymbolGlyph(value)) {
      setError(interfaceCopy('请选择一个有效符号。'));
      return;
    }
    const draft = wordStructuralDraft(
      session.document?.result?.inspect?.blocks ?? [],
      session.staged
    );
    const baseline = draft.blocks.find((block) => block.blockId === selection.blockId);
    if (
      !baseline ||
      baseline.editable === false ||
      baseline.truncated ||
      wordDraftBlock(baseline, draft.staged).text !== selection.paragraphText
    ) {
      setError(interfaceCopy('这段文字已发生变化，请在文档中重新选择插入位置。'));
      return;
    }
    setSaving(true);
    setError('');
    const commands: OfficeCommand[] = [
      {
        type: 'replaceTextRange',
        blockId: selection.blockId,
        start: selection.start,
        count: selection.count,
        text: value
      }
    ];
    const success = await session.run('transact', { commands });
    setSaving(false);
    if (success) {
      const text = [...selection.paragraphText];
      text.splice(selection.start, selection.count, value);
      onInsert(selection, {
        blockId: selection.blockId,
        start: selection.start + [...value].length,
        count: 0,
        paragraphText: text.join('')
      });
    } else setError(interfaceCopy('符号未插入，请检查文档状态后重试。'));
  };
  return (
    <section
      role="dialog"
      aria-modal={false}
      aria-labelledby={titleId}
      className="office-word-symbol-window"
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        if (!saving) onClose();
      }}
    >
      <div className="office-word-symbol-header">
        <h3 id={titleId}>{interfaceCopy('插入符号')}</h3>
        <Button type="text" disabled={saving} onClick={onClose}>
          {interfaceCopy('关闭')}
        </Button>
      </div>
      <div className="office-word-symbol-fields">
        {SYMBOL_GROUPS.map((group) => (
          <fieldset key={group.label} className="office-word-symbol-group">
            <legend>{interfaceCopy(group.label)}</legend>
            <div className="office-word-symbol-grid">
              {group.symbols.map((symbol, index) => (
                <Button
                  key={`${group.label}-${index}-${symbol}`}
                  type="text"
                  aria-label={interfaceCopy('插入符号 {{v0}}', { v0: symbol })}
                  ref={group === SYMBOL_GROUPS[0] && index === 0 ? firstSymbol : undefined}
                  disabled={locked || saving}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    setError('');
                    void save(symbol);
                  }}
                >
                  <span className="office-word-symbol-glyph" aria-hidden>
                    {symbol}
                  </span>
                </Button>
              ))}
            </div>
          </fieldset>
        ))}
        {error ? (
          <p className="office-word-symbol-error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </section>
  );
}
