import { ChevronRight, Info } from 'lucide-react';
import { Button, type ButtonProps } from '@keeco/components/basic';
import { FieldGrid, type DetailField } from '@keeco/components/advanced/DetailLayout';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import './ModelInfoPanel.css';

export function ModelDetailShortcut({
  children,
  ...props
}: Pick<ButtonProps, 'href' | 'onClick'> & { children: string }) {
  return (
    <Button type="link" inline block className="model-detail-shortcut" {...props}>
      {children}
      <ChevronRight size={16} aria-hidden />
    </Button>
  );
}

export function ModelInfoPanel({
  title = '相关信息',
  items,
  actions
}: {
  title?: string;
  items: DetailField[];
  actions?: Array<{ label: string; onClick: () => void; disabled?: boolean }>;
}) {
  return (
    <PagePanel className="model-info-panel" title={title} extra={<Info size={16} aria-hidden />}>
      <FieldGrid columns={1} items={items} />
      {actions?.length ? (
        <div className="model-info-actions">
          {actions.map(({ label, ...props }) => (
            <Button key={label} variant="filled" {...props}>
              {label}
              <ChevronRight size={16} aria-hidden />
            </Button>
          ))}
        </div>
      ) : null}
    </PagePanel>
  );
}
