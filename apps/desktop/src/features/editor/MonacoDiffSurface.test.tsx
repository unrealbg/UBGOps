import { act, fireEvent, render } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  createDiffEditorMock,
  updateDiffOptionsMock,
  goToDiffMock,
  diffLayoutMock,
  diffState,
  triggerResizeWidth,
} = vi.hoisted(() => {
  const diffState = {
    retainedModels: new Map<string, ReturnType<typeof createModel>>(),
    ephemeralModels: new Set<ReturnType<typeof createModel>>(),
    retainedMeta: new Map<
      string,
      {
        modelGeneration: number;
        appliedRevision?: number;
        undoBytes: number;
        undoSteps: number;
        lastValidLf?: string;
        viewState: unknown;
      }
    >(),
    nextModelGen: 0,
    nextEphemeralId: 0,
    callSequence: [] as string[],
    resizeCallbacks: new Set<() => void>(),
    containerWidth: 1200,
    diffOptionsHistory: [] as Array<Record<string, unknown>>,
    originalOptions: {} as Record<string, unknown>,
    modifiedOptions: {} as Record<string, unknown>,
    boundModel: null as { original: unknown; modified: unknown } | null,
    lineChanges: null as Array<{
      originalStartLineNumber: number;
      originalEndLineNumber: number;
      modifiedStartLineNumber: number;
      modifiedEndLineNumber: number;
      charChanges?: undefined;
    }> | null,
    quitEarly: false,
    diffUpdateHandlers: new Set<() => void>(),
    origKeyDownHandlers: new Set<(e: unknown) => void>(),
    modKeyDownHandlers: new Set<(e: unknown) => void>(),
    modContentHandlers: new Set<(e: unknown) => void>(),
    viewerKeyDownHandlers: new Set<(e: unknown) => void>(),
    viewerContentHandlers: new Set<(e: unknown) => void>(),
    boundCodeModel: null as ReturnType<typeof createModel> | null,
    paneDomMode: 'distinct' as
      | 'distinct'
      | 'missing'
      | 'shared-outer'
      | 'aliased-child'
      | 'detached'
      | 'nested',
    origDom: document.createElement('div'),
    modDom: document.createElement('div'),
    aliasedDom: document.createElement('div'),
  };

  function createModel(uriStr: string, initialText: string, lang: string) {
    let text = initialText;
    let languageId = lang;
    let disposed = false;
    let versionId = 1;
    let altVersion = 1;
    let undoStack: string[] = [];
    let redoStack: string[] = [];
    const scheme = uriStr.split(':', 1)[0];

    const model = {
      uri: { scheme, toString: () => uriStr },
      isDisposed: vi.fn(() => disposed),
      dispose: vi.fn(() => {
        disposed = true;
        diffState.ephemeralModels.delete(model);
        diffState.retainedModels.delete(uriStr);
      }),
      setEOL: vi.fn(),
      setValue: vi.fn((next: string) => {
        text = next;
        undoStack = [];
        redoStack = [];
        versionId += 1;
        altVersion += 1;
      }),
      getValue: vi.fn(() => text),
      getLanguageId: vi.fn(() => languageId),
      setLanguageIdInternal: (nextLang: string) => {
        languageId = nextLang;
      },
      getVersionId: vi.fn(() => versionId),
      getAlternativeVersionId: vi.fn(() => altVersion),
      canUndo: vi.fn(() => undoStack.length > 0),
      canRedo: vi.fn(() => redoStack.length > 0),
      getFullModelRange: vi.fn(() => {
        const lines = text.split('\n');
        return {
          startLineNumber: 1,
          startColumn: 1,
          endLineNumber: lines.length,
          endColumn: (lines[lines.length - 1]?.length ?? 0) + 1,
        };
      }),
      pushStackElement: vi.fn(),
      pushEditOperations: vi.fn((_b: unknown, ops: Array<{ text: string }>) => {
        undoStack.push(text);
        redoStack = [];
        text = ops.map((o) => o.text).join('');
        versionId += 1;
        altVersion += 1;
        return null;
      }),
      simulateUserEdit: (nextText: string) => {
        undoStack.push(text);
        redoStack = [];
        text = nextText;
        versionId += 1;
        altVersion += 1;
      },
      simulateUndo: () => {
        const prev = undoStack.pop();
        if (prev === undefined) return false;
        redoStack.push(text);
        text = prev;
        versionId += 1;
        altVersion += 1;
        return true;
      },
      simulateRedo: () => {
        const next = redoStack.pop();
        if (next === undefined) return false;
        undoStack.push(text);
        text = next;
        versionId += 1;
        altVersion += 1;
        return true;
      },
      getValueInRange: vi.fn(() => ''),
    };
    return model;
  }

  return {
    createDiffEditorMock: vi.fn(),
    updateDiffOptionsMock: vi.fn(),
    goToDiffMock: vi.fn(),
    diffLayoutMock: vi.fn(),
    diffState: Object.assign(diffState, { createModel }),
    triggerResizeWidth: (width: number) => {
      diffState.containerWidth = width;
      for (const cb of diffState.resizeCallbacks) cb();
    },
  };
});

