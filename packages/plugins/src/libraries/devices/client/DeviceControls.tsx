import './DeviceControls.css';
import type { ReactNode } from 'react';
import { Button } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
export type * from '@keeco/shared/pluginUI/deviceControls';
export function Facts({ children, title }: { children: ReactNode; title?: string }) {
  return (
    <>
      {title && <h3>{title}</h3>}
      <div className="mobile-directory-facts mobile-plugin-facts">{children}</div>
    </>
  );
}
export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <span>{copy(label)}</span>
      <strong>{children}</strong>
    </div>
  );
}
export function Note({ children }: { children: string }) {
  return <p className="mobile-device-access-note">{copy(children)}</p>;
}
export function Buttons({ children }: { children: ReactNode }) {
  return <div className="mobile-personal-buttons">{children}</div>;
}
export function Action({
  children,
  onClick,
  disabled,
  secondary = false
}: {
  children: string;
  onClick: () => void;
  disabled: boolean;
  secondary?: boolean;
}) {
  return (
    <Button
      htmlType="button"
      mobileAction={secondary ? 'secondary' : 'primary'}
      disabled={disabled}
      onClick={onClick}
    >
      {copy(children)}
    </Button>
  );
}
