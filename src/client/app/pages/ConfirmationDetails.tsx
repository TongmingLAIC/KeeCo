import type { ReactNode } from 'react';
import './ConfirmationDetails.css';

export function ConfirmationDetails({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="confirmation-details">
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}
