import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Fragment, type ReactNode } from 'react';
import { Button, type MenuProps } from '@keeco/components/basic';
import {
  AlignLeft,
  Bookmark,
  ChevronRight,
  FileText,
  Hash,
  ImagePlus,
  Link2,
  List,
  MessageSquarePlus,
  Minus,
  Omega,
  PanelTop,
  SeparatorHorizontal,
  Shapes,
  Table2,
  TextCursorInput,
  type LucideIcon
} from 'lucide-react';
import { OfficeToolbarPopover } from './OfficeToolbarPopover';
import './OfficeWordInsertMenu.css';

export type WordMenuItem = {
  key: string;
  label: ReactNode;
  disabled?: boolean;
  /** Why the entry cannot run now. A disabled entry without one reports that it is not wired up yet. */
  disabledReason?: string;
  icon?: LucideIcon;
  groupStart?: boolean;
  children?: WordMenuItem[];
};

/** The hover text a disabled menu entry shows; reachable where the entry itself is not clickable. */
export function wordMenuDisabledReason(item: WordMenuItem): string | undefined {
  if (!item.disabled) return undefined;
  const label = typeof item.label === 'string' ? interfaceCopy(item.label) : '';
  const reason = item.disabledReason ?? interfaceCopy('此功能暂未接入');
  return label ? interfaceCopy('{{v0}} · {{v1}}', { v0: label, v1: reason }) : reason;
}

export function wordDropdownItems(items: WordMenuItem[], parent = ''): MenuProps['items'] {
  return items.flatMap((item) => [
    ...(item.groupStart ? [{ type: 'divider' as const, key: `${parent}${item.key}-divider` }] : []),
    {
      key: parent + item.key,
      label:
        typeof item.label === 'string' ? (
          <span title={wordMenuDisabledReason(item)}>
            {typeof item.label === 'string' ? interfaceCopy(item.label) : item.label}
          </span>
        ) : (
          item.label
        ),
      disabled: item.disabled,
      icon:
        item.icon && typeof item.label === 'string' ? (
          <item.icon size={14} aria-hidden />
        ) : undefined,
      children: item.children
        ? wordDropdownItems(item.children, `${parent}${item.key}/`)
        : undefined
    }
  ]);
}

