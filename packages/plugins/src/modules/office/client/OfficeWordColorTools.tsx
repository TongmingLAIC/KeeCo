import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState, type KeyboardEvent } from 'react';
import { Button, ColorSwatch, Tooltip } from '@keeco/components/basic';
import { ColorInput } from '@keeco/components/basic/SpecialFields';
import { ChevronDown, ChevronRight, PaintBucket } from 'lucide-react';
import { OfficeToolbarPopover } from './OfficeToolbarPopover';

// Visible swatches observed in the reference editor, ordered by rows.
const tones = [
  'FFFFFF',
  '000000',
  '485368',
  '2972F4',
  '00A3F5',
  '319B62',
  'DE3C36',
  'F88825',
  'F5C400',
  '9A38D7',
  'F2F2F2',
  '7F7F7F',
  'F3F5F7',
  'E5EFFF',
  'E5F6FF',
  'EAFAF1',
  'FFE9E8',
  'FFF3EB',
  'FFF9E3',
  'FDEBFF',
  'D8D8D8',
  '595959',
  'C5CAD3',
  'C7DCFF',
  'C7ECFF',
  'C3EAD5',
  'FFC9C7',
  'FFDCC4',
  'FFEEAD',
  'F2C7FF',
  'BFBFBF',
  '3F3F3F',
  '808B9E',
  '99BEFF',
  '99DDFF',
  '98D7B6',
  'FF9C99',
  'FFBA84',
  'FFE270',
  'D58EFF',
  'A5A5A5',
  '262626',
  '353B45',
  '1450B8',
  '1274A5',
  '277C4F',
  '9E1E1A',
  'B86014',
  'A38200',
  '5E2281',
  '939393',
  '0D0D0D',
  '24272E',
  '0C306E',
  '0A415C',
  '184E32',
  '58110E',
  '5C300A',
  '665200',
  '3B1551'
].map((color) => `#${color}`);
const standard = [
  'C00000',
  'FF0000',
  'FFC000',
  'FFFF00',
  '92D050',
  '00B050',
  '00B0F0',
  '0070C0',
  '002060',
  '7030A0'
].map((color) => `#${color}`);

function moveSwatch(event: KeyboardEvent<HTMLDivElement>) {
  const options = [
    ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
      'button[role="option"]:not(:disabled)'
    )
  ];
  const index = options.indexOf(event.target as HTMLButtonElement);
  if (index < 0) return;
  const delta = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 10, ArrowUp: -10 }[event.key];
  const next =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? options.length - 1
        : delta === undefined
          ? undefined
          : Math.min(options.length - 1, Math.max(0, index + delta));
  if (next === undefined) return;
  event.preventDefault();
  options[next]?.focus();
}

export function OfficeWordColorTool({
  kind,
  value,
  recent = [],
  disabled = false,
  onChange
}: {
  kind: 'text' | 'shading';
  value?: string;
  recent?: string[];
  disabled?: boolean;
  onChange?: (color: string) => void;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const shading = kind === 'shading';
  const label = shading ? interfaceCopy('底纹颜色') : interfaceCopy('文字颜色');
  const unavailable = disabled || !onChange;
  const current = value?.toUpperCase();
  const lastColor = recent[0] || value || (shading ? '#FFFF00' : '#263445');
  const pick = (color: string, close = true) => {
    if (unavailable) return;
    onChange?.(color);
    if (close) setOpen(false);
  };
  const swatches = (colors: string[], name: string) => (
    <div className="office-word-color-grid" role="listbox" aria-label={name} onKeyDown={moveSwatch}>
      {colors.map((color, index) => (
        <ColorSwatch
          key={color}
          color={color}
          title={color}
          active={current === color}
          disabled={unavailable}
          tabIndex={index === Math.max(0, colors.indexOf(current || '')) ? 0 : -1}
          onMouseDown={(event) => event.preventDefault()}
          onPick={() => pick(color)}
        />
      ))}
    </div>
  );
  return (
    <span className="office-word-split-command">
      <Tooltip
        title={
          shading
            ? interfaceCopy('底纹颜色 · 应用 {{v0}}', { v0: lastColor })
            : interfaceCopy('文字颜色 · 应用 {{v0}}', { v0: lastColor })
        }
      >
        <span>
          <Button
            type="text"
            aria-label={label}
            disabled={unavailable}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => pick(lastColor)}
          >
            <span className="office-word-color-glyph" aria-hidden>
              {shading ? <PaintBucket size={15} /> : <span>A</span>}
              <i style={{ background: lastColor }} />
            </span>
          </Button>
        </span>
      </Tooltip>
      <OfficeToolbarPopover
        open={open}
        onOpenChange={setOpen}
        placement="bottomLeft"
        trigger={(expanded) => (
          <Button
            type="text"
            size="small"
            className="office-word-split-arrow"
            aria-label={interfaceCopy('{{v0}} 更多选项', { v0: label })}
            title={interfaceCopy('{{v0}} 更多选项', { v0: label })}
            aria-expanded={expanded}
            onMouseDown={(event) => event.preventDefault()}
          >
            <ChevronDown size={10} aria-hidden />
          </Button>
        )}
      >
        <div
          className="office-word-color-panel"
          role="group"
          aria-label={interfaceCopy('{{v0}}色板', { v0: label })}
        >
          <Tooltip
            title={
              shading
                ? interfaceCopy('无颜色 · 清除字符底纹')
                : interfaceCopy('默认 · 默认颜色重置暂未接入')
            }
          >
            <span className="office-word-color-reset" tabIndex={0}>
              {shading ? (
                <Button
                  type="text"
                  disabled={unavailable}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => pick('none')}
                >
                  {interfaceCopy('无颜色')}
                </Button>
              ) : (
                <Button type="text" disabled>
                  {interfaceCopy('默认')}
                </Button>
              )}
            </span>
          </Tooltip>
          {swatches(tones, interfaceCopy('{{v0}}分级色', { v0: label }))}
          <div className="office-word-color-label">{interfaceCopy('标准色')}</div>
          {swatches(standard, interfaceCopy('{{v0}}标准色', { v0: label }))}
          <div className="office-word-color-label">{interfaceCopy('最近使用')}</div>
          <div className="office-word-color-recent">
            {swatches(recent, interfaceCopy('{{v0}}最近使用', { v0: label }))}
            {Array.from({ length: Math.max(0, 10 - recent.length) }, (_, index) => (
              <span className="office-word-empty-color" key={index} aria-hidden />
            ))}
          </div>
          <div className="office-word-custom-color">
            <ColorInput
              placement="right"
              aria-label={interfaceCopy('{{v0}}更多颜色', { v0: label })}
              value={value || (shading ? '#FFFF00' : '#263445')}
              disabled={unavailable}
              onChange={(color) => pick(color, false)}
            >
              <span className="office-word-color-wheel" aria-hidden />
              <span>{interfaceCopy('更多颜色')}</span>
              <ChevronRight size={12} aria-hidden />
            </ColorInput>
          </div>
        </div>
      </OfficeToolbarPopover>
    </span>
  );
}
