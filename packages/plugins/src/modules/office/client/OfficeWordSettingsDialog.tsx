import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useId, useState, type ReactNode } from 'react';
import { Palette } from 'lucide-react';
import { Button, Checkbox, InputNumber, Modal, Segmented, Select } from '@keeco/components/basic';
import { ColorInput } from '@keeco/components/basic/SpecialFields';
import type { DocxBlock, UnderlineStyle } from '@keeco/shared/api/types/office';
import { OFFICE_THEME_EA_FONTS, OFFICE_THEME_LATIN_FONTS } from './OfficeStylePickers';
import { OfficeWordTabStopsDialog, type TabStop } from './OfficeWordTabStopsDialog';
import { OfficeWordAsianTypographyDialog } from './OfficeWordAsianTypographyDialog';
import type { OfficeSession } from './useOfficeSession';
import { underlineCssStyle, underlineStyle } from './OfficeWordStyle';
import { underlineStyles } from './OfficeWordStyleMenus';
import './OfficeWordSettingsDialog.css';

type Format = NonNullable<DocxBlock['format']>;
export type WordSettingsKind = 'font' | 'paragraph';
const previewNotice = '仅预览设置，暂不应用到文档';

/** Map the dialog's underline label back to its OOXML style. */
function underlineDraftStyle(label: string | number | boolean): UnderlineStyle {
  return underlineStyles.find(([, name]) => name === label)?.[0] ?? 'single';
}

const ALIGN_BY_LABEL = {
  左对齐: 'left',
  居中: 'center',
  右对齐: 'right',
  两端对齐: 'justify',
  分散对齐: 'distribute'
} as const;

const TEXT_ALIGN_BY_LABEL = {
  顶端: 'top',
  居中: 'center',
  基线: 'baseline',
  底部: 'bottom',
  自动: 'auto'
} as const;

/** `touched` limits the payload to the fields the user edited, so opening the
 *  dialog and pressing 确定 never rewrites defaults the document did not have. */
type Touched = ReadonlySet<string>;

/** Translate the font draft into one setRunStyle payload. A blank font name
 *  means "inherit" and is omitted; an unchecked underline is `false` so it
 *  clears the line. */
export function wordRunChangeFromDraft(
  draft: Record<string, string | number | boolean>,
  touched?: Touched
): Record<string, unknown> {
  const has = (key: string) => !touched || touched.has(key);
  const change: Record<string, unknown> = {};
  // The engine rejects an empty font name, so "默认字体"/"使用中文字体" (inherit)
  // is left out rather than written as an empty rFonts attribute.
  if (has('fontEa') && draft.fontEa !== '默认字体') change.fontEa = String(draft.fontEa ?? '');
  if (has('fontLatin') && draft.fontLatin !== '(使用中文字体)')
    change.fontLatin = String(draft.fontLatin ?? '');
  if (has('shape')) {
    const shape = String(draft.shape ?? '常规');
    change.bold = shape.includes('加粗');
    change.italic = shape.includes('倾斜');
  }
  if (has('size')) change.fontSizePt = Number(draft.size ?? 10.5);
  if (has('underline'))
    change.underline =
      draft.underline === '(无)' ? false : underlineDraftStyle(draft.underline ?? '');
  // Both colours are document ink written into the docx run, not app theme values.
  if (has('underlineColor')) change.underlineColor = String(draft.underlineColor ?? '#000000'); // token-exempt: docx underline ink
  if (has('color')) change.textColor = String(draft.color ?? '#000000'); // token-exempt: docx run ink
  if (has('strike')) change.strike = draft.strike === true;
  if (has('doubleStrike')) change.doubleStrike = draft.doubleStrike === true;
  if (has('uppercase')) change.caps = draft.uppercase === true;
  if (has('smallCaps')) change.smallCaps = draft.smallCaps === true;
  if (has('superscript') || has('subscript'))
    change.verticalAlign =
      draft.superscript === true
        ? 'superscript'
        : draft.subscript === true
          ? 'subscript'
          : 'baseline';
  if (has('scale'))
    change.characterScale = Math.min(600, Math.max(1, Math.round(Number(draft.scale ?? 100))));
  if (has('spacing') || has('spacingValue')) {
    const points =
      draft.spacing === '标准'
        ? 0
        : Number(draft.spacingValue ?? 0) * (draft.spacing === '紧缩' ? -1 : 1);
    change.charSpacingPt = Math.min(100, Math.max(-10, points));
  }
  return change;
}

