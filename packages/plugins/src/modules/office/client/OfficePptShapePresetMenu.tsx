import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { DRAWING_KINDS } from '@keeco/office-kernel/drawing-kinds';
import { useState } from 'react';
import { Button, Popover, Tooltip } from '@keeco/components/basic';
import { ChevronDown, Shapes } from 'lucide-react';
import type { OfficeElement } from '@keeco/shared/api/types/office';
import { officeShapeCatalog } from './officeShapeCatalog';
import { OfficeShapePreview } from './OfficeShapePreview';
import type { OfficeSession } from './useOfficeSession';

/** Presets setShapePreset accepts: the kernel's drawable geometry set. The
 *  authored 'path'/'text' kinds and arrow-line UI aliases are not geometry
 *  presets, so they never appear here. */
const REPLACEABLE_PRESETS = new Set<string>(
  DRAWING_KINDS.filter((kind) => kind !== 'path' && kind !== 'text')
);

/** The 绘图 > 更改形状 command: swap a shape's geometry preset while keeping its
 *  frame, fill, line and text. */
export function OfficePptShapePresetMenu({
  session,
  element,
  disabled,
  locked
}: {
  session: OfficeSession;
  element?: OfficeElement | undefined;
  disabled?: boolean;
  locked?: boolean;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const canEdit =
    Boolean(element) && element?.kind === 'shape' && !element?.parentId && !disabled && !locked;
  const current = element?.shapePreset;
  const choose = (preset: string) => {
    if (!element || !canEdit) return;
    if (preset === current) {
      setOpen(false);
      return;
    }
    session.apply(`preset:${element.elementId}:${preset}`, [
      { type: 'setShapePreset', elementId: element.elementId, preset }
    ]);
    setOpen(false);
  };
  return (
    <Popover
      destroyOnHidden
      trigger="click"
      placement="bottomLeft"
      open={open}
      onOpenChange={(next) => {
        if (!canEdit) return;
        setOpen(next);
      }}
      content={
        <div className="office-shape-gallery" role="region" aria-label={interfaceCopy('更改形状')}>
          {officeShapeCatalog.map((category) => {
            const items = category.items.filter(({ preset }) => REPLACEABLE_PRESETS.has(preset));
            if (items.length === 0) return null;
            return (
              <section key={category.label} aria-label={interfaceCopy(category.label)}>
                <h3>{interfaceCopy(category.label)}</h3>
                <div className="office-shape-grid">
                  {items.map(({ preset, label }) => (
                    <Tooltip key={preset} title={interfaceCopy(label)}>
                      <Button
                        type="text"
                        size="small"
                        disabled={!canEdit}
                        aria-label={interfaceCopy(label)}
                        aria-pressed={preset === current}
                        onClick={() => choose(preset)}
                      >
                        <OfficeShapePreview preset={preset} />
                      </Button>
                    </Tooltip>
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      }
    >
      <Button
        type="text"
        className="office-ppt-command"
        aria-label={interfaceCopy('更改形状')}
        aria-expanded={open}
        disabled={!canEdit}
        title={canEdit ? interfaceCopy('更改形状') : interfaceCopy('请先选中可编辑形状')}
        onMouseDown={(event) => event.preventDefault()}
      >
        <Shapes size={15} aria-hidden />
        <span>{interfaceCopy('更改形状')}</span>
        <ChevronDown className="office-ppt-command-arrow" size={10} aria-hidden />
      </Button>
    </Popover>
  );
}
