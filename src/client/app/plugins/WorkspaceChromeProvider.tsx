import { Suspense, lazy, type ReactNode } from 'react';
import {
  WorkspaceChromeContext,
  type WorkspaceChrome
} from '@keeco/shared/pluginUI/workspaceChrome';
import { ContentState } from '@keeco/components/basic/ContentState';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

const Devices = lazy(() =>
  import('../desktop/MobileHomeDevices').then(({ MobileHomeDevices }) => ({
    default: MobileHomeDevices
  }))
);
const Preview = lazy(() =>
  import('../workspace/FilePreviewDialog').then(({ FilePreviewDialog }) => ({
    default: FilePreviewDialog
  }))
);
const chrome: WorkspaceChrome = {
  DevicePicker: (props) => (
    <Suspense fallback={props.renderTrigger('')}>
      <Devices {...props} />
    </Suspense>
  ),
  FilePreviewDialog: (props) => (
    <Suspense fallback={<ContentState busy title={interfaceCopy('正在读取文件…')} />}>
      <Preview {...props} />
    </Suspense>
  )
};

export function WorkspaceChromeProvider({ children }: { children: ReactNode }) {
  return (
    <WorkspaceChromeContext.Provider value={chrome}>{children}</WorkspaceChromeContext.Provider>
  );
}