/** The font dialog's 高级 grid checkbox is a paragraph property, so it becomes
 *  a second command; setRunStyle rejects snapToGrid. */
export function wordGridChangeFromDraft(
  draft: Record<string, string | number | boolean>,
  touched?: Touched
): Record<string, unknown> | undefined {
  if (touched && !touched.has('fontGrid')) return undefined;
  return { snapToGrid: draft.fontGrid === true };
}

/** Translate the paragraph draft into one setParagraphStyle payload. Only the
 *  fields the dialog actually edits are sent; the rest keep their value. */
export function wordParagraphChangeFromDraft(
  draft: Record<string, string | number | boolean>,
  touched?: Touched
): Record<string, unknown> {
  const has = (key: string) => !touched || touched.has(key);
  const change: Record<string, unknown> = {};
  if (has('align'))
    change.align =
      ALIGN_BY_LABEL[String(draft.align ?? '左对齐') as keyof typeof ALIGN_BY_LABEL] ?? 'left';
  if (has('outline')) {
    // The label is localised ("2级" / "Level 2"); the level is its number.
    const level = /(\d+)/.exec(String(draft.outline ?? '正文文本'));
    change.outlineLevel = level ? Number(level[1]) - 1 : 9;
  }
  // The indent controls only offer characters, the one unit the engine stores.
  if (has('left')) change.leftChars = Math.min(20, Math.max(0, Number(draft.left ?? 0)));
  if (has('right')) change.rightChars = Math.min(20, Math.max(0, Number(draft.right ?? 0)));
  if (has('special') || has('specialValue')) {
    const chars = Math.min(20, Math.max(0, Math.round(Number(draft.specialValue ?? 0))));
    if (draft.special === '首行缩进') change.firstLineChars = Math.min(10, chars);
    else if (draft.special === '悬挂缩进') change.hangingChars = chars;
    else change.firstLineChars = 0;
  }
  const beforeLines = String(draft.beforeUnit) === '行';
  const afterLines = String(draft.afterUnit) === '行';
  const spacing = (value: unknown, lines: boolean) =>
    lines
      ? Math.min(50, Math.max(0, Number(value ?? 0)))
      : Math.min(500, Math.max(0, Number(value ?? 0)));
  if (has('before'))
    change[beforeLines ? 'spaceBeforeLines' : 'spaceBeforePt'] = spacing(draft.before, beforeLines);
  if (has('after'))
    change[afterLines ? 'spaceAfterLines' : 'spaceAfterPt'] = spacing(draft.after, afterLines);
  if (has('line') || has('lineValue')) {
    const line = String(draft.line ?? '多倍行距');
    if (line === '单倍行距') change.lineSpacingPercent = 100;
    else if (line === '1.5 倍行距') change.lineSpacingPercent = 150;
    else if (line === '2 倍行距') change.lineSpacingPercent = 200;
    else if (line === '最小值' || line === '固定值') {
      change.lineSpacingPt = Math.min(1000, Math.max(1, Number(draft.lineValue ?? 12)));
      change.lineSpacingRule = line === '固定值' ? 'exact' : 'atLeast';
    } else
      change.lineSpacingPercent = Math.min(
        1000,
        Math.max(10, Math.round(Number(draft.lineValue ?? 1) * 100))
      );
  }
  // Grid and line-breaking checks map to their OOXML fields.
  if (has('noStyleSpace')) change.contextualSpacing = draft.noStyleSpace === true;
  if (has('paragraphGrid')) change.snapToGrid = draft.paragraphGrid === true;
  if (has('keepNext')) change.keepNext = draft.keepNext === true;
  if (has('keepLines')) change.keepLines = draft.keepLines === true;
  if (has('widow')) change.widowControl = draft.widow === true;
  if (has('pageBefore')) change.pageBreakBefore = draft.pageBefore === true;
  if (has('chineseBreak')) change.kinsoku = draft.chineseBreak === true;
  if (has('wordBreak')) change.wordWrap = draft.wordBreak === true;
  if (has('autoLatin')) change.autoSpaceDE = draft.autoLatin === true;
  if (has('autoNumber')) change.autoSpaceDN = draft.autoNumber === true;
  if (has('textAlign'))
    change.textAlignment =
      TEXT_ALIGN_BY_LABEL[String(draft.textAlign ?? '自动') as keyof typeof TEXT_ALIGN_BY_LABEL] ??
      'auto';
  return change;
}

