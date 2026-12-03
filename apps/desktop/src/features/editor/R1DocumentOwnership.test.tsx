import { act, fireEvent, render, screen } from '@testing-library/react';
import { StrictMode, createRef, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteTextDocument, SftpSessionInfo } from '@ubgops/protocol';

const mockMonaco = vi.hoisted(() => {
  interface MockEditOp {
    text: string;
  }

  const state = {
    modelsByUri: new Map<string, MockTextModel>(),
    boundCodeModel: null as MockTextModel | null,
    boundDiffModel: null as { original: MockTextModel; modified: MockTextModel } | null,
    viewerContentHandlers: new Set<(e: unknown) => void>(),
    modContentHandlers: new Set<(e: unknown) => void>(),
    viewerKeyDownHandlers: new Set<(e: unknown) => void>(),
    modKeyDownHandlers: new Set<(e: unknown) => void>(),
    origKeyDownHandlers: new Set<(e: unknown) => void>(),
    diffUpdateHandlers: new Set<() => void>(),
  };

  interface MockTextModel {
    uri: { scheme: string; toString: () => string };
    isDisposed: () => boolean;
    dispose: () => void;
    setEOL: () => void;
    setValue: (next: string) => void;
    getValue: () => string;
    getLanguageId: () => string;
    setLanguageIdInternal: (lang: string) => void;
    getVersionId: () => number;
    getAlternativeVersionId: () => number;
    canUndo: () => boolean;
    canRedo: () => boolean;
    getFullModelRange: () => {
      startLineNumber: number;
      startColumn: number;
      endLineNumber: number;
      endColumn: number;
    };
    pushStackElement: () => void;
    pushEditOperations: (_b: unknown, ops: MockEditOp[]) => null;
    getValueInRange: () => string;
    simulateUserEdit: (nextText: string, changeText?: string) => void;
    simulateUndo: () => boolean;
    simulateRedo: () => boolean;
  }

  function createModel(
    uriObj: { scheme: string; toString: () => string },
    initialText: string,
    lang: string,
  ): MockTextModel {
    let text = initialText;
    let languageId = lang;
    let disposed = false;
    let versionId = 1;
    let altVersion = 1;
    let undoStack: string[] = [];
    let redoStack: string[] = [];

    const model: MockTextModel = {
      uri: uriObj,
      isDisposed: vi.fn(() => disposed),
      dispose: vi.fn(() => {
        disposed = true;
        state.modelsByUri.delete(uriObj.toString());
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
      pushEditOperations: vi.fn((_b: unknown, ops: MockEditOp[]) => {
        undoStack.push(text);
        redoStack = [];
        text = ops.map((o) => o.text).join('');
        versionId += 1;
        altVersion += 1;
        return null;
      }),
      getValueInRange: vi.fn(() => ''),
      simulateUserEdit(nextText: string, changeText?: string) {
        undoStack.push(text);
        redoStack = [];
        text = nextText;
        versionId += 1;
        altVersion += 1;
        const payload = {
          isUndoing: false,
          isRedoing: false,
          changes: [{ text: changeText ?? nextText, rangeLength: 0 }],
        };
        if (state.boundCodeModel === model) {
          for (const h of state.viewerContentHandlers) h(payload);
        }
        if (state.boundDiffModel?.modified === model) {
          for (const h of state.modContentHandlers) h(payload);
        }
      },
      simulateUndo() {
        const prev = undoStack.pop();
        if (prev === undefined) return false;
        redoStack.push(text);
        text = prev;
        versionId += 1;
        altVersion += 1;
        return true;
      },
      simulateRedo() {
        const next = redoStack.pop();
        if (next === undefined) return false;
        undoStack.push(text);
        text = next;
        versionId += 1;
        altVersion += 1;
        return true;
      },
    };
    state.modelsByUri.set(uriObj.toString(), model);
    return model;
  }

  return {
    state,
    createModel,
    reset() {
      for (const m of Array.from(state.modelsByUri.values())) {
        if (!m.isDisposed()) m.dispose();
      }
      state.modelsByUri.clear();
      state.boundCodeModel = null;
      state.boundDiffModel = null;
      state.viewerContentHandlers.clear();
      state.modContentHandlers.clear();
      state.viewerKeyDownHandlers.clear();
      state.modKeyDownHandlers.clear();
      state.origKeyDownHandlers.clear();
      state.diffUpdateHandlers.clear();
    },
  };
});

// Side-effect stubs so real monacoSetup.ts & editableModelGuard.ts run in jsdom.
vi.mock('@ubgops/monaco-codicon.css', () => ({}));
vi.mock('@ubgops/monaco-codicon-modifiers.css', () => ({}));
vi.mock('monaco-editor/editor/browser/widget/codeEditor/codeEditorWidget', () => ({}));
vi.mock('monaco-editor/editor/browser/widget/diffEditor/diffEditor.contribution', () => ({}));
vi.mock('monaco-editor/editor/browser/widget/diffEditor/diffEditorWidget', () => ({}));
vi.mock('monaco-editor/editor/browser/widget/diffEditor/diffProviderFactoryService', () => ({}));
vi.mock('monaco-editor/editor/coreCommands', () => ({}));
vi.mock('monaco-editor/editor/common/services/treeViewsDndService', () => ({}));
vi.mock('monaco-editor/editor/contrib/anchorSelect/browser/anchorSelect', () => ({}));
vi.mock('monaco-editor/editor/contrib/bracketMatching/browser/bracketMatching', () => ({}));
vi.mock('monaco-editor/editor/contrib/clipboard/browser/clipboard', () => ({}));
vi.mock('monaco-editor/editor/contrib/codelens/browser/codeLensCache', () => ({}));
vi.mock('monaco-editor/editor/contrib/contextmenu/browser/contextmenu', () => ({}));
vi.mock('monaco-editor/editor/contrib/find/browser/findController', () => ({}));
vi.mock('monaco-editor/features/find/register', () => ({}));
vi.mock('monaco-editor/editor/contrib/folding/browser/folding', () => ({}));
vi.mock('monaco-editor/editor/contrib/fontZoom/browser/fontZoom', () => ({}));
vi.mock('monaco-editor/editor/contrib/indentation/browser/indentation', () => ({}));
vi.mock('monaco-editor/editor/contrib/inlayHints/browser/inlayHintsController', () => ({}));
vi.mock('monaco-editor/editor/contrib/lineSelection/browser/lineSelection', () => ({}));
vi.mock('monaco-editor/editor/contrib/multicursor/browser/multicursor', () => ({}));
vi.mock('monaco-editor/editor/contrib/readOnlyMessage/browser/contribution', () => ({}));
vi.mock('monaco-editor/editor/contrib/suggest/browser/suggestMemory', () => ({}));
vi.mock('monaco-editor/editor/contrib/toggleTabFocusMode/browser/toggleTabFocusMode', () => ({}));
vi.mock('monaco-editor/editor/contrib/unicodeHighlighter/browser/unicodeHighlighter', () => ({}));
vi.mock('monaco-editor/editor/contrib/unusualLineTerminators/browser/unusualLineTerminators', () => ({}));
vi.mock('monaco-editor/editor/contrib/wordHighlighter/browser/wordHighlighter', () => ({}));
vi.mock('monaco-editor/editor/contrib/wordOperations/browser/wordOperations', () => ({}));
vi.mock('monaco-editor/languages/definitions/cpp/register', () => ({}));
vi.mock('monaco-editor/languages/definitions/csharp/register', () => ({}));
vi.mock('monaco-editor/languages/definitions/css/register', () => ({}));
vi.mock('monaco-editor/languages/definitions/dockerfile/register', () => ({}));
vi.mock('monaco-editor/languages/definitions/go/register', () => ({}));
vi.mock('monaco-editor/languages/definitions/hcl/register', () => ({}));
vi.mock('monaco-editor/languages/definitions/html/register', () => ({}));
vi.mock('monaco-editor/languages/definitions/ini/register', () => ({}));
vi.mock('monaco-editor/languages/definitions/java/register', () => ({}));
vi.mock('monaco-editor/languages/definitions/javascript/register', () => ({}));
vi.mock('monaco-editor/languages/definitions/markdown/register', () => ({}));
vi.mock('monaco-editor/languages/definitions/php/register', () => ({}));
vi.mock('monaco-editor/languages/definitions/powershell/register', () => ({}));
vi.mock('monaco-editor/languages/definitions/python/register', () => ({}));
vi.mock('monaco-editor/languages/definitions/rust/register', () => ({}));
vi.mock('monaco-editor/languages/definitions/shell/register', () => ({}));
vi.mock('monaco-editor/languages/definitions/sql/register', () => ({}));
vi.mock('monaco-editor/languages/definitions/typescript/register', () => ({}));
vi.mock('monaco-editor/languages/definitions/xml/register', () => ({}));
vi.mock('monaco-editor/languages/definitions/yaml/register', () => ({}));
vi.mock('monaco-editor/languages/features/json/register', () => ({
  jsonDefaults: { setDiagnosticsOptions: vi.fn(), setModeConfiguration: vi.fn() },
}));
vi.mock('monaco-editor/editor/editor.worker?worker', () => ({
  default: class StubWorker {
    terminate() {}
  },
}));
vi.mock('monaco-editor/languages/features/json/json.worker?worker', () => ({
  default: class StubJsonWorker {
    terminate() {}
  },
}));

vi.mock('monaco-editor/editor/editor.api', () => {
  const noopDisp = { dispose: vi.fn() };
  const Uri = {
    parse: (raw: string) => {
      const idx = raw.indexOf('://');
      return { scheme: idx >= 0 ? raw.slice(0, idx) : '', toString: () => raw };
    },
  };

  const editor = {
    EndOfLineSequence: { LF: 0, CRLF: 1 },
    EndOfLinePreference: { LF: 0 },
    defineTheme: vi.fn(),
    getModel: vi.fn((uri: { toString: () => string }) => {
      const m = mockMonaco.state.modelsByUri.get(uri.toString());
      return m && !m.isDisposed() ? m : null;
    }),
    getModels: vi.fn(() => Array.from(mockMonaco.state.modelsByUri.values())),
    createModel: vi.fn(
      (text: string, lang: string, uri?: { scheme: string; toString: () => string }) =>
        mockMonaco.createModel(
          uri ?? Uri.parse(`inmemory://m/${mockMonaco.state.modelsByUri.size + 1}`),
          text,
          lang,
        ),
    ),
    setModelLanguage: vi.fn(
      (m: ReturnType<typeof mockMonaco.createModel>, lang: string) => m.setLanguageIdInternal(lang),
    ),
    create: vi.fn(() => ({
      updateOptions: vi.fn(),
      onKeyDown: vi.fn((cb: (e: unknown) => void) => {
        mockMonaco.state.viewerKeyDownHandlers.add(cb);
        return { dispose: () => mockMonaco.state.viewerKeyDownHandlers.delete(cb) };
      }),
      onDidChangeCursorPosition: vi.fn(() => noopDisp),
      onDidChangeModelContent: vi.fn((cb: (e: unknown) => void) => {
        mockMonaco.state.viewerContentHandlers.add(cb);
        return { dispose: () => mockMonaco.state.viewerContentHandlers.delete(cb) };
      }),
      getModel: vi.fn(() => mockMonaco.state.boundCodeModel),
      setModel: vi.fn((m: ReturnType<typeof mockMonaco.createModel> | null) => {
        mockMonaco.state.boundCodeModel = m;
      }),
      getSelections: vi.fn(() => [{ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }]),
      getAction: vi.fn(() => ({ run: vi.fn() })),
      focus: vi.fn(),
      saveViewState: vi.fn(() => ({ scrollTop: 5 })),
      restoreViewState: vi.fn(),
      setScrollTop: vi.fn(),
      setScrollLeft: vi.fn(),
      getPosition: vi.fn(() => ({ lineNumber: 1, column: 1 })),
      layout: vi.fn(),
      trigger: vi.fn((_src: string, cmd: string) => {
        const m = mockMonaco.state.boundCodeModel;
        if (!m) return;
        if (cmd === 'undo' && m.simulateUndo()) {
          for (const h of mockMonaco.state.viewerContentHandlers) {
            h({ isUndoing: true, isRedoing: false, changes: [] });
          }
        } else if (cmd === 'redo' && m.simulateRedo()) {
          for (const h of mockMonaco.state.viewerContentHandlers) {
            h({ isUndoing: false, isRedoing: true, changes: [] });
          }
        }
      }),
      dispose: vi.fn(),
    })),
    createDiffEditor: vi.fn((el: HTMLElement) => {
      const origDom = document.createElement('div');
      const modDom = document.createElement('div');
      el.appendChild(origDom);
      el.appendChild(modDom);
      const originalEditor = {
        updateOptions: vi.fn(),
        getContainerDomNode: vi.fn(() => origDom),
        getDomNode: vi.fn(() => origDom),
        onKeyDown: vi.fn((cb: (e: unknown) => void) => {
          mockMonaco.state.origKeyDownHandlers.add(cb);
          return { dispose: () => mockMonaco.state.origKeyDownHandlers.delete(cb) };
        }),
        getModel: vi.fn(() => mockMonaco.state.boundDiffModel?.original ?? null),
      };
      const modifiedEditor = {
        updateOptions: vi.fn(),
        getContainerDomNode: vi.fn(() => modDom),
        getDomNode: vi.fn(() => modDom),
        onKeyDown: vi.fn((cb: (e: unknown) => void) => {
          mockMonaco.state.modKeyDownHandlers.add(cb);
          return { dispose: () => mockMonaco.state.modKeyDownHandlers.delete(cb) };
        }),
        onDidChangeCursorPosition: vi.fn(() => noopDisp),
        onDidChangeModelContent: vi.fn((cb: (e: unknown) => void) => {
          mockMonaco.state.modContentHandlers.add(cb);
          return { dispose: () => mockMonaco.state.modContentHandlers.delete(cb) };
        }),
        getModel: vi.fn(() => mockMonaco.state.boundDiffModel?.modified ?? null),
        getSelections: vi.fn(() => [{ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }]),
        getAction: vi.fn(() => ({ run: vi.fn() })),
        focus: vi.fn(),
        saveViewState: vi.fn(() => ({ scrollTop: 9 })),
        restoreViewState: vi.fn(),
        setScrollTop: vi.fn(),
        setScrollLeft: vi.fn(),
        getPosition: vi.fn(() => ({ lineNumber: 1, column: 1 })),
        trigger: vi.fn((_src: string, cmd: string) => {
          const m = mockMonaco.state.boundDiffModel?.modified;
          if (!m) return;
          if (cmd === 'undo' && m.simulateUndo()) {
            for (const h of mockMonaco.state.modContentHandlers) {
              h({ isUndoing: true, isRedoing: false, changes: [] });
            }
          } else if (cmd === 'redo' && m.simulateRedo()) {
            for (const h of mockMonaco.state.modContentHandlers) {
              h({ isUndoing: false, isRedoing: true, changes: [] });
            }
          }
        }),
      };
      return {
        getOriginalEditor: () => originalEditor,
        getModifiedEditor: () => modifiedEditor,
        getModel: vi.fn(() => mockMonaco.state.boundDiffModel),
        createViewModel: vi.fn(
          (pair: {
            original: ReturnType<typeof mockMonaco.createModel>;
            modified: ReturnType<typeof mockMonaco.createModel>;
          }) => ({ model: pair, dispose: vi.fn() }),
        ),
        setModel: vi.fn(
          (
            vmOrPair:
              | {
                  original: ReturnType<typeof mockMonaco.createModel>;
                  modified: ReturnType<typeof mockMonaco.createModel>;
                }
              | {
                  model: {
                    original: ReturnType<typeof mockMonaco.createModel>;
                    modified: ReturnType<typeof mockMonaco.createModel>;
                  };
                }
              | null,
          ) => {
            if (vmOrPair === null) {
              mockMonaco.state.boundDiffModel = null;
            } else if ('model' in vmOrPair) {
              mockMonaco.state.boundDiffModel = vmOrPair.model;
            } else {
              mockMonaco.state.boundDiffModel = vmOrPair;
            }
          },
        ),
        dispose: vi.fn(),
        updateOptions: vi.fn(),
        layout: vi.fn(),
        getLineChanges: vi.fn(() => null),
        getDiffComputationResult: vi.fn(() => null),
        goToDiff: vi.fn(),
        onDidUpdateDiff: vi.fn((cb: () => void) => {
          mockMonaco.state.diffUpdateHandlers.add(cb);
          return { dispose: () => mockMonaco.state.diffUpdateHandlers.delete(cb) };
        }),
      };
    }),
  };

  const languages = {
    register: vi.fn(),
    setLanguageConfiguration: vi.fn(),
    setMonarchTokensProvider: vi.fn(),
  };

  return { Uri, editor, languages };
});

vi.mock('../../api/client', () => ({
  applicationError: (err: unknown) => ({
    code: 'unknown',
    message: err instanceof Error ? err.message : String(err),
  }),
  filesApi: {
    openReadOnly: vi.fn(),
    cancelReadOnlyOpen: vi.fn(async () => true),
    openText: vi.fn(),
    discardTextDocument: vi.fn(async () => undefined),
    planTextSave: vi.fn(),
    execute: vi.fn(),
    discardEditorPlan: vi.fn(async () => true),
    transfers: vi.fn(async () => []),
  },
}));

import { filesApi } from '../../api/client';
import { connected, host } from '../../test/fixtures';
import { attachCodeEditorGuard } from './editableModelGuard';
import {
  disposeReadOnlyModel,
  getModelValueLf,
  monaco,
  opaqueReadOnlyModelUri,
  peekRetainedDocumentMetadata,
} from './monacoSetup';
import MonacoDiffSurface, { type MonacoDiffHandle } from './MonacoDiffSurface';
import MonacoViewerSurface from './MonacoViewerSurface';
import { ReadOnlyEditorPanel } from './ReadOnlyEditorPanel';
import { ReadOnlyEditorProvider, useReadOnlyEditor } from './ReadOnlyEditorRegistry';
import { validateEditableText } from './textCodec';

const baseLimits: SftpSessionInfo['limits'] = {
  maxPacketBytes: '262144',
  maxReadBytes: '65536',
  maxWriteBytes: '65536',
  maxOpenHandles: '64',
  clientChunkBytes: '65536',
  listingEntryCap: 5000,
};

const sessionHost1: SftpSessionInfo = {
  id: 'sftp-r1-host1',
  hostId: host.id,
  hostSessionId: connected.hostSessionId!,
  protocolVersion: 3,
  extensions: [],
  limits: baseLimits,
  rootPath: '/home/deploy',
  observationRevision: 1,
};

const sessionHost2: SftpSessionInfo = {
  id: 'sftp-r1-host2',
  hostId: 'host-2',
  hostSessionId: '22222222-2222-4222-8222-222222222222',
  protocolVersion: 3,
  extensions: [],
  limits: baseLimits,
  rootPath: '/etc/app',
  observationRevision: 1,
};

function makeRemoteDoc(
  id: string,
  session: SftpSessionInfo,
  path: string,
  text: string,
  newline: 'lf' | 'crLf',
): RemoteTextDocument {
  return {
    id,
    hostId: session.hostId,
    hostSessionId: session.hostSessionId,
    sftpSessionId: session.id,
    path,
    text,
    originalBytes: new TextEncoder().encode(text).length,
    newline,
    bom: false,
    maxBytes: 1_048_576,
  };
}

const trackedDocIds: string[] = [];
function trackDoc(id: string): string {
  trackedDocIds.push(id);
  return id;
}

describe('02B.3A R1 Document Ownership Integrity Regression Matrix', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    mockMonaco.reset();
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get: () => 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get: () => 480,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    while (trackedDocIds.length > 0) {
      disposeReadOnlyModel(trackedDocIds.pop()!);
    }
  });

  it('R1.4A positive: real ReadOnlyEditorProvider + ReadOnlyEditorPanel isolate pending invalid revert across tab switches', async () => {
    const docA = makeRemoteDoc('srv-a', sessionHost1, '/home/deploy/a.conf', 'A_base\n', 'lf');
    const docB = makeRemoteDoc('srv-b', sessionHost1, '/home/deploy/b.conf', 'B_base\n', 'lf');
    vi.mocked(filesApi.openText).mockImplementation(async (_s, p) =>
      p.endsWith('a.conf') ? docA : docB,
    );

    let regApi!: ReturnType<typeof useReadOnlyEditor>;
    function RealPanelHarness() {
      const reg = useReadOnlyEditor();
      regApi = reg;
      useEffect(() => {
        reg.registerHost(host.id);
        reg.syncHostConnection(host.id, true, sessionHost1.hostSessionId, sessionHost1.id, 1);
      }, [reg]);
      const tabs = reg.documents.filter((d) => d.hostId === host.id);
      const activeId = reg.activeByHost[host.id] ?? tabs[0]?.id ?? null;
      const activeTab = tabs.find((d) => d.id === activeId) ?? null;
      return (
        <ReadOnlyEditorPanel
          hostDisplayName={host.displayName}
          hostConnected={true}
          tabs={tabs}
          totalOpenCount={reg.documents.length}
          activeTab={activeTab}
          pendingOpens={reg.pendingOpens}
          error={null}
          onSelectTab={(id) => reg.selectDocument(host.id, id)}
          onCloseTab={(id) => reg.closeDocument(id)}
          onCloseAllHostTabs={() => reg.closeHostDocuments(host.id)}
          onCancelPending={vi.fn()}
          onDismissError={vi.fn()}
          onBrowseFiles={vi.fn()}
          onBufferChange={(id, next, undoRedo) => reg.updateEditableBuffer(id, next, undoRedo)}
        />
      );
    }

    render(
      <ReadOnlyEditorProvider>
        <RealPanelHarness />
      </ReadOnlyEditorProvider>,
    );

    let tabAId = '';
    let tabBId = '';
    await act(async () => {
      tabAId = trackDoc((await regApi.openEditableDocument(sessionHost1, '/home/deploy/a.conf'))!.id);
      tabBId = trackDoc((await regApi.openEditableDocument(sessionHost1, '/home/deploy/b.conf'))!.id);
      regApi.selectDocument(host.id, tabAId);
    });

    vi.useRealTimers();
    await screen.findByTestId('monaco-viewer-surface');
    vi.useFakeTimers({ shouldAdvanceTime: false });

    const modelA = monaco.editor.getModel(opaqueReadOnlyModelUri(tabAId)) as unknown as ReturnType<
      typeof mockMonaco.createModel
    >;
    act(() => {
      modelA.simulateUserEdit('A_base\0evil');
    });

    fireEvent.click(screen.getByRole('tab', { name: /b\.conf/i }));

    const tabAAfter = regApi.documents.find((d) => d.id === tabAId)!;
    const tabBAfter = regApi.documents.find((d) => d.id === tabBId)!;
    const modelB = monaco.editor.getModel(opaqueReadOnlyModelUri(tabBId))!;

    expect(modelA.getValue()).toBe('A_base\n');
    expect(tabAAfter.draftText).toBe('A_base\n');
    expect(tabAAfter.dirty).toBe(false);
    expect(getModelValueLf(modelB)).toBe('B_base\n');
    expect(tabBAfter.draftText).toBe('B_base\n');
    expect(tabBAfter.dirty).toBe(false);
    expect(tabBAfter.bufferGeneration).toBe(0);

    // Late timer flush must not disturb Tab B
    act(() => {
      vi.runAllTimers();
    });
    expect(regApi.documents.find((d) => d.id === tabBId)!.draftText).toBe('B_base\n');
    expect(regApi.documents.find((d) => d.id === tabBId)!.bufferGeneration).toBe(0);
  });

  it('R1.4B & R1.4C & destination state: isolates pending sanitize and compaction across clean and previously-dirty Diff/Viewer switches without resurrecting invalid frames', () => {
    const docA = trackDoc('r1-san-a');
    const docB = trackDoc('r1-san-b');
    const compA = trackDoc('r1-comp-a');
    const compB = trackDoc('r1-comp-b');

    const store: Record<string, { base: string; draft: string; dirty: boolean; gen: number }> = {
      [docA]: { base: 'A_base\n', draft: 'A_base\n', dirty: false, gen: 1 },
      [docB]: { base: 'B_base\n', draft: 'B_local_dirty\n', dirty: true, gen: 4 },
    };

    const diffRef = createRef<MonacoDiffHandle>();
    function DiffSwitch({ activeId }: { activeId: string }) {
      return (
        <MonacoDiffSurface
          mode="live"
          documentId={activeId}
          originalText={store[activeId]!.base}
          modifiedText={store[activeId]!.draft}
          languageId="plaintext"
          fontSize={13}
          wordWrap="off"
          ariaLabel="Diff Switch"
          diffRef={diffRef}
          editable={true}
          modelRevision={1}
          onContentChange={(nextLf) => {
            store[activeId]!.draft = nextLf;
            store[activeId]!.dirty = nextLf !== store[activeId]!.base;
            store[activeId]!.gen += 1;
          }}
        />
      );
    }

    // Seed B's model with an independent dirty edit and undo step first
    const view = render(<DiffSwitch activeId={docB} />);
    const modB = mockMonaco.state.boundDiffModel!.modified;
    act(() => {
      modB.simulateUserEdit('B_local_dirty_2\n');
    });
    expect(store[docB]!.draft).toBe('B_local_dirty_2\n');
    const genBBefore = store[docB]!.gen;

    // Switch to A, perform invalid edit followed immediately by valid edit, then switch back to B in same turn
    view.rerender(<DiffSwitch activeId={docA} />);
    const modA = mockMonaco.state.boundDiffModel!.modified;
    act(() => {
      modA.simulateUserEdit('A_base\0taint');
      modA.simulateUserEdit('A_sanitized_valid\n');
    });

    view.rerender(<DiffSwitch activeId={docB} />);
    // Tab A settled cleanly under A without overwriting dirty Tab B!
    expect(store[docA]!.draft).toBe('A_sanitized_valid\n');
    expect(store[docA]!.dirty).toBe(true);
    expect(modA.getValue()).toBe('A_sanitized_valid\n');
    expect(store[docB]!.draft).toBe('B_local_dirty_2\n');
    expect(store[docB]!.dirty).toBe(true);
    expect(store[docB]!.gen).toBe(genBBefore);
    expect(modB.getValue()).toBe('B_local_dirty_2\n');

    // Undo on B still restores B's prior dirty frame cleanly
    act(() => {
      expect(diffRef.current?.undo()).toBe(true);
    });
    expect(store[docB]!.draft).toBe('B_local_dirty\n');

    // Switch back to A -> Undo restores A_base (never A_base\0taint!), Redo restores A_sanitized_valid
    view.rerender(<DiffSwitch activeId={docA} />);
    act(() => {
      expect(diffRef.current?.undo()).toBe(true);
    });
    expect(diffRef.current?.getValueLf()).toBe('A_base\n');
    expect(diffRef.current?.getValueLf()).not.toContain('\0');
    act(() => {
      expect(diffRef.current?.redo()).toBe(true);
    });
    expect(diffRef.current?.getValueLf()).toBe('A_sanitized_valid\n');
    view.unmount();

    // R1.4C: pending compaction on compA -> switch to clean compB
    const compStore: Record<string, { draft: string; gen: number }> = {
      [compA]: { draft: 'compA\n', gen: 1 },
      [compB]: { draft: 'compB\n', gen: 1 },
    };
    const compactedDocs: string[] = [];
    function CompSwitch({ activeId }: { activeId: string }) {
      return (
        <MonacoViewerSurface
          documentId={activeId}
          text={compStore[activeId]!.draft}
          languageId="plaintext"
          fontSize={13}
          wordWrap="off"
          ariaLabel="Compaction Switch"
          editable={true}
          modelRevision={1}
          onContentChange={(v) => {
            compStore[activeId]!.draft = v;
            compStore[activeId]!.gen += 1;
          }}
          onUndoHistoryCompacted={() => compactedDocs.push(activeId)}
        />
      );
    }

    const cv = render(<CompSwitch activeId={compA} />);
    const mCompA = mockMonaco.state.boundCodeModel!;
    act(() => {
      const chunk1M = 'a'.repeat(1_100_000);
      for (let k = 1; k <= 4; k += 1) {
        mCompA.simulateUserEdit(`${chunk1M}-${k}`, `${chunk1M}-${k}`);
      }
    });
    cv.rerender(<CompSwitch activeId={compB} />);
    expect(compStore[compB]!.draft).toBe('compB\n');
    expect(compStore[compB]!.gen).toBe(1);
    expect(compactedDocs).toEqual([compA]);
    expect(mCompA.canUndo()).toBe(false);
    cv.unmount();
  });

  it('R1.4D positive: preserves LF<->CRLF and BOM<->no-BOM encoding contracts & near-limit dual caps (1 MiB remote / 1.5 MiB local)', () => {
    const lfDoc = trackDoc('r1-enc-lf');
    const crlfDoc = trackDoc('r1-enc-crlf');
    const noBomDoc = trackDoc('r1-enc-nobom');
    const bomDoc = trackDoc('r1-enc-bom');

    // Verify dual limits remain unchanged (1 MiB save vs 1.5 MiB local hold)
    const justOverRemote = 'x'.repeat(1_048_577);
    const vRemote = validateEditableText(justOverRemote, 'lf', false);
    expect(vRemote.canSave).toBe(false);
    expect(vRemote.canHoldLocally).toBe(true);
    const justOverLocal = 'x'.repeat(1_572_865);
    expect(validateEditableText(justOverLocal, 'lf', false).canHoldLocally).toBe(false);

    // 1. LF (1,568,000 B valid in LF, invalid in CRLF) -> CRLF switch must preserve LF content
    const validLfLarge = '123456789012345\n'.repeat(98_000);
    const rej1: string[] = [];
    const encView = render(
      <MonacoViewerSurface
        documentId={lfDoc}
        text={'lf_base\n'}
        languageId="plaintext"
        fontSize={13}
        wordWrap="off"
        ariaLabel="Enc"
        editable={true}
        modelRevision={1}
        newline="lf"
        bom={false}
        onBufferGuardRejected={(r) => rej1.push(r)}
      />,
    );
    const mLf = mockMonaco.state.boundCodeModel!;
    act(() => {
      mLf.simulateUserEdit('lf_base\0bad');
      mLf.simulateUserEdit(validLfLarge);
    });
    encView.rerender(
      <MonacoViewerSurface
        documentId={crlfDoc}
        text={'crlf_base\n'}
        languageId="plaintext"
        fontSize={13}
        wordWrap="off"
        ariaLabel="Enc"
        editable={false}
        modelRevision={1}
        newline="crLf"
        bom={false}
        onBufferGuardRejected={(r) => rej1.push(r)}
      />,
    );
    expect(mLf.getValue().length).toBe(1_568_000);
    expect(rej1).toHaveLength(0);

    // 2. CRLF invalid oversize (valid only under LF, exceeds 1.5 MiB under CRLF) -> LF switch must still revert under CRLF
    encView.rerender(
      <MonacoViewerSurface
        documentId={crlfDoc}
        text={'crlf_base\n'}
        languageId="plaintext"
        fontSize={13}
        wordWrap="off"
        ariaLabel="Enc"
        editable={true}
        modelRevision={1}
        newline="crLf"
        bom={false}
        onBufferGuardRejected={(r) => rej1.push(r)}
      />,
    );
    const mCrlf = mockMonaco.state.boundCodeModel!;
    act(() => {
      mCrlf.simulateUserEdit(validLfLarge); // 1,666,000 B under CRLF > 1,572,864 B!
    });
    encView.rerender(
      <MonacoViewerSurface
        documentId={lfDoc}
        text={validLfLarge}
        languageId="plaintext"
        fontSize={13}
        wordWrap="off"
        ariaLabel="Enc"
        editable={true}
        modelRevision={1}
        newline="lf"
        bom={false}
        onBufferGuardRejected={(r) => rej1.push(r)}
      />,
    );
    expect(mCrlf.getValue()).toBe('crlf_base\n');
    expect(rej1).toHaveLength(1);
    encView.unmount();

    // 3. no-BOM (1,572,862 B valid) -> BOM (+3 = 1,572,865 B > cap) preserves no-BOM, and BOM invalid (+3 > cap) -> no-BOM reverts
    const nearCapNoBom = 'z'.repeat(1_572_862);
    const rej2: string[] = [];
    const bomView = render(
      <MonacoViewerSurface
        documentId={noBomDoc}
        text={'nb_base\n'}
        languageId="plaintext"
        fontSize={13}
        wordWrap="off"
        ariaLabel="BOM Switch"
        editable={true}
        modelRevision={1}
        newline="lf"
        bom={false}
        onBufferGuardRejected={(r) => rej2.push(r)}
      />,
    );
    const mNoBom = mockMonaco.state.boundCodeModel!;
    act(() => {
      mNoBom.simulateUserEdit('nb_base\0taint');
      mNoBom.simulateUserEdit(nearCapNoBom);
    });
    bomView.rerender(
      <MonacoViewerSurface
        documentId={bomDoc}
        text={'bom_base\n'}
        languageId="plaintext"
        fontSize={13}
        wordWrap="off"
        ariaLabel="BOM Switch"
        editable={true}
        modelRevision={1}
        newline="lf"
        bom={true}
        onBufferGuardRejected={(r) => rej2.push(r)}
      />,
    );
    expect(mNoBom.getValue().length).toBe(1_572_862);
    expect(rej2).toHaveLength(0);

    const mBom = mockMonaco.state.boundCodeModel!;
    act(() => {
      mBom.simulateUserEdit(nearCapNoBom); // +3 BOM bytes = 1,572,865 B -> invalid under bom=true!
    });
    bomView.rerender(
      <MonacoViewerSurface
        documentId={noBomDoc}
        text={nearCapNoBom}
        languageId="plaintext"
        fontSize={13}
        wordWrap="off"
        ariaLabel="BOM Switch"
        editable={true}
        modelRevision={1}
        newline="lf"
        bom={false}
        onBufferGuardRejected={(r) => rej2.push(r)}
      />,
    );
    expect(mBom.getValue()).toBe('bom_base\n');
    expect(rej2).toHaveLength(1);
    bomView.unmount();
  });

  it('covers Editor<->Diff switches, rapid A->B->A, multi-hop A->B->C->A, alternating sequences, modelRevision, StrictMode, and reverse effect order', () => {
    const dA = trackDoc('r1-hop-a');
    const dB = trackDoc('r1-hop-b');
    const dC = trackDoc('r1-hop-c');
    const drafts: Record<string, string> = { [dA]: 'baseA\n', [dB]: 'baseB\n', [dC]: 'baseC\n' };
    const calls: Array<{ id: string; text: string }> = [];

    function MultiSurface({
      surface,
      docId,
    }: {
      surface: 'editor' | 'diff';
      docId: string;
    }) {
      return surface === 'editor' ? (
        <MonacoViewerSurface
          documentId={docId}
          text={drafts[docId]!}
          languageId="plaintext"
          fontSize={13}
          wordWrap="off"
          ariaLabel="Hop Editor"
          editable={true}
          modelRevision={1}
          onContentChange={(v) => {
            drafts[docId] = v;
            calls.push({ id: docId, text: v });
          }}
        />
      ) : (
        <MonacoDiffSurface
          mode="live"
          documentId={docId}
          originalText={`orig-${docId}\n`}
          modifiedText={drafts[docId]!}
          languageId="plaintext"
          fontSize={13}
          wordWrap="off"
          ariaLabel="Hop Diff"
          editable={true}
          modelRevision={1}
          onContentChange={(v) => {
            drafts[docId] = v;
            calls.push({ id: docId, text: v });
          }}
        />
      );
    }

    // Editor A -> Diff B -> Editor C -> Diff A (multi-hop with pending recovery at every hop!)
    const hop = render(
      <StrictMode>
        <MultiSurface surface="editor" docId={dA} />
      </StrictMode>,
    );
    act(() => {
      mockMonaco.state.boundCodeModel!.simulateUserEdit('baseA\0bad');
      mockMonaco.state.boundCodeModel!.simulateUserEdit('A1\n');
      mockMonaco.state.boundCodeModel!.simulateUserEdit('A2\n'); // invalid -> valid -> valid
    });
    hop.rerender(
      <StrictMode>
        <MultiSurface surface="diff" docId={dB} />
      </StrictMode>,
    );
    act(() => {
      mockMonaco.state.boundDiffModel!.modified.simulateUserEdit('baseB\0inv');
    });
    hop.rerender(
      <StrictMode>
        <MultiSurface surface="editor" docId={dC} />
      </StrictMode>,
    );
    act(() => {
      mockMonaco.state.boundCodeModel!.simulateUserEdit('baseC\0bad1');
      mockMonaco.state.boundCodeModel!.simulateUserEdit('C1\n');
      mockMonaco.state.boundCodeModel!.simulateUserEdit('C1\0bad2');
      mockMonaco.state.boundCodeModel!.simulateUserEdit('C2\n'); // invalid->valid->invalid->valid
    });
    // Rapid B -> A cycle back to Diff A
    hop.rerender(
      <StrictMode>
        <MultiSurface surface="diff" docId={dA} />
      </StrictMode>,
    );

    expect(drafts[dA]).toBe('A2\n');
    expect(drafts[dB]).toBe('baseB\n');
    expect(drafts[dC]).toBe('C2\n');
    for (const c of calls) {
      if (c.id === dB) expect(c.text).toBe('baseB\n');
      if (c.id === dA) expect(['A1\n', 'A2\n']).toContain(c.text);
      if (c.id === dC) expect(['C1\n', 'C2\n']).toContain(c.text);
    }
    hop.unmount();

    // Direct reverse-order test on attachCodeEditorGuard: prepareAuthoritativeModel(B) BEFORE updateCallbacks(B)
    const revA = trackDoc('r1-revorder-a');
    const revB = trackDoc('r1-revorder-b');
    const hostEl = document.createElement('div');
    const codeEd = monaco.editor.create(hostEl);
    const cbCallsA: string[] = [];
    const cbCallsB: string[] = [];
    const cbCtxA = {
      documentId: revA,
      editable: true,
      newline: 'lf' as const,
      bom: false,
      onContentChange: (v: string) => cbCallsA.push(v),
    };
    const cbCtxB = {
      documentId: revB,
      editable: true,
      newline: 'crLf' as const,
      bom: true,
      onContentChange: (v: string) => cbCallsB.push(v),
    };
    const guard = attachCodeEditorGuard(codeEd, hostEl, cbCtxA);
    const prepA = guard.prepareAuthoritativeModel({
      documentId: revA,
      text: 'startA\n',
      languageId: 'plaintext',
      modelRevision: 1,
      editable: true,
      newline: 'lf',
      bom: false,
    });
    codeEd.setModel(prepA.model);
    act(() => {
      (prepA.model as unknown as ReturnType<typeof mockMonaco.createModel>).simulateUserEdit(
        'startA\0evil',
      );
    });
    // Intentionally invoke prepareAuthoritativeModel(B) FIRST, then updateCallbacks(B) SECOND!
    const prepB = guard.prepareAuthoritativeModel({
      documentId: revB,
      text: 'startB\n',
      languageId: 'plaintext',
      modelRevision: 1,
      editable: true,
      newline: 'crLf',
      bom: true,
    });
    codeEd.setModel(prepB.model);
    guard.updateCallbacks(cbCtxB);

    expect(getModelValueLf(prepA.model)).toBe('startA\n');
    expect(getModelValueLf(prepB.model)).toBe('startB\n');
    expect(cbCallsA).toEqual(['startA\n']);
    expect(cbCallsB).toEqual([]);
    guard.dispose();
    codeEd.dispose();
  });

  it('enforces cross-host switching, session retirement, and close freeze isolation in real ReadOnlyEditorProvider + ReadOnlyEditorPanel', async () => {
    const h1Doc = makeRemoteDoc('srv-h1', sessionHost1, '/home/deploy/h1.conf', 'H1_clean\n', 'lf');
    const h2Doc = makeRemoteDoc('srv-h2', sessionHost2, '/etc/app/h2.conf', 'H2_clean\n', 'crLf');
    vi.mocked(filesApi.openText).mockImplementation(async (s) =>
      s.hostId === host.id ? h1Doc : h2Doc,
    );

    let regApi!: ReturnType<typeof useReadOnlyEditor>;
    function CrossHostHarness({ selectedHostId }: { selectedHostId: string }) {
      const reg = useReadOnlyEditor();
      regApi = reg;
      useEffect(() => {
        reg.registerHost(host.id);
        reg.registerHost('host-2');
        reg.syncHostConnection(host.id, true, sessionHost1.hostSessionId, sessionHost1.id, 1);
        reg.syncHostConnection('host-2', true, sessionHost2.hostSessionId, sessionHost2.id, 1);
      }, [reg]);

      const tabs = reg.documents.filter((d) => d.hostId === selectedHostId);
      const activeId = reg.activeByHost[selectedHostId] ?? tabs[0]?.id ?? null;
      const activeTab = tabs.find((d) => d.id === activeId) ?? null;

      return (
        <ReadOnlyEditorPanel
          hostDisplayName={selectedHostId}
          hostConnected={true}
          tabs={tabs}
          totalOpenCount={reg.documents.length}
          activeTab={activeTab}
          pendingOpens={reg.pendingOpens}
          error={null}
          onSelectTab={(id) => reg.selectDocument(selectedHostId, id)}
          onCloseTab={(id) => reg.closeDocument(id)}
          onCloseAllHostTabs={() => reg.closeHostDocuments(selectedHostId)}
          onCancelPending={vi.fn()}
          onDismissError={vi.fn()}
          onBrowseFiles={vi.fn()}
          onBufferChange={(id, next, undoRedo) => reg.updateEditableBuffer(id, next, undoRedo)}
        />
      );
    }

    const view = render(
      <ReadOnlyEditorProvider>
        <CrossHostHarness selectedHostId={host.id} />
      </ReadOnlyEditorProvider>,
    );

    let idH1 = '';
    let idH2 = '';
    await act(async () => {
      idH1 = trackDoc((await regApi.openEditableDocument(sessionHost1, '/home/deploy/h1.conf'))!.id);
      idH2 = trackDoc((await regApi.openEditableDocument(sessionHost2, '/etc/app/h2.conf'))!.id);
    });

    vi.useRealTimers();
    await screen.findByTestId('monaco-viewer-surface');
    vi.useFakeTimers({ shouldAdvanceTime: false });

    const mH1 = monaco.editor.getModel(opaqueReadOnlyModelUri(idH1)) as unknown as ReturnType<
      typeof mockMonaco.createModel
    >;
    act(() => {
      mH1.simulateUserEdit('H1_clean\0bad');
    });

    // Switch host view Host 1 -> Host 2 in same turn
    view.rerender(
      <ReadOnlyEditorProvider>
        <CrossHostHarness selectedHostId="host-2" />
      </ReadOnlyEditorProvider>,
    );
    expect(mH1.getValue()).toBe('H1_clean\n');
    expect(peekRetainedDocumentMetadata(idH1)?.pendingInvalidRecovery).toBeNull();
    expect(regApi.documents.find((d) => d.id === idH2)!.draftText).toBe('H2_clean\n');

    // Verify close freeze & session retirement settle silently without bypassing admission freeze
    const mH2 = monaco.editor.getModel(opaqueReadOnlyModelUri(idH2)) as unknown as ReturnType<
      typeof mockMonaco.createModel
    >;
    act(() => {
      mH2.simulateUserEdit('H2_clean\0frozen');
      regApi.setCloseAdmissionFrozen(true);
    });
    expect(mH2.getValue()).toBe('H2_clean\n');
    expect(regApi.documents.find((d) => d.id === idH2)!.draftText).toBe('H2_clean\n');

    act(() => {
      regApi.setCloseAdmissionFrozen(false);
    });
    act(() => {
      mH2.simulateUserEdit('H2_clean\0retired');
      regApi.syncHostConnection('host-2', false, null, null, 2);
    });
    expect(mH2.getValue()).toBe('H2_clean\n');
    expect(regApi.documents.find((d) => d.id === idH2)!.disconnected).toBe(true);
    expect(regApi.documents.find((d) => d.id === idH2)!.draftText).toBe('H2_clean\n');
  });
});
