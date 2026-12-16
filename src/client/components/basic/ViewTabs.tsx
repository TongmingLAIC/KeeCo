import type { KeyboardEvent, ReactNode } from 'react';
import { Button } from './Controls';
import './ViewTabs.css';

/** Controlled tabs whose panels can stay mounted in their owning view. */
export function ViewTabs<T extends string>({
  id,
  value,
  onChange,
  label,
  items,
  panelId,
  activation = 'automatic',
  layout = 'default',
  appearance = 'line'
}: {
  id: string;
  panelId?: string;
  activation?: 'automatic' | 'manual';
  layout?: 'default' | 'stretch' | 'toolbar';
  appearance?: 'line' | 'segmented' | 'pills';
  value: T;
  onChange: (value: T) => void;
  label: string;
  items: readonly { key: T; label: ReactNode }[];
}) {
  return (
    <div
      className={appearance === 'pills' ? 'tm-option-pills' : 'keeco-view-tabs'}
      data-appearance={appearance}
      data-layout={layout}
      role="tablist"
      aria-label={label}
    >
      {items.map((item, index) => {
        const props = {
          id: `${id}-${item.key}-tab`,
          role: 'tab',
          'aria-controls': panelId ?? `${id}-${item.key}`,
          'aria-selected': value === item.key,
          tabIndex: value === item.key ? 0 : -1,
          onClick: () => onChange(item.key),
          onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const next =
              event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? items.length - 1
                  : (index + (event.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length;
            const target = items[next];
            if (target) {
              if (activation === 'automatic') onChange(target.key);
              document.getElementById(`${id}-${target.key}-tab`)?.focus();
            }
          }
        };
        return appearance === 'pills' ? (
          <Button key={item.key} htmlType="button" {...props}>
            {item.label}
          </Button>
        ) : (
          <button key={item.key} type="button" className="keeco-view-tab" {...props}>
            {item.label}
          </button>
        );
      })}
    </div>
  );
}
