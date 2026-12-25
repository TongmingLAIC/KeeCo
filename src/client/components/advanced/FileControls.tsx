import type { HTMLAttributes, ReactNode } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Button, IconButton } from '@keeco/components/basic';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import './FileControls.css';

export type FileViewMode = 'preview' | 'source';

export function FileModeSwitch({
  mode,
  onChange
}: {
  mode: FileViewMode;
  onChange: (mode: FileViewMode) => void;
}) {
  useInterfaceLanguage();
  return (
    <div className="file-mode-switch" role="group" aria-label={interfaceCopy('预览方式')}>
      <Button type="text" aria-pressed={mode === 'preview'} onClick={() => onChange('preview')}>
        {interfaceCopy('预览')}
      </Button>
      <Button type="text" aria-pressed={mode === 'source'} onClick={() => onChange('source')}>
        {interfaceCopy('源码')}
      </Button>
    </div>
  );
}

export function FileControls({
  align = 'center',
  className,
  ...props
}: HTMLAttributes<HTMLDivElement> & {
  /** `end` keeps running text readable under the controls. */
  align?: 'center' | 'end';
}) {
  return (
    <div
      role="toolbar"
      {...props}
      className={['file-controls', className].filter(Boolean).join(' ')}
      data-align={align}
    />
  );
}

export function FilePager({
  children,
  previousLabel,
  nextLabel,
  onPrevious,
  onNext,
  disabled
}: {
  children: ReactNode;
  previousLabel: string;
  nextLabel: string;
  onPrevious?: (() => void) | undefined;
  onNext?: (() => void) | undefined;
  disabled?: boolean;
}) {
  return (
    <span className="file-pager">
      <IconButton
        label={previousLabel}
        icon={<ChevronLeft size={16} />}
        disabled={disabled || !onPrevious}
        onClick={onPrevious}
      />
      <span aria-live="polite">{children}</span>
      <IconButton
        label={nextLabel}
        icon={<ChevronRight size={16} />}
        disabled={disabled || !onNext}
        onClick={onNext}
      />
    </span>
  );
}

export function FileSaveControls({ busy, onSave }: { busy: boolean; onSave: () => void }) {
  useInterfaceLanguage();
  return (
    <FileControls align="end" aria-label={interfaceCopy('未保存')}>
      <span className="file-controls-note">{interfaceCopy('未保存')}</span>
      <Button
        type="primary"
        title={interfaceCopy('保存 ⌘/Ctrl+S')}
        disabled={busy}
        onClick={onSave}
      >
        {interfaceCopy('保存')}
      </Button>
    </FileControls>
  );
}
