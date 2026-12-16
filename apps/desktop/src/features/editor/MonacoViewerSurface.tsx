import { useEffect, useImperativeHandle, useRef, type Ref } from 'react';
import type { TextNewline } from '@ubgops/protocol';
import {
  attachCodeEditorGuard,
  type AttachedCodeEditorGuard,
} from './editableModelGuard';
import {
  UBGOPS_MONACO_THEME,
  disposeReadOnlyModel,
  ensureMonacoConfigured,
  monaco,
} from './monacoSetup';
import { registerReadOnlyModelDisposer } from './ReadOnlyEditorRegistry';

export interface MonacoViewerHandle {
  openFind: () => void;
  openReplace: () => void;
  focusEditor: () => void;
  undo: () => boolean;
  redo: () => boolean;
  compactUndoHistory: () => boolean;
  getValueLf: () => string | null;
  getAlternativeVersionId: () => number | null;
  saveViewState?: () => unknown | null;
}

export interface MonacoViewerSurfaceProps {
  documentId: string;
  text: string;
  languageId: string;
  fontSize: number;
  wordWrap: 'off' | 'on';
  ariaLabel: string;
  visible?: boolean;
  viewerRef?: Ref<MonacoViewerHandle>;
  editable?: boolean;
  modelRevision?: number;
  newline?: TextNewline;
  bom?: boolean;
  onContentChange?: (
    valueLf: string,
    alternativeVersionId: number,
    undoRedo: { canUndo: boolean; canRedo: boolean },
  ) => void;
  onCursorChange?: (position: { lineNumber: number; column: number }) => void;
  onSaveShortcut?: () => void;
  onBufferGuardRejected?: (reason: string) => void;
  onUndoHistoryCompacted?: (reason: string) => void;
}

export default function MonacoViewerSurface({
  documentId,
  text,
  languageId,
  fontSize,
  wordWrap,
  ariaLabel,
  visible = true,
  viewerRef,
  editable = false,
  modelRevision = 0,
  newline = 'lf',
  bom = false,
  onContentChange,
  onCursorChange,
  onSaveShortcut,
  onBufferGuardRejected,
  onUndoHistoryCompacted,
}: MonacoViewerSurfaceProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const guardRef = useRef<AttachedCodeEditorGuard | null>(null);

  const latestCallbacksRef = useRef({
    documentId,
    editable,
    newline,
    bom,
    onContentChange,
    onCursorChange,
    onSaveShortcut,
    onBufferGuardRejected,
    onUndoHistoryCompacted,
  });

  useEffect(() => {
    const callbacks = {
      documentId,
      editable,
      newline,
      bom,
      onContentChange,
      onCursorChange,
      onSaveShortcut,
      onBufferGuardRejected,
      onUndoHistoryCompacted,
    };
    latestCallbacksRef.current = callbacks;
    guardRef.current?.updateCallbacks(callbacks);
  });

  useImperativeHandle(
    viewerRef,
    () => ({
      openFind: () => {
        void editorRef.current?.getAction('actions.find')?.run();
      },
      openReplace: () => {
        if (!latestCallbacksRef.current.editable) return;
        void editorRef.current?.getAction('editor.action.startFindReplaceAction')?.run();
      },
      focusEditor: () => {
        editorRef.current?.focus();
      },
      undo: () => guardRef.current?.undo() ?? false,
      redo: () => guardRef.current?.redo() ?? false,
      compactUndoHistory: () =>
        guardRef.current?.compactActiveModelUndo(
          'Undo history was compacted explicitly while preserving your current buffer.',
        ) ?? false,
      getValueLf: () => guardRef.current?.getValueLf() ?? null,
      getAlternativeVersionId: () => guardRef.current?.getAlternativeVersionId() ?? null,
      saveViewState: () => guardRef.current?.saveViewStateSnapshot() ?? null,
    }),
    [],
  );

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    ensureMonacoConfigured();
    registerReadOnlyModelDisposer(disposeReadOnlyModel);
    const editor = monaco.editor.create(container, {
      theme: UBGOPS_MONACO_THEME,
      readOnly: !latestCallbacksRef.current.editable,
      domReadOnly: !latestCallbacksRef.current.editable,
      renderValidationDecorations: 'on',
      links: false,
      minimap: { enabled: false },
      lineNumbers: 'on',
      folding: true,
      matchBrackets: 'always',
      automaticLayout: false,
      scrollBeyondLastLine: false,
      renderWhitespace: 'selection',
      hover: { enabled: 'off' },
      quickSuggestions: false,
      parameterHints: { enabled: false },
      codeLens: false,
      inlayHints: { enabled: 'off' },
      dragAndDrop: false,
      fontSize,
      wordWrap,
      ariaLabel,
    });
    editorRef.current = editor;
    const guard = attachCodeEditorGuard(editor, container, latestCallbacksRef.current);
    guardRef.current = guard;

    const observer = new ResizeObserver(() => {
      editor.layout();
    });
    observer.observe(container);

    return () => {
      guard.dispose();
      guardRef.current = null;
      observer.disconnect();
      editorRef.current = null;
      editor.setModel(null);
      editor.dispose();
    };
    // Editor instance is created once on mount; option/document updates flow through dedicated effects.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const editor = editorRef.current;
    const guard = guardRef.current;
    if (!editor || !guard) return;

    const { model, viewState } = guard.prepareAuthoritativeModel({
      documentId,
      text,
      languageId,
      modelRevision,
      editable,
      newline,
      bom,
    });

    if (editor.getModel() !== model) {
      editor.setModel(model);
      guard.restorePreparedViewState(viewState);
    }
    guard.syncInitialCursor();
  }, [documentId, modelRevision, text, languageId, editable, newline, bom]);

  useEffect(() => {
    if (!visible) return;
    const frame = window.requestAnimationFrame(() => {
      const container = containerRef.current;
      const editor = editorRef.current;
      if (!container || !editor) return;
      const w = Math.floor(container.clientWidth);
      const h = Math.floor(container.clientHeight);
      if (w > 0 && h > 0) {
        editor.layout({ width: w, height: h });
      } else {
        editor.layout();
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [visible]);

  useEffect(() => {
    editorRef.current?.updateOptions({
      readOnly: !editable,
      domReadOnly: !editable,
      renderValidationDecorations: 'on',
      fontSize,
      wordWrap,
      ariaLabel,
    });
  }, [editable, fontSize, wordWrap, ariaLabel]);

  return <div ref={containerRef} className="monaco-viewer-surface" data-testid="monaco-viewer-surface" />;
}
