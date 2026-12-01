import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState, type ReactNode } from 'react';
import type { UnderlineStyle } from '@keeco/shared/api/types/office';

/** List marker formats the engine writes; mirrors the Word command enum. */
export type WordListFormat =
  | 'bullet'
  | 'decimal'
  | 'decimalZero'
  | 'lowerLetter'
  | 'upperLetter'
  | 'lowerRoman'
  | 'upperRoman'
  | 'chineseCounting'
  | 'chineseCountingThousand';
import { underlineStyle } from './OfficeWordStyle';
import { Button, Checkbox, Tooltip } from '@keeco/components/basic';
import { ChevronDown, List, ListOrdered } from 'lucide-react';
import { OfficePendingCommand } from './OfficeToolbarChrome';
import { OfficeToolbarPopover } from './OfficeToolbarPopover';

function SplitMenu({
  label,
  action,
  children,
  open,
  onOpenChange
}: {
  label: string;
  action: ReactNode;
  children: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  useInterfaceLanguage();
  return (
    <span className="office-word-split-command">
      {action}
      <OfficeToolbarPopover
        placement="bottomLeft"
        open={open}
        onOpenChange={onOpenChange}
        trigger={(expanded) => (
          <Button
            type="text"
            size="small"
            className="office-word-split-arrow"
            aria-label={interfaceCopy('{{v0}} 更多选项', { v0: interfaceCopy(label) })}
            title={interfaceCopy('{{v0}} 更多选项', { v0: label })}
            aria-expanded={expanded}
            onMouseDown={(event) => event.preventDefault()}
          >
            <ChevronDown size={12} aria-hidden />
          </Button>
        )}
      >
        {children}
      </OfficeToolbarPopover>
    </span>
  );
}

/** The underline line styles, in menu order, with their display labels. */
export const underlineStyles = [
  ['single', '单下划线'],
  ['double', '双下划线'],
  ['thick', '粗下划线'],
  ['dotted', '点状下划线'],
  ['dashed', '虚线下划线'],
  ['dotDash', '点划线下划线'],
  ['dotDotDash', '双点划线下划线'],
  ['wave', '波浪下划线']
] as const;

function UnderlinePreview({ lineStyle }: { lineStyle: (typeof underlineStyles)[number][0] }) {
  useInterfaceLanguage();
  const dashes = { dotted: '1 3', dashed: '6 3', dotDash: '1 3 6 3', dotDotDash: '1 3 1 3 6 3' };
  return (
    <svg viewBox="0 0 140 12" width="140" height="12" aria-hidden>
      {lineStyle === 'wave' ? (
        <path
          d={`M 0 6 ${Array.from({ length: 18 }, () => 'q 2 -4 4 0 t 4 0').join(' ')}`}
          fill="none"
          stroke="currentColor"
        />
      ) : (
        <>
          <path
            d={lineStyle === 'double' ? 'M 0 4 H 140 M 0 7 H 140' : 'M 0 6 H 140'}
            fill="none"
            stroke="currentColor"
            strokeWidth={lineStyle === 'thick' ? 2 : 1}
            strokeDasharray={
              lineStyle in dashes ? dashes[lineStyle as keyof typeof dashes] : undefined
            }
          />
        </>
      )}
    </svg>
  );
}

export function OfficeWordUnderlineMenu({
  action,
  disabled,
  underlined,
  onSelect
}: {
  action: ReactNode;
  disabled: boolean;
  underlined: boolean | UnderlineStyle | 'mixed' | undefined;
  onSelect: (style: UnderlineStyle) => void;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const current = underlined === 'mixed' ? undefined : underlineStyle(underlined);
  return (
    <SplitMenu label={interfaceCopy('下划线')} action={action} open={open} onOpenChange={setOpen}>
      <div
        className="office-word-underline-options"
        role="group"
        aria-label={interfaceCopy('下划线样式')}
      >
        {underlineStyles.map(([style, label]) => (
          <Tooltip title={interfaceCopy(label)} key={style}>
            <span>
              <Button
                type="text"
                aria-label={interfaceCopy(label)}
                aria-pressed={underlined !== 'mixed' && current === style}
                disabled={disabled}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  onSelect(style);
                  setOpen(false);
                }}
              >
                <UnderlinePreview lineStyle={style} />
              </Button>
            </span>
          </Tooltip>
        ))}
      </div>
    </SplitMenu>
  );
}

