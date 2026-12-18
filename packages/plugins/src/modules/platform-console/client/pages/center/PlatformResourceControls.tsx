import type { LucideIcon } from 'lucide-react';
import { Button, ListItemButton, Select, Tooltip } from '@keeco/components/basic';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import './PlatformResources.css';

export function PlatformResourceFilters<Value extends string>({
  label,
  value,
  options,
  onChange
}: {
  label: string;
  value: Value;
  options: { value: Value; label: string }[];
  onChange: (value: Value) => void;
}) {
  const compact = useMobileForm();
  if (compact)
    return (
      <Select
        className="platform-resource-select"
        aria-label={label}
        value={value}
        options={options}
        onChange={onChange}
      />
    );
  return (
    <div className="platform-resource-options" role="group" aria-label={label}>
      {options.map((option) => (
        <Button
          key={option.value}
          color={option.value === value ? 'primary' : 'default'}
          variant={option.value === value ? 'filled' : 'text'}
          presentation="resource-filter"
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </Button>
      ))}
    </div>
  );
}

export function PlatformResourceName({
  icon: Icon,
  name,
  hint,
  onOpen
}: {
  icon: LucideIcon;
  name: string;
  hint?: string;
  onOpen: (trigger: HTMLButtonElement) => void;
}) {
  return (
    <Tooltip title={hint || name} trigger={['hover', 'focus']}>
      <ListItemButton
        className="platform-resource-name"
        variant="row"
        onClick={(event) => onOpen(event.currentTarget)}
      >
        <span className="platform-resource-title">
          <Icon size={18} aria-hidden />
          <span>{name}</span>
        </span>
      </ListItemButton>
    </Tooltip>
  );
}
