import { MessageActionButton } from '@keeco/components/advanced/MessageActionButton';
import { ListItemButton } from '@keeco/components/basic';
import { PickerPopover, PickerPopoverDialog } from '@keeco/components/basic/PickerPopover';
import { isPluginReferenceUrl } from '@keeco/contracts';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Quote } from 'lucide-react';
import { createContext, useContext, useMemo, useRef, useState } from 'react';
import './SessionLinkReference.css';

export const LinkReferenceContext = createContext<((url: string) => void) | undefined>(undefined);

function sourceLinks(text: string) {
  const links = new Set<string>();
  // A Markdown label may itself look like a URL. Only offer the actual destination.
  const prose = text.replace(
    /`[^`]*`|!\[[^\]\n]{0,512}\]\([^\s)]*\)|\[[^\]\n]{0,512}\](?=\()/gu,
    ' '
  );
  const pattern =
    /(?<![\w./:@?=#%&+\\-])https:\/\/(?:[^\s<>"'`()[\]，。；：！？、（）【】《》“”‘’]|\([^()\s<>]*\))+/giu;
  for (const [match] of prose.matchAll(pattern)) {
    if (match.length > 4096) continue;
    const link = match.replace(/[.,;!?]+$/u, '');
    if (!/[\p{Cc}\p{Cf}]/u.test(link) && isPluginReferenceUrl(link)) links.add(link);
    if (links.size === 5) break;
  }
  return [...links];
}

export function SessionLinkReference({ text }: { text: string }) {
  useInterfaceLanguage();
  const insert = useContext(LinkReferenceContext);
  const links = useMemo(() => (insert ? sourceLinks(text) : []), [insert, text]);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  if (!insert || !links.length) return null;
  const label = interfaceCopy('引用链接到输入框');
  const icon = <Quote size={14} aria-hidden />;
  if (links.length === 1)
    return (
      <MessageActionButton aria-label={label} title={label} onClick={() => insert(links[0]!)}>
        {icon}
      </MessageActionButton>
    );
  return (
    <PickerPopover
      trigger="click"
      open={open}
      onOpenChange={setOpen}
      destroyOnHidden
      afterOpenChange={(visible) => visible && first.current?.focus()}
      content={
        <PickerPopoverDialog
          className="keeco-picker-options sess-link-references"
          aria-label={interfaceCopy('选择要引用的链接')}
          onDismiss={() => {
            setOpen(false);
            trigger.current?.focus();
          }}
        >
          {links.map((link, index) => (
            <ListItemButton
              key={link}
              ref={index === 0 ? first : undefined}
              variant="option"
              title={link}
              onClick={() => {
                setOpen(false);
                insert(link);
              }}
            >
              <span dir="ltr">{link}</span>
            </ListItemButton>
          ))}
        </PickerPopoverDialog>
      }
    >
      <MessageActionButton
        ref={trigger}
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        {icon}
      </MessageActionButton>
    </PickerPopover>
  );
}