/** A settings dialog over the selected block's format. 确定 sends one command
 *  when it is given a session and block; without them it is a read-only preview. */
export function OfficeWordSettingsDialog({
  kind,
  format,
  blockId,
  session,
  onClose
}: {
  kind: WordSettingsKind;
  format: Format;
  /** The paragraph whose tab stops the 制表位 button edits. */
  blockId?: string;
  session?: OfficeSession;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const id = useId();
  const [tab, setTab] = useState('0');
  const [tabStopsOpen, setTabStopsOpen] = useState(false);
  const [typographyOpen, setTypographyOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [touched, setTouched] = useState<Set<string>>(() => new Set());
  const [draft, setDraft] = useState<Record<string, string | number | boolean>>({
    fontEa: format.fontEa || '默认字体',
    fontLatin: format.fontLatin || '(使用中文字体)',
    shape: format.bold ? (format.italic ? '加粗 倾斜' : '加粗') : format.italic ? '倾斜' : '常规',
    size: format.fontSizePt || 10.5,
    color: format.textColor || '#000000',
    underline:
      underlineStyles.find(([style]) => style === underlineStyle(format.underline))?.[1] ?? '(无)',
    underlineColor: format.underlineColor || '#000000',
    strike: Boolean(format.strike),
    doubleStrike: Boolean(format.doubleStrike),
    uppercase: Boolean(format.caps),
    smallCaps: Boolean(format.smallCaps),
    superscript: format.verticalAlign === 'superscript',
    subscript: format.verticalAlign === 'subscript',
    scale: format.characterScale || 100,
    spacing: format.charSpacingPt ? (format.charSpacingPt > 0 ? '加宽' : '紧缩') : '标准',
    spacingValue: Math.abs(format.charSpacingPt || 0),
    fontGrid: format.snapToGrid !== false,
    align: {
      left: '左对齐',
      center: '居中',
      right: '右对齐',
      justify: '两端对齐',
      distribute: '分散对齐'
    }[format.align || 'left'],
    outline:
      format.outlineLevel === undefined || format.outlineLevel > 8
        ? '正文文本'
        : interfaceCopy('{{v0}}级', { v0: format.outlineLevel + 1 }),
    special: format.firstLineChars ? '首行缩进' : format.hangingChars ? '悬挂缩进' : '(无)',
    specialValue: format.firstLineChars || format.hangingChars || 0,
    left: format.leftChars ?? 0,
    right: format.rightChars ?? 0,
    before: format.spaceBeforeLines ?? format.spaceBeforePt ?? 0,
    after: format.spaceAfterLines ?? format.spaceAfterPt ?? 0,
    beforeUnit: format.spaceBeforeLines !== undefined ? '行' : '磅',
    afterUnit: format.spaceAfterLines !== undefined ? '行' : '磅',
    line:
      format.lineSpacingPt !== undefined
        ? format.lineSpacingRule === 'exact'
          ? '固定值'
          : '最小值'
        : format.lineSpacingPercent === 100
          ? '单倍行距'
          : format.lineSpacingPercent === 150
            ? '1.5 倍行距'
            : format.lineSpacingPercent === 200
              ? '2 倍行距'
              : '多倍行距',
    lineValue: format.lineSpacingPt ?? (format.lineSpacingPercent || 100) / 100,
    noStyleSpace: format.contextualSpacing === true,
    paragraphGrid: format.snapToGrid !== false,
    keepNext: format.keepNext === true,
    keepLines: format.keepLines === true,
    widow: format.widowControl !== false,
    pageBefore: format.pageBreakBefore === true,
    chineseBreak: format.kinsoku !== false,
    wordBreak: format.wordWrap === true,
    autoLatin: format.autoSpaceDE !== false,
    autoNumber: format.autoSpaceDN !== false,
    textAlign:
      format.textAlignment === 'top'
        ? '顶端'
        : format.textAlignment === 'center'
          ? '居中'
          : format.textAlignment === 'baseline'
            ? '基线'
            : format.textAlignment === 'bottom'
              ? '底部'
              : '自动'
  });
  const change = (key: string, value: string | number | boolean) => {
    setTouched((previous) => (previous.has(key) ? previous : new Set(previous).add(key)));
    setDraft((previous) => ({ ...previous, [key]: value }));
  };
  // 确定 sends commands built only from the fields the user edited, so a
  // document keeps the formatting it already had. Without a session or block
  // (standalone preview) it stays a read-only draft.
  const apply = async () => {
    if (!session || !blockId || saving) return;
    const changeSet = font
      ? wordRunChangeFromDraft(draft, touched)
      : wordParagraphChangeFromDraft(draft, touched);
    const grid = font ? wordGridChangeFromDraft(draft, touched) : undefined;
    if (Object.keys(changeSet).length === 0 && !grid) {
      onClose();
      return;
    }
    const commands = [
      ...(Object.keys(changeSet).length > 0
        ? [{ type: font ? 'setRunStyle' : 'setParagraphStyle', blockId, ...changeSet }]
        : []),
      ...(grid ? [{ type: 'setParagraphStyle', blockId, ...grid }] : [])
    ];
    setSaving(true);
    setError('');
    const saved = await session.run('transact', { commands });
    setSaving(false);
    if (saved) onClose();
    else setError(interfaceCopy('设置未保存，请核对文档状态后重试。'));
  };
  const canApply = Boolean(session && blockId) && !saving;
  const choice = (key: string, label: string, values: string[], fallback = values[0]!) => (
    <label className="office-word-settings-field">
      <span>{label}</span>
      <Select
        size="small"
        aria-label={label}
        value={String(draft[key] ?? fallback)}
        options={[...new Set([String(draft[key] ?? fallback), ...values])].map((value) => ({
          value,
          label: interfaceCopy(value)
        }))}
        onChange={(value) => change(key, value)}
      />
    </label>
  );
  const number = (key: string, label: string, unit?: string, disabled = false) => (
    <label className="office-word-settings-field">
      <span>{label}</span>
      <span className="office-word-settings-number">
        <InputNumber
          size="small"
          aria-label={label}
          value={Number(draft[key] ?? 0)}
          disabled={disabled}
          onChange={(value) => {
            if (value !== null) change(key, value);
          }}
        />
        {unit ? <span>{unit}</span> : null}
      </span>
    </label>
  );
  const measure = (key: string, label: string, units: string[], disabled = false) => (
    <div className="office-word-settings-measure">
      {number(key, label, undefined, disabled)}
      <Select
        size="small"
        aria-label={interfaceCopy('{{v0}}单位', { v0: label })}
        disabled={disabled}
        value={String(draft[`${key}Unit`] ?? units[0])}
        options={units.map((value) => ({ value, label: interfaceCopy(value) }))}
        onChange={(value) => {
          // Switching 行/磅 rewrites the same field in a different unit.
          change(`${key}Unit`, value);
          setTouched((previous) => (previous.has(key) ? previous : new Set(previous).add(key)));
        }}
      />
    </div>
  );
  const check = (key: string, label: string, exclusive?: string) => (
    <Checkbox
      checked={Boolean(draft[key])}
      onChange={(event) => {
        const checked = event.target.checked;
        setTouched((previous) => {
          const next = new Set(previous).add(key);
          if (checked && exclusive) next.add(exclusive);
          return next;
        });
        setDraft((previous) => ({
          ...previous,
          [key]: checked,
          ...(checked && exclusive ? { [exclusive]: false } : {})
        }));
      }}
    >
      {label}
    </Checkbox>
  );
  const group = (label: string, children: ReactNode, className = '') => (
    <fieldset className={`office-word-settings-group ${className}`}>
      <legend>{label}</legend>
      {children}
    </fieldset>
  );
  const font = kind === 'font';
  const tabs = font
    ? [interfaceCopy('字体'), interfaceCopy('高级')]
    : [interfaceCopy('缩进和间距'), interfaceCopy('换行和分页'), interfaceCopy('中文版式')];
  return (
    <Modal
      open
      title={font ? interfaceCopy('字体') : interfaceCopy('段落')}
      overlaySize={font ? 'compact' : 'standard'}
      centered
      onCancel={onClose}
      destroyOnHidden
      footer={
        <div className="office-word-settings-footer">
          {!font ? (
            <Button
              type="text"
              disabled={!blockId || !session}
              title={
                !blockId || !session
                  ? interfaceCopy('请先选择段落')
                  : interfaceCopy('设置段落制表位')
              }
              onClick={() => setTabStopsOpen(true)}
            >
              {interfaceCopy('制表位')}
            </Button>
          ) : null}
          <span className="office-word-settings-footer-spacer" />
          <Button type="text" onClick={onClose}>
            {interfaceCopy('取消')}
          </Button>
          <Button
            type="text"
            disabled={!canApply}
            loading={saving}
            title={canApply ? undefined : interfaceCopy(previewNotice)}
            onClick={() => void apply()}
          >
            {interfaceCopy('确定')}
          </Button>
        </div>
      }
    >
      <div className={`office-word-settings ${font ? 'office-word-settings-font' : ''}`}>
        <div className="office-word-settings-tabs">
          <Segmented
            size="small"
            aria-label={font ? interfaceCopy('字体设置分类') : interfaceCopy('段落设置分类')}
            value={tab}
            options={tabs.map((label, index) => ({ label, value: String(index) }))}
            onChange={setTab}
          />
        </div>
        <div className="office-word-settings-content" role="region" aria-label={tabs[Number(tab)]}>
          {font && tab === '0' ? (
            <>
              <div className="office-word-settings-grid">
                {choice('fontEa', interfaceCopy('中文字体'), [
                  '默认字体',
                  ...OFFICE_THEME_EA_FONTS
                ])}
                {choice('shape', interfaceCopy('字形'), ['常规', '倾斜', '加粗', '加粗 倾斜'])}
                {choice('fontLatin', interfaceCopy('西文字体'), [
                  '(使用中文字体)',
                  ...OFFICE_THEME_LATIN_FONTS
                ])}
                <label className="office-word-settings-field">
                  <span>{interfaceCopy('字号')}</span>
                  <Select
                    size="small"
                    data-control="font-size"
                    aria-label={interfaceCopy('字号')}
                    value={Number(draft.size)}
                    options={[
                      ...(![
                        42, 36, 26, 24, 22, 18, 16, 15, 14, 12, 10.5, 9, 7.5, 6.5, 5.5
                      ].includes(Number(draft.size))
                        ? [
                            {
                              value: Number(draft.size),
                              label: interfaceCopy('{{v0}} 磅', { v0: Number(draft.size) })
                            }
                          ]
                        : []),
                      ...(
                        [
                          [interfaceCopy('初号'), 42],
                          [interfaceCopy('小初'), 36],
                          [interfaceCopy('一号'), 26],
                          [interfaceCopy('小一'), 24],
                          [interfaceCopy('二号'), 22],
                          [interfaceCopy('小二'), 18],
                          [interfaceCopy('三号'), 16],
                          [interfaceCopy('小三'), 15],
                          [interfaceCopy('四号'), 14],
                          [interfaceCopy('小四'), 12],
                          [interfaceCopy('五号'), 10.5],
                          [interfaceCopy('小五'), 9],
                          [interfaceCopy('六号'), 7.5],
                          [interfaceCopy('小六'), 6.5],
                          [interfaceCopy('七号'), 5.5]
                        ] as const
                      ).map(([label, value]) => ({ label, value }))
                    ]}
                    onChange={(value) => change('size', value)}
                  />
                </label>
              </div>
              {group(
                interfaceCopy('颜色和下划线'),
                <div className="office-word-settings-grid">
                  <div className="office-word-settings-field">
                    <span>{interfaceCopy('字体颜色')}</span>
                    <ColorInput
                      aria-label={interfaceCopy('字体颜色预览')}
                      value={String(draft.color)}
                      onChange={(value) => change('color', value)}
                    >
                      <span className="office-word-settings-color">
                        <span
                          className="office-word-settings-color-swatch"
                          style={{ background: String(draft.color) }}
                        />
                        <Palette size={14} aria-hidden />
                      </span>
                    </ColorInput>
                  </div>
                  <span />
                  {choice('underline', interfaceCopy('下划线'), [
                    '(无)',
                    '单下划线',
                    '双下划线',
                    '粗下划线',
                    '点状下划线',
                    '虚线下划线',
                    '点划线下划线',
                    '双点划线下划线',
                    '波浪下划线'
                  ])}
                  <div className="office-word-settings-field">
                    <span>{interfaceCopy('下划线颜色')}</span>
                    <ColorInput
                      aria-label={interfaceCopy('下划线颜色预览')}
                      disabled={draft.underline === '(无)'}
                      value={String(draft.underlineColor)}
                      onChange={(value) => change('underlineColor', value)}
                    />
                  </div>
                </div>
              )}
              {group(
                interfaceCopy('效果'),
                <div className="office-word-settings-effects">
                  {check('strike', interfaceCopy('删除线'), 'doubleStrike')}
                  {check('doubleStrike', interfaceCopy('双删除线'), 'strike')}
                  {check('uppercase', interfaceCopy('全部大写字母'), 'smallCaps')}
                  {check('smallCaps', interfaceCopy('小型大写字母'), 'uppercase')}
                  {check('superscript', interfaceCopy('上标'), 'subscript')}
                  {check('subscript', interfaceCopy('下标'), 'superscript')}
                </div>
              )}
            </>
          ) : null}
          {font && tab === '1'
            ? group(
                interfaceCopy('字体间距'),
                <>
                  <div className="office-word-settings-grid">
                    {number('scale', interfaceCopy('缩放'), '%')}
                    <span />
                    {choice('spacing', interfaceCopy('间距'), ['标准', '加宽', '紧缩'])}
                    {number(
                      'spacingValue',
                      interfaceCopy('值'),
                      interfaceCopy('磅'),
                      draft.spacing === '标准'
                    )}
                  </div>
                  {check('fontGrid', interfaceCopy('定义文档网格时对齐网格'))}
                </>
              )
            : null}
          {!font && tab === '0' ? (
            <>
              {group(
                interfaceCopy('常规'),
                <div className="office-word-settings-grid">
                  {choice('align', interfaceCopy('对齐方式'), [
                    '左对齐',
                    '居中',
                    '右对齐',
                    '两端对齐',
                    '分散对齐'
                  ])}
                  {choice('outline', interfaceCopy('大纲级别'), [
                    '正文文本',
                    ...Array.from({ length: 9 }, (_, index) =>
                      interfaceCopy('{{v0}}级', { v0: index + 1 })
                    )
                  ])}
                </div>
              )}
              {group(
                interfaceCopy('缩进'),
                <div className="office-word-settings-grid">
                  {number('left', interfaceCopy('左侧'), interfaceCopy('字符'))}
                  {number('right', interfaceCopy('右侧'), interfaceCopy('字符'))}
                  {choice('special', interfaceCopy('特殊格式'), ['(无)', '首行缩进', '悬挂缩进'])}
                  {number(
                    'specialValue',
                    interfaceCopy('磅值'),
                    interfaceCopy('字符'),
                    draft.special === '(无)'
                  )}
                </div>
              )}
              {group(
                interfaceCopy('间距'),
                <>
                  <div className="office-word-settings-grid">
                    {measure('before', interfaceCopy('段前'), ['行', '磅'])}
                    {measure('after', interfaceCopy('段后'), ['行', '磅'])}
                    {choice('line', interfaceCopy('行距'), [
                      '单倍行距',
                      '1.5 倍行距',
                      '2 倍行距',
                      '最小值',
                      '固定值',
                      '多倍行距'
                    ])}
                    {number(
                      'lineValue',
                      interfaceCopy('设置值'),
                      draft.line === '多倍行距' ? interfaceCopy('倍') : interfaceCopy('磅'),
                      !['最小值', '固定值', '多倍行距'].includes(String(draft.line))
                    )}
                  </div>
                  <div className="office-word-settings-checks">
                    {check('noStyleSpace', interfaceCopy('不要在相同样式的段落间增加间距'))}
                    {check('paragraphGrid', interfaceCopy('在定义文档网格时对齐网格'))}
                  </div>
                </>
              )}
            </>
          ) : null}
          {!font && tab === '1'
            ? group(
                interfaceCopy('分页'),
                <div className="office-word-settings-checks">
                  {check('widow', interfaceCopy('孤行控制'))}
                  {check('keepNext', interfaceCopy('与下段同页'))}
                  {check('keepLines', interfaceCopy('段中不分页'))}
                  {check('pageBefore', interfaceCopy('段前分页'))}
                </div>
              )
            : null}
          {!font && tab === '2' ? (
            <>
              {group(
                interfaceCopy('换行'),
                <div className="office-word-settings-checks">
                  {check('chineseBreak', interfaceCopy('按中文习惯控制首尾字符'))}
                  {check('wordBreak', interfaceCopy('允许西文在单词中间换行'))}
                </div>
              )}
              {group(
                interfaceCopy('字符间距'),
                <div className="office-word-settings-checks">
                  {check('autoLatin', interfaceCopy('自动调整中文与西文的间距'))}
                  {check('autoNumber', interfaceCopy('自动调整中文与数字的间距'))}
                </div>
              )}
              <div className="office-word-settings-grid">
                {choice('textAlign', interfaceCopy('文本对齐方式'), [
                  '顶端',
                  '居中',
                  '基线',
                  '底部',
                  '自动'
                ])}
                <Button
                  type="text"
                  disabled={!blockId || !session}
                  title={
                    !blockId || !session
                      ? interfaceCopy('请先选择段落')
                      : interfaceCopy('中文版式选项')
                  }
                  onClick={() => setTypographyOpen(true)}
                >
                  {interfaceCopy('选项')}
                </Button>
              </div>
            </>
          ) : null}
        </div>
        {group(
          interfaceCopy('预览'),
          <div className="office-word-settings-preview" aria-label={interfaceCopy('设置示例预览')}>
            {font ? (
              <span
                style={{
                  color: String(draft.color),
                  fontSize: `${Math.min(48, Math.max(6, Number(draft.size)))}pt`,
                  fontFamily: draft.fontEa === '默认字体' ? undefined : String(draft.fontEa),
                  fontWeight: String(draft.shape).includes('加粗') ? 700 : 400,
                  fontStyle: String(draft.shape).includes('倾斜') ? 'italic' : 'normal',
                  textDecorationLine:
                    [
                      draft.underline !== '(无)' && 'underline',
                      (draft.strike || draft.doubleStrike) && 'line-through'
                    ]
                      .filter(Boolean)
                      .join(' ') || 'none',
                  textDecorationColor: String(draft.underlineColor),
                  textDecorationStyle:
                    draft.doubleStrike && draft.underline === '(无)'
                      ? 'double'
                      : underlineCssStyle(underlineDraftStyle(draft.underline)),
                  textDecorationThickness:
                    underlineDraftStyle(draft.underline) === 'thick' ? '0.12em' : undefined,
                  textTransform: draft.uppercase ? 'uppercase' : undefined,
                  fontVariant: draft.smallCaps ? 'small-caps' : undefined,
                  letterSpacing:
                    draft.spacing === '标准'
                      ? undefined
                      : `${Number(draft.spacingValue) * (draft.spacing === '紧缩' ? -1 : 1)}pt`,
                  transform: `scaleX(${Math.min(300, Math.max(10, Number(draft.scale))) / 100})`,
                  verticalAlign: draft.superscript ? 'super' : draft.subscript ? 'sub' : undefined
                }}
              >
                {interfaceCopy('中文 Aa')}
              </span>
            ) : (
              <div
                className="office-word-settings-paragraph-preview"
                style={{
                  textAlign:
                    draft.align === '居中'
                      ? 'center'
                      : draft.align === '右对齐'
                        ? 'right'
                        : draft.align === '两端对齐'
                          ? 'justify'
                          : 'left'
                }}
              >
                <p>{interfaceCopy('前一段落前一段落前一段落前一段落前一段落')}</p>
                <p>{interfaceCopy('示例文本示例文本示例文本示例文本示例文本示例文本')}</p>
                <p>{interfaceCopy('下一段落下一段落下一段落下一段落下一段落')}</p>
              </div>
            )}
          </div>
        )}
        {error ? (
          <StatusNotice as="p" tone="error" role="alert" className="office-word-settings-notice">
            {error}
          </StatusNotice>
        ) : canApply ? null : (
          <StatusNotice
            as="p"
            tone="info"
            id={`${id}-notice`}
            className="office-word-settings-notice"
          >
            {interfaceCopy(previewNotice)}
          </StatusNotice>
        )}
      </div>
      {tabStopsOpen && blockId && session ? (
        <OfficeWordTabStopsDialog
          session={session}
          blockId={blockId}
          current={(format.tabStops ?? []) as TabStop[]}
          locked={false}
          onClose={() => setTabStopsOpen(false)}
        />
      ) : null}
      {typographyOpen && blockId && session ? (
        <OfficeWordAsianTypographyDialog
          session={session}
          blockId={blockId}
          format={format}
          onClose={() => setTypographyOpen(false)}
        />
      ) : null}
    </Modal>
  );
}
