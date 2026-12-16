import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Component, Suspense, lazy, useState, type ReactNode } from 'react';
import { Button, ContentState } from '@keeco/components/basic';
import { createBundledOfficeUI } from './bundled';
import type { OfficeEditorKind, OfficeEditorProps } from './contracts';

let runtime: ReturnType<typeof createBundledOfficeUI> | undefined;
function getRuntime() {
  return (runtime ??= createBundledOfficeUI().catch((error: unknown) => {
    runtime = undefined;
    throw error;
  }));
}
if (import.meta.hot)
  import.meta.hot.dispose(() => {
    void runtime?.then((instance) => instance.dispose()).catch(() => {});
  });

class EditorFailureBoundary extends Component<
  { children: ReactNode; onRetry: () => void },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <StatusNotice as="div" tone="warning" className="office-preview-state" role="alert">
        <p>{interfaceCopy('编辑器暂时无法加载，请重试。')}</p>
        <Button type="text" onClick={this.props.onRetry}>
          {interfaceCopy('重新加载编辑器')}
        </Button>
      </StatusNotice>
    );
  }
}

function createSurface<K extends OfficeEditorKind>(kind: K) {
  function Binding(props: OfficeEditorProps[K]) {
    const interfaceLanguage = useInterfaceLanguage();
    void interfaceLanguage;
    // The binding is pinned for this document. Registry upgrades affect the next
    // admission, not the running editor's focus, selection or unsaved composition.
    const [Editor] = useState(() =>
      lazy(async () => {
        const instance = await getRuntime();
        return instance.editors.resolve(kind).load();
      })
    );
    return (
      <Suspense
        fallback={
          <ContentState
            layout="fill"
            busy
            loadingSize={40}
            title={interfaceCopy('正在加载编辑器…')}
          />
        }
      >
        <Editor {...props} />
      </Suspense>
    );
  }
  return function OfficeEditorSurface(props: OfficeEditorProps[K]) {
    const [attempt, setAttempt] = useState(0);
    const documentKey = props.session.document?.documentId ?? 'opening';
    return (
      <EditorFailureBoundary
        key={`${documentKey}:${attempt}`}
        onRetry={() => setAttempt((value) => value + 1)}
      >
        <Binding {...props} />
      </EditorFailureBoundary>
    );
  };
}
export const OfficeWordSurface = createSurface('docx');
export const OfficeSheetSurface = createSurface('xlsx');
export const OfficeSlidesSurface = createSurface('pptx');
export const OfficePdfSurface = createSurface('pdf');
export const OfficeSourceSurface = createSurface('source');
