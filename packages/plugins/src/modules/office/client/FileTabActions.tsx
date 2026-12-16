import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { EditorActionGroup } from '@keeco/components/advanced/EditorActionBar';
import './FileTabActions.css';

/** Keep file actions in the workspace toolbar without remounting the editor. */
export function FileTabActions({
  container,
  children,
  more
}: {
  container: HTMLElement | null;
  children?: ReactNode;
  more?: ReactNode;
}) {
  if (!container) return null;
  return createPortal(
    <>
      {children ? <EditorActionGroup>{children}</EditorActionGroup> : null}
      {more ? <EditorActionGroup priority="secondary">{more}</EditorActionGroup> : null}
    </>,
    container
  );
}