/** A gallery sample; `format` is set only when the engine can render its
 *  leading marker exactly, so an unmapped sample stays a placeholder instead of
 *  applying a different-looking list. */
type ListSample = {
  label: string;
  markers?: string[];
  indented?: boolean;
  format?: WordListFormat | 'none';
};
const bullets: ListSample[] = [
  {
    get label() {
      return interfaceCopy('无项目符号');
    },
    format: 'none'
  },
  {
    get label() {
      return interfaceCopy('圆点、空心圆、方块');
    },
    markers: ['●', '○', '▪', '●'],
    indented: true,
    format: 'bullet'
  },
  {
    get label() {
      return interfaceCopy('箭头、空心圆、方块');
    },
    markers: ['➢', '○', '▪', '➢'],
    indented: true
  },
  {
    get label() {
      return interfaceCopy('勾选、圆点、菱形');
    },
    markers: ['✓', '●', '◆', '✓'],
    indented: true
  },
  {
    get label() {
      return interfaceCopy('空心圆、方块、菱形');
    },
    markers: ['○', '▪', '◆', '○'],
    indented: true
  },
  {
    get label() {
      return interfaceCopy('星形、箭头、方块');
    },
    markers: ['✧', '➢', '▪', '✧'],
    indented: true
  }
];
const numbering: ListSample[] = [
  {
    get label() {
      return interfaceCopy('无编号');
    },
    format: 'none'
  },
  {
    get label() {
      return interfaceCopy('数字、字母、罗马数字（缩进）');
    },
    markers: ['1.', 'a.', 'i.', '2.'],
    indented: true,
    format: 'decimal'
  },
  {
    get label() {
      return interfaceCopy('数字、字母、罗马数字（齐头）');
    },
    markers: ['1.', 'a.', 'i.', '2.'],
    format: 'decimal'
  },
  {
    get label() {
      return interfaceCopy('多级数字（缩进）');
    },
    markers: ['1.', '1.1.', '1.1.1.', '2.'],
    indented: true
  },
  {
    get label() {
      return interfaceCopy('多级数字（齐头）');
    },
    markers: ['1.', '1.1.', '1.1.1.', '2.']
  },
  {
    get label() {
      return interfaceCopy('括号数字（缩进）');
    },
    markers: ['(1)', 'a.', 'i.', '(2)'],
    indented: true
  },
  {
    get label() {
      return interfaceCopy('括号数字（齐头）');
    },
    markers: ['(1)', 'a.', 'i.', '(2)']
  },
  {
    get label() {
      return interfaceCopy('顿号数字');
    },
    markers: ['1、', 'a)', 'i)', '2、'],
    indented: true,
    format: 'decimal'
  },
  {
    get label() {
      return interfaceCopy('右括号数字');
    },
    markers: ['1)', 'a)', 'i)', '2)'],
    indented: true,
    format: 'decimal'
  },
  {
    get label() {
      return interfaceCopy('中文数字');
    },
    markers: ['一、', '1、', 'a)', '二、'],
    indented: true,
    format: 'chineseCounting'
  },
  {
    get label() {
      return interfaceCopy('括号中文数字');
    },
    markers: ['(一)', '1、', 'a)', '(二)'],
    indented: true
  },
  {
    get label() {
      return interfaceCopy('大写字母');
    },
    markers: ['A.', 'a.', 'i.', 'B.'],
    indented: true,
    format: 'upperLetter'
  }
];

