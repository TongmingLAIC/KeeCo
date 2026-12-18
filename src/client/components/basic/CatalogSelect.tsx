import { Select, type SelectProps } from 'antd';
import './CatalogSelect.css';

export function CatalogSelect<Value = unknown>(
  props: SelectProps<Value> & { presentation?: 'catalog' | 'knowledge' }
) {
  const { presentation = 'catalog', className, ...selectProps } = props;
  return (
    <Select
      {...selectProps}
      className={['keeco-catalog-select', `keeco-catalog-select-${presentation}`, className]
        .filter(Boolean)
        .join(' ')}
    />
  );
}
