import { isValidElement, type ReactNode, type ReactElement } from 'react';
import { ArrowLeft, type LucideIcon } from 'lucide-react';
import { Button } from '@keeco/components/basic';

export function EnterpriseDetailHeader({
  icon: Icon,
  title,
  meta,
  description
}: {
  icon: LucideIcon | ReactElement;
  title: ReactNode;
  meta?: ReactNode;
  description?: ReactNode;
}) {
  return (
    <header className="enterprise-detail-header">
      <span className="enterprise-detail-icon">
        {isValidElement(Icon) ? Icon : <Icon size={21} aria-hidden />}
      </span>
      <div>
        <div className="enterprise-detail-title">
          <h1 tabIndex={-1}>{title}</h1>
          {meta}
        </div>
        {description && <div className="enterprise-detail-caption">{description}</div>}
      </div>
    </header>
  );
}

export function EnterpriseDetailBack({
  onBack,
  label,
  disabled,
  showIcon = true,
  children = '返回'
}: {
  onBack: () => void;
  label?: string;
  disabled?: boolean;
  showIcon?: boolean;
  children?: string;
}) {
  return (
    <Button
      type="text"
      inline
      hoverStyle="highlight"
      className="enterprise-detail-back"
      icon={showIcon && <ArrowLeft size={16} aria-hidden />}
      aria-label={label}
      disabled={disabled}
      onClick={onBack}
    >
      {children}
    </Button>
  );
}
