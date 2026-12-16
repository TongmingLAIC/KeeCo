import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Button, Dropdown, IconButton, Select, type MenuProps } from '@keeco/components/basic';
import { LoadingLogo } from '@keeco/components/basic/LoadingLogo';
import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import { BottomSheet } from '@keeco/components/mobile/BottomSheet';
import { useMobilePageChrome } from '@keeco/components/mobile/MobileShell';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import {
  formatFileSize,
  formatMaterialTime,
  type FileOrder
} from '@keeco/shared/domain/fileMetadata';
import filterIcon from '@keeco/shared/assets/mobile/search/actions.svg';
import moreIcon from '@keeco/shared/assets/mobile/search/more.svg';
import type { FileEntry } from './FileEntries';
import { personalFileHref, recentFile, useMaterialHistory } from './MaterialsNavigation';

type FileOptions = {
  type: 'all' | 'document' | 'attachment';
  sort: FileOrder;
  layout: 'list' | 'grid';
};

export function MobileFilesHeader({
  search,
  tools,
  refreshing,
  value,
  onChange,
  onSort,
  folder,
  onBack,
  rows,
  filtered
}: {
  search: ReactNode;
  tools: MenuProps;
  refreshing: boolean;
  value: FileOptions;
  onChange: (options: FileOptions) => void;
  onSort: (order: FileOrder) => void;
  folder: string;
  onBack: () => void;
  rows: readonly { entry?: FileEntry }[];
  filtered: boolean;
}) {
  const [draft, setDraft] = useState<FileOptions>();
  const { chrome } = useMobilePageChrome({
    title: (
      <span className="mobile-file-title" data-android={androidPresentation() || undefined}>
        {folder || interfaceCopy('文件')}
      </span>
    ),
    back: folder ? { label: interfaceCopy('上级文件夹'), onBack } : undefined
  });
  const history = useMaterialHistory()?.items;
  const recentLabel = interfaceCopy(history?.length ? '最近打开' : '最近更新');
  const recent =
    filtered || folder
      ? []
      : history?.length
        ? history.slice(0, 2)
        : rows
            .flatMap(({ entry }) => (entry?.updatedAt && entry.kind !== 'folder' ? [entry] : []))
            .sort((a, b) => Date.parse(b.updatedAt!) - Date.parse(a.updatedAt!))
            .slice(0, 2)
            .map((entry) => recentFile(personalFileHref(entry), entry));
  const sortLabels = {
    modified: interfaceCopy('按时间排序'),
    name: interfaceCopy('按名称排序'),
    size: interfaceCopy('按大小排序')
  };
  const orders = [
    { value: 'modified', label: interfaceCopy('修改时间 · 最新在前') },
    { value: 'name', label: interfaceCopy('名称') },
    { value: 'size', label: interfaceCopy('大小') }
  ] as const;
  const directoryTools = (
    <Dropdown
      trigger={['click']}
      menu={tools}
      rootClassName="mobile-file-actions keeco-sheet-actions"
    >
      <Button
        type="link"
        inline
        aria-label={interfaceCopy('目录工具')}
        aria-busy={refreshing || undefined}
      >
        {interfaceCopy('目录工具')}
        {refreshing ? (
          <LoadingLogo size={18} />
        ) : (
          <img className="mobile-file-symbol" src={moreIcon} alt="" />
        )}
      </Button>
    </Dropdown>
  );
  const close = () => setDraft(undefined);
  return (
    <>
      {chrome}
      <div className="mobile-file-search">
        {search}
        <IconButton
          label={interfaceCopy('筛选文件')}
          shape="circle"
          variant="outlined"
          icon={<img className="mobile-file-symbol" src={filterIcon} alt="" />}
          onClick={() => setDraft(value)}
        />
      </div>
      {recent.length > 0 && (
        <section aria-label={recentLabel}>
          <div className="mobile-file-heading">
            <h2>{recentLabel}</h2>
            {directoryTools}
          </div>
          <div className="mobile-file-cards">
            {recent.map((entry) => (
              <Link key={entry.href} to={entry.href} title={entry.name}>
                <span className="mobile-file-cover">
                  <FileTypeIcon name={entry.name} mediaType={entry.mediaType} size={48} />
                </span>
                <strong>{entry.name}</strong>
                <small>
                  {[
                    entry.updatedAt && formatMaterialTime(entry.updatedAt),
                    entry.sizeBytes !== undefined && formatFileSize(entry.sizeBytes)
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </small>
              </Link>
            ))}
          </div>
        </section>
      )}
      <div className="mobile-file-heading">
        <h2>{filtered ? interfaceCopy('搜索结果') : interfaceCopy('全部文件')}</h2>
        {!recent.length && directoryTools}
        <Dropdown
          trigger={['click']}
          rootClassName="mobile-file-actions keeco-sheet-actions"
          menu={{
            selectable: true,
            selectedKeys: [value.sort],
            items: orders.map(({ value, label }) => ({
              key: value,
              label,
              onClick: () => onSort(value)
            }))
          }}
        >
          <Button type="link" inline aria-label={sortLabels[value.sort]}>
            {sortLabels[value.sort]}
            <img className="mobile-file-symbol" src={moreIcon} alt="" />
          </Button>
        </Dropdown>
      </div>
      <BottomSheet
        className="mobile-file-filters keeco-sheet-actions keeco-sheet-form"
        title={interfaceCopy('筛选文件')}
        open={Boolean(draft)}
        onClose={close}
        footer={
          <>
            <Button type="text" onClick={close}>
              {interfaceCopy('取消')}
            </Button>
            <Button
              type="primary"
              onClick={() => {
                if (draft) onChange(draft);
                close();
              }}
            >
              {interfaceCopy('完成')}
            </Button>
          </>
        }
      >
        {draft && (
          <div className="mobile-file-fields">
            <span>{interfaceCopy('文件类型')}</span>
            <Select<FileOptions['type']>
              className="mobile-file-choice"
              variant="filled"
              aria-label={interfaceCopy('文件类型')}
              value={draft.type}
              options={[
                { value: 'all', label: interfaceCopy('全部类型') },
                { value: 'document', label: interfaceCopy('文档') },
                { value: 'attachment', label: interfaceCopy('附件') }
              ]}
              onChange={(type) => setDraft({ ...draft, type })}
            />
            <span>{interfaceCopy('排序')}</span>
            <Select<FileOrder>
              className="mobile-file-choice"
              variant="filled"
              aria-label={interfaceCopy('排序')}
              value={draft.sort}
              options={[...orders]}
              onChange={(sort) => setDraft({ ...draft, sort })}
            />
            <span>{interfaceCopy('查看方式')}</span>
            <Select<FileOptions['layout']>
              className="mobile-file-choice"
              variant="filled"
              aria-label={interfaceCopy('查看方式')}
              value={draft.layout}
              options={[
                { value: 'list', label: interfaceCopy('列表') },
                { value: 'grid', label: interfaceCopy('卡片') }
              ]}
              onChange={(layout) => setDraft({ ...draft, layout })}
            />
          </div>
        )}
      </BottomSheet>
    </>
  );
}
