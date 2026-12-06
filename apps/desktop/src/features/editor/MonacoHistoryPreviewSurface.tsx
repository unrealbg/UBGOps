import { useEffect, useRef } from 'react';
import { attachStrictReadOnlyDomGuards, isModelDisposed } from './editableModelGuard';
import {
  UBGOPS_MONACO_THEME,
  createEphemeralDiffModel,
  disposeEphemeralDiffModel,
  ensureMonacoConfigured,
  getModelValueLf,
  monaco,
} from './monacoSetup';

export interface MonacoHistoryPreviewSurfaceProps {
  versionId: string;
  text: string;
  languageId: string;
  fontSize: number;
  wordWrap: 'off' | 'on';
  ariaLabel: string;
}

/**
 * Strictly read-only standalone Monaco preview for ephemeral session history snapshots.
 * Uses only ephemeral `ubgops-diff://history-preview/*` models and never touches `ubgops-ro://`.
 */
export default function MonacoHistoryPreviewSurface({
  versionId,
  text,
  languageId,
  fontSize,
  wordWrap,
  ariaLabel,
}: MonacoHistoryPreviewSurfaceProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const modelRef = useRef<monaco.editor.ITextModel | null>(null);
  const boundRef = useRef<{ versionId: string; text: string; languageId: string } | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    ensureMonacoConfigured();
    const editor = monaco.editor.create(container, {
      theme: UBGOPS_MONACO_THEME,
      readOnly: true,
      domReadOnly: true,
      renderValidationDecorations: 'off',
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
    const detachGuards = attachStrictReadOnlyDomGuards(container, editor);

    const observer = new ResizeObserver(() => {
      editor.layout();
    });
    observer.observe(container);
    editor.layout();
    const rafId = requestAnimationFrame(() => {
      editor.layout();
    });

    return () => {
      cancelAnimationFrame(rafId);
      detachGuards();
      observer.disconnect();
      editorRef.current = null;
      editor.setModel(null);
      editor.dispose();
      disposeEphemeralDiffModel(modelRef.current);
      modelRef.current = null;
      boundRef.current = null;
    };
    // Preview editor instance is created once per mount; content/options flow via dedicated effects.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const prev = modelRef.current;
    const canReuse =
      prev !== null &&
      !isModelDisposed(prev) &&
      boundRef.current?.versionId === versionId &&
      boundRef.current?.text === text &&
      boundRef.current?.languageId === languageId &&
      getModelValueLf(prev) === text;

    if (canReuse) {
      if (editor.getModel() !== prev) {
        editor.setModel(prev);
      }
      return;
    }

    const nextModel = createEphemeralDiffModel('history-preview', text, languageId);
    modelRef.current = nextModel;
    boundRef.current = { versionId, text, languageId };
    editor.setModel(nextModel);
    editor.setScrollTop(0);
    editor.setScrollLeft(0);
    editor.layout();
    if (prev && prev !== nextModel) {
      disposeEphemeralDiffModel(prev);
    }
  }, [versionId, text, languageId]);

  useEffect(() => {
    editorRef.current?.updateOptions({
      readOnly: true,
      domReadOnly: true,
      fontSize,
      wordWrap,
      ariaLabel,
    });
  }, [fontSize, wordWrap, ariaLabel]);

  return (
    <div
      ref={containerRef}
      className="monaco-viewer-surface monaco-history-preview-surface"
      data-testid="monaco-history-preview-surface"
    />
  );
}
