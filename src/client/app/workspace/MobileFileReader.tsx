import { MobileTopBar } from '@keeco/components/mobile/MobileTopBar';
import type { ReactNode } from 'react';
import './MobileFileReader.css';

export function MobileFileReader({
  title,
  backLabel,
  onBack,
  children
}: {
  title: ReactNode;
  backLabel: string;
  onBack: () => void;
  children: ReactNode;
}) {
  return (
    <div className="mobile-file-reader">
      <MobileTopBar title={title} back={{ label: backLabel, onBack }} />
      <div className="mobile-file-reader-content">{children}</div>
    </div>
  );
}
