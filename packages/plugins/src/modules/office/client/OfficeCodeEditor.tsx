import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import Editor, { type OnMount } from '@keeco/components/advanced/CodeEditor';
import { useEffect, useId, useRef, useState } from 'react';

type MonacoEditor = Parameters<OnMount>[0];
type MonacoDisposable = { dispose(): void };

export interface CodeEditorFocus {
  start: number;
  end: number;
  sequence: number;
}

interface Props {
  documentId?: string;
  /** Local editor model identity for resources owned outside the document service. */
  modelKey?: string;
  version: number;
  windowStart: number;
  name: string;
  value: string;
  readOnly: boolean;
  focusRange?: CodeEditorFocus;
  previewRange?: CodeEditorFocus;
  onChange: (value: string) => void;
  onSelection: (start: number, end: number) => void;
  onMount?: OnMount;
  /** Runs when the editor instance is destroyed; observers must drop their reference. */
  onDispose?: () => void;
}

const CODE_LANGUAGES: Record<string, string> = {
  c: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  cs: 'csharp',
  css: 'css',
  go: 'go',
  h: 'cpp',
  hpp: 'cpp',
  html: 'html',
  htm: 'html',
  java: 'java',
  js: 'javascript',
  jsx: 'javascript',
  json: 'json',
  kt: 'kotlin',
  md: 'markdown',
  markdown: 'markdown',
  py: 'python',
  rb: 'ruby',
  rs: 'rust',
  sh: 'shell',
  sql: 'sql',
  ts: 'typescript',
  tsx: 'typescript',
  xml: 'xml',
  yaml: 'yaml',
  yml: 'yaml'
};

export function officeCodeLanguage(name: string): string {
  const extension = name.toLowerCase().split('.').at(-1) ?? '';
  return CODE_LANGUAGES[extension] ?? 'plaintext';
}

export function OfficeCodeEditor({
  documentId,
  modelKey,
  windowStart,
  name,
  value,
  readOnly,
  focusRange,
  previewRange,
  onChange,
  onSelection,
  onMount,
  onDispose
}: Props) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const editorInstance = useId();
  const [editor, setEditor] = useState<MonacoEditor | null>(null);
  const listener = useRef<MonacoDisposable | null>(null);
  const onSelectionRef = useRef(onSelection);
  onSelectionRef.current = onSelection;
  const onDisposeRef = useRef(onDispose);
  onDisposeRef.current = onDispose;

  useEffect(
    () => () => {
      listener.current?.dispose();
      listener.current = null;
      onDisposeRef.current?.();
    },
    []
  );

  useEffect(() => {
    if (!editor || !previewRange) return;
    const model = editor.getModel();
    if (!model) return;
    const start = model.getPositionAt(previewRange.start);
    const end = model.getPositionAt(previewRange.end);
    // Hover locates the source while the reference card retains keyboard focus.
    editor.revealRangeInCenter({
      startLineNumber: start.lineNumber,
      startColumn: start.column,
      endLineNumber: end.lineNumber,
      endColumn: end.column
    });
  }, [editor, previewRange]);

  useEffect(() => {
    if (!editor || !focusRange) return;
    const model = editor.getModel();
    if (!model) return;
    const start = model.getPositionAt(focusRange.start);
    const end = model.getPositionAt(focusRange.end);
    editor.setSelection({
      startLineNumber: start.lineNumber,
      startColumn: start.column,
      endLineNumber: end.lineNumber,
      endColumn: end.column
    });
    const selection = editor.getSelection();
    if (selection) editor.revealRangeInCenter(selection);
    editor.focus();
  }, [editor, focusRange]);

  const modelPath = `office/${encodeURIComponent(editorInstance)}/${encodeURIComponent(modelKey ?? documentId ?? name)}/window-${windowStart}/${encodeURIComponent(name)}`;
  const mount: OnMount = (instance, monaco) => {
    listener.current?.dispose();
    listener.current = instance.onDidChangeCursorSelection(() => {
      const selection = instance.getSelection();
      const model = instance.getModel();
      if (!selection || !model) return;
      onSelectionRef.current(
        model.getOffsetAt(selection.getStartPosition()),
        model.getOffsetAt(selection.getEndPosition())
      );
    });
    setEditor(instance);
    onMount?.(instance, monaco);
  };

  return (
    <div className="office-code-editor" aria-label={interfaceCopy('文件编辑器')}>
      <div className="office-code-editor-viewport">
        <Editor
          onMount={mount}
          path={modelPath}
          language={officeCodeLanguage(name)}
          value={value}
          keepCurrentModel={false}
          loading={
            <span className="office-code-editor-loading">
              {interfaceCopy('正在载入文件编辑器…')}
            </span>
          }
          options={{
            ariaLabel: '编辑文档原文',
            automaticLayout: true,
            readOnly,
            domReadOnly: readOnly,
            lineNumbers: 'on',
            minimap: { enabled: false },
            folding: true,
            scrollBeyondLastLine: false,
            tabSize: 2,
            insertSpaces: true,
            detectIndentation: false,
            wordWrap: ['markdown', 'plaintext'].includes(officeCodeLanguage(name)) ? 'on' : 'off',
            renderLineHighlight: 'none',
            overviewRulerBorder: false,
            hideCursorInOverviewRuler: true
          }}
          onChange={(next) => onChange(next ?? '')}
        />
      </div>
    </div>
  );
}