vi.mock('./monacoSetup', () => {
  const disposable = { dispose: vi.fn() };
  function getLiveRetained(docId: string) {
    const uri = `ubgops-ro://document/${encodeURIComponent(docId)}`;
    const m = diffState.retainedModels.get(uri);
    return m && !m.isDisposed() ? m : null;
  }

  const monaco = {
    Uri: {
      parse: (raw: string) => ({ toString: () => raw }),
    },
    editor: {
      EndOfLineSequence: { LF: 0, CRLF: 1 },
      EndOfLinePreference: { LF: 0 },
      getModel: vi.fn((uri: { toString: () => string }) => {
        const key = uri.toString();
        return diffState.retainedModels.get(key) ?? null;
      }),
      getModels: vi.fn(() => [
        ...Array.from(diffState.retainedModels.values()),
        ...Array.from(diffState.ephemeralModels),
      ]),
      setModelLanguage: vi.fn((m: ReturnType<typeof diffState.createModel>, lang: string) => {
        m.setLanguageIdInternal(lang);
      }),
      create: vi.fn((_el: HTMLElement) => ({
        updateOptions: vi.fn(),
        onKeyDown: vi.fn((cb: (e: unknown) => void) => {
          diffState.viewerKeyDownHandlers.add(cb);
          return { dispose: () => diffState.viewerKeyDownHandlers.delete(cb) };
        }),
        onDidChangeCursorPosition: vi.fn(() => disposable),
        onDidChangeModelContent: vi.fn((cb: (e: unknown) => void) => {
          diffState.viewerContentHandlers.add(cb);
          return { dispose: () => diffState.viewerContentHandlers.delete(cb) };
        }),
        getModel: vi.fn(() => diffState.boundCodeModel),
        setModel: vi.fn((m: ReturnType<typeof diffState.createModel> | null) => {
          diffState.boundCodeModel = m;
        }),
        getSelections: vi.fn(() => [{ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }]),
        getAction: vi.fn(() => ({ run: vi.fn() })),
        focus: vi.fn(),
        saveViewState: vi.fn(() => ({ scrollTop: 7 })),
        restoreViewState: vi.fn(),
        setScrollTop: vi.fn(),
        setScrollLeft: vi.fn(),
        getPosition: vi.fn(() => ({ lineNumber: 1, column: 1 })),
        layout: vi.fn(),
        trigger: vi.fn((_source: string, cmd: string) => {
          const m = diffState.boundCodeModel;
          if (!m) return;
          if (cmd === 'undo' && m.simulateUndo()) {
            for (const h of diffState.viewerContentHandlers) {
              h({ isUndoing: true, isRedoing: false, changes: [] });
            }
          } else if (cmd === 'redo' && m.simulateRedo()) {
            for (const h of diffState.viewerContentHandlers) {
              h({ isUndoing: false, isRedoing: true, changes: [] });
            }
          }
        }),
        dispose: vi.fn(),
      })),
      createDiffEditor: vi.fn((_el: HTMLElement, opts: Record<string, unknown>) => {
        diffState.diffOptionsHistory.push(opts);
        createDiffEditorMock(opts);
        const mode = diffState.paneDomMode;
        if (mode === 'aliased-child') {
          _el.appendChild(diffState.aliasedDom);
        } else if (mode === 'nested') {
          diffState.origDom.appendChild(diffState.modDom);
          _el.appendChild(diffState.origDom);
        } else if (mode === 'detached') {
          _el.appendChild(diffState.modDom);
        } else {
          _el.appendChild(diffState.origDom);
          _el.appendChild(diffState.modDom);
        }

        const getOrigContainer = (): HTMLElement | null => {
          if (mode === 'shared-outer') return _el;
          if (mode === 'aliased-child') return diffState.aliasedDom;
          return diffState.origDom;
        };
        const getModContainer = (): HTMLElement | null => {
          if (mode === 'shared-outer') return _el;
          if (mode === 'aliased-child') return diffState.aliasedDom;
          return diffState.modDom;
        };

        const originalEditor: Record<string, unknown> = {
          updateOptions: vi.fn((next: Record<string, unknown>) => {
            Object.assign(diffState.originalOptions, next);
          }),
          getDomNode: vi.fn(() => (diffState.boundModel ? getOrigContainer() : null)),
          onKeyDown: vi.fn((cb: (e: unknown) => void) => {
            diffState.origKeyDownHandlers.add(cb);
            return { dispose: () => diffState.origKeyDownHandlers.delete(cb) };
          }),
          getModel: vi.fn(() => diffState.boundModel?.original ?? null),
        };
        if (mode !== 'missing') {
          originalEditor.getContainerDomNode = vi.fn(getOrigContainer);
        }

        const modifiedEditor: Record<string, unknown> = {
          updateOptions: vi.fn((next: Record<string, unknown>) => {
            Object.assign(diffState.modifiedOptions, next);
          }),
          getDomNode: vi.fn(() => (diffState.boundModel ? getModContainer() : null)),
          onKeyDown: vi.fn((cb: (e: unknown) => void) => {
            diffState.modKeyDownHandlers.add(cb);
            return { dispose: () => diffState.modKeyDownHandlers.delete(cb) };
          }),
          onDidChangeCursorPosition: vi.fn(() => disposable),
          onDidChangeModelContent: vi.fn((cb: (e: unknown) => void) => {
            diffState.modContentHandlers.add(cb);
            return { dispose: () => diffState.modContentHandlers.delete(cb) };
          }),
          getModel: vi.fn(() => diffState.boundModel?.modified ?? null),
          getSelections: vi.fn(() => [{ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }]),
          getAction: vi.fn(() => ({ run: vi.fn() })),
          focus: vi.fn(),
          saveViewState: vi.fn(() => ({ scrollTop: 42 })),
          restoreViewState: vi.fn(),
          setScrollTop: vi.fn(),
          setScrollLeft: vi.fn(),
          getPosition: vi.fn(() => ({ lineNumber: 1, column: 1 })),
          trigger: vi.fn((_source: string, cmd: string) => {
            const m = diffState.boundModel?.modified as
              | ReturnType<typeof diffState.createModel>
              | undefined;
            if (!m) return;
            if (cmd === 'undo' && m.simulateUndo()) {
              for (const h of diffState.modContentHandlers) {
                h({ isUndoing: true, isRedoing: false, changes: [] });
              }
            } else if (cmd === 'redo' && m.simulateRedo()) {
              for (const h of diffState.modContentHandlers) {
                h({ isUndoing: false, isRedoing: true, changes: [] });
              }
            }
          }),
        };
        if (mode !== 'missing') {
          modifiedEditor.getContainerDomNode = vi.fn(getModContainer);
        }

        return {
          getOriginalEditor: () => originalEditor,
          getModifiedEditor: () => modifiedEditor,
          getModel: vi.fn(() => diffState.boundModel),
          createViewModel: vi.fn((pair: { original: unknown; modified: unknown }) => ({
            model: pair,
            dispose: vi.fn(() => {
              diffState.callSequence.push('diffViewModel.dispose()');
            }),
          })),
          setModel: vi.fn(
            (
              modelOrVm:
                | { original: unknown; modified: unknown }
                | { model: { original: unknown; modified: unknown } }
                | null,
            ) => {
              if (modelOrVm === null) {
                diffState.callSequence.push('diffEditor.setModel(null)');
                diffState.boundModel = null;
              } else if ('model' in modelOrVm) {
                diffState.callSequence.push('diffEditor.setModel(viewModel)');
                diffState.boundModel = modelOrVm.model;
              } else {
                diffState.callSequence.push('diffEditor.setModel(pair)');
                diffState.boundModel = modelOrVm;
              }
            },
          ),
          dispose: vi.fn(() => {
            diffState.callSequence.push('diffEditor.dispose()');
          }),
          updateOptions: vi.fn((next: Record<string, unknown>) => {
            diffState.diffOptionsHistory.push(next);
            updateDiffOptionsMock(next);
          }),
          layout: diffLayoutMock,
          getLineChanges: vi.fn(() => diffState.lineChanges),
          getDiffComputationResult: vi.fn(() =>
            diffState.lineChanges === null
              ? null
              : {
                  changes: diffState.lineChanges,
                  identical: diffState.lineChanges.length === 0,
                  quitEarly: diffState.quitEarly,
                },
          ),
          goToDiff: goToDiffMock,
          onDidUpdateDiff: vi.fn((cb: () => void) => {
            diffState.diffUpdateHandlers.add(cb);
            return { dispose: () => diffState.diffUpdateHandlers.delete(cb) };
          }),
        };
      }),
    },
  };

  return {
    UBGOPS_MONACO_THEME: 'ubgops-neon-cyan',
    ensureMonacoConfigured: vi.fn(),
    getModelValueLf: vi.fn((m: ReturnType<typeof diffState.createModel>) => m.getValue()),
    getModelAlternativeVersionId: vi.fn((m: ReturnType<typeof diffState.createModel>) =>
      m.getAlternativeVersionId(),
    ),
    getModelUndoRedoState: vi.fn((m: ReturnType<typeof diffState.createModel>) => ({
      canUndo: m.canUndo(),
      canRedo: m.canRedo(),
    })),
    ensureDocumentModel: vi.fn((docId: string, text: string, lang: string) => {
      const uri = `ubgops-ro://document/${encodeURIComponent(docId)}`;
      const existing = getLiveRetained(docId);
      if (existing) return existing;
      const created = diffState.createModel(uri, text, lang);
      diffState.retainedModels.set(uri, created);
      return created;
    }),
    resetModelValueLf: vi.fn((m: ReturnType<typeof diffState.createModel>, text: string) =>
      m.setValue(text),
    ),
    getRetainedDocumentMetadata: vi.fn((docId: string) => {
      let entry = diffState.retainedMeta.get(docId);
      if (!entry) {
        diffState.nextModelGen += 1;
        entry = {
          modelGeneration: diffState.nextModelGen,
          undoBytes: 0,
          undoSteps: 0,
          viewState: null,
        };
        diffState.retainedMeta.set(docId, entry);
      }
      return entry;
    }),
    peekRetainedDocumentMetadata: vi.fn((docId: string) => diffState.retainedMeta.get(docId)),
    saveRetainedViewStateIfLive: vi.fn(
      (
        docId: string,
        expectedModel: unknown,
        expectedModelGeneration: number | null,
        viewState: unknown,
      ) => {
        const live = getLiveRetained(docId);
        const entry = diffState.retainedMeta.get(docId);
        if (!live || !entry) return false;
        if (expectedModel !== null && live !== expectedModel) return false;
        if (expectedModelGeneration !== null && entry.modelGeneration !== expectedModelGeneration) {
          return false;
        }
        entry.viewState = viewState;
        return true;
      },
    ),
    sanitizeModelUndoWithValidText: vi.fn(
      (m: ReturnType<typeof diffState.createModel>, preInvalidLf: string, currentValidLf: string) => {
        if (preInvalidLf === currentValidLf) {
          m.setValue(currentValidLf);
          return m.getValue() === currentValidLf;
        }
        m.setValue(preInvalidLf);
        m.pushEditOperations([], [{ text: currentValidLf }]);
        return m.getValue() === currentValidLf;
      },
    ),
    disposeReadOnlyModel: vi.fn((docId: string) => {
      diffState.retainedMeta.delete(docId);
      const uri = `ubgops-ro://document/${encodeURIComponent(docId)}`;
      diffState.retainedModels.get(uri)?.dispose();
    }),
    hasLiveDocumentModel: vi.fn((docId: string) => getLiveRetained(docId) !== null),
    createEphemeralDiffModel: vi.fn((role: string, text: string, lang: string) => {
      diffState.nextEphemeralId += 1;
      const uri = `ubgops-diff://${role}/${diffState.nextEphemeralId}`;
      const m = diffState.createModel(uri, text, lang);
      diffState.ephemeralModels.add(m);
      return m;
    }),
    disposeEphemeralDiffModel: vi.fn(
      (m: ReturnType<typeof diffState.createModel> | null | undefined) => {
        if (!m) return;
        if (m.uri.scheme === 'ubgops-ro') return;
        diffState.callSequence.push(`disposeEphemeral(${m.uri.toString()})`);
        m.dispose();
      },
    ),
    getEphemeralDiffModelCount: vi.fn(() => diffState.ephemeralModels.size),
    monaco,
  };
});

