import { ChevronLeft } from 'lucide-react';
import './NavigationMenuIcon.css';

export function NavigationMenuIcon({ mirrored = false }: { mirrored?: boolean }) {
  if (mirrored) return <ChevronLeft size={18} aria-hidden="true" focusable="false" />;
  return (
    <svg
      className="navigation-menu-icon"
      width={24}
      height={24}
      aria-hidden="true"
      focusable="false"
    />
  );
}
