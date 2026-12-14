import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { Button, Popover, Tooltip } from '@keeco/components/basic';
import { Check, ChevronDown, ChevronRight, LayoutTemplate, Palette } from 'lucide-react';
import type { OfficeRearrangeTheme } from '@keeco/shared/api/types/office';
import { OfficePendingCommand } from './OfficeToolbarChrome';

/** The 更换主题 command: swap the deck's master, layouts and theme via
 *  rearrangeTheme. Placeholder text stays; free shapes are reported back. Each
 *  theme also exposes its color variants, which recolor without moving boxes.
 *  Rendered as a top-level ribbon command, or nested inside 页面设置. */
export function OfficePptThemeMenu({
  themes,
  active,
  disabled = false,
  nested = false,
  onApply,
  onConvertLegacy
}: {
  /** Structural themes keyed by id, as the plugin advertises them. */
  themes: Record<string, OfficeRearrangeTheme>;
  /** The deck's current theme id, when the inspect view names one. */
  active?: string;
  disabled?: boolean;
  nested?: boolean;
  /** Apply a theme, and optionally one of its color variants. */
  onApply?: (theme: string, variant?: string) => void;
  /** Maps absolute Title / Body N shapes onto layout placeholders. */
  onConvertLegacy?: () => void;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const entries = Object.entries(themes);
  const locked = disabled || !onApply;
  if (entries.length === 0)
    return <OfficePendingCommand label={interfaceCopy('更换主题')} icon={Palette} />;
  const apply = (theme: string, variant?: string) => {
    if (locked) return;
    onApply?.(theme, variant);
    setOpen(false);
  };
  return (
    <Popover
      destroyOnHidden
      trigger="click"
      placement={nested ? 'rightTop' : 'bottomLeft'}
      open={open}
      onOpenChange={(next) => {
        if (locked) return;
        setOpen(next);
      }}
      content={
        <div className="office-ppt-theme-menu" role="group" aria-label={interfaceCopy('更换主题')}>
          {entries.map(([id, theme]) => {
            const current = id === active;
            return (
              <div key={id} className="office-ppt-theme-group">
                <Tooltip title={locked ? interfaceCopy('请先打开可编辑演示文稿') : theme.name}>
                  <Button
                    type="text"
                    className="office-ppt-theme-swatch"
                    disabled={locked}
                    aria-pressed={current}
                    aria-label={interfaceCopy('应用主题 {{v0}}', { v0: theme.name })}
                    onClick={() => apply(id)}
                  >
                    <i style={{ background: `#${theme.ink}` }} aria-hidden />
                    <i style={{ background: `#${theme.accent}` }} aria-hidden />
                    <i style={{ background: `#${theme.paper}` }} aria-hidden />
                    <span>{interfaceCopy(theme.name)}</span>
                    {current ? <Check size={14} aria-hidden /> : null}
                  </Button>
                </Tooltip>
                {theme.variants.length > 1 ? (
                  <div
                    className="office-ppt-theme-variants"
                    role="group"
                    aria-label={interfaceCopy('{{v0}} 的配色', { v0: theme.name })}
                  >
                    {theme.variants.map((variant) => (
                      <Tooltip key={variant.id} title={variant.name} placement="right">
                        <Button
                          type="text"
                          size="small"
                          className="office-ppt-theme-variant"
                          disabled={locked}
                          aria-label={interfaceCopy('应用主题 {{v0}} · {{v1}}', {
                            v0: theme.name,
                            v1: variant.name
                          })}
                          onClick={() => apply(id, variant.id)}
                        >
                          <i style={{ background: `#${variant.ink}` }} aria-hidden />
                          <i style={{ background: `#${variant.accent}` }} aria-hidden />
                          <i style={{ background: `#${variant.paper}` }} aria-hidden />
                        </Button>
                      </Tooltip>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })}
          <i className="office-toolbar-divider" aria-hidden />
          {onConvertLegacy ? (
            <Button type="text" disabled={locked} onClick={onConvertLegacy}>
              <LayoutTemplate size={15} aria-hidden />
              <span>{interfaceCopy('转换为版式占位')}</span>
            </Button>
          ) : (
            <OfficePendingCommand
              label={interfaceCopy('转换为版式占位')}
              icon={LayoutTemplate}
              reason={interfaceCopy('请先打开可编辑演示文稿')}
            />
          )}
        </div>
      }
    >
      <Button
        type="text"
        className={nested ? 'office-ppt-submenu-trigger' : 'office-ppt-command'}
        aria-label={interfaceCopy('更换主题')}
        aria-expanded={open}
        disabled={locked}
        title={locked ? interfaceCopy('请先打开可编辑演示文稿') : interfaceCopy('更换主题')}
        onMouseDown={(event) => event.preventDefault()}
      >
        <Palette size={nested ? 15 : 18} aria-hidden />
        <span>{interfaceCopy('更换主题')}</span>
        {nested ? (
          <ChevronRight size={12} aria-hidden />
        ) : (
          <ChevronDown className="office-ppt-command-arrow" size={10} aria-hidden />
        )}
      </Button>
    </Popover>
  );
}
