import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { renderText, type DisplayParagraph } from '../../packages/office-kernel/src/text';
import { OfficePptScene } from '../../packages/plugins/src/modules/office/client/OfficePptScene';
import {
  OfficePptTextEditor,
  selectOfficeTextRange
} from '../../packages/plugins/src/modules/office/client/OfficePptTextEditor';
import { replaceSvgDraftText } from '../../packages/plugins/src/modules/office/client/officePptTextLayout';
import type { OfficeElement } from '../../src/client/shared/api/types/office';
import { OfficeColorPicker } from '../../packages/plugins/src/modules/office/client/OfficeStylePickers';

function HighlightPickerFixture() {
  const [color, setColor] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [revision, setRevision] = useState(1);
  return (
    <>
      <OfficeColorPicker
        label="文本高亮颜色"
        value={color}
        disabled={saving}
        allowTransparent
        transparentLabel="无高亮"
        closeOnPick
        onChange={(value) => {
          setColor(value);
          setSaving(true);
        }}
      >
        <button type="button" disabled={saving}>
          高亮
        </button>
      </OfficeColorPicker>
      <button
        id="finish-save"
        onClick={() => {
          setSaving(false);
          setRevision((value) => value + 1);
        }}
      >
        Finish save
      </button>
      <button id="outside" onClick={() => setRevision((value) => value + 1)}>
        Refresh
      </button>
      <span id="revision">{revision}</span>
      <span id="color">{color ?? 'transparent'}</span>
    </>
  );
}

function Fixture() {
  const query = new URLSearchParams(location.search);
  const scale = Number(query.get('scale') ?? 1);
  const anchor = (query.get('anchor') ?? 't') as 't' | 'ctr' | 'b';
  const rotation = Number(query.get('rotation') ?? 0);
  const characterSpacingPt = Number(query.get('spacing') ?? 0);
  const highlightColor = query.get('highlight') ?? 'transparent';
  const scripted = query.has('scripted');
  const text = scripted ? 'ABCD' : '中文 ABC 😀 混排文字自动换行测试\n\n第二段';
  const paragraphs: DisplayParagraph[] = scripted
    ? [
        {
          align: 'left',
          level: 0,
          runs: [
            { text: 'A', fontSizePt: 24, underline: true },
            { text: 'B', fontSizePt: 18, underline: true, baseline: 30000 },
            { text: 'C', fontSizePt: 18, underline: true, baseline: -25000 },
            { text: 'D', fontSizePt: 24, underline: true }
          ]
        }
      ]
    : text.split('\n').map((text, index) => ({
        align: index === 2 ? 'right' : 'left',
        level: 0,
        lineSpacing: 1.2,
        spaceBeforePx: 4,
        spaceAfterPx: 6,
        runs: [
          {
            text,
            fontSizePt: index === 2 ? 24 : 18,
            latin: 'Arial',
            ea: 'Noto Sans CJK SC',
            bold: index === 2,
            baseline: index === 2 ? 30000 : 0
          }
        ]
      }));
  for (const paragraph of paragraphs)
    for (const run of paragraph.runs) {
      run.characterSpacingPt = characterSpacingPt;
      run.highlightColor = highlightColor;
    }
  const [source, setSource] = useState(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 240"><rect width="400" height="240" fill="white"/><g data-element="shape" transform="rotate(${rotation} 200 120)">${renderText(paragraphs, 30, 20, 300, 190, anchor, 1)}</g></svg>`
  );
  const [element, setElement] = useState<OfficeElement>({
    elementId: 'shape',
    kind: 'shape',
    name: 'text',
    capability: 'editableVerified',
    text,
    paragraphs: text.split('\n').map((text, index) => ({ paragraphId: `p-${index}`, text }))
  });
  const [draft, setDraft] = useState<string>();
  const [softBreakOffsets, setSoftBreakOffsets] = useState<number[]>();
  const [editing, setEditing] = useState(false);
  const [composing, setComposing] = useState(false);
  const doc = new DOMParser().parseFromString(source, 'image/svg+xml');
  if (draft !== undefined && draft !== element.text)
    replaceSvgDraftText(
      doc,
      doc.querySelector('[data-element]')!,
      element,
      draft,
      softBreakOffsets
    );
  const svg = new XMLSerializer().serializeToString(doc);
  const noop = () => {};
  return (
    <>
      <button id="toggle" onClick={() => setEditing((current) => !current)}>
        Edit
      </button>
      <button
        id="ack"
        onClick={() => {
          setSource(svg);
          setElement({ ...element, text: draft ?? element.text });
          setDraft(undefined);
        }}
      >
        Acknowledge
      </button>
      <button
        id="select"
        onClick={() => {
          const input = document.querySelector<HTMLElement>('[data-office-text-editor]')!;
          input.focus();
          selectOfficeTextRange(input, 0, 2);
        }}
      >
        Select
      </button>
      <output id="draft">{draft ?? element.text}</output>
      <output id="composition">{String(composing)}</output>
      <div
        className="office-ppt-board"
        style={{ position: 'relative', width: 400 * scale, height: 240 * scale }}
      >
        <OfficePptScene svg={svg} label="slide" onClick={noop} />
        {editing && (
          <div style={{ position: 'absolute', inset: 0 }}>
            <OfficePptTextEditor
              element={{ ...element, text: draft ?? element.text }}
              svg={source}
              svgScale={scale}
              style={{ fontSize: 24 * scale, fontFamily: 'Arial', lineHeight: 1.2 }}
              ariaLabel="text"
              autoFocus
              onInput={(text, offsets) => {
                setDraft(text);
                setSoftBreakOffsets(offsets);
              }}
              onSoftBreak={noop}
              onSelect={noop}
              onBlur={noop}
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={(text, offsets) => {
                setSoftBreakOffsets(offsets);
                setComposing(false);
                setDraft(text);
              }}
              onKeyDown={noop}
            />
          </div>
        )}
      </div>
    </>
  );
}
createRoot(document.getElementById('root')!).render(
  new URLSearchParams(location.search).has('picker') ? <HighlightPickerFixture /> : <Fixture />
);
