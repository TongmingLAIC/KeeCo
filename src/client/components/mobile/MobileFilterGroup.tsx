import { Button } from '../basic/Controls';
import './MobileFilterGroup.css';

export function MobileFilterGroup<T extends string | null>({
  label,
  value,
  options,
  onChange,
  className
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
  className?: string;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className={['keeco-mobile-filter-group', className].filter(Boolean).join(' ')}
    >
      {options.map((option) => (
        <Button
          key={option.value ?? ''}
          variant="filled"
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </Button>
      ))}
    </div>
  );
}