import MonacoDiffSurface, { type MonacoDiffHandle } from './MonacoDiffSurface';
import MonacoViewerSurface from './MonacoViewerSurface';
import { getEphemeralDiffModelCount, hasLiveDocumentModel } from './monacoSetup';

describe('MonacoDiffSurface model ownership, guards, async resilience & lifecycle', () => {
  const OriginalResizeObserver = globalThis.ResizeObserver;
  const OriginalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');

  beforeEach(() => {
    vi.useFakeTimers();
    diffState.retainedModels.clear();
    diffState.ephemeralModels.clear();
    diffState.retainedMeta.clear();
    diffState.callSequence = [];
    diffState.diffOptionsHistory = [];
    diffState.originalOptions = {};
    diffState.modifiedOptions = {};
    diffState.boundModel = null;
    diffState.boundCodeModel = null;
    diffState.paneDomMode = 'distinct';
    diffState.origDom = document.createElement('div');
    diffState.modDom = document.createElement('div');
    diffState.aliasedDom = document.createElement('div');
    diffState.lineChanges = [
      {
        originalStartLineNumber: 1,
        originalEndLineNumber: 1,
        modifiedStartLineNumber: 1,
        modifiedEndLineNumber: 1,
      },
    ];
    diffState.quitEarly = false;
    diffState.containerWidth = 1200;
    diffState.diffUpdateHandlers.clear();
    diffState.origKeyDownHandlers.clear();
    diffState.modKeyDownHandlers.clear();
    diffState.modContentHandlers.clear();
    diffState.viewerKeyDownHandlers.clear();
    diffState.viewerContentHandlers.clear();
    diffState.resizeCallbacks.clear();

    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get: () => diffState.containerWidth,
    });
    class MockResizeObserver {
      private cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
      }
      observe() {
        diffState.resizeCallbacks.add(this.cb);
      }
      unobserve() {}
      disconnect() {
        diffState.resizeCallbacks.delete(this.cb);
      }
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.ResizeObserver = OriginalResizeObserver;
    if (OriginalClientWidth) {
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', OriginalClientWidth);
    }
  });

  it('mounts authoritative modified ITextModel and ephemeral read-only original, preserving strict read-only and ignoreTrimWhitespace=false', () => {
    const onDiffStateChange = vi.fn();
    const diffRef = createRef<MonacoDiffHandle>();

    render(
      <MonacoDiffSurface
        mode="live"
        documentId="doc-live-1"
        originalText={'k=1\n'}
        modifiedText={'k=1  \n'}
        languageId="ini"
        fontSize={13}
        wordWrap="off"
        ariaLabel="Live diff"
        diffRef={diffRef}
        editable={true}
        layoutMode="side-by-side"
        hideUnchangedRegions={true}
        onDiffStateChange={onDiffStateChange}
      />,
    );

    const createOpts = diffState.diffOptionsHistory[0]!;
    expect(createOpts.originalEditable).toBe(false);
    expect(createOpts.ignoreTrimWhitespace).toBe(false);
    expect(createOpts.renderSideBySide).toBe(true);
    expect(createOpts.useInlineViewWhenSpaceIsLimited).toBe(true);
    expect((createOpts.hideUnchangedRegions as { enabled: boolean }).enabled).toBe(true);
    expect(diffState.originalOptions.readOnly).toBe(true);
    expect(diffState.originalOptions.domReadOnly).toBe(true);
    expect(diffState.modifiedOptions.readOnly).toBe(false);

    // Authoritative retained modified URI + opaque ephemeral original URI
    const pair = diffState.boundModel as {
      original: { uri: { scheme: string; toString: () => string } };
      modified: { uri: { scheme: string; toString: () => string } };
    };
    expect(pair.original.uri.scheme).toBe('ubgops-diff');
    expect(pair.modified.uri.toString()).toBe('ubgops-ro://document/doc-live-1');

    // Capture-phase DOM guards block mutation events on original pane, but NOT editable modified pane
    for (const evtType of ['paste', 'drop', 'beforeinput', 'cut']) {
      const origPrevented = !diffState.origDom.dispatchEvent(
        new Event(evtType, { bubbles: true, cancelable: true }),
      );
      expect(origPrevented).toBe(true);
    }
    for (const evtType of ['beforeinput', 'cut']) {
      const modPrevented = !diffState.modDom.dispatchEvent(
        new Event(evtType, { bubbles: true, cancelable: true }),
      );
      expect(modPrevented).toBe(false);
    }
    const keyEvent = new KeyboardEvent('keydown', { ctrlKey: true, code: 'KeyH', cancelable: true });
    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();
    for (const handler of diffState.origKeyDownHandlers) {
      handler({
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        browserEvent: keyEvent,
        preventDefault,
        stopPropagation,
      });
    }
    expect(preventDefault).toHaveBeenCalled();

    // Diff update publishes accurate stats and enables prev/next navigation
    act(() => {
      for (const cb of diffState.diffUpdateHandlers) cb();
    });
    expect(diffRef.current?.getDiffSnapshot().status).toBe('ready');
    expect(diffRef.current?.getDiffSnapshot().hasWhitespaceOnlyChange).toBe(true);
    expect(diffRef.current?.goToNextChange()).toBe(true);
    expect(diffRef.current?.goToPreviousChange()).toBe(true);
    expect(goToDiffMock).toHaveBeenNthCalledWith(1, 'next');
    expect(goToDiffMock).toHaveBeenNthCalledWith(2, 'previous');
  });

  it('reuses same authoritative modified model on edits, enforces 1.5 MiB paste rejection, and preserves undo/redo', () => {
    const onContentChange = vi.fn();
    const onGuardRejected = vi.fn();
    const diffRef = createRef<MonacoDiffHandle>();

    const { rerender } = render(
      <MonacoDiffSurface
        mode="live"
        documentId="doc-edit-1"
        originalText={'line1\n'}
        modifiedText={'line1\n'}
        languageId="plaintext"
        fontSize={13}
        wordWrap="off"
        ariaLabel="Editable diff"
        diffRef={diffRef}
        editable={true}
        onContentChange={onContentChange}
        onBufferGuardRejected={onGuardRejected}
      />,
    );

    const initialModifiedModel = diffState.boundModel?.modified as {
      simulateUserEdit: (s: string) => void;
    };

    // Large invalid paste > 1.5 MiB into modified pane is rejected synchronously
    const hugePaste = 'x'.repeat(1_600_000);
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as Event & {
      clipboardData: { getData: (t: string) => string };
    };
    pasteEvent.clipboardData = { getData: () => hugePaste };
    act(() => {
      diffState.modDom.dispatchEvent(pasteEvent);
    });
    expect(pasteEvent.defaultPrevented).toBe(true);
    expect(onGuardRejected).toHaveBeenCalled();

    // Valid edit through modified pane propagates using the same model without recreating original ephemeral model
    const initialEphemeral = getEphemeralDiffModelCount();
    act(() => {
      initialModifiedModel.simulateUserEdit('line1\nline2\n');
      for (const handler of diffState.modContentHandlers) {
        handler({ isUndoing: false, isRedoing: false, changes: [{ text: 'line2\n', rangeLength: 0 }] });
      }
    });
    expect(onContentChange).toHaveBeenLastCalledWith('line1\nline2\n', 2, {
      canUndo: true,
      canRedo: false,
    });

    // Re-rendering with updated draftText keeps the exact same original & modified model instances
    rerender(
      <MonacoDiffSurface
        mode="live"
        documentId="doc-edit-1"
        originalText={'line1\n'}
        modifiedText={'line1\nline2\n'}
        languageId="plaintext"
        fontSize={13}
        wordWrap="off"
        ariaLabel="Editable diff"
        diffRef={diffRef}
        editable={true}
        onContentChange={onContentChange}
        onBufferGuardRejected={onGuardRejected}
      />,
    );
    expect(getEphemeralDiffModelCount()).toBe(initialEphemeral);
    expect(diffState.boundModel?.modified).toBe(initialModifiedModel);

    // Undo / Redo works through diffRef handle
    act(() => {
      expect(diffRef.current?.undo()).toBe(true);
    });
    expect(onContentChange).toHaveBeenLastCalledWith('line1\n', 3, {
      canUndo: false,
      canRedo: true,
    });
  });

  it('handles narrow-window collapse via ResizeObserver, timeout/incomplete states, and stale callbacks without leaking models', () => {
    const onEffectiveLayoutChange = vi.fn();
    const diffRef = createRef<MonacoDiffHandle>();

    const { rerender, unmount } = render(
      <MonacoDiffSurface
        mode="live"
        documentId="doc-leak-1"
        originalText={'a\n'}
        modifiedText={'b\n'}
        languageId="plaintext"
        fontSize={13}
        wordWrap="off"
        ariaLabel="Responsive diff"
        diffRef={diffRef}
        editable={true}
        narrowBreakpoint={860}
        diffTimeoutMs={1000}
        onEffectiveLayoutChange={onEffectiveLayoutChange}
      />,
    );

    expect(onEffectiveLayoutChange).toHaveBeenLastCalledWith('side-by-side');

    // Narrow viewport collapses to inline
    act(() => {
      triggerResizeWidth(700);
    });
    expect(onEffectiveLayoutChange).toHaveBeenLastCalledWith('inline');

    // Watchdog timeout classifies stalled computation as timedOut (never zero changes!)
    act(() => {
      vi.advanceTimersByTime(1300);
    });
    expect(diffRef.current?.getDiffSnapshot().status).toBe('timedOut');
    expect(diffRef.current?.getDiffSnapshot().hasChanges).toBe(true);

    // quitEarly from worker also reports timedOut
    diffState.quitEarly = true;
    diffState.lineChanges = [];
    act(() => {
      for (const cb of diffState.diffUpdateHandlers) cb();
    });
    expect(diffRef.current?.getDiffSnapshot().status).toBe('timedOut');
    expect(diffRef.current?.getDiffSnapshot().hasChanges).toBe(true);

    // Repeated switching & unmounting leaves zero ephemeral models and keeps retained model alive
    for (let i = 0; i < 10; i += 1) {
      rerender(
        <MonacoDiffSurface
          mode={i % 2 === 0 ? 'review' : 'live'}
          documentId={`doc-leak-${i % 3}`}
          originalText={`orig-${i}\n`}
          modifiedText={`mod-${i}\n`}
          languageId="plaintext"
          fontSize={13}
          wordWrap="off"
          ariaLabel="Churn diff"
          editable={i % 2 === 1}
        />,
      );
    }

    unmount();

    // Unmount order: diffEditor.setModel(null) ALWAYS precedes diffEditor.dispose()
    const setNullIdx = diffState.callSequence.lastIndexOf('diffEditor.setModel(null)');
    const disposeIdx = diffState.callSequence.lastIndexOf('diffEditor.dispose()');
    expect(setNullIdx).toBeGreaterThan(-1);
    expect(disposeIdx).toBeGreaterThan(setNullIdx);

    // Stale async callback arriving after unmount must be ignored cleanly
    fireEvent(diffState.origDom, new Event('focus'));
    act(() => {
      for (const cb of diffState.diffUpdateHandlers) cb();
    });

    // Zero ephemeral diff models leaked; retained document model preserved
    expect(getEphemeralDiffModelCount()).toBe(0);
    expect(hasLiveDocumentModel('doc-leak-1')).toBe(true);
  });

  it('R1: deterministically flushes pending invalid-edit revert & sanitize across Editor<->Diff, doc switch, and edit lock transitions without resurrection', () => {
    const onRejected = vi.fn();
    const onChange = vi.fn();

    // 1. Invalid edit -> same-turn Editor-to-Diff transition (no 0ms timer flush first)
    const v1 = render(
      <MonacoViewerSurface
        documentId="r1-e2d"
        text={'clean\n'}
        languageId="plaintext"
        fontSize={13}
        wordWrap="off"
        ariaLabel="Editor R1"
        editable={true}
        onContentChange={onChange}
        onBufferGuardRejected={onRejected}
      />,
    );
    const m1 = diffState.boundCodeModel!;
    act(() => {
      m1.simulateUserEdit('clean\0invalid');
      for (const h of diffState.viewerContentHandlers) {
        h({ isUndoing: false, isRedoing: false, changes: [{ text: '\0invalid', rangeLength: 0 }] });
      }
    });
    v1.unmount();

    const diffRef = createRef<MonacoDiffHandle>();
    const d1 = render(
      <MonacoDiffSurface
        mode="live"
        documentId="r1-e2d"
        originalText={'clean\n'}
        modifiedText={'clean\n'}
        languageId="plaintext"
        fontSize={13}
        wordWrap="off"
        ariaLabel="Diff R1"
        diffRef={diffRef}
        editable={true}
        onContentChange={onChange}
        onBufferGuardRejected={onRejected}
      />,
    );
    expect((diffState.boundModel?.modified as { getValue: () => string }).getValue()).toBe('clean\n');
    expect(diffRef.current?.getValueLf()).toBe('clean\n');
    expect(onRejected).toHaveBeenCalled();

    // 2. Invalid edit (>1.5 MiB) -> same-turn Diff-to-Editor transition
    onRejected.mockClear();
    act(() => {
      (diffState.boundModel?.modified as ReturnType<typeof diffState.createModel>).simulateUserEdit(
        'z'.repeat(1_600_000),
      );
      for (const h of diffState.modContentHandlers) {
        h({ isUndoing: false, isRedoing: false, changes: [{ text: 'z', rangeLength: 0 }] });
      }
    });
    d1.unmount();

    const vBack = render(
      <MonacoViewerSurface
        documentId="r1-e2d"
        text={'clean\n'}
        languageId="plaintext"
        fontSize={13}
        wordWrap="off"
        ariaLabel="Editor Back R1"
        editable={true}
        onContentChange={onChange}
        onBufferGuardRejected={onRejected}
      />,
    );
    expect(diffState.boundCodeModel?.getValue()).toBe('clean\n');
    expect(onRejected).toHaveBeenCalled();
    vBack.unmount();

    // 3. Invalid edit followed immediately by valid edit (pending sanitize) -> same-turn Editor->Diff -> Undo/Redo
    const vSan = render(
      <MonacoViewerSurface
        documentId="r1-san"
        text={'base\n'}
        languageId="plaintext"
        fontSize={13}
        wordWrap="off"
        ariaLabel="Sanitize Editor"
        editable={true}
        onContentChange={onChange}
        onBufferGuardRejected={onRejected}
      />,
    );
    const mSan = diffState.boundCodeModel!;
    act(() => {
      mSan.simulateUserEdit('base\0bad');
      for (const h of diffState.viewerContentHandlers) {
        h({ isUndoing: false, isRedoing: false, changes: [{ text: '\0bad', rangeLength: 0 }] });
      }
      mSan.simulateUserEdit('validAfterBad\n');
      for (const h of diffState.viewerContentHandlers) {
        h({ isUndoing: false, isRedoing: false, changes: [{ text: 'validAfterBad\n', rangeLength: 0 }] });
      }
    });
    vSan.unmount();

    const sanDiffRef = createRef<MonacoDiffHandle>();
    const dSan = render(
      <MonacoDiffSurface
        mode="live"
        documentId="r1-san"
        originalText={'base\n'}
        modifiedText={'validAfterBad\n'}
        languageId="plaintext"
        fontSize={13}
        wordWrap="off"
        ariaLabel="Sanitize Diff"
        diffRef={sanDiffRef}
        editable={true}
        onContentChange={onChange}
        onBufferGuardRejected={onRejected}
      />,
    );
    expect(sanDiffRef.current?.getValueLf()).toBe('validAfterBad\n');
    act(() => {
      expect(sanDiffRef.current?.undo()).toBe(true);
    });
    // Undo must restore valid baseline 'base\n', NEVER 'base\0bad'
    expect(sanDiffRef.current?.getValueLf()).toBe('base\n');
    act(() => {
      expect(sanDiffRef.current?.redo()).toBe(true);
    });
    expect(sanDiffRef.current?.getValueLf()).toBe('validAfterBad\n');

    // Stale timers must not overwrite valid intervening edit
    act(() => {
      vi.runOnlyPendingTimers();
    });
    expect(sanDiffRef.current?.getValueLf()).toBe('validAfterBad\n');

    // 4. Document switch during pending invalid recovery restores old doc without touching new doc
    act(() => {
      (diffState.boundModel?.modified as ReturnType<typeof diffState.createModel>).simulateUserEdit(
        'validAfterBad\0evil',
      );
      for (const h of diffState.modContentHandlers) {
        h({ isUndoing: false, isRedoing: false, changes: [{ text: '\0evil', rangeLength: 0 }] });
      }
    });
    dSan.rerender(
      <MonacoDiffSurface
        mode="live"
        documentId="r1-other"
        originalText={'other\n'}
        modifiedText={'other\n'}
        languageId="plaintext"
        fontSize={13}
        wordWrap="off"
        ariaLabel="Other Diff"
        diffRef={sanDiffRef}
        editable={true}
        onContentChange={onChange}
        onBufferGuardRejected={onRejected}
      />,
    );
    expect(
      diffState.retainedModels.get('ubgops-ro://document/r1-san')?.getValue(),
    ).toBe('validAfterBad\n');
    expect(
      diffState.retainedModels.get('ubgops-ro://document/r1-other')?.getValue(),
    ).toBe('other\n');

    // 5. Close freeze / session retirement (editable true -> false) restores valid model silently without onContentChange
    onChange.mockClear();
    act(() => {
      (diffState.boundModel?.modified as ReturnType<typeof diffState.createModel>).simulateUserEdit(
        'other\0freeze',
      );
      for (const h of diffState.modContentHandlers) {
        h({ isUndoing: false, isRedoing: false, changes: [{ text: '\0freeze', rangeLength: 0 }] });
      }
    });
    dSan.rerender(
      <MonacoDiffSurface
        mode="live"
        documentId="r1-other"
        originalText={'other\n'}
        modifiedText={'other\n'}
        languageId="plaintext"
        fontSize={13}
        wordWrap="off"
        ariaLabel="Other Diff"
        diffRef={sanDiffRef}
        editable={false}
        onContentChange={onChange}
        onBufferGuardRejected={onRejected}
      />,
    );
    expect(
      diffState.retainedModels.get('ubgops-ro://document/r1-other')?.getValue(),
    ).toBe('other\n');
    expect(onChange).not.toHaveBeenCalled();
    dSan.unmount();
  });

  it('R2: disposes superseded IDiffEditorViewModel synchronously before disposing ephemeral diff models', () => {
    const view = render(
      <MonacoDiffSurface
        mode="live"
        documentId="r2-doc-1"
        originalText={'a\n'}
        modifiedText={'b\n'}
        languageId="plaintext"
        fontSize={13}
        wordWrap="off"
        ariaLabel="R2"
        editable={true}
      />,
    );

    diffState.callSequence = [];
    view.rerender(
      <MonacoDiffSurface
        mode="live"
        documentId="r2-doc-2"
        originalText={'c\n'}
        modifiedText={'d\n'}
        languageId="plaintext"
        fontSize={13}
        wordWrap="off"
        ariaLabel="R2"
        editable={true}
      />,
    );

    const setVmIdx = diffState.callSequence.indexOf('diffEditor.setModel(viewModel)');
    const vmDisposeIdx = diffState.callSequence.indexOf('diffViewModel.dispose()');
    const ephemDisposeIdx = diffState.callSequence.findIndex((s) => s.startsWith('disposeEphemeral('));
    expect(setVmIdx).toBeGreaterThan(-1);
    expect(vmDisposeIdx).toBeGreaterThan(setVmIdx);
    expect(ephemDisposeIdx).toBeGreaterThan(vmDisposeIdx);

    diffState.callSequence = [];
    view.unmount();
    const nullIdx = diffState.callSequence.indexOf('diffEditor.setModel(null)');
    const vmUnmountDisposeIdx = diffState.callSequence.indexOf('diffViewModel.dispose()');
    const editorDisposeIdx = diffState.callSequence.indexOf('diffEditor.dispose()');
    const unmtEphemIdx = diffState.callSequence.findIndex((s) => s.startsWith('disposeEphemeral('));
    expect(nullIdx).toBeGreaterThan(-1);
    expect(vmUnmountDisposeIdx).toBeGreaterThan(nullIdx);
    expect(editorDisposeIdx).toBeGreaterThan(vmUnmountDisposeIdx);
    expect(unmtEphemIdx).toBeGreaterThan(editorDisposeIdx);
  });

  it('R3: fails closed (read-only) whenever diff pane DOM containers alias outer container, alias each other, go missing, detach, or nest', () => {
    const unsafeModes = ['shared-outer', 'aliased-child', 'missing', 'detached', 'nested'] as const;
    for (const mode of unsafeModes) {
      diffState.origDom = document.createElement('div');
      diffState.modDom = document.createElement('div');
      diffState.aliasedDom = document.createElement('div');
      diffState.paneDomMode = mode;

      const onRejected = vi.fn();
      const diffRef = createRef<MonacoDiffHandle>();
      const { container, unmount } = render(
        <MonacoDiffSurface
          mode="live"
          documentId={`r3-${mode}`}
          originalText={'orig\n'}
          modifiedText={'orig\n'}
          languageId="plaintext"
          fontSize={13}
          wordWrap="off"
          ariaLabel={`R3 ${mode}`}
          diffRef={diffRef}
          editable={true}
          onBufferGuardRejected={onRejected}
        />,
      );

      const surface = container.querySelector('[data-testid="monaco-diff-surface"]')!;
      expect(surface).toHaveAttribute('data-pane-isolation', 'failed-closed');
      expect(diffState.originalOptions.readOnly).toBe(true);
      expect(diffState.originalOptions.domReadOnly).toBe(true);
      expect(diffState.modifiedOptions.readOnly).toBe(true);
      expect(diffState.modifiedOptions.domReadOnly).toBe(true);
      expect(diffRef.current?.undo()).toBe(false);
      expect(diffRef.current?.redo()).toBe(false);
      expect(onRejected).toHaveBeenCalled();
      unmount();
    }

    // Valid distinct panes verify isolation & keep modified pane editable
    diffState.origDom = document.createElement('div');
    diffState.modDom = document.createElement('div');
    diffState.paneDomMode = 'distinct';
    const { container, unmount } = render(
      <MonacoDiffSurface
        mode="live"
        documentId="r3-valid"
        originalText={'orig\n'}
        modifiedText={'orig\n'}
        languageId="plaintext"
        fontSize={13}
        wordWrap="off"
        ariaLabel="R3 valid"
        editable={true}
      />,
    );
    expect(container.querySelector('[data-testid="monaco-diff-surface"]')).toHaveAttribute(
      'data-pane-isolation',
      'verified',
    );
    expect(diffState.modifiedOptions.readOnly).toBe(false);
    unmount();
  });
});
