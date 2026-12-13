import { useState, type ReactNode } from 'react';
import { MOBILE_FORM_QUERY } from '@keeco/shared/hooks/useMobileForm';
import { Drawer } from '../basic';

export function prefersCompactFormSurface() {
  return window.matchMedia(MOBILE_FORM_QUERY).matches;
}

/** Select a form surface when opened; keep editors mounted until the form closes. */
export function AdaptiveFormPanel({
  title,
  onClose,
  children
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const [compact] = useState(prefersCompactFormSurface);
  // Reparenting FlowGram fields disrupts their scope synchronization. Keeping the
  // chosen surface also preserves nested editor drafts when a phone rotates.
  if (!compact) return children;
  return (
    <Drawer title={title} open onClose={onClose} overlaySize="standard" destroyOnHidden>
      {children}
    </Drawer>
  );
}
