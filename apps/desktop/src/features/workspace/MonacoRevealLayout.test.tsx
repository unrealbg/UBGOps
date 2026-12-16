import { act, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  editorLayout: vi.fn(),
  editorFocus: vi.fn(),
  diffLayout: vi.fn(),
  diffFocus: vi.fn(),
  models: new Map<string, unknown>(),
}));

vi.mock('../editor/editableModelGuard', () => ({
  attachCodeEditorGuard: () => ({
    dispose: vi.fn(),
    updateCallbacks: vi.fn(),
    prepareAuthoritativeModel: ({
      documentId,
      text,
      languageId,
    }: {
      documentId: string;
      text: string;
      languageId: string;
    }) => ({
      model: {
        uri: { toString: () => `inmemory://${documentId}` },
        isDisposed: () => false,
        getValue: () => text,
        getLanguageId: () => languageId,
      },
      viewState: null,
    }),
    restorePreparedViewState: vi.fn(),
    syncInitialCursor: vi.fn(),
    undo: () => false,
    redo: () => false,
    compactActiveModelUndo: () => false,
    getValueLf: () => '',
    getAlternativeVersionId: () => 1,
  }),
  attachStrictReadOnlyDomGuards: () => () => {},
  isModelDisposed: () => false,
  validateDiffPaneDomIsolation: () => ({ ok: true, reason: null }),
}));

vi.mock('../editor/monacoSetup', () => {
  function makeModel(uriStr: string, text: string, lang: string) {
    let disposed = false;
    let value = text;
    const model = {
      uri: { toString: () => uriStr },
      isDisposed: () => disposed,
      dispose: () => {
        disposed = true;
        mocks.models.delete(uriStr);
      },
      getValue: () => value,
      setValue: (next: string) => {
        value = next;
      },
      getLanguageId: () => lang,
      getAlternativeVersionId: () => 1,
      getLineCount: () => 1,
      getLineMaxColumn: () => 1,
      onDidChangeContent: () => ({ dispose: () => {} }),
      pushStackElement: () => {},
      setEOL: () => {},
    };
    mocks.models.set(uriStr, model);
    return model;
  }

  function makeCodeEditor() {
    let attachedModel: ReturnType<typeof makeModel> | null = null;
    const domNode = document.createElement('div');
    return {
      layout: mocks.editorLayout,
      focus: mocks.editorFocus,
      dispose: vi.fn(),
      updateOptions: vi.fn(),
      getModel: () => attachedModel,
      setModel: (next: ReturnType<typeof makeModel> | null) => {
        attachedModel = next;
      },
      saveViewState: () => null,
      restoreViewState: () => {},
      setPosition: () => {},
      revealPositionInCenterIfOutsideViewport: () => {},
      onDidChangeCursorPosition: () => ({ dispose: () => {} }),
      onDidChangeModelContent: () => ({ dispose: () => {} }),
      onDidBlurEditorText: () => ({ dispose: () => {} }),
      onDidFocusEditorText: () => ({ dispose: () => {} }),
      onKeyDown: () => ({ dispose: () => {} }),
      getContainerDomNode: () => domNode,
      getDomNode: () => domNode,
      hasTextFocus: () => false,
      getAction: () => ({ run: vi.fn() }),
      trigger: () => {},
    };
  }

  return {
    UBGOPS_MONACO_THEME: 'ubgops-dark',
    ensureMonacoConfigured: vi.fn(),
    disposeReadOnlyModel: vi.fn(),
    ensureDocumentModel: (id: string, text: string, lang: string) =>
      makeModel(`inmemory://${id}`, text, lang),
    createEphemeralDiffModel: (kind: string, text: string, lang: string) =>
      makeModel(`inmemory://diff/${kind}/${Math.random()}`, text, lang),
    disposeEphemeralDiffModel: (m: { dispose?: () => void } | null) => m?.dispose?.(),
    getModelValueLf: (m: { getValue?: () => string } | null) => m?.getValue?.() ?? '',
    monaco: {
      Uri: { parse: (s: string) => ({ toString: () => s }) },
      editor: {
        EndOfLineSequence: { LF: 0, CRLF: 1 },
        create: () => makeCodeEditor(),
        createModel: (text: string, lang: string, uri?: { toString: () => string }) =>
          makeModel(uri?.toString() ?? `inmemory://model/${Math.random()}`, text, lang),
        getModel: (uri: { toString: () => string }) => mocks.models.get(uri.toString()) ?? null,
        setModelLanguage: vi.fn(),
        createDiffEditor: () => {
          const originalEditor = makeCodeEditor();
          const modifiedEditor = {
            ...makeCodeEditor(),
            focus: mocks.diffFocus,
          };
          let boundDiffModel: unknown = null;
          return {
            layout: mocks.diffLayout,
            dispose: vi.fn(),
            updateOptions: vi.fn(),
            getModel: () => boundDiffModel,
            setModel: vi.fn((next: unknown) => {
              boundDiffModel = next;
            }),
            createViewModel: vi.fn((pair: { original: unknown; modified: unknown }) => ({
              original: pair.original,
              modified: pair.modified,
              waitForDiff: () => Promise.resolve(),
              getDiffComputationResult: () => ({ quitEarly: false }),
              dispose: vi.fn(),
            })),
            getOriginalEditor: () => originalEditor,
            getModifiedEditor: () => modifiedEditor,
            getLineChanges: () => [],
            onDidUpdateDiff: () => ({ dispose: () => {} }),
          };
        },
      },
    },
  };
});

