import { Button, Dropdown, IconButton, type MenuProps } from '@keeco/components/basic';
import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import { MaterialDetailHeader } from '@keeco/components/advanced/resourceDocument/MaterialsCatalog';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { ChevronLeft, Ellipsis, Sparkles, Star, Trash2 } from 'lucide-react';

interface Props {
  name: string;
  format: 'pptx' | 'docx' | 'xlsx';
  formatLabel: string;
  kindLabel: string;
  sourceLabel: string;
  busy: boolean;
  fileBrowser?: boolean;
  onBack(): void;
  onCreate?: () => void;
  onDraft?: () => void;
  onDefault?: () => void;
  isDefault: boolean;
  onRevoke?: () => void;
}

export function TemplateDetailHeader({
  name,
  format,
  formatLabel,
  kindLabel,
  sourceLabel,
  busy,
  fileBrowser,
  onBack,
  onCreate,
  onDraft,
  onDefault,
  isDefault,
  onRevoke
}: Props) {
  const manage: MenuProps['items'] = [];
  if (onDraft)
    manage.push({
      key: 'draft',
      icon: <Sparkles size={16} />,
      label: interfaceCopy('交给助手起草'),
      onClick: onDraft
    });
  if (onDefault)
    manage.push({
      key: 'default',
      icon: <Star size={16} />,
      label: interfaceCopy(isDefault ? '取消默认' : '设为默认'),
      onClick: onDefault
    });
  if (onRevoke)
    manage.push({
      key: 'revoke',
      icon: <Trash2 size={16} />,
      danger: true,
      label: interfaceCopy('撤销'),
      onClick: onRevoke
    });
  const actions = (
    <>
      {onCreate && (
        <Button type="primary" loading={busy} disabled={busy} onClick={onCreate}>
          {interfaceCopy('用此模板新建')}
        </Button>
      )}
      {manage.length > 0 && (
        <Dropdown autoFocus trigger={['click']} placement="bottomRight" menu={{ items: manage }}>
          <IconButton
            aria-haspopup="menu"
            label={interfaceCopy('更多操作')}
            disabled={busy}
            icon={<Ellipsis size={18} />}
          />
        </Dropdown>
      )}
    </>
  );
  if (fileBrowser)
    return (
      <MaterialDetailHeader
        title={name}
        onBack={onBack}
        backDisabled={busy}
        icon={<FileTypeIcon name={name} extension={format} size={24} />}
        meta={[`${formatLabel} ${kindLabel}`, sourceLabel].join(' · ')}
        actions={actions}
      />
    );
  return (
    <header className="template-record-head">
      <IconButton
        label={interfaceCopy('返回模板')}
        disabled={busy}
        icon={<ChevronLeft size={20} />}
        onClick={onBack}
      />
      <div className="template-record-name">
        <h1>{name}</h1>
        <div className="template-record-tags">
          <span className="template-record-format">
            <FileTypeIcon name={name} extension={format} size={16} />
            {formatLabel} {kindLabel}
          </span>
          <span className="template-record-source">{sourceLabel}</span>
        </div>
      </div>
      {actions}
    </header>
  );
}