const pending = (key: string, label: string): WordMenuItem => ({
  key,
  get label() {
    return interfaceCopy(label);
  },
  disabled: true
});
export function wordHeaderFooterItems(
  tools: { header?: ReactNode; footer?: ReactNode } = {}
): WordMenuItem[] {
  const entry = (key: 'header' | 'footer', label: string) => {
    const tool = tools[key];
    return { key, label: tool ?? interfaceCopy(label), disabled: !tool };
  };
  return [entry('header', '插入页眉'), entry('footer', '插入页脚')];
}
export function wordPageNumberItems(
  tools: { current?: ReactNode; header?: ReactNode; footer?: ReactNode } = {}
): WordMenuItem[] {
  return [
    tools.current
      ? { key: 'current', label: tools.current, disabled: false }
      : pending('current', '当前位置'),
    {
      key: 'header',
      label: tools.header ?? interfaceCopy('设置页眉'),
      disabled: !tools.header
    },
    {
      key: 'footer',
      label: tools.footer ?? interfaceCopy('设置页脚'),
      disabled: !tools.footer
    }
  ];
}
export function wordFootnoteItems(
  tools: {
    footnoteTool?: ReactNode;
    endnoteTool?: ReactNode;
    locateNoteTool?: ReactNode;
    onInsertFootnote?: () => void;
    onInsertEndnote?: () => void;
    onLocateNote?: () => void;
  } = {}
): WordMenuItem[] {
  const entry = (key: 'footnote' | 'endnote', label: string) => {
    // A rendered tool (toolbar panel) or a bound callback (menu dropdown) both
    // enable the entry; the dropdown fires the callback through its parent's key.
    const tool = key === 'footnote' ? tools.footnoteTool : tools.endnoteTool;
    const handler = key === 'footnote' ? tools.onInsertFootnote : tools.onInsertEndnote;
    return { key, label: tool ?? interfaceCopy(label), disabled: !tool && !handler };
  };
  return [
    entry('footnote', '插入脚注'),
    entry('endnote', '插入尾注'),
    {
      key: 'locate-note',
      label: tools.locateNoteTool ?? interfaceCopy('定位到脚注尾注'),
      disabled: !tools.locateNoteTool && !tools.onLocateNote
    }
  ];
}
/** Section break entries, keyed by the command's `breakType`. */
export function wordBreakItems(
  tools: {
    pageBreakTool?: ReactNode;
    columnBreakTool?: ReactNode;
    sectionBreakTool?: Partial<
      Record<'nextPage' | 'continuous' | 'evenPage' | 'oddPage', ReactNode>
    >;
    /** Why every break entry is unavailable; set when the caret cannot host a break. */
    breakUnavailableReason?: string;
  } = {}
): WordMenuItem[] {
  // A bound tool that is disabled is still rendered (its own control shows the
  // state), so the reason has to come from the caller rather than "not wired up".
  const reason = tools.breakUnavailableReason;
  const section = (
    key: string,
    label: string,
    breakType: keyof NonNullable<typeof tools.sectionBreakTool>,
    groupStart = false
  ) => {
    const tool = tools.sectionBreakTool?.[breakType];
    return {
      key,
      label: tool ?? interfaceCopy(label),
      disabled: !tool,
      ...(tool && reason ? { disabledReason: reason } : {}),
      ...(groupStart ? { groupStart: true } : {})
    };
  };
  return [
    {
      key: 'page-break',
      label: tools.pageBreakTool ?? interfaceCopy('分页符'),
      disabled: !tools.pageBreakTool,
      ...(tools.pageBreakTool && reason ? { disabledReason: reason } : {})
    },
    {
      key: 'column-break',
      label: tools.columnBreakTool ?? interfaceCopy('分栏符'),
      disabled: !tools.columnBreakTool,
      ...(tools.columnBreakTool && reason ? { disabledReason: reason } : {})
    },
    section('next-section', '下一页分节符', 'nextPage', true),
    section('continuous-section', '连续分节符', 'continuous'),
    section('even-section', '偶数页分节符', 'evenPage'),
    section('odd-section', '奇数页分节符', 'oddPage')
  ];
}

