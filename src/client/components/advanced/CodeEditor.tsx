import { ContentState } from '@keeco/components/basic/ContentState';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { EditorProps } from '@monaco-editor/react';
import { lazy } from 'react';
import { ContentLoadingBoundary } from '../basic/ContentLoadingBoundary';
import { theme } from '../basic';
import { useThemeRevision } from '../basic/useThemeRevision';

// The engine is one lazy module, so a host that ships another engine replaces only it.
const Editor = lazy(() => import('./CodeEditorRuntime'));
export type { BeforeMount, OnMount, EditorProps } from '@monaco-editor/react';
export interface CodeEditorProps extends Omit<EditorProps, 'theme' | 'options'> {
  options?: Omit<
    NonNullable<EditorProps['options']>,
    'theme' | 'fontSize' | 'fontFamily' | 'fontWeight' | 'lineHeight' | 'padding'
  >;
}
export default function CodeEditor({
  beforeMount,
  options,
  height = '100%',
  width = '100%',
  ...props
}: CodeEditorProps) {
  useThemeRevision();
  const { token } = theme.useToken();
  const dark = document.documentElement.classList.contains('theme-dark');
  const loading = props.loading ?? (
    <ContentState layout="fill" busy title={interfaceCopy('正在加载编辑器…')} />
  );
  return (
    <div style={{ height, width, minHeight: 0 }}>
      <ContentLoadingBoundary>
        <Editor
          height="100%"
          width="100%"
          loading={loading}
          {...props}
          theme={dark ? 'vs-dark' : 'vs'}
          beforeMount={beforeMount}
          options={{
            automaticLayout: true,
            minimap: { enabled: false },
            scrollBeyondLastLine: false,
            wordWrap: 'on',
            ...options,
            fontSize: token.fontSize,
            lineHeight: Math.round(token.fontSize * token.lineHeight),
            padding: { top: token.paddingSM, bottom: token.paddingSM }
          }}
        />
      </ContentLoadingBoundary>
    </div>
  );
}
