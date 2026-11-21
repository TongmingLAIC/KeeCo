import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { ReactNode } from 'react';
import { Button } from '@keeco/components/basic';
import {
  AlignLeft,
  AlignCenter,
  AlignRight,
  AlignVerticalJustifyCenter,
  ChevronDown,
  IndentIncrease,
  List,
  ListOrdered,
  ListStart,
  WrapText
} from 'lucide-react';
import { OfficePendingCommand } from './OfficeToolbarChrome';
import { OfficeToolbarPopover } from './OfficeToolbarPopover';

/** Single-row paragraph controls, shared between the bar and its overflow panel. */
export function OfficePptCompactParagraphTools({
  paragraphActions,
  alignmentActions
}: {
  paragraphActions?: ReactNode;
  alignmentActions?: ReactNode;
}) {
  useInterfaceLanguage();
  return (
    <div
      className="office-ppt-compact-paragraph"
      role="group"
      aria-label={interfaceCopy('幻灯片段落工具')}
    >
      {paragraphActions ?? (
        <>
          <OfficePendingCommand
            label={interfaceCopy('项目符号')}
            icon={List}
            compact
            reason={interfaceCopy('请先选中可编辑文字对象')}
          />
          <OfficePendingCommand
            label={interfaceCopy('数字编号')}
            icon={ListOrdered}
            compact
            reason={interfaceCopy('请先选中可编辑文字对象')}
          />
        </>
      )}
      <OfficeToolbarPopover
        placement="bottomLeft"
        trigger={(open) => (
          <Button
            type="text"
            aria-label={interfaceCopy('水平对齐')}
            aria-expanded={open}
            title={interfaceCopy('水平对齐')}
            onMouseDown={(event) => event.preventDefault()}
          >
            <AlignLeft size={15} />
            <ChevronDown size={10} />
          </Button>
        )}
      >
        <div
          className="office-ppt-compact-alignment"
          role="group"
          aria-label={interfaceCopy('水平对齐选项')}
        >
          {alignmentActions ?? (
            <>
              <OfficePendingCommand
                label={interfaceCopy('左对齐')}
                icon={AlignLeft}
                compact
                reason={interfaceCopy('请先选中可编辑文字对象')}
              />
              <OfficePendingCommand
                label={interfaceCopy('居中对齐')}
                icon={AlignCenter}
                compact
                reason={interfaceCopy('请先选中可编辑文字对象')}
              />
              <OfficePendingCommand
                label={interfaceCopy('右对齐')}
                icon={AlignRight}
                compact
                reason={interfaceCopy('请先选中可编辑文字对象')}
              />
            </>
          )}
          <OfficePendingCommand label={interfaceCopy('分散对齐')} icon={ListStart} compact />
        </div>
      </OfficeToolbarPopover>
      {paragraphActions ? null : (
        <OfficePendingCommand
          label={interfaceCopy('缩进')}
          icon={IndentIncrease}
          compact
          reason={interfaceCopy('请先选中可编辑文字对象')}
        />
      )}
      <OfficePendingCommand label={interfaceCopy('行间距')} icon={WrapText} compact dropdown />
      <OfficePendingCommand
        label={interfaceCopy('垂直对齐')}
        icon={AlignVerticalJustifyCenter}
        compact
        dropdown
      />
    </div>
  );
}