/** Both compact insert entry points use the same observed command order. */
export function wordInsertItems({
  pictureTool,
  shapeTool,
  textBoxTool,
  tableTool,
  linkTool,
  symbolTool,
  bookmarkTool,
  commentTool,
  pageBreakTool,
  columnBreakTool,
  sectionBreakTool,
  breakUnavailableReason,
  dividerTool,
  tocTool,
  captionTool,
  pageNumberTool,
  pageNumberHeaderTool,
  pageNumberCurrentTool,
  headerTool,
  footerTool,
  footnoteTool,
  endnoteTool,
  locateNoteTool,
  onInsertFootnote,
  onInsertEndnote,
  onLocateNote
}: {
  pictureTool?: ReactNode;
  shapeTool?: ReactNode;
  textBoxTool?: ReactNode;
  tableTool?: ReactNode;
  linkTool?: ReactNode;
  symbolTool?: ReactNode;
  bookmarkTool?: ReactNode;
  commentTool?: ReactNode;
  pageBreakTool?: ReactNode;
  columnBreakTool?: ReactNode;
  sectionBreakTool?: Partial<Record<'nextPage' | 'continuous' | 'evenPage' | 'oddPage', ReactNode>>;
  breakUnavailableReason?: string;
  dividerTool?: ReactNode;
  tocTool?: ReactNode;
  captionTool?: ReactNode;
  pageNumberTool?: ReactNode;
  pageNumberHeaderTool?: ReactNode;
  pageNumberCurrentTool?: ReactNode;
  headerTool?: ReactNode;
  footerTool?: ReactNode;
  footnoteTool?: ReactNode;
  endnoteTool?: ReactNode;
  locateNoteTool?: ReactNode;
  onInsertFootnote?: () => void;
  onInsertEndnote?: () => void;
  onLocateNote?: () => void;
}): WordMenuItem[] {
  return [
    {
      key: 'picture',
      label: pictureTool ?? interfaceCopy('图片'),
      icon: ImagePlus,
      disabled: !pictureTool
    },
    {
      key: 'shape',
      label: shapeTool ?? interfaceCopy('形状'),
      icon: Shapes,
      disabled: !shapeTool
    },
    { key: 'table', label: tableTool ?? interfaceCopy('表格'), icon: Table2, disabled: !tableTool },
    {
      key: 'text-box',
      label: textBoxTool ?? interfaceCopy('文本框'),
      icon: TextCursorInput,
      disabled: !textBoxTool
    },
    { key: 'link', label: linkTool ?? interfaceCopy('链接'), icon: Link2, disabled: !linkTool },
    {
      key: 'bookmark',
      label: bookmarkTool ?? interfaceCopy('书签'),
      icon: Bookmark,
      disabled: !bookmarkTool
    },
    {
      key: 'symbol',
      label: symbolTool ?? interfaceCopy('符号'),
      icon: Omega,
      disabled: !symbolTool
    },
    {
      key: 'comment',
      label: commentTool ?? interfaceCopy('批注'),
      icon: MessageSquarePlus,
      disabled: !commentTool
    },
    {
      key: 'divider',
      label: dividerTool ?? interfaceCopy('分隔线'),
      icon: Minus,
      disabled: !dividerTool,
      groupStart: true
    },
    {
      key: 'header-footer',
      label: interfaceCopy('页眉页脚'),
      icon: PanelTop,
      children: wordHeaderFooterItems({ header: headerTool, footer: footerTool })
    },
    {
      key: 'breaks',
      label: interfaceCopy('分隔符'),
      icon: SeparatorHorizontal,
      children: wordBreakItems({
        pageBreakTool,
        columnBreakTool,
        sectionBreakTool,
        breakUnavailableReason
      })
    },
    {
      key: 'toc',
      label: tocTool ?? interfaceCopy('文档目录'),
      icon: List,
      disabled: !tocTool
    },
    {
      key: 'notes',
      label: interfaceCopy('尾注脚注'),
      icon: FileText,
      children: wordFootnoteItems({
        footnoteTool,
        endnoteTool,
        locateNoteTool,
        onInsertFootnote,
        onInsertEndnote,
        onLocateNote
      })
    },
    {
      key: 'caption',
      label: captionTool ?? interfaceCopy('题注'),
      icon: AlignLeft,
      disabled: !captionTool
    },
    {
      key: 'page-number',
      label: interfaceCopy('页码'),
      icon: Hash,
      children: wordPageNumberItems({
        current: pageNumberCurrentTool,
        header: pageNumberHeaderTool,
        footer: pageNumberTool
      })
    }
  ];
}

export function OfficeWordInsertPanel({
  items,
  label = '插入文档内容'
}: {
  items: WordMenuItem[];
  label?: string;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <div
      className="office-word-insert-menu"
      role="group"
      aria-label={interfaceCopy(label)}
      onMouseDown={(event) => {
        if ((event.target as HTMLElement).closest('button')) event.preventDefault();
      }}
    >
      {items.map((item) => (
        <Fragment key={item.key}>
          {item.groupStart ? <hr /> : null}
          <div className="office-word-insert-row">
            {item.children ? (
              <OfficeToolbarPopover
                placement="rightTop"
                trigger={(open) => (
                  <Button
                    type="text"
                    aria-label={interfaceCopy(String(item.label))}
                    aria-expanded={open}
                  >
                    {item.icon ? <item.icon size={15} aria-hidden /> : null}
                    <span>{item.label}</span>
                    <ChevronRight size={12} aria-hidden />
                  </Button>
                )}
              >
                <OfficeWordInsertPanel
                  items={item.children}
                  label={interfaceCopy('{{v0}}选项', { v0: String(item.label) })}
                />
              </OfficeToolbarPopover>
            ) : typeof item.label !== 'string' ? (
              item.label
            ) : (
              <Button
                type="text"
                disabled={item.disabled}
                title={
                  item.disabled
                    ? interfaceCopy('{{v0}} · 此功能暂未接入', { v0: item.label })
                    : item.label
                }
              >
                {item.icon ? <item.icon size={15} aria-hidden /> : null}
                <span>{item.label}</span>
              </Button>
            )}
          </div>
        </Fragment>
      ))}
    </div>
  );
}
