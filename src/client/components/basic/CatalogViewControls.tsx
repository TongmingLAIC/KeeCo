import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Select as AntSelect } from 'antd';
import { Dropdown } from './Dropdown';
import { Button as TextButton } from './Controls';
import { LayoutGrid, List, SlidersHorizontal } from 'lucide-react';
import './CatalogViewControls.css';

export type CatalogLayout = 'list' | 'grid';

export function CatalogViewControls<Sort extends string>({
  label,
  sort,
  sortOptions,
  onSortChange,
  layout,
  onLayoutChange,
  allowLayoutChange = true,
  compact = false
}: {
  label: string;
  sort: Sort;
  sortOptions: readonly { value: Sort; label: string }[];
  onSortChange: (sort: Sort) => void;
  layout: CatalogLayout;
  onLayoutChange: (layout: CatalogLayout) => void;
  allowLayoutChange?: boolean;
  compact?: boolean;
}) {
  useInterfaceLanguage();
  if (compact)
    return (
      <Dropdown
        trigger={['click']}
        menu={{
          selectable: true,
          selectedKeys: [`sort:${sort}`, `layout:${layout}`],
          items: [
            {
              type: 'group',
              label: interfaceCopy('排序'),
              children: sortOptions.map((option) => ({
                key: `sort:${option.value}`,
                label: option.label
              }))
            },
            ...(allowLayoutChange
              ? [
                  {
                    type: 'group' as const,
                    label: interfaceCopy('显示方式'),
                    children: [
                      {
                        key: 'layout:list',
                        label: interfaceCopy('列表'),
                        icon: <List size={15} />
                      },
                      {
                        key: 'layout:grid',
                        label: interfaceCopy('网格'),
                        icon: <LayoutGrid size={15} />
                      }
                    ]
                  }
                ]
              : [])
          ],
          onClick: ({ key }) => {
            if (key.startsWith('sort:')) onSortChange(key.slice(5) as Sort);
            else onLayoutChange(key === 'layout:grid' ? 'grid' : 'list');
          }
        }}
      >
        <TextButton
          type="text"
          aria-label={interfaceCopy('{{v0}}显示选项', { v0: label })}
          title={interfaceCopy('显示选项')}
          icon={<SlidersHorizontal size={17} />}
        />
      </Dropdown>
    );
  return (
    <div className="catalog-view-controls">
      <AntSelect
        aria-label={interfaceCopy('{{v0}}排序', { v0: label })}
        value={String(sort)}
        onChange={(selectedValue) => onSortChange(selectedValue as Sort)}
        options={[
          ...sortOptions.map((option) => ({
            value: String(option.value),
            label: <>{option.label}</>
          }))
        ]}
      />
      {allowLayoutChange && (
        <div
          role="group"
          aria-label={interfaceCopy('{{v0}}展示方式', { v0: label })}
          className="catalog-view-controls__layout tm-option-tags"
        >
          {(['list', 'grid'] as const).map((value) => (
            <TextButton
              autoInsertSpace={false}
              key={value}
              htmlType="button"
              aria-label={value === 'list' ? interfaceCopy('列表') : interfaceCopy('网格')}
              aria-pressed={layout === value}
              onClick={() => onLayoutChange(value)}
              type="text"
            >
              {value === 'list' ? (
                <List size={17} strokeWidth={1.8} aria-hidden="true" />
              ) : (
                <LayoutGrid size={17} strokeWidth={1.8} aria-hidden="true" />
              )}
            </TextButton>
          ))}
        </div>
      )}
    </div>
  );
}
