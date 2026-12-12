import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useId, useState, type ReactNode } from 'react';
import { Palette } from 'lucide-react';
import { Button, Checkbox, InputNumber, Modal, Segmented, Select } from '@keeco/components/basic';
import { ColorInput } from '@keeco/components/basic/SpecialFields';
import type { DocxBlock, UnderlineStyle } from '@keeco/shared/api/types/office';
import { OFFICE_THEME_EA_FONTS, OFFICE_THEME_LATIN_FONTS } from './OfficeStylePickers';
import { OfficeWordTabStopsDialog, type TabStop } from './OfficeWordTabStopsDialog';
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

/** Frontend settings drafts only. No session or write callback crosses this boundary. */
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
  const [draft, setDraft] = useState<Record<string, string | number | boolean>>({
    fontEa: format.fontEa || '默认字体',
    fontLatin: format.fontLatin || '(使用中文字体)',
    shape: format.bold ? (format.italic ? '加粗 倾斜' : '加粗') : format.italic ? '倾斜' : '常规',
    size: format.fontSizePt || 10.5,
    color: format.textColor || '#000000',
    underline:
      underlineStyles.find(([style]) => style === underlineStyle(format.underline))?.[1] ?? '(无)',
    underlineColor: '#000000',
    strike: Boolean(format.strike),
    superscript: format.verticalAlign === 'superscript',
    subscript: format.verticalAlign === 'subscript',
    scale: 100,
    spacing: '标准',
    spacingValue: 0,
    fontGrid: true,
    align: {
      left: '左对齐',
      center: '居中',
      right: '右对齐',
      justify: '两端对齐',
      distribute: '分散对齐'
    }[format.align || 'left'],
    outline: '正文文本',
    special: format.firstLineChars ? '首行缩进' : '(无)',
    specialValue: format.firstLineChars || 0,
    before: format.spaceBeforePt || 0,
    after: format.spaceAfterPt || 0,
    beforeUnit: '磅',
    afterUnit: '磅',
    line: '多倍行距',
    lineValue: (format.lineSpacingPercent || 100) / 100,
    paragraphGrid: true,
    chineseBreak: true,
    autoLatin: true,
    autoNumber: true,
    textAlign: '自动'
  });
  const change = (key: string, value: string | number | boolean) =>
    setDraft((previous) => ({ ...previous, [key]: value }));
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
        onChange={(value) => change(`${key}Unit`, value)}
      />
    </div>
  );
  const check = (key: string, label: string, exclusive?: string) => (
    <Checkbox
      checked={Boolean(draft[key])}
      onChange={(event) =>
        setDraft((previous) => ({
          ...previous,
          [key]: event.target.checked,
          ...(event.target.checked && exclusive ? { [exclusive]: false } : {})
        }))
      }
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
          <Button type="text" disabled title={interfaceCopy(previewNotice)}>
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
                    {measure('spacingValue', interfaceCopy('值'), ['磅'], draft.spacing === '标准')}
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
                  {measure('left', interfaceCopy('左侧'), ['字符', '厘米', '磅'])}
                  {measure('right', interfaceCopy('右侧'), ['字符', '厘米', '磅'])}
                  {choice('special', interfaceCopy('特殊格式'), ['(无)', '首行缩进', '悬挂缩进'])}
                  {measure(
                    'specialValue',
                    interfaceCopy('磅值'),
                    ['字符', '厘米', '磅'],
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
                <Button type="text" disabled title={interfaceCopy('中文版式选项暂未接入')}>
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
        <StatusNotice
          as="p"
          tone="info"
          id={`${id}-notice`}
          className="office-word-settings-notice"
        >
          {interfaceCopy(previewNotice)}
        </StatusNotice>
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
    </Modal>
  );
}