import MonacoViewerSurface from '../editor/MonacoViewerSurface';
import MonacoDiffSurface from '../editor/MonacoDiffSurface';

describe('Monaco post-reveal layout refresh without focus stealing', () => {
  beforeEach(() => {
    mocks.editorLayout.mockReset();
    mocks.editorFocus.mockReset();
    mocks.diffLayout.mockReset();
    mocks.diffFocus.mockReset();
    mocks.models.clear();
  });

  it('calls editor.layout() on visible false -> true without calling editor.focus()', async () => {
    vi.useFakeTimers();
    try {
      const view = render(
        <MonacoViewerSurface
          documentId="doc-reveal-1"
          text="hello\n"
          languageId="plaintext"
          fontSize={13}
          wordWrap="off"
          ariaLabel="Reveal editor"
          visible={false}
        />,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });
      mocks.editorLayout.mockClear();
      mocks.editorFocus.mockClear();

      view.rerender(
        <MonacoViewerSurface
          documentId="doc-reveal-1"
          text="hello\n"
          languageId="plaintext"
          fontSize={13}
          wordWrap="off"
          ariaLabel="Reveal editor"
          visible={true}
        />,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(mocks.editorLayout).toHaveBeenCalled();
      expect(mocks.editorFocus).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('calls diffEditor.layout() on visible false -> true without stealing focus', async () => {
    vi.useFakeTimers();
    try {
      const view = render(
        <MonacoDiffSurface
          mode="live"
          documentId="doc-diff-reveal-1"
          originalText="old\n"
          modifiedText="new\n"
          languageId="plaintext"
          fontSize={13}
          wordWrap="off"
          ariaLabel="Reveal diff"
          visible={false}
        />,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(80);
      });
      mocks.diffLayout.mockClear();
      mocks.diffFocus.mockClear();

      view.rerender(
        <MonacoDiffSurface
          mode="live"
          documentId="doc-diff-reveal-1"
          originalText="old\n"
          modifiedText="new\n"
          languageId="plaintext"
          fontSize={13}
          wordWrap="off"
          ariaLabel="Reveal diff"
          visible={true}
        />,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(mocks.diffLayout).toHaveBeenCalled();
      expect(mocks.diffFocus).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
