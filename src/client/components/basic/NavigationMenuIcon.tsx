import { ChevronLeft } from 'lucide-react';

export function NavigationMenuIcon({
  size = 22,
  mirrored = false
}: {
  size?: number;
  mirrored?: boolean;
}) {
  if (mirrored) return <ChevronLeft size={size} aria-hidden="true" focusable="false" />;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M3 8h18M3 16h12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}
