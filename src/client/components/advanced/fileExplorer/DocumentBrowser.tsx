import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { ReactNode } from 'react';
import { MaterialPreviewLayout } from '../resourceDocument/MaterialPreviewLayout';
import {
  FileSystemExplorer,
  type FileSystemExplorerProps,
  type FileSystemItem
} from './FileSystemExplorer';
import { FileSystemSortSelect, type FileSystemSort } from './FileSystemToolbarSelect';

export interface DocumentBrowserPreview {
  key?: string;
  content: ReactNode;
  onReturn?: () => void;
}

type DocumentBrowserProps<T extends FileSystemItem> = Omit<
  FileSystemExplorerProps<T>,
  'appearance' | 'standardControls' | 'toolbarContainer'
> & {
  preview?: DocumentBrowserPreview | undefined;
  replaceList?: boolean;
  presentation?: 'embedded' | 'workbench';
  locationPicker?: boolean;
  typeFilter?: ReactNode;
  sort?: FileSystemSort;
  compactActions?: ReactNode;
};

export function DocumentBrowser<T extends FileSystemItem>({
  compact = false,
  browse = !compact,
  centerEmpty = !compact,
  chrome = true,
  columns = compact ? ['source', 'modified', 'size'] : ['modified', 'type', 'size', 'source'],
  columnLabels,
  notice,
  preview,
  replaceList = true,
  presentation = 'embedded',
  locationPicker = false,
  typeFilter,
  sort,
  toolbar,
  compactActions,
  ...directory
}: DocumentBrowserProps<T>) {
  useInterfaceLanguage();
  const standardControls = chrome && !compact && presentation === 'workbench' && !locationPicker;
  const showingPreview = Boolean(preview?.content) && replaceList;
  return (
    <MaterialPreviewLayout
      replaceList={replaceList}
      preview={preview?.content}
      previewKey={preview?.key}
      onReturn={preview?.onReturn}
    >
      <FileSystemExplorer
        {...directory}
        compact={compact}
        appearance={compact ? undefined : presentation}
        browse={browse}
        centerEmpty={centerEmpty}
        chrome={chrome && !showingPreview}
        standardControls={standardControls}
        toolbar={
          compact && (typeFilter || compactActions) ? (
            <>
              {typeFilter}
              {compactActions}
              {toolbar}
            </>
          ) : typeFilter || sort ? (
            <>
              {typeFilter}
              {sort && <FileSystemSortSelect sort={sort} />}
              {toolbar}
            </>
          ) : (
            toolbar
          )
        }
        notice={showingPreview ? undefined : notice}
        columns={columns}
        columnLabels={{ modified: interfaceCopy('最近更新'), ...columnLabels }}
      />
    </MaterialPreviewLayout>
  );
}
