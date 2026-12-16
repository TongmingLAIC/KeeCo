import { useRef } from 'react';

/** Shared by agent, Harness and plugin process cards. Missing totals stay indeterminate. */
export function CollaborationActivityProgress({
  label,
  completed,
  total
}: {
  label: string;
  completed?: number;
  total?: number;
}) {
  const known =
    Number.isSafeInteger(completed) &&
    Number.isSafeInteger(total) &&
    total! > 0 &&
    completed! >= 0 &&
    completed! <= total!;
  // Progress only moves forward: a lower reported ratio holds the previous
  // bar until the source catches back up, so the fill never slides backward.
  const peakRef = useRef(0);
  if (known) {
    const ratio = completed! / total!;
    if (ratio > peakRef.current) peakRef.current = ratio;
  }
  return (
    <div
      className={`collaboration-activity-progress${known ? '' : ' is-indeterminate'}`}
      role="progressbar"
      aria-label={label}
      aria-valuemin={known ? 0 : undefined}
      aria-valuemax={known ? total : undefined}
      aria-valuenow={known ? completed : undefined}
    >
      <i style={known ? { width: `${peakRef.current * 100}%` } : undefined} />
    </div>
  );
}
