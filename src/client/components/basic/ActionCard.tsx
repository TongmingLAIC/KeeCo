import { useId, type ReactNode } from 'react';
import { Button } from './Controls';
import './ActionCard.css';

export interface ActionCardProps {
  label: string;
  description: ReactNode;
  action: string;
  icon: ReactNode;
  emphasis?: boolean;
  disabled?: boolean;
  onClick(): void;
}

/** A complete setup choice is one keyboard-accessible action, including its label. */
export function ActionCard({
  label,
  description,
  action,
  icon,
  emphasis,
  disabled,
  onClick
}: ActionCardProps) {
  const descriptionId = useId();
  return (
    <Button
      htmlType="button"
      variant="outlined"
      className="keeco-action-card"
      data-emphasis={emphasis || undefined}
      aria-label={label}
      aria-describedby={descriptionId}
      disabled={disabled}
      onClick={onClick}
    >
      <span className="keeco-action-card-icon" aria-hidden>
        {icon}
      </span>
      <span className="keeco-action-card-copy">
        <strong>{label}</strong>
        <span id={descriptionId} className="keeco-action-card-description">
          {description}
        </span>
      </span>
      <span className="keeco-action-card-action">{action}</span>
    </Button>
  );
}
