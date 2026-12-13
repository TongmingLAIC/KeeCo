import Editor, { loader, type EditorProps } from '@monaco-editor/react';
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api';
import { installMonacoWorkers } from './monacoWorkers';

loader.config({ monaco });

export default function CodeEditorRuntime({ beforeMount, ...props }: EditorProps) {
  return (
    <Editor
      {...props}
      beforeMount={(runtime) => {
        installMonacoWorkers(runtime);
        beforeMount?.(runtime);
      }}
    />
  );
}