function ListPreview({ sample }: { sample: ListSample }) {
  useInterfaceLanguage();
  return (
    <svg viewBox="0 0 72 82" width="72" height="82" fill="currentColor" aria-hidden>
      <rect
        x="0.5"
        y="0.5"
        width="71"
        height="81"
        fill="none"
        stroke="currentColor"
        opacity="0.12"
      />
      {!sample.markers ? (
        <text x="36" y="45" textAnchor="middle" fontSize="12">
          {interfaceCopy('无')}
        </text>
      ) : (
        sample.markers.map((marker, index) => {
          const x = 7 + (sample.indented && index < 3 ? index * 9 : 0);
          const y = 14 + index * 18;
          const lineStart = Math.min(58, x + Math.max(12, marker.length * 5));
          return (
            <g key={index}>
              <text x={x} y={y} fontSize="9">
                {marker}
              </text>
              <path
                d={`M ${lineStart} ${y - 3} H 64`}
                stroke="currentColor"
                strokeWidth="2.5"
                opacity="0.2"
              />
            </g>
          );
        })
      )}
    </svg>
  );
}

export function OfficeWordListMenu({
  kind,
  style,
  disabled = false,
  onToggle,
  onList
}: {
  kind: 'bullet' | 'number';
  /** The selected paragraph's style id, so the button can show it is active. */
  style?: string;
  disabled?: boolean;
  onToggle?: (style: string) => void;
  /** Apply a specific marker format (or 'none'); enables the mapped samples. */
  onList?: (format: WordListFormat | 'none') => void;
}) {
  useInterfaceLanguage();
  const numbered = kind === 'number';
  const label = numbered ? interfaceCopy('数字编号') : interfaceCopy('项目符号');
  // The paragraph-style dropdown already applies ListBullet/ListNumber; the
  // toolbar button mirrors that so the same list is one click away.
  const listStyle = numbered ? 'ListNumber' : 'ListBullet';
  const active = style === listStyle;
  return (
    <SplitMenu
      label={label}
      action={
        onToggle ? (
          <Button
            type="text"
            size="small"
            aria-label={label}
            aria-pressed={active}
            title={
              disabled
                ? interfaceCopy('{{v0}} · 请先选择段落', { v0: label })
                : active
                  ? interfaceCopy('{{v0}} · 再次点击取消列表', { v0: label })
                  : interfaceCopy('{{v0}} · 应用列表样式', { v0: label })
            }
            disabled={disabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onToggle(active ? 'Normal' : listStyle)}
          >
            {numbered ? <ListOrdered size={14} /> : <List size={14} />}
          </Button>
        ) : (
          <OfficePendingCommand label={label} icon={numbered ? ListOrdered : List} compact />
        )
      }
    >
      <div
        className="office-word-list-options"
        role="group"
        aria-label={interfaceCopy('{{v0}}样式', { v0: label })}
      >
        <div className="office-word-list-gallery">
          {(numbered ? numbering : bullets).map((sample) => {
            const applies = Boolean(onList && sample.format && !disabled);
            return (
              <Tooltip
                title={
                  applies
                    ? sample.label
                    : interfaceCopy('{{v0}} · 此功能暂未接入', { v0: sample.label })
                }
                key={sample.label}
              >
                <span
                  tabIndex={0}
                  aria-label={
                    applies
                      ? sample.label
                      : interfaceCopy('{{v0}} · 此功能暂未接入', { v0: sample.label })
                  }
                >
                  <Button
                    type="text"
                    aria-label={sample.label}
                    disabled={!applies}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      if (sample.format) onList?.(sample.format);
                    }}
                  >
                    <ListPreview sample={sample} />
                  </Button>
                </span>
              </Tooltip>
            );
          })}
        </div>
        {numbered ? (
          <Tooltip title={interfaceCopy('自动编号列表 · 此功能暂未接入')}>
            <div className="office-word-auto-number" tabIndex={0}>
              <Checkbox disabled>{interfaceCopy('自动编号列表')}</Checkbox>
            </div>
          </Tooltip>
        ) : null}
      </div>
    </SplitMenu>
  );
}
