const paths = {
  collapsed: {
    outline: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
    line: 'M3 11h18'
  },
  expanded: {
    outline:
      'M3 18l3-6a2 2 0 0 1 1.8-1h12.4a1.4 1.4 0 0 1 1.3 2l-2.7 6a2 2 0 0 1-1.8 1H5a2 2 0 0 1-2-2Z',
    line: 'M3 18V7a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v2'
  }
};

export type ProjectIconState = keyof typeof paths;

export function ProjectIcon({
  size,
  state = 'collapsed',
  filled = false
}: {
  size: number;
  state?: ProjectIconState | undefined;
  filled?: boolean;
}) {
  const { outline, line } = paths[state];
  return (
    <svg
      aria-hidden="true"
      className="keeco-project-icon"
      data-state={state}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={filled ? 1.5 : 2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={outline} fill={filled ? 'currentColor' : undefined} />
      <path
        d={line}
        stroke={filled && state === 'collapsed' ? 'var(--keeco-color-bg-container)' : undefined}
      />
    </svg>
  );
}
