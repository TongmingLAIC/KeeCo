import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { ReactNode } from 'react';
import { Button, InputNumber, Popover, Select, Tooltip } from '@keeco/components/basic';
import { ChoiceInput } from '@keeco/components/basic/SpecialFields';
import { TextInput } from '@keeco/components/basic/TextFields';
import {
  ChevronDown,
  FilePlus,
  LayoutTemplate,
  Music,
  Video,
  Link,
  PanelBottom,
  Hash,
  Palette,
  Paintbrush,
  Monitor,
  Layers,
  Play,
  MonitorPlay,
  WandSparkles,
  Timer,
  MousePointer,
  Star,
  MessageSquareText,
  ZoomIn,
  Maximize,
  ArrowRightLeft,
  ImagePlus
} from 'lucide-react';
import { OfficePptTableMenu, OfficePptChartMenu } from './OfficePptInsertMenus';
import { OfficeShapeGallery } from './OfficeShapeGallery';
import { OfficePendingCommand } from './OfficeToolbarChrome';
import { OfficePptSlideSizeMenu } from './OfficePptStartMenus';
import type { OfficeSlideTransition } from '@keeco/shared/api/types/office';

/** Built-in transitions the engine writes, paired with the gallery label. */
const TRANSITION_EFFECTS: ReadonlyArray<[OfficeSlideTransition, string]> = [
  ['none', '无切换'],
  ['fade', '淡出淡入'],
  ['push', '推入'],
  ['wipe', '擦除'],
  ['cover', '覆盖'],
  ['zoom', '缩放'],
  ['flip', '翻转'],
  ['cut', '切入']
];
const animations = {
  进入: ['出现', '百叶窗', '棋盘', '向内溶解', '飞入'],
  强调: ['填充颜色', '字体颜色', '放大/缩小', '线条颜色', '陀螺旋'],
  退出: ['消失', '百叶窗', '棋盘', '向外溶解', '飞出']
};

function EffectGallery({ label, items, tone }: { label: string; items: string[]; tone?: string }) {
  useInterfaceLanguage();
  return (
    <div
      className={`office-ppt-effect-gallery ${tone ?? ''}`}
      role="group"
      aria-label={interfaceCopy(label)}
    >
      <span className="office-ppt-gallery-label">{interfaceCopy(label)}</span>
      {items.slice(0, 3).map((item) => (
        <OfficePendingCommand key={item} label={item} icon={tone ? Star : ArrowRightLeft} />
      ))}
      <Popover
        trigger="click"
        placement="bottomLeft"
        content={
          <div
            className="office-ppt-effect-options"
            role="group"
            aria-label={interfaceCopy('{{v0}}效果库', { v0: label })}
          >
            {items.map((item) => (
              <OfficePendingCommand key={item} label={item} icon={tone ? Star : ArrowRightLeft} />
            ))}
          </div>
        }
      >
        <Button
          type="text"
          size="small"
          aria-label={interfaceCopy('更多{{v0}}效果', { v0: label })}
        >
          <ChevronDown size={12} />
        </Button>
      </Popover>
    </div>
  );
}

function PendingCheck({ label }: { label: string }) {
  useInterfaceLanguage();
  return (
    <Tooltip title={interfaceCopy('{{v0}} · 此功能暂未接入', { v0: label })}>
      <span className="office-ppt-check" tabIndex={0}>
        <ChoiceInput type="checkbox" disabled>
          {label}
        </ChoiceInput>
      </span>
    </Tooltip>
  );
}

/** Real transition gallery: pressing an effect writes it to the current slide. */
function TransitionGallery({
  value,
  onPick,
  disabled
}: {
  value: OfficeSlideTransition;
  onPick: (effect: OfficeSlideTransition) => void;
  disabled: boolean;
}) {
  useInterfaceLanguage();
  return (
    <div
      className="office-ppt-transition-gallery"
      role="group"
      aria-label={interfaceCopy('切换效果')}
    >
      {TRANSITION_EFFECTS.map(([effect, label]) => (
        <Button
          key={effect}
          type="text"
          size="small"
          aria-label={interfaceCopy(label)}
          aria-pressed={value === effect}
          disabled={disabled}
          onClick={() => onPick(effect)}
        >
          <ArrowRightLeft size={13} aria-hidden />
          <span>{interfaceCopy(label)}</span>
        </Button>
      ))}
    </div>
  );
}

