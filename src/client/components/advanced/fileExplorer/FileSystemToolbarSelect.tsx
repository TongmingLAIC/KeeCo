import { Select } from '@keeco/components/basic';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { FileOrder } from '@keeco/shared/domain/fileMetadata';

export function FileSystemToolbarSelect<Value extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
  compact
}: {
  label: string;
  value: Value;
  options: { value: Value; label: string; disabled?: boolean }[];
  onChange?: (value: Value) => void;
  disabled?: boolean;
  compact?: boolean;
}) {
  return (
    <Select<Value>
      aria-label={label}
      options={options}
      value={value}
      onChange={onChange}
      disabled={disabled}
      variant={compact ? undefined : 'borderless'}
      className={compact ? undefined : 'file-system-toolbar-select'}
      classNames={compact ? undefined : { content: 'file-system-toolbar-select-content' }}
      popupMatchSelectWidth={compact ? undefined : false}
    />
  );
}

export interface FileSystemSort {
  value: FileOrder;
  onChange: (value: FileOrder) => void;
  available?: readonly FileOrder[];
  disabled?: boolean;
}

export function FileSystemSortSelect({ sort }: { sort?: FileSystemSort | undefined }) {
  const options: { value: FileOrder; label: string }[] = [
    { value: 'modified', label: interfaceCopy('修改时间') },
    { value: 'name', label: interfaceCopy('名称') },
    { value: 'size', label: interfaceCopy('大小') }
  ];
  return (
    <FileSystemToolbarSelect
      label={interfaceCopy('排序方式')}
      value={sort?.value ?? 'modified'}
      options={options.map((option) => ({
        ...option,
        disabled: sort?.available ? !sort.available.includes(option.value) : false
      }))}
      onChange={sort?.onChange}
      disabled={!sort || sort.disabled}
    />
  );
}
