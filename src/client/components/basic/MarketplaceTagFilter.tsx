import type { LucideIcon } from 'lucide-react';
import { Button } from './Controls';
import './MarketplaceTagFilter.css';

export interface MarketplaceTagOption<Value extends string = string> {
  label: string;
  value: Value;
  icon?: LucideIcon;
}

export function MarketplaceTagFilter<Value extends string>({
  ariaLabel,
  options,
  value,
  onChange,
  presentation
}: {
  ariaLabel: string;
  options: MarketplaceTagOption<Value>[];
  value: Value;
  onChange: (value: Value) => void;
  presentation?: 'catalog' | undefined;
}) {
  return (
    <div
      className="marketplace-tag-filter"
      data-presentation={presentation}
      role="group"
      aria-label={ariaLabel}
    >
      {options.map((option) => {
        const selected = value === option.value;
        const Icon = option.icon;
        return (
          <Button
            key={option.value}
            htmlType="button"
            aria-pressed={selected}
            type="text"
            presentation="catalog-view"
            className="marketplace-tag-option"
            onClick={() => onChange(option.value)}
          >
            {Icon ? <Icon size={14} strokeWidth={1.75} aria-hidden /> : null}
            <span>{option.label}</span>
          </Button>
        );
      })}
    </div>
  );
}