export function OfficePptRibbonPanels({
  active,
  textBoxAction,
  imageAction,
  tableAction,
  chartAction,
  shapeAction,
  backgroundAction,
  themeAction,
  rearrangeThemeAction,
  brandMarkAction,
  linkAction,
  footerAction,
  slideNumberAction,
  slideSize,
  onSlideSize,
  slideSizeDisabled = false,
  insertSlideAction,
  templateSlideAction,
  presentDisabled,
  onPresent,
  notesOpen,
  onNotes,
  zoom,
  onZoom,
  snap,
  onToggleSnap,
  ruler,
  onToggleRuler,
  guides,
  onToggleGuides,
  grid,
  onToggleGrid,
  transition,
  transitionDurationMs,
  onTransition,
  onTransitionAll
}: {
  active: string;
  textBoxAction?: ReactNode;
  imageAction?: ReactNode;
  tableAction?: (inline?: boolean) => ReactNode;
  chartAction?: (inline?: boolean) => ReactNode;
  shapeAction?: (inline?: boolean) => ReactNode;
  backgroundAction?: ReactNode;
  themeAction?: ReactNode;
  /** The 更换主题 command: swaps master, layouts and theme (rearrangeTheme). */
  rearrangeThemeAction?: ReactNode;
  /** Uploads a logo onto every slide master (setBrandMark). */
  brandMarkAction?: ReactNode;
  /** Attaches or clears an external hyperlink on the selected element. */
  linkAction?: ReactNode;
  /** The 页脚 command: set or clear the current slide's footer text. */
  footerAction?: ReactNode;
  /** The 幻灯片编号 command: show or hide the current slide's page number. */
  slideNumberAction?: ReactNode;
  slideSize?: 'standard' | 'widescreen';
  onSlideSize?: (size: 'standard' | 'widescreen') => void;
  slideSizeDisabled?: boolean;
  insertSlideAction?: ReactNode;
  /** Opens the layout gallery that inserts a slide from a template layout. */
  templateSlideAction?: ReactNode;
  presentDisabled: boolean;
  onPresent?: (fromStart: boolean) => void;
  notesOpen: boolean;
  onNotes: () => void;
  /** Deck zoom in percent shared with the status bar; undefined disables the control. */
  zoom?: number;
  onZoom?: (zoom: number) => void;
  /** Whether drags snap to the slide centre lines; a drawing aid only. */
  snap?: boolean;
  onToggleSnap?: () => void;
  /** Whether the slide ruler is shown; toggling is view-only. */
  ruler?: boolean;
  onToggleRuler?: () => void;
  /** Whether centre guides overlay the slide; toggling is view-only. */
  guides?: boolean;
  onToggleGuides?: () => void;
  /** Whether the drawing grid overlays the slide; toggling is view-only. */
  grid?: boolean;
  onToggleGrid?: () => void;
  /** The current slide's show transition effect; undefined means none. */
  transition?: OfficeSlideTransition;
  /** The current slide's transition duration in milliseconds, when set. */
  transitionDurationMs?: number;
  /** Apply a transition (and optional duration) to the current slide. */
  onTransition?: (effect: OfficeSlideTransition, durationMs?: number) => void;
  /** Apply a transition to every slide in the deck. */
  onTransitionAll?: (effect: OfficeSlideTransition, durationMs?: number) => void;
}) {
  useInterfaceLanguage();
  return (
    <div
      className="office-ppt-tool-row"
      role="toolbar"
      aria-label={interfaceCopy('{{v0}}工具', { v0: active })}
    >
      {active === '插入' ? (
        <>
          {insertSlideAction ?? (
            <OfficePendingCommand label={interfaceCopy('空白页面')} icon={FilePlus} />
          )}
          {templateSlideAction ?? (
            <OfficePendingCommand label={interfaceCopy('模板页面')} icon={LayoutTemplate} />
          )}
          <i className="office-toolbar-divider" aria-hidden />
          {textBoxAction}
          {shapeAction?.() ?? <OfficeShapeGallery />}
          {imageAction}
          <OfficePendingCommand label={interfaceCopy('音频')} icon={Music} />
          <OfficePendingCommand label={interfaceCopy('视频')} icon={Video} />
          {tableAction?.() ?? <OfficePptTableMenu />}
          {linkAction ?? <OfficePendingCommand label={interfaceCopy('链接')} icon={Link} />}
          {chartAction?.() ?? <OfficePptChartMenu />}
          {footerAction ?? (
            <OfficePendingCommand label={interfaceCopy('页脚')} icon={PanelBottom} />
          )}
          {slideNumberAction ?? (
            <OfficePendingCommand label={interfaceCopy('幻灯片编号')} icon={Hash} />
          )}
        </>
      ) : null}
      {active === '美化' ? (
        <>
          {themeAction ?? (
            <div
              className="office-ppt-palette-gallery"
              role="group"
              aria-label={interfaceCopy('配色预览')}
            >
              {[
                [
                  '#364152',
                  '#4485bd',
                  '#20a4be',
                  '#226f5b',
                  '#c54537',
                  '#ef9f2e',
                  '#ffd63e',
                  '#8b40b6'
                ],
                ['#444', '#aaa', '#4987c7', '#bd6851', '#78a0b9', '#f1d83e', '#90b45f', '#7e8a91'],
                [
                  '#193c66',
                  '#4f76a0',
                  '#85acc6',
                  '#d0e6eb',
                  '#283a75',
                  '#4c64ab',
                  '#7c8dc0',
                  '#b1bbd1'
                ],
                [
                  '#886e47',
                  '#ccb797',
                  '#e3d8bf',
                  '#eee7d1',
                  '#a15c33',
                  '#dc9958',
                  '#d2b27b',
                  '#a7ac90'
                ]
              ].map((colors, index) => (
                <Tooltip key={index} title={interfaceCopy('配色 · 此功能暂未接入')}>
                  <span tabIndex={0}>
                    <Button
                      type="text"
                      disabled
                      aria-label={interfaceCopy('配色预览 {{v0}}', { v0: index + 1 })}
                    >
                      {colors.map((color, i) => (
                        <i key={i} style={{ background: color }} aria-hidden />
                      ))}
                    </Button>
                  </span>
                </Tooltip>
              ))}
            </div>
          )}
          <OfficePendingCommand label={interfaceCopy('更多配色')} icon={Palette} />
          {rearrangeThemeAction ?? (
            <OfficePendingCommand label={interfaceCopy('更换主题')} icon={Palette} />
          )}
          <i className="office-toolbar-divider" aria-hidden />
          <OfficePptSlideSizeMenu
            slideSize={slideSize}
            onSlideSize={onSlideSize}
            disabled={slideSizeDisabled}
            icon={Monitor}
          />
          {backgroundAction ?? (
            <OfficePendingCommand
              label={interfaceCopy('设置背景')}
              icon={Paintbrush}
              reason={interfaceCopy('请先打开可编辑演示文稿')}
            />
          )}
          {brandMarkAction ?? (
            <OfficePendingCommand label={interfaceCopy('母版Logo')} icon={ImagePlus} />
          )}
        </>
      ) : null}
      {active === '切换' ? (
        <>
          <OfficePendingCommand label={interfaceCopy('预览效果')} icon={Play} />
          {onTransition ? (
            <TransitionGallery
              value={transition ?? 'none'}
              onPick={(effect) => onTransition(effect)}
              disabled={false}
            />
          ) : (
            <EffectGallery
              label={interfaceCopy('切换')}
              items={TRANSITION_EFFECTS.map(([, label]) => label)}
            />
          )}
          <OfficePendingCommand label={interfaceCopy('效果选项')} icon={WandSparkles} />
          {onTransition ? (
            <label className="office-ppt-transition-duration">
              <Timer size={14} aria-hidden />
              <span>{interfaceCopy('持续时间')}</span>
              <TextInput
                size="small"
                type="number"
                min={0}
                max={60000}
                step={100}
                aria-label={interfaceCopy('切换持续时间（毫秒）')}
                defaultValue={transitionDurationMs ?? ''}
                onBlur={(event) => {
                  const value = Number(event.target.value);
                  if (!Number.isFinite(value) || value < 0 || value > 60000) return;
                  onTransition(transition ?? 'none', Math.round(value));
                }}
              />
              <span>{interfaceCopy('毫秒')}</span>
            </label>
          ) : (
            <OfficePendingCommand label={interfaceCopy('持续时间')} icon={Timer} />
          )}
          {onTransitionAll ? (
            <Button
              type="text"
              size="small"
              aria-label={interfaceCopy('应用到全部')}
              onClick={() => onTransitionAll(transition ?? 'none')}
            >
              <Layers size={14} aria-hidden />
              <span>{interfaceCopy('应用到全部')}</span>
            </Button>
          ) : (
            <OfficePendingCommand label={interfaceCopy('应用到全部')} icon={Layers} />
          )}
        </>
      ) : null}
      {active === '动画' ? (
        <>
          <OfficePendingCommand label={interfaceCopy('预览')} icon={Play} />
          {Object.entries(animations).map(([label, items], index) => (
            <EffectGallery
              key={label}
              label={label}
              items={items}
              tone={['is-entrance', 'is-emphasis', 'is-exit'][index]}
            />
          ))}
          <OfficePendingCommand label={interfaceCopy('动画窗格')} icon={Star} />
          <OfficePendingCommand label={interfaceCopy('批量动画')} icon={WandSparkles} />
          <OfficePendingCommand label={interfaceCopy('动画刷')} icon={Paintbrush} />
          <div className="office-ppt-two-row">
            <OfficePendingCommand label={interfaceCopy('开始方式')} icon={MousePointer} />
            <OfficePendingCommand label={interfaceCopy('持续时间')} icon={Timer} />
          </div>
          <div className="office-ppt-two-row">
            <OfficePendingCommand label={interfaceCopy('延迟')} icon={Timer} />
            <OfficePendingCommand label={interfaceCopy('触发器')} icon={MousePointer} />
          </div>
          <PendingCheck label={interfaceCopy('隐藏全部角标')} />
        </>
      ) : null}
      {active === '放映' ? (
        <>
          <Button type="text" disabled={presentDisabled} onClick={() => onPresent?.(true)}>
            <Play size={18} />
            {interfaceCopy('从头演示')}
          </Button>
          <Button type="text" disabled={presentDisabled} onClick={() => onPresent?.(false)}>
            <MonitorPlay size={18} />
            {interfaceCopy('从当前页演示')}
          </Button>
        </>
      ) : null}
      {active === '视图' ? (
        <>
          <OfficePendingCommand label={interfaceCopy('普通视图')} icon={Monitor} />
          <OfficePendingCommand label={interfaceCopy('幻灯片母版')} icon={LayoutTemplate} />
          <div className="office-ppt-two-row">
            {onToggleRuler ? (
              <span className="office-ppt-check">
                <ChoiceInput type="checkbox" checked={Boolean(ruler)} onChange={onToggleRuler}>
                  {interfaceCopy('标尺')}
                </ChoiceInput>
              </span>
            ) : (
              <PendingCheck label={interfaceCopy('标尺')} />
            )}
            {onToggleGuides ? (
              <span className="office-ppt-check">
                <ChoiceInput type="checkbox" checked={Boolean(guides)} onChange={onToggleGuides}>
                  {interfaceCopy('参考线')}
                </ChoiceInput>
              </span>
            ) : (
              <PendingCheck label={interfaceCopy('参考线')} />
            )}
          </div>
          <div className="office-ppt-two-row">
            {onToggleGrid ? (
              <span className="office-ppt-check">
                <ChoiceInput type="checkbox" checked={Boolean(grid)} onChange={onToggleGrid}>
                  {interfaceCopy('网格线')}
                </ChoiceInput>
              </span>
            ) : (
              <PendingCheck label={interfaceCopy('网格线')} />
            )}
            {onToggleSnap ? (
              <span className="office-ppt-check">
                <ChoiceInput type="checkbox" checked={Boolean(snap)} onChange={onToggleSnap}>
                  {interfaceCopy('智能吸附')}
                </ChoiceInput>
              </span>
            ) : (
              <PendingCheck label={interfaceCopy('智能吸附')} />
            )}
          </div>
          <Button type="text" aria-pressed={notesOpen} onClick={onNotes}>
            <MessageSquareText size={18} />
            {interfaceCopy('备注')}
          </Button>
          {onZoom ? (
            <div className="office-ppt-zoom-control">
              <ZoomIn size={18} aria-hidden />
              <Select<number>
                aria-label={interfaceCopy('幻灯片缩放')}
                size="small"
                style={{ width: '100%' }}
                value={zoom ?? 100}
                onChange={(value) => onZoom(value)}
                options={[50, 66, 75, 100, 125, 150, 200].map((value) => ({
                  value,
                  label: `${value}%`
                }))}
                virtual={false}
              />
            </div>
          ) : (
            <OfficePendingCommand label={interfaceCopy('缩放')} icon={ZoomIn} />
          )}
          {onZoom ? (
            <Button type="text" onClick={() => onZoom(100)}>
              <Maximize size={18} />
              {interfaceCopy('适应窗口')}
            </Button>
          ) : (
            <OfficePendingCommand label={interfaceCopy('适应窗口')} icon={Maximize} />
          )}
        </>
      ) : null}
    </div>
  );
}
