import { createContext, type ComponentPropsWithRef } from 'react';
import { InsetComposerContext } from '@keeco/components/advanced/AgentInputComposer';
import { MobileHomeComposerContext } from '@keeco/components/mobile/MobileHomeComposerContext';

export const DesktopSessionContext = createContext(false);
export type OpenMobileSessionActions = (trigger: HTMLElement) => void;
export const MobileSessionActionsContext = createContext<OpenMobileSessionActions | undefined>(
  undefined
);

export function SessionConversationPane({
  desktop,
  onMobileActions,
  ...props
}: ComponentPropsWithRef<'div'> & {
  desktop: boolean;
  onMobileActions?: OpenMobileSessionActions | undefined;
}) {
  return (
    <DesktopSessionContext value={desktop}>
      <InsetComposerContext value={desktop}>
        <MobileSessionActionsContext value={onMobileActions}>
          <MobileHomeComposerContext value={!!onMobileActions}>
            <div
              className="sess-conversation"
              data-desktop-session={desktop || undefined}
              data-mobile-detail={onMobileActions ? true : undefined}
              {...props}
            />
          </MobileHomeComposerContext>
        </MobileSessionActionsContext>
      </InsetComposerContext>
    </DesktopSessionContext>
  );
}
