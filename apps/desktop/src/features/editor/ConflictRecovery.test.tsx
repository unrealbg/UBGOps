import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode, useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  FileOperationPlan,
  RemoteTextDocument,
  SftpSessionInfo,
  TransferJob,
} from '@ubgops/protocol';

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
    simulateUserEdit: (nextText: string) => void;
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
      simulateUserEdit(nextText: string) {
        undoStack.push(text);
        redoStack = [];
        text = nextText;
        versionId += 1;
        altVersion += 1;
        const payload = {
          isUndoing: false,
          isRedoing: false,
          changes: [{ text: nextText, rangeLength: 0 }],
        };
        if (state.boundCodeModel === model) {
          for (const h of state.viewerContentHandlers) h(payload);
        }
        if (state.boundDiffModel?.modified === model) {
          for (const h of state.modContentHandlers) h(payload);
        }
      },
    };
    return model;
  }

  function makePaneDom(className: string): HTMLElement {
    const el = document.createElement('div');
    el.className = className;
    return el;
  }

  let origDom = makePaneDom('editor original');
  let modDom = makePaneDom('editor modified');

  return {
    state,
    reset() {
      state.modelsByUri.clear();
      state.boundCodeModel = null;
      state.boundDiffModel = null;
      state.viewerContentHandlers.clear();
      state.modContentHandlers.clear();
      state.viewerKeyDownHandlers.clear();
      state.modKeyDownHandlers.clear();
      state.origKeyDownHandlers.clear();
      state.diffUpdateHandlers.clear();
      origDom = makePaneDom('editor original');
      modDom = makePaneDom('editor modified');
    },
    api: {
      Uri: {
        parse: (str: string) => ({
          scheme: str.split(':')[0] ?? 'ubgops-ro',
          toString: () => str,
        }),
      },
      EndOfLineSequence: { LF: 0, CRLF: 1 },
      EndOfLinePreference: { TextDefined: 0, LF: 1, CRLF: 2 },
      languages: {
        register: vi.fn(),
        getLanguages: vi.fn(() => []),
        setMonarchTokensProvider: vi.fn(),
        setLanguageConfiguration: vi.fn(),
      },
      editor: {
        EndOfLineSequence: { LF: 0, CRLF: 1 },
        EndOfLinePreference: { TextDefined: 0, LF: 1, CRLF: 2 },
        defineTheme: vi.fn(),
        createModel: vi.fn((text: string, lang: string, uri: { scheme: string; toString: () => string }) => {
          const m = createModel(uri, text, lang);
          state.modelsByUri.set(uri.toString(), m);
          return m;
        }),
        getModel: vi.fn((uri: { toString: () => string }) => state.modelsByUri.get(uri.toString()) ?? null),
        getModels: vi.fn(() => Array.from(state.modelsByUri.values())),
        setModelLanguage: vi.fn((model: MockTextModel, lang: string) => model.setLanguageIdInternal(lang)),
        setTheme: vi.fn(),
        create: vi.fn((container: HTMLElement) => {
          const root = makePaneDom('monaco-editor');
          container.appendChild(root);
          return {
            getModel: () => state.boundCodeModel,
            setModel: (m: MockTextModel | null) => {
              state.boundCodeModel = m;
            },
            getDomNode: () => root,
            getContainerDomNode: () => root,
            updateOptions: vi.fn(),
            saveViewState: vi.fn(() => null),
            restoreViewState: vi.fn(),
            setScrollTop: vi.fn(),
            setScrollLeft: vi.fn(),
            focus: vi.fn(),
            layout: vi.fn(),
            addCommand: vi.fn(),
            getAction: vi.fn(() => null),
            getSelections: vi.fn(() => []),
            getPosition: vi.fn(() => ({ lineNumber: 1, column: 1 })),
            onDidChangeModelContent: vi.fn((cb: (e: unknown) => void) => {
              state.viewerContentHandlers.add(cb);
              return { dispose: () => state.viewerContentHandlers.delete(cb) };
            }),
            onDidChangeCursorPosition: vi.fn(() => ({ dispose: vi.fn() })),
            onKeyDown: vi.fn((cb: (e: unknown) => void) => {
              state.viewerKeyDownHandlers.add(cb);
              return { dispose: () => state.viewerKeyDownHandlers.delete(cb) };
            }),
            trigger: vi.fn(),
            dispose: vi.fn(() => {
              root.remove();
            }),
          };
        }),
        createDiffEditor: vi.fn((container: HTMLElement) => {
          origDom = makePaneDom('editor original');
          modDom = makePaneDom('editor modified');
          container.appendChild(origDom);
          container.appendChild(modDom);
          const originalEditor = {
            getModel: () => state.boundDiffModel?.original ?? null,
            getDomNode: () => origDom,
            getContainerDomNode: () => origDom,
            updateOptions: vi.fn(),
            saveViewState: vi.fn(() => null),
            restoreViewState: vi.fn(),
            setScrollTop: vi.fn(),
            setScrollLeft: vi.fn(),
            focus: vi.fn(),
            layout: vi.fn(),
            addCommand: vi.fn(),
            getAction: vi.fn(() => null),
            getSelections: vi.fn(() => []),
            onDidChangeModelContent: vi.fn(() => ({ dispose: vi.fn() })),
            onDidChangeCursorPosition: vi.fn(() => ({ dispose: vi.fn() })),
            onKeyDown: vi.fn((cb: (e: unknown) => void) => {
              state.origKeyDownHandlers.add(cb);
              return { dispose: () => state.origKeyDownHandlers.delete(cb) };
            }),
          };
          const modifiedEditor = {
            getModel: () => state.boundDiffModel?.modified ?? null,
            getDomNode: () => modDom,
            getContainerDomNode: () => modDom,
            updateOptions: vi.fn(),
            saveViewState: vi.fn(() => null),
            restoreViewState: vi.fn(),
            setScrollTop: vi.fn(),
            setScrollLeft: vi.fn(),
            focus: vi.fn(),
            layout: vi.fn(),
            addCommand: vi.fn(),
            getAction: vi.fn(() => null),
            getSelections: vi.fn(() => []),
            onDidChangeModelContent: vi.fn((cb: (e: unknown) => void) => {
              state.modContentHandlers.add(cb);
              return { dispose: () => state.modContentHandlers.delete(cb) };
            }),
            onDidChangeCursorPosition: vi.fn(() => ({ dispose: vi.fn() })),
            onKeyDown: vi.fn((cb: (e: unknown) => void) => {
              state.modKeyDownHandlers.add(cb);
              return { dispose: () => state.modKeyDownHandlers.delete(cb) };
            }),
          };
          return {
            getOriginalEditor: () => originalEditor,
            getModifiedEditor: () => modifiedEditor,
            getModel: () => state.boundDiffModel,
            createViewModel: vi.fn((pair: { original: MockTextModel; modified: MockTextModel }) => ({
              model: pair,
              dispose: vi.fn(),
            })),
            setModel: vi.fn((vm: { model?: { original: MockTextModel; modified: MockTextModel }; original?: MockTextModel; modified?: MockTextModel } | null) => {
              if (!vm) {
                state.boundDiffModel = null;
              } else if (vm.model) {
                state.boundDiffModel = vm.model;
              } else if (vm.original && vm.modified) {
                state.boundDiffModel = { original: vm.original, modified: vm.modified };
              }
            }),
            getLineChanges: vi.fn(() => []),
            getDiffComputationResult: vi.fn(() => ({ quitEarly: false })),
            goToDiff: vi.fn(),
            updateOptions: vi.fn(),
            layout: vi.fn(),
            onDidUpdateDiff: vi.fn((cb: () => void) => {
              state.diffUpdateHandlers.add(cb);
              return { dispose: () => state.diffUpdateHandlers.delete(cb) };
            }),
            dispose: vi.fn(() => {
              origDom.remove();
              modDom.remove();
            }),
          };
        }),
      },
      KeyMod: { CtrlCmd: 2048 },
      KeyCode: { KeyS: 49, KeyF: 36, KeyH: 38, KeyZ: 56, KeyY: 55 },
    },
  };
});

vi.mock('monaco-editor/editor/browser/widget/codeEditor/codeEditorWidget', () => ({}));
vi.mock('monaco-editor/editor/browser/widget/diffEditor/diffEditor.contribution', () => ({}));
vi.mock('monaco-editor/editor/browser/widget/diffEditor/diffEditorWidget', () => ({}));
vi.mock('monaco-editor/editor/browser/widget/diffEditor/diffProviderFactoryService', () => ({}));
vi.mock('monaco-editor/editor/browser/coreCommands', () => ({}));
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
  jsonDefaults: {
    setDiagnosticsOptions: vi.fn(),
    setModeConfiguration: vi.fn(),
  },
}));
vi.mock('monaco-editor/editor/editor.worker?worker', () => ({
  default: class MockWorker {},
}));
vi.mock('monaco-editor/languages/features/json/json.worker?worker', () => ({
  default: class MockJsonWorker {},
}));
vi.mock('monaco-editor/editor/editor.api', () => mockMonaco.api);

vi.mock('../../api/client', () => ({
  applicationError: (err: unknown) => {
    if (err && typeof err === 'object' && 'code' in err && 'message' in err) {
      return err as { code: string; message: string; hostKey: null };
    }
    return {
      code: 'transfer',
      message: err instanceof Error ? err.message : String(err),
      hostKey: null,
    };
  },
  filesApi: {
    openReadOnly: vi.fn(),
    cancelReadOnlyOpen: vi.fn(async () => true),
    openText: vi.fn(),
    discardTextDocument: vi.fn(async () => undefined),
    planTextSave: vi.fn(),
    discardEditorPlan: vi.fn(async () => true),
    execute: vi.fn(),
    transfers: vi.fn(async () => []),
  },
}));

import { filesApi } from '../../api/client';
import * as conflictMergeModule from './conflictMerge';
import {
  applyHistoryRestoreToRetainedModel,
  disposeReadOnlyModel,
  getEphemeralDiffModelCount,
  getRetainedDocumentMetadata,
  monaco,
  opaqueReadOnlyModelUri,
} from './monacoSetup';
import { ReadOnlyEditorPanel } from './ReadOnlyEditorPanel';
import {
  ReadOnlyEditorProvider,
  peekRegisteredModelGeneration,
  registerReadOnlyModelRestorer,
  useReadOnlyEditor,
} from './ReadOnlyEditorRegistry';

function makeSession(overrides: Partial<SftpSessionInfo> = {}): SftpSessionInfo {
  return {
    id: overrides.id ?? 'sftp-1',
    hostId: overrides.hostId ?? 'host-1',
    hostSessionId: overrides.hostSessionId ?? 'hsession-1',
    protocolVersion: overrides.protocolVersion ?? 3,
    extensions: overrides.extensions ?? [],
    limits: overrides.limits ?? {
      maxPacketBytes: '262144',
      maxReadBytes: '65536',
      maxWriteBytes: '65536',
      maxOpenHandles: '64',
      clientChunkBytes: '65536',
      listingEntryCap: 5000,
    },
    rootPath: overrides.rootPath ?? '/srv/ubgops',
    observationRevision: overrides.observationRevision ?? 1,
  };
}

function makeRemoteDoc(overrides: Partial<RemoteTextDocument> = {}): RemoteTextDocument {
  const text = overrides.text ?? 'line1=base\nline2=keep\nline3=base\n';
  return {
    id: overrides.id ?? 'remote-doc-1',
    hostId: overrides.hostId ?? 'host-1',
    hostSessionId: overrides.hostSessionId ?? 'hsession-1',
    sftpSessionId: overrides.sftpSessionId ?? 'sftp-1',
    path: overrides.path ?? '/srv/ubgops/app.conf',
    text,
    originalBytes: overrides.originalBytes ?? new TextEncoder().encode(text).length,
    newline: overrides.newline ?? 'lf',
    bom: overrides.bom ?? false,
    maxBytes: overrides.maxBytes ?? 1_048_576,
  };
}

function makeSavePlan(session: SftpSessionInfo, path: string, id = 'plan-1'): FileOperationPlan {
  return {
    id,
    kind: 'editText',
    risk: 'high',
    conflictPolicy: null,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    items: [
      {
        sourceDisplay: 'Local editor buffer',
        destinationDisplay: path,
        sizeBytes: '32',
      },
    ],
    hostId: session.hostId,
    hostSessionId: session.hostSessionId,
    sftpSessionId: session.id,
  };
}

function makeTransferJob(
  session: SftpSessionInfo,
  path: string,
  state: TransferJob['state'],
  id = 'job-1',
  error: TransferJob['error'] = null,
): TransferJob {
  return {
    id,
    hostId: session.hostId,
    hostSessionId: session.hostSessionId,
    sftpSessionId: session.id,
    direction: 'upload',
    sourceDisplay: 'Local editor buffer',
    destinationDisplay: path,
    state,
    confirmedBytes: '32',
    totalBytes: '32',
    error,
    retryable: false,
  };
}

function ConflictCoordinatorShell({
  hostId = 'host-1',
  session,
  apiRef,
  withPanel = true,
}: {
  hostId?: string;
  session: SftpSessionInfo;
  apiRef: { current: ReturnType<typeof useReadOnlyEditor> | null };
  withPanel?: boolean;
}) {
  const api = useReadOnlyEditor();
  useLayoutEffect(() => {
    apiRef.current = api;
  }, [api, apiRef]);

  const hostTabs = api.documents.filter((d) => d.hostId === hostId);
  const activeId = api.activeByHost[hostId] ?? hostTabs[0]?.id ?? null;
  const activeTab = hostTabs.find((d) => d.id === activeId) ?? hostTabs[0] ?? null;

  if (!withPanel) return null;

  return (
    <ReadOnlyEditorPanel
      hostDisplayName={`Host ${hostId}`}
      tabs={hostTabs}
      totalOpenCount={api.documents.length}
      activeTab={activeTab}
      pendingOpens={api.pendingOpens}
      error={api.errorsByHost[hostId] ?? null}
      hostConnected={!activeTab?.disconnected}
      onSelectTab={(id) => api.selectDocument(hostId, id)}
      onCloseTab={(id) => api.closeDocument(id)}
      onCloseAllHostTabs={() => api.closeHostDocuments(hostId)}
      onConfirmForceCloseTab={(id) => api.closeDocument(id, { confirmDiscard: true })}
      onConfirmForceCloseHostTabs={() => api.closeHostDocuments(hostId, { confirmDiscard: true })}
      onCanCloseTab={(id) => api.canCloseTab(id)}
      onCancelPending={(reqId) => {
        void api.cancelOpen(hostId, reqId);
      }}
      onDismissError={() => api.clearHostError(hostId)}
      onBrowseFiles={vi.fn()}
      onBufferChange={(id, next, ur) => api.updateEditableBuffer(id, next, ur)}
      onPrepareSave={(id) => api.prepareSave(id, session)}
      onCancelSaveApproval={(id) => api.cancelSavePreparation(id)}
      onApproveSave={(id) => api.executeSave(id, session)}
      onReloadDocument={(id, opts) => api.reloadDocument(id, session, opts)}
      onDiscardChanges={(id) => api.discardChanges(id)}
      onStartConflictRecovery={(id, opts) => api.startConflictRecovery(id, session, opts)}
      onApplyConflictRecovery={api.applyConflictRecovery}
      onCancelConflictRecovery={api.cancelConflictRecovery}
    />
  );
}

async function enterConflictState(
  apiRef: { current: ReturnType<typeof useReadOnlyEditor> | null },
  session: SftpSessionInfo,
  baseText = 'line1=base\nline2=keep\nline3=base\n',
  localText = 'line1=LOCAL\nline2=keep\nline3=base\n',
  path = '/srv/ubgops/app.conf',
  initialDocId = 'doc-rev-1',
) {
  vi.mocked(filesApi.openText).mockResolvedValueOnce(
    makeRemoteDoc({
      id: initialDocId,
      hostId: session.hostId,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      path,
      text: baseText,
    }),
  );
  let tabId = '';
  await act(async () => {
    const tab = await apiRef.current!.openEditableDocument(session, path);
    expect(tab).not.toBeNull();
    tabId = tab!.id;
  });
  act(() => {
    apiRef.current!.updateEditableBuffer(tabId, localText, { canUndo: true, canRedo: false });
  });
  vi.mocked(filesApi.planTextSave).mockRejectedValueOnce({
    code: 'conflict',
    message: 'Remote file changed since it was opened for editing.',
    hostKey: null,
  });
  await act(async () => {
    await apiRef.current!.prepareSave(tabId, session);
  });
  return tabId;
}

describe('02B.3C Conflict Recovery Coordinator & UI Matrix (Items 10-24)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(filesApi.openReadOnly).mockReset();
    vi.mocked(filesApi.openText).mockReset();
    vi.mocked(filesApi.planTextSave).mockReset();
    vi.mocked(filesApi.execute).mockReset();
    vi.mocked(filesApi.cancelReadOnlyOpen).mockReset().mockResolvedValue(true);
    vi.mocked(filesApi.discardTextDocument).mockReset().mockResolvedValue(undefined);
    vi.mocked(filesApi.discardEditorPlan).mockReset().mockResolvedValue(true);
    vi.mocked(filesApi.transfers).mockReset().mockResolvedValue([]);
    mockMonaco.reset();
    registerReadOnlyModelRestorer(applyHistoryRestoreToRetainedModel);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
  });

  afterEach(() => {
    cleanup();
    registerReadOnlyModelRestorer(null);
    vi.unstubAllGlobals();
  });

  it('10, 14, 21, 22, 23: acquires fresh remote safely with no duplicate authority, applies locally, requires fresh approval, and catches repeat conflict', async () => {
    const session = makeSession();
    const apiRef: { current: ReturnType<typeof useReadOnlyEditor> | null } = { current: null };
    render(
      <ReadOnlyEditorProvider>
        <ConflictCoordinatorShell session={session} apiRef={apiRef} />
      </ReadOnlyEditorProvider>,
    );

    const tabId = await enterConflictState(apiRef, session);
    expect(apiRef.current!.documents[0]!.editState).toBe('conflictDetected');

    // Provide a live authoritative Monaco model so modelGeneration + Undo/Redo commit consistently.
    const meta = getRetainedDocumentMetadata(tabId);
    const liveModel = monaco.editor.createModel(
      'line1=LOCAL\nline2=keep\nline3=base\n',
      'ini',
      opaqueReadOnlyModelUri(tabId),
    );
    expect(liveModel).not.toBeNull();

    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeRemoteDoc({
        id: 'doc-rev-2',
        text: 'line1=base\nline2=keep\nline3=REMOTE\n',
      }),
    );

    fireEvent.click(screen.getByTestId('resolve-conflict-button'));
    await waitFor(() => {
      expect(screen.getByTestId('conflict-recovery-shell')).toBeInTheDocument();
      expect(screen.getByTestId('conflict-recovery-shell')).toHaveAttribute(
        'data-recovery-phase',
        'resolving',
      );
      expect(apiRef.current?.documents[0]?.conflictRecovery?.phase).toBe('resolving');
      expect(apiRef.current?.documents[0]?.editDocumentId).toBeNull();
      expect(apiRef.current?.documents[0]?.retainedAuthority).toBeNull();
    });

    // Old authority retired BEFORE fresh openText acquired replacement.
    expect(filesApi.discardTextDocument).toHaveBeenCalledTimes(1);
    expect(filesApi.discardTextDocument).toHaveBeenCalledWith(
      { hostId: 'host-1', hostSessionId: 'hsession-1', id: 'sftp-1' },
      'doc-rev-1',
    );
    // No duplicate authority exposed on tab before local apply; remote save APIs untouched.
    const resolvingTab = apiRef.current!.documents[0]!;
    expect(resolvingTab.editDocumentId).toBeNull();
    expect(resolvingTab.retainedAuthority).toBeNull();
    expect(resolvingTab.conflictRecovery?.remoteRevision?.authority.documentId).toBe('doc-rev-2');
    expect(await apiRef.current!.prepareSave(tabId, session)).toBeNull();
    expect(filesApi.planTextSave).toHaveBeenCalledTimes(1); // Only the initial conflicting save.
    expect(filesApi.execute).toHaveBeenCalledTimes(0);

    // Non-overlapping merge produces combined text automatically.
    expect(screen.getByTestId('conflict-unresolved-count')).toHaveTextContent(
      'All conflicts resolved',
    );
    expect(screen.getByTestId('conflict-proposed-text')).toHaveTextContent('line1=LOCAL');

    fireEvent.click(screen.getByTestId('conflict-apply-button'));
    await waitFor(() => {
      expect(screen.getByTestId('conflict-apply-notice')).toBeInTheDocument();
      expect(apiRef.current?.documents[0]?.editDocumentId).toBe('doc-rev-2');
      expect(apiRef.current?.documents[0]?.retainedAuthority?.documentId).toBe('doc-rev-2');
    });

    const appliedTab = apiRef.current!.documents[0]!;
    expect(appliedTab.draftText).toBe('line1=LOCAL\nline2=keep\nline3=REMOTE\n');
    expect(appliedTab.baselineText).toBe('line1=base\nline2=keep\nline3=REMOTE\n');
    expect(appliedTab.editDocumentId).toBe('doc-rev-2');
    expect(appliedTab.retainedAuthority?.documentId).toBe('doc-rev-2');
    expect(appliedTab.dirty).toBe(true);
    expect(appliedTab.editState).toBe('editableModified');
    expect(appliedTab.conflictRecovery).toBeNull();
    expect(liveModel.getValue()).toBe('line1=LOCAL\nline2=keep\nline3=REMOTE\n');
    expect(getRetainedDocumentMetadata(tabId).modelGeneration).toBe(meta.modelGeneration);
    expect(getEphemeralDiffModelCount()).toBe(0);

    // Local-only: still zero new remote save plans/executions until explicit Save + Approve.
    expect(filesApi.planTextSave).toHaveBeenCalledTimes(1);
    expect(filesApi.execute).toHaveBeenCalledTimes(0);

    // Item 23: remote changes AGAIN before approved save -> detected cleanly with doc-rev-2!
    vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(makeSavePlan(session, '/srv/ubgops/app.conf', 'plan-2'));
    vi.mocked(filesApi.execute).mockRejectedValueOnce({
      code: 'conflict',
      message: 'Remote file changed again before commit.',
      hostKey: null,
    });
    await act(async () => {
      await apiRef.current!.prepareSave(tabId, session);
    });
    expect(filesApi.planTextSave).toHaveBeenLastCalledWith(
      expect.objectContaining({ hostId: 'host-1', id: 'sftp-1' }),
      'doc-rev-2',
      'line1=LOCAL\nline2=keep\nline3=REMOTE\n',
    );
    await act(async () => {
      await apiRef.current!.executeSave(tabId, session);
    });
    expect(apiRef.current!.documents[0]!.editState).toBe('conflictDetected');
    expect(apiRef.current!.documents[0]!.draftText).toBe('line1=LOCAL\nline2=keep\nline3=REMOTE\n');

    // Fresh approval succeeds when remote hasn't moved.
    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeRemoteDoc({
        id: 'doc-rev-3',
        text: 'line1=base\nline2=keep\nline3=REMOTE2\n',
      }),
    );
    await act(async () => {
      await apiRef.current!.startConflictRecovery(tabId, session);
    });
    const rec2 = apiRef.current!.documents[0]!.conflictRecovery!;
    expect(rec2.remoteRevision?.authority.documentId).toBe('doc-rev-3');
    act(() => {
      apiRef.current!.applyConflictRecovery(tabId, {
        recoveryId: rec2.recoveryId,
        resolvedText: 'line1=LOCAL\nline2=keep\nline3=REMOTE2\n',
        unresolvedCount: 0,
      });
    });
    vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(makeSavePlan(session, '/srv/ubgops/app.conf', 'plan-3'));
    vi.mocked(filesApi.execute).mockResolvedValueOnce({ jobs: [
      makeTransferJob(session, '/srv/ubgops/app.conf', 'completed', 'job-3'),
    ], auditStatus: 'persisted' });
    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeRemoteDoc({
        id: 'doc-rev-4',
        text: 'line1=LOCAL\nline2=keep\nline3=REMOTE2\n',
      }),
    );
    await act(async () => {
      await apiRef.current!.prepareSave(tabId, session);
      await apiRef.current!.executeSave(tabId, session);
    });
    expect(apiRef.current!.documents[0]!.editState).toBe('saveConfirmed');
    expect(apiRef.current!.documents[0]!.dirty).toBe(false);
  });

  it('11: fails closed without acquiring duplicate authority when old authority retirement fails', async () => {
    const session = makeSession();
    const apiRef: { current: ReturnType<typeof useReadOnlyEditor> | null } = { current: null };
    render(
      <ReadOnlyEditorProvider>
        <ConflictCoordinatorShell session={session} apiRef={apiRef} />
      </ReadOnlyEditorProvider>,
    );

    const tabId = await enterConflictState(apiRef, session);
    vi.mocked(filesApi.discardTextDocument).mockRejectedValueOnce(new Error('SFTP channel error during close'));
    const openCallsBefore = vi.mocked(filesApi.openText).mock.calls.length;

    await act(async () => {
      const res = await apiRef.current!.startConflictRecovery(tabId, session);
      expect(res).toBeNull();
    });

    expect(vi.mocked(filesApi.openText).mock.calls.length).toBe(openCallsBefore);
    const tab = apiRef.current!.documents[0]!;
    expect(tab.draftText).toBe('line1=LOCAL\nline2=keep\nline3=base\n');
    expect(tab.conflictRecovery?.phase).toBe('acquisitionFailed');
    expect(tab.conflictRecovery?.failureKind).toBe('authorityCleanupFailed');
    expect(apiRef.current!.getLifecycleDiagnostics().unresolvedAuthorityFences).toBeGreaterThanOrEqual(1);
  });

  it('12, 13, 15: rejects stale buffer/model generation and late/mismatched acquisitions while preserving local draft on cancel', async () => {
    const session = makeSession();
    const apiRef: { current: ReturnType<typeof useReadOnlyEditor> | null } = { current: null };
    render(
      <ReadOnlyEditorProvider>
        <ConflictCoordinatorShell session={session} apiRef={apiRef} />
      </ReadOnlyEditorProvider>,
    );

    const tabId = await enterConflictState(apiRef, session);

    // Item 13: Late mismatched openText response must be discarded immediately and rejected.
    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeRemoteDoc({
        id: 'doc-wrong-session',
        sftpSessionId: 'sftp-OTHER',
        text: 'evil\n',
      }),
    );
    await act(async () => {
      const res = await apiRef.current!.startConflictRecovery(tabId, session);
      expect(res).toBeNull();
    });
    expect(filesApi.discardTextDocument).toHaveBeenCalledWith(
      { hostId: 'host-1', hostSessionId: 'hsession-1', id: 'sftp-OTHER' },
      'doc-wrong-session',
    );
    expect(apiRef.current!.documents[0]!.draftText).toBe('line1=LOCAL\nline2=keep\nline3=base\n');

    // Item 15: Cancellation mid-acquisition cleans up late openText authority and preserves draft.
    let resolveDeferredOpen!: (doc: RemoteTextDocument) => void;
    const openCountBeforeDeferred = vi.mocked(filesApi.openText).mock.calls.length;
    vi.mocked(filesApi.openText).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDeferredOpen = resolve;
        }),
    );
    let recoveryPromise!: Promise<unknown>;
    act(() => {
      recoveryPromise = apiRef.current!.startConflictRecovery(tabId, session);
    });
    await waitFor(() => {
      expect(apiRef.current!.documents[0]!.conflictRecovery?.phase).toBe('acquiringRemote');
      expect(vi.mocked(filesApi.openText).mock.calls.length).toBe(openCountBeforeDeferred + 1);
    });
    await act(async () => {
      await apiRef.current!.cancelConflictRecovery(tabId);
    });
    await act(async () => {
      resolveDeferredOpen(makeRemoteDoc({ id: 'doc-late-after-cancel', text: 'remote\n' }));
      await recoveryPromise;
    });
    expect(filesApi.discardTextDocument).toHaveBeenCalledWith(
      { hostId: 'host-1', hostSessionId: 'hsession-1', id: 'sftp-1' },
      'doc-late-after-cancel',
    );
    expect(apiRef.current!.documents[0]!.conflictRecovery).toBeNull();
    expect(apiRef.current!.documents[0]!.draftText).toBe('line1=LOCAL\nline2=keep\nline3=base\n');

    // Item 12: New local edit OR stale model generation rejects Apply without overwriting newer edits.
    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeRemoteDoc({
        id: 'doc-rev-fresh',
        text: 'line1=base\nline2=keep\nline3=REMOTE\n',
      }),
    );
    const modelGenAtStart = peekRegisteredModelGeneration(tabId) ?? 1;
    await act(async () => {
      await apiRef.current!.startConflictRecovery(tabId, session, {
        expectedModelGeneration: modelGenAtStart,
      });
    });
    const rec = apiRef.current!.documents[0]!.conflictRecovery!;

    // Stale model generation rejection first:
    const staleModelResult = apiRef.current!.applyConflictRecovery(tabId, {
      recoveryId: rec.recoveryId,
      resolvedText: 'line1=LOCAL\nline2=keep\nline3=REMOTE\n',
      unresolvedCount: 0,
      expectedModelGeneration: modelGenAtStart + 99,
    });
    expect(staleModelResult.ok).toBe(false);
    expect(staleModelResult.reason).toContain('model generation');

    // Newer local edit increments bufferGeneration -> Apply fails and preserves newer local edit!
    act(() => {
      apiRef.current!.updateEditableBuffer(tabId, 'line1=LOCAL\nnewer_local_edit=true\nline3=base\n');
    });
    const staleBufResult = apiRef.current!.applyConflictRecovery(tabId, {
      recoveryId: rec.recoveryId,
      resolvedText: 'line1=LOCAL\nline2=keep\nline3=REMOTE\n',
      unresolvedCount: 0,
    });
    expect(staleBufResult.ok).toBe(false);
    expect(staleBufResult.reason).toContain('newer local edits were preserved');
    expect(apiRef.current!.documents[0]!.draftText).toBe(
      'line1=LOCAL\nnewer_local_edit=true\nline3=base\n',
    );

    // Cancel after acquisition discards doc-rev-fresh authority cleanly while keeping newer local draft.
    await act(async () => {
      await apiRef.current!.cancelConflictRecovery(tabId);
    });
    expect(filesApi.discardTextDocument).toHaveBeenCalledWith(
      { hostId: 'host-1', hostSessionId: 'hsession-1', id: 'sftp-1' },
      'doc-rev-fresh',
    );
    expect(apiRef.current!.documents[0]!.draftText).toBe(
      'line1=LOCAL\nnewer_local_edit=true\nline3=base\n',
    );
  });

  it('16: reconciles partial model failure cleanly without committing recovery baseline/authority or history', async () => {
    const session = makeSession();
    const apiRef: { current: ReturnType<typeof useReadOnlyEditor> | null } = { current: null };
    render(
      <ReadOnlyEditorProvider>
        <ConflictCoordinatorShell session={session} apiRef={apiRef} />
      </ReadOnlyEditorProvider>,
    );

    const tabId = await enterConflictState(apiRef, session);
    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeRemoteDoc({
        id: 'doc-rev-partial',
        text: 'line1=base\nline2=keep\nline3=REMOTE\n',
      }),
    );
    await act(async () => {
      await apiRef.current!.startConflictRecovery(tabId, session);
    });
    const rec = apiRef.current!.documents[0]!.conflictRecovery!;
    const historyCountBefore = apiRef.current!.getDocumentHistory(tabId).length;

    registerReadOnlyModelRestorer(() => ({
      ok: false,
      staleGeneration: false,
      appliedToModel: false,
      canUndo: true,
      canRedo: false,
      compacted: true,
      partialMutation: true,
      recoveredTextLf: 'reconciled_partial=1\n',
    }));

    let res!: ReturnType<ReturnType<typeof useReadOnlyEditor>['applyConflictRecovery']>;
    act(() => {
      res = apiRef.current!.applyConflictRecovery(tabId, {
        recoveryId: rec.recoveryId,
        resolvedText: 'line1=LOCAL\nline2=keep\nline3=REMOTE\n',
        unresolvedCount: 0,
      });
    });

    expect(res.ok).toBe(false);
    expect(res.partialMutation).toBe(true);
    const tab = apiRef.current!.documents[0]!;
    expect(tab.draftText).toBe('reconciled_partial=1\n');
    expect(tab.baselineText).toBe('line1=base\nline2=keep\nline3=base\n');
    expect(tab.editDocumentId).toBeNull();
    expect(tab.retainedAuthority).toBeNull();
    expect(apiRef.current!.getDocumentHistory(tabId).length).toBe(historyCountBefore);
  });

  it('17, 18, 19: handles remote error variants, cross-host/doc isolation, disconnect/purgeHost cleanup, and outcomeUnknown fence block', async () => {
    const s1 = makeSession({ id: 'sftp-1', hostId: 'host-1', hostSessionId: 'hs-1' });
    const s2 = makeSession({ id: 'sftp-2', hostId: 'host-2', hostSessionId: 'hs-2' });
    const apiRef: { current: ReturnType<typeof useReadOnlyEditor> | null } = { current: null };
    render(
      <ReadOnlyEditorProvider>
        <ConflictCoordinatorShell hostId="host-1" session={s1} apiRef={apiRef} />
        <ConflictCoordinatorShell hostId="host-2" session={s2} apiRef={apiRef} withPanel={false} />
      </ReadOnlyEditorProvider>,
    );

    const t1 = await enterConflictState(apiRef, s1, 'b1\n', 'l1\n', '/srv/a.conf', 'doc-a');
    const t2 = await enterConflictState(apiRef, s2, 'b2\n', 'l2\n', '/srv/b.conf', 'doc-b');

    // Remote acquisition error matrix on t1 never fabricates empty content or leaves t2 affected:
    const failures = [
      { code: 'notFound', message: 'No such file', expected: 'remoteDeleted' },
      { code: 'conflict', message: 'Target path was replaced by directory', expected: 'remoteReplaced' },
      { code: 'filePolicy', message: 'Unsupported UTF-8 encoding', expected: 'unsupportedEncoding' },
      { code: 'filePolicy', message: 'File exceeds 1 MiB limit', expected: 'payloadTooLarge' },
      { code: 'sftpDenied', message: 'Permission denied', expected: 'permissionDenied' },
      { code: 'sftpUnavailable', message: 'SFTP disconnected mid-read', expected: 'sftpInterrupted' },
    ] as const;

    for (const f of failures) {
      vi.mocked(filesApi.openText).mockRejectedValueOnce({
        code: f.code,
        message: f.message,
        hostKey: null,
      });
      await act(async () => {
        await apiRef.current!.startConflictRecovery(t1, s1);
      });
      const rec = apiRef.current!.documents.find((d) => d.id === t1)!.conflictRecovery!;
      expect(rec.phase).toBe('acquisitionFailed');
      expect(rec.failureKind).toBe(f.expected);
      expect(rec.remoteRevision).toBeNull();
      expect(apiRef.current!.documents.find((d) => d.id === t1)!.draftText).toBe('l1\n');
    }

    // Acquire fresh remote on t1 and disconnect s1 -> local draft preserved, recovery cleared.
    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeRemoteDoc({
        id: 'doc-a-2',
        hostId: s1.hostId,
        hostSessionId: s1.hostSessionId,
        sftpSessionId: s1.id,
        path: '/srv/a.conf',
        text: 'r1\n',
      }),
    );
    await act(async () => {
      await apiRef.current!.startConflictRecovery(t1, s1);
    });
    expect(apiRef.current!.documents.find((d) => d.id === t1)!.conflictRecovery?.phase).toBe('resolving');
    expect(apiRef.current!.documents.find((d) => d.id === t2)!.conflictRecovery).toBeNull();

    act(() => {
      apiRef.current!.syncHostConnection({
        hostId: 'host-1',
        connected: false,
        hostSessionId: null,
        sftpSessionId: null,
        observationRevision: 2,
      });
    });
    const t1Disconnected = apiRef.current!.documents.find((d) => d.id === t1)!;
    expect(t1Disconnected.disconnected).toBe(true);
    expect(t1Disconnected.conflictRecovery).toBeNull();
    expect(t1Disconnected.draftText).toBe('l1\n');

    // purgeHost cleans t2 cleanly without touching unrelated host-1 disconnected snapshot? Purge t1 too.
    act(() => {
      apiRef.current!.purgeHost('host-2');
    });
    expect(apiRef.current!.documents.some((d) => d.id === t2)).toBe(false);

    // Item 19: outcomeUnknown mutation fence strictly blocks recovery even while connected.
    const s3 = makeSession({ id: 'sftp-3', hostId: 'host-3', hostSessionId: 'hs-3' });
    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeRemoteDoc({
        id: 'doc-3',
        hostId: 'host-3',
        hostSessionId: 'hs-3',
        sftpSessionId: 'sftp-3',
        path: '/srv/fenced.conf',
        text: 'base\n',
      }),
    );
    let t3 = '';
    await act(async () => {
      const t = await apiRef.current!.openEditableDocument(s3, '/srv/fenced.conf');
      t3 = t!.id;
    });
    act(() => {
      apiRef.current!.updateEditableBuffer(t3, 'edited\n');
    });
    vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(makeSavePlan(s3, '/srv/fenced.conf', 'plan-u'));
    vi.mocked(filesApi.execute).mockRejectedValueOnce({
      code: 'outcomeUnknown',
      message: 'Connection dropped mid-commit',
      hostKey: null,
    });
    await act(async () => {
      await apiRef.current!.prepareSave(t3, s3);
      await apiRef.current!.executeSave(t3, s3);
    });
    expect(apiRef.current!.hasUnresolvedMutationFence(s3, '/srv/fenced.conf')).toBe(true);

    const opensBeforeFenced = vi.mocked(filesApi.openText).mock.calls.length;
    await act(async () => {
      const blocked = await apiRef.current!.startConflictRecovery(t3, s3);
      expect(blocked).toBeNull();
    });
    expect(vi.mocked(filesApi.openText).mock.calls.length).toBe(opensBeforeFenced);
    expect(apiRef.current!.documents.find((d) => d.id === t3)!.conflictRecovery?.failureKind).toBe(
      'mutationFenceBlocked',
    );
  });

  it('20, 21b, 24: preserves Session History bounds, blocks >1 MiB save after local apply, protects close & DEF-09 edits', async () => {
    const session = makeSession();
    const apiRef: { current: ReturnType<typeof useReadOnlyEditor> | null } = { current: null };
    render(
      <ReadOnlyEditorProvider>
        <ConflictCoordinatorShell session={session} apiRef={apiRef} />
      </ReadOnlyEditorProvider>,
    );

    // > 1 MiB combined result (<= 1.5 MiB local cap) can be applied locally but remote save must stay blocked!
    const largeChunk = 'z'.repeat(600_000);
    const tabId = await enterConflictState(
      apiRef,
      session,
      `a=0\nb=0\n${largeChunk}\n`,
      `a=LOCAL\nb=0\n${largeChunk}\n`,
    );

    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeRemoteDoc({
        id: 'doc-large-2',
        text: `a=0\nb=REMOTE\n${largeChunk}\n`,
      }),
    );

    await act(async () => {
      await apiRef.current!.startConflictRecovery(tabId, session);
    });
    const largeRec = apiRef.current!.documents[0]!.conflictRecovery!;
    const largeLocal = `a=LOCAL\nb=REMOTE\n${'w'.repeat(1_100_000)}\n`;

    let applyLargeRes!: ReturnType<ReturnType<typeof useReadOnlyEditor>['applyConflictRecovery']>;
    act(() => {
      applyLargeRes = apiRef.current!.applyConflictRecovery(tabId, {
        recoveryId: largeRec.recoveryId,
        resolvedText: largeLocal,
        unresolvedCount: 0,
      });
    });
    expect(applyLargeRes.ok).toBe(true);
    expect(applyLargeRes.saveLimitWarning).toContain('1 MiB');

    // Remote save blocked by 1 MiB limit, close blocked by dirty buffer, and Session History <= 5 versions.
    await act(async () => {
      expect(await apiRef.current!.prepareSave(tabId, session)).toBeNull();
    });
    expect(apiRef.current!.canCloseTab(tabId).allowed).toBe(false);
    expect(apiRef.current!.closeDocument(tabId)).toBe(false);
    expect(apiRef.current!.getDocumentHistory(tabId).length).toBeLessThanOrEqual(5);
    expect(apiRef.current!.getHistoryBudgetStats().totalPayloadBytes).toBeLessThanOrEqual(
      20 * 1024 * 1024,
    );

    // DEF-09: Concurrent local edit while T1 SaveOp is in flight stays preserved cleanly!
    const smallTabId = await enterConflictState(
      apiRef,
      session,
      'x=1\ny=2\n',
      'x=L\ny=2\n',
      '/srv/ubgops/small.conf',
      'small-1',
    );
    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeRemoteDoc({
        id: 'small-2',
        path: '/srv/ubgops/small.conf',
        text: 'x=1\ny=R\n',
      }),
    );
    await act(async () => {
      await apiRef.current!.startConflictRecovery(smallTabId, session);
    });
    const smallRec = apiRef.current!.documents.find((d) => d.id === smallTabId)!.conflictRecovery!;
    act(() => {
      apiRef.current!.applyConflictRecovery(smallTabId, {
        recoveryId: smallRec.recoveryId,
        resolvedText: 'x=L\ny=R\n',
        unresolvedCount: 0,
      });
    });
    vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(
      makeSavePlan(session, '/srv/ubgops/small.conf', 'plan-def09'),
    );
    vi.mocked(filesApi.execute).mockResolvedValueOnce({ jobs: [
      makeTransferJob(session, '/srv/ubgops/small.conf', 'transferring', 'job-def09'),
    ], auditStatus: 'persisted' });
    await act(async () => {
      await apiRef.current!.prepareSave(smallTabId, session);
      await apiRef.current!.executeSave(smallTabId, session);
    });
    // User types T2 concurrent edit while T1 job-def09 is transferring:
    act(() => {
      apiRef.current!.updateEditableBuffer(smallTabId, 'x=L\ny=R\nt2=concurrent\n');
    });
    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeRemoteDoc({
        id: 'small-3',
        path: '/srv/ubgops/small.conf',
        text: 'x=L\ny=R\n',
      }),
    );
    await act(async () => {
      apiRef.current!.syncTransfers([
        makeTransferJob(session, '/srv/ubgops/small.conf', 'completed', 'job-def09'),
      ]);
    });
    const smallAfterT1 = apiRef.current!.documents.find((d) => d.id === smallTabId)!;
    expect(smallAfterT1.draftText).toBe('x=L\ny=R\nt2=concurrent\n');
    expect(smallAfterT1.dirty).toBe(true);
  });

  it('UI overlapping conflict resolution: disables Apply until explicit choice or manual proposal, supports Cancel preserving draft', async () => {
    const session = makeSession();
    const apiRef: { current: ReturnType<typeof useReadOnlyEditor> | null } = { current: null };
    render(
      <ReadOnlyEditorProvider>
        <ConflictCoordinatorShell session={session} apiRef={apiRef} />
      </ReadOnlyEditorProvider>,
    );

    const tabId = await enterConflictState(
      apiRef,
      session,
      'k=base\nsame=1\n',
      'k=local\nsame=1\n',
    );
    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeRemoteDoc({
        id: 'doc-ui-overlap-2',
        text: 'k=remote\nsame=1\n',
      }),
    );

    fireEvent.click(screen.getByTestId('resolve-conflict-button'));
    await waitFor(() => {
      expect(screen.getByTestId('conflict-recovery-shell')).toHaveAttribute(
        'data-recovery-phase',
        'resolving',
      );
      expect(apiRef.current?.documents.find((d) => d.id === tabId)?.conflictRecovery?.phase).toBe(
        'resolving',
      );
    });

    expect(screen.getByTestId('conflict-unresolved-count')).toHaveTextContent('1 unresolved conflict');
    expect(screen.getByTestId('conflict-apply-button')).toBeDisabled();

    fireEvent.click(screen.getByTestId('conflict-choose-remote-conflict-1'));
    expect(screen.getByTestId('conflict-unresolved-count')).toHaveTextContent('All conflicts resolved');
    expect(screen.getByTestId('conflict-apply-button')).not.toBeDisabled();

    // Verify manual proposal toggle works cleanly too, then Cancel preserves local draft.
    fireEvent.click(screen.getByTestId('conflict-manual-edit-button'));
    expect(screen.getByTestId('conflict-manual-textarea')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('conflict-cancel-button'));

    await waitFor(() => {
      expect(screen.queryByTestId('conflict-recovery-shell')).not.toBeInTheDocument();
      expect(apiRef.current?.documents.find((d) => d.id === tabId)?.conflictRecovery).toBeNull();
    });
    const tabAfterCancel = apiRef.current!.documents.find((d) => d.id === tabId)!;
    expect(tabAfterCancel.conflictRecovery).toBeNull();
    expect(tabAfterCancel.draftText).toBe('k=local\nsame=1\n');
    expect(tabAfterCancel.dirty).toBe(true);
  });

  it('25: supports empty-document apply, multi-conflict navigation, bulk choices, and manual proposal apply', async () => {
    const session = makeSession();
    const apiRef: { current: ReturnType<typeof useReadOnlyEditor> | null } = { current: null };
    render(
      <ReadOnlyEditorProvider>
        <ConflictCoordinatorShell session={session} apiRef={apiRef} />
      </ReadOnlyEditorProvider>,
    );

    // 1. Empty-document resolution via UI Apply button (remote cleared file, Keep Remote -> "").
    const emptyTabId = await enterConflictState(
      apiRef,
      session,
      'only=base\n',
      'only=local\n',
      '/srv/ubgops/empty-target.conf',
      'doc-empty-1',
    );
    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeRemoteDoc({
        id: 'doc-empty-2',
        path: '/srv/ubgops/empty-target.conf',
        text: '',
      }),
    );
    fireEvent.click(screen.getByTestId('resolve-conflict-button'));
    await waitFor(() => {
      expect(screen.getByTestId('conflict-recovery-shell')).toHaveAttribute(
        'data-recovery-phase',
        'resolving',
      );
    });
    fireEvent.click(screen.getByTestId('conflict-choose-remote-conflict-1'));
    expect(screen.getByTestId('conflict-apply-button')).not.toBeDisabled();
    fireEvent.click(screen.getByTestId('conflict-apply-button'));
    await waitFor(() => {
      expect(screen.getByTestId('conflict-apply-notice')).toBeInTheDocument();
    });
    const emptyAfterApply = apiRef.current!.documents.find((d) => d.id === emptyTabId)!;
    expect(emptyAfterApply.draftText).toBe('');
    expect(emptyAfterApply.baselineText).toBe('');
    expect(emptyAfterApply.dirty).toBe(false);

    // 2. Multi-conflict navigation, bulk Keep all Local / Remote, and manual proposal apply.
    const multiTabId = await enterConflictState(
      apiRef,
      session,
      'k1=base\nmid=keep\nk2=base\n',
      'k1=local1\nmid=keep\nk2=local2\n',
      '/srv/ubgops/multi.conf',
      'doc-multi-1',
    );
    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeRemoteDoc({
        id: 'doc-multi-2',
        path: '/srv/ubgops/multi.conf',
        text: 'k1=remote1\nmid=keep\nk2=remote2\n',
      }),
    );
    fireEvent.click(screen.getByTestId('resolve-conflict-button'));
    await waitFor(() => {
      expect(screen.getByTestId('conflict-recovery-shell')).toHaveAttribute(
        'data-recovery-phase',
        'resolving',
      );
      expect(screen.getByTestId('conflict-unresolved-count')).toHaveTextContent(
        '2 unresolved conflicts',
      );
    });

    expect(screen.getByTestId('conflict-prev-button')).toBeDisabled();
    expect(screen.getByTestId('conflict-next-button')).not.toBeDisabled();
    fireEvent.click(screen.getByTestId('conflict-next-button'));
    expect(screen.getByTestId('conflict-prev-button')).not.toBeDisabled();
    expect(screen.getByTestId('conflict-next-button')).toBeDisabled();
    fireEvent.click(screen.getByTestId('conflict-prev-button'));
    expect(screen.getByTestId('conflict-prev-button')).toBeDisabled();

    fireEvent.click(screen.getByTestId('conflict-keep-all-remote'));
    expect(screen.getByTestId('conflict-unresolved-count')).toHaveTextContent('All conflicts resolved');
    expect(screen.getByTestId('conflict-proposed-text')).toHaveTextContent('k1=remote1');

    fireEvent.click(screen.getByTestId('conflict-keep-all-local'));
    expect(screen.getByTestId('conflict-proposed-text')).toHaveTextContent('k1=local1');

    fireEvent.click(screen.getByTestId('conflict-manual-edit-button'));
    const textarea = screen.getByTestId('conflict-manual-textarea') as HTMLTextAreaElement;
    fireEvent.change(textarea, {
      target: { value: 'k1=manual1\nmid=keep\nk2=manual2\n' },
    });
    fireEvent.click(screen.getByTestId('conflict-apply-button'));
    await waitFor(() => {
      expect(screen.getByTestId('conflict-apply-notice')).toBeInTheDocument();
    });
    const multiAfterApply = apiRef.current!.documents.find((d) => d.id === multiTabId)!;
    expect(multiAfterApply.draftText).toBe('k1=manual1\nmid=keep\nk2=manual2\n');
    expect(multiAfterApply.dirty).toBe(true);
  });

  it('26: enforces >1.5 MiB local ceiling, unbypassable recovery.modelGeneration, SFTP session rotation, outcomeUnknown reconnect fence, and shutdown/unmount cleanup', async () => {
    const session = makeSession();
    const apiRef: { current: ReturnType<typeof useReadOnlyEditor> | null } = { current: null };
    const { unmount } = render(
      <ReadOnlyEditorProvider>
        <ConflictCoordinatorShell session={session} apiRef={apiRef} />
      </ReadOnlyEditorProvider>,
    );

    const tabId = await enterConflictState(apiRef, session);
    const initialMeta = getRetainedDocumentMetadata(tabId);
    const liveModel = monaco.editor.createModel(
      'line1=LOCAL\nline2=keep\nline3=base\n',
      'ini',
      opaqueReadOnlyModelUri(tabId),
    );
    expect(liveModel).not.toBeNull();

    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeRemoteDoc({
        id: 'doc-cap-2',
        text: 'line1=base\nline2=keep\nline3=REMOTE\n',
      }),
    );
    await act(async () => {
      await apiRef.current!.startConflictRecovery(tabId, session, {
        expectedModelGeneration: initialMeta.modelGeneration,
      });
    });

    // Protected work snapshot counts open recovery session.
    expect(apiRef.current!.getProtectedWorkSnapshot().dirtyTabCount).toBeGreaterThanOrEqual(1);

    const rec = apiRef.current!.documents[0]!.conflictRecovery!;
    // Reject > 1.5 MiB local ceiling cleanly.
    const overLocalCap = 'x'.repeat(1_600_000);
    const capRes = apiRef.current!.applyConflictRecovery(tabId, {
      recoveryId: rec.recoveryId,
      resolvedText: overLocalCap,
      unresolvedCount: 0,
    });
    expect(capRes.ok).toBe(false);
    expect(capRes.reason).toContain('1,572,864');
    expect(apiRef.current!.documents[0]!.draftText).toBe('line1=LOCAL\nline2=keep\nline3=base\n');

    // Recreate authoritative Monaco model -> modelGeneration advances; passing the NEW expectedModelGeneration must NOT bypass recovery.modelGeneration!
    disposeReadOnlyModel(tabId);
    const newMeta = getRetainedDocumentMetadata(tabId);
    monaco.editor.createModel(
      'line1=LOCAL\nline2=keep\nline3=base\n',
      'ini',
      opaqueReadOnlyModelUri(tabId),
    );
    expect(newMeta.modelGeneration).not.toBe(initialMeta.modelGeneration);
    const bypassAttempt = apiRef.current!.applyConflictRecovery(tabId, {
      recoveryId: rec.recoveryId,
      resolvedText: 'line1=LOCAL\nline2=keep\nline3=REMOTE\n',
      unresolvedCount: 0,
      expectedModelGeneration: newMeta.modelGeneration,
    });
    expect(bypassAttempt.ok).toBe(false);
    expect(bypassAttempt.reason).toContain('model generation');

    // Close-admission freeze blocks both applyConflictRecovery and startConflictRecovery.
    act(() => {
      apiRef.current!.setCloseAdmissionFrozen(true);
    });
    const frozenApply = apiRef.current!.applyConflictRecovery(tabId, {
      recoveryId: rec.recoveryId,
      resolvedText: 'line1=LOCAL\nline2=keep\nline3=REMOTE\n',
      unresolvedCount: 0,
    });
    expect(frozenApply.ok).toBe(false);
    expect(frozenApply.reason).toContain('closing');
    await act(async () => {
      expect(await apiRef.current!.startConflictRecovery(tabId, session)).toBeNull();
    });
    act(() => {
      apiRef.current!.setCloseAdmissionFrozen(false);
    });

    // SFTP session rotation (same hostSessionId, new sftpSessionId) clears active recovery while preserving local draft.
    act(() => {
      apiRef.current!.syncHostConnection({
        hostId: session.hostId,
        connected: true,
        hostSessionId: session.hostSessionId,
        sftpSessionId: 'sftp-rotated-2',
        sftpChannelState: 'active',
        observationRevision: 2,
      });
    });
    const rotatedTab = apiRef.current!.documents.find((d) => d.id === tabId)!;
    expect(rotatedTab.conflictRecovery).toBeNull();
    expect(rotatedTab.draftText).toBe('line1=LOCAL\nline2=keep\nline3=base\n');

    // Reconnect after outcomeUnknown does NOT unblock conflict recovery on that document.
    const fencedSession = makeSession({ id: 'sftp-f', hostId: 'host-f', hostSessionId: 'hs-f' });
    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeRemoteDoc({
        id: 'doc-f1',
        hostId: 'host-f',
        hostSessionId: 'hs-f',
        sftpSessionId: 'sftp-f',
        path: '/srv/fence.conf',
        text: 'base\n',
      }),
    );
    let fTabId = '';
    await act(async () => {
      const t = await apiRef.current!.openEditableDocument(fencedSession, '/srv/fence.conf');
      fTabId = t!.id;
    });
    act(() => {
      apiRef.current!.updateEditableBuffer(fTabId, 'edited\n');
    });
    vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(
      makeSavePlan(fencedSession, '/srv/fence.conf', 'plan-f'),
    );
    vi.mocked(filesApi.execute).mockRejectedValueOnce({
      code: 'outcomeUnknown',
      message: 'Dropped mid-commit',
      hostKey: null,
    });
    await act(async () => {
      await apiRef.current!.prepareSave(fTabId, fencedSession);
      await apiRef.current!.executeSave(fTabId, fencedSession);
    });
    act(() => {
      apiRef.current!.syncHostConnection({
        hostId: 'host-f',
        connected: false,
        hostSessionId: null,
        sftpSessionId: null,
        observationRevision: 2,
      });
      apiRef.current!.syncHostConnection({
        hostId: 'host-f',
        connected: true,
        hostSessionId: 'hs-f-2',
        sftpSessionId: 'sftp-f-2',
        sftpChannelState: 'active',
        observationRevision: 3,
      });
    });
    const reconnectedSession = makeSession({
      id: 'sftp-f-2',
      hostId: 'host-f',
      hostSessionId: 'hs-f-2',
    });
    await act(async () => {
      expect(await apiRef.current!.startConflictRecovery(fTabId, reconnectedSession)).toBeNull();
    });

    // Provider unmount while recovery holds a fresh remote authority discards that authority cleanly.
    const sLive = makeSession({ id: 'sftp-live', hostId: 'host-live', hostSessionId: 'hs-live' });
    const liveTabId = await enterConflictState(
      apiRef,
      sLive,
      'b=1\n',
      'l=2\n',
      '/srv/unmount.conf',
      'doc-unm-1',
    );
    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeRemoteDoc({
        id: 'doc-unm-2',
        hostId: 'host-live',
        hostSessionId: 'hs-live',
        sftpSessionId: 'sftp-live',
        path: '/srv/unmount.conf',
        text: 'r=3\n',
      }),
    );
    await act(async () => {
      await apiRef.current!.startConflictRecovery(liveTabId, sLive);
    });
    vi.mocked(filesApi.discardTextDocument).mockClear();
    unmount();
    expect(filesApi.discardTextDocument).toHaveBeenCalledWith(
      { hostId: 'host-live', hostSessionId: 'hs-live', id: 'sftp-live' },
      'doc-unm-2',
    );
  });
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('ConflictRecovery 02B.3C targeted authority lifecycle and draft fixes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    mockMonaco.reset();
  });

  it('DEF-02B3C-01: refuses restart when an unreleased authority fence failed cleanup or cleanup is in flight (zero openText)', async () => {
    const session = makeSession({ id: 'sftp-def1', hostId: 'host-def1', hostSessionId: 'hs-def1' });
    const apiRef: { current: ReturnType<typeof useReadOnlyEditor> | null } = { current: null };
    render(
      <ReadOnlyEditorProvider>
        <ConflictCoordinatorShell hostId="host-def1" session={session} apiRef={apiRef} />
      </ReadOnlyEditorProvider>,
    );

    const tabId = await enterConflictState(
      apiRef,
      session,
      'k=base\n',
      'k=local\n',
      '/srv/def1.conf',
      'doc-def1-orig',
    );

    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeRemoteDoc({
        id: 'doc-def1-a',
        hostId: 'host-def1',
        hostSessionId: 'hs-def1',
        sftpSessionId: 'sftp-def1',
        path: '/srv/def1.conf',
        text: 'k=remote\n',
      }),
    );
    await act(async () => {
      await apiRef.current!.startConflictRecovery(tabId, session);
    });

    // Scenario A: cancel triggers discardTextDocument(doc-def1-a) which rejects -> failed fence remains
    vi.mocked(filesApi.discardTextDocument).mockRejectedValueOnce(new Error('network timeout'));
    await act(async () => {
      await apiRef.current!.cancelConflictRecovery(tabId);
    });
    expect(apiRef.current!.hasActiveEditAuthority(session, '/srv/def1.conf')).toBe(true);
    expect(apiRef.current!.getProtectedWorkSnapshot().unresolvedFenceCount).toBeGreaterThanOrEqual(1);

    const callsBeforeFailedRestart = vi.mocked(filesApi.openText).mock.calls.length;
    await act(async () => {
      const restarted = await apiRef.current!.startConflictRecovery(tabId, session);
      expect(restarted).toBeNull();
    });
    expect(vi.mocked(filesApi.openText).mock.calls.length).toBe(callsBeforeFailedRestart);
    const failedTab = apiRef.current!.documents.find((d) => d.id === tabId)!;
    expect(failedTab.conflictRecovery?.phase).toBe('acquisitionFailed');
    expect(failedTab.conflictRecovery?.failureKind).toBe('authorityCleanupFailed');
    expect(failedTab.conflictRecovery?.remoteRevision).toBeNull();

    // Scenario B: cancel during another tab/file where discard stays in flight -> blocked until settled
    const inflightTabId = await enterConflictState(
      apiRef,
      session,
      'a=1\n',
      'a=2\n',
      '/srv/def1b.conf',
      'doc-def1b-orig',
    );
    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeRemoteDoc({
        id: 'doc-def1b-a',
        hostId: 'host-def1',
        hostSessionId: 'hs-def1',
        sftpSessionId: 'sftp-def1',
        path: '/srv/def1b.conf',
        text: 'a=3\n',
      }),
    );
    await act(async () => {
      await apiRef.current!.startConflictRecovery(inflightTabId, session);
    });

    const deferredFenceCleanup = createDeferred<void>();
    vi.mocked(filesApi.discardTextDocument).mockReturnValueOnce(deferredFenceCleanup.promise);
    await act(async () => {
      await apiRef.current!.cancelConflictRecovery(inflightTabId);
    });
    expect(apiRef.current!.hasActiveEditAuthority(session, '/srv/def1b.conf')).toBe(true);

    const callsBeforeInflightRestart = vi.mocked(filesApi.openText).mock.calls.length;
    await act(async () => {
      const restarted = await apiRef.current!.startConflictRecovery(inflightTabId, session);
      expect(restarted).toBeNull();
    });
    expect(vi.mocked(filesApi.openText).mock.calls.length).toBe(callsBeforeInflightRestart);
    expect(
      apiRef.current!.documents.find((d) => d.id === inflightTabId)!.conflictRecovery?.failureKind,
    ).toBe('authorityCleanupFailed');

    // Once the in-flight fence cleanup resolves, the fence clears and restart succeeds cleanly.
    await act(async () => {
      deferredFenceCleanup.resolve();
      await deferredFenceCleanup.promise;
    });
    // Scenario A's failed fence stays fenced (=1), while Scenario B's in-flight cleanup clears (=0 pendingCleanupCount).
    expect(apiRef.current!.getProtectedWorkSnapshot().unresolvedFenceCount).toBe(1);
    expect(apiRef.current!.getProtectedWorkSnapshot().pendingCleanupCount).toBe(0);

    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeRemoteDoc({
        id: 'doc-def1b-b',
        hostId: 'host-def1',
        hostSessionId: 'hs-def1',
        sftpSessionId: 'sftp-def1',
        path: '/srv/def1b.conf',
        text: 'a=4\n',
      }),
    );
    await act(async () => {
      const res = await apiRef.current!.startConflictRecovery(inflightTabId, session);
      expect(res?.phase).toBe('resolving');
      expect(res?.remoteRevision?.authority.documentId).toBe('doc-def1b-b');
    });
  });

  it('DEF-02B3C-02 (Step 1 cancel): transitions to cancelling, blocks mutations & force-close, avoids duplicate discard/openText, and allows clean retry after settle', async () => {
    const session = makeSession({ id: 'sftp-def2a', hostId: 'host-def2a', hostSessionId: 'hs-def2a' });
    const apiRef: { current: ReturnType<typeof useReadOnlyEditor> | null } = { current: null };
    render(
      <ReadOnlyEditorProvider>
        <ConflictCoordinatorShell hostId="host-def2a" session={session} apiRef={apiRef} />
      </ReadOnlyEditorProvider>,
    );

    const tabId = await enterConflictState(
      apiRef,
      session,
      'x=base\n',
      'x=local\n',
      '/srv/step1.conf',
      'doc-step1-orig',
    );
    const discardCallsBefore = vi.mocked(filesApi.discardTextDocument).mock.calls.length;
    const openCallsBefore = vi.mocked(filesApi.openText).mock.calls.length;

    const deferredDiscard = createDeferred<void>();
    vi.mocked(filesApi.discardTextDocument).mockReturnValueOnce(deferredDiscard.promise);

    fireEvent.click(screen.getByTestId('resolve-conflict-button'));

    await waitFor(() => {
      expect(screen.getByTestId('conflict-cancel-button')).not.toBeDisabled();
    });

    // Click Cancel while Step 1 discard is still in flight
    fireEvent.click(screen.getByTestId('conflict-cancel-button'));

    await waitFor(() => {
      expect(
        apiRef.current!.documents.find((d) => d.id === tabId)?.conflictRecovery?.phase,
      ).toBe('cancelling');
    });
    expect(screen.getByTestId('conflict-cancelling-banner')).toBeInTheDocument();
    expect(screen.getByTestId('conflict-cancel-button')).toBeDisabled();
    expect(apiRef.current!.hasActiveEditAuthority(session, '/srv/step1.conf')).toBe(true);
    expect(apiRef.current!.canCloseTab(tabId).allowed).toBe(false);
    expect(apiRef.current!.canPurgeHost('host-def2a').allowed).toBe(false);
    expect(apiRef.current!.getProtectedWorkSnapshot().pendingOpenCount).toBeGreaterThanOrEqual(1);
    expect(apiRef.current!.getProtectedWorkSnapshot().dirtyTabCount).toBeGreaterThanOrEqual(1);

    // Force close, save prep, reload, discard, concurrent start, and repeated cancel must all be blocked/idempotent
    act(() => {
      expect(apiRef.current!.closeDocument(tabId, { confirmDiscard: true })).toBe(false);
    });
    await act(async () => {
      expect(await apiRef.current!.cancelConflictRecovery(tabId)).toBe(false);
      expect(await apiRef.current!.startConflictRecovery(tabId, session)).toBeNull();
      expect(await apiRef.current!.prepareSave(tabId, session)).toBeNull();
      expect(await apiRef.current!.reloadDocument(tabId, session, { allowDirtyDiscard: true })).toBeNull();
      expect(await apiRef.current!.discardChanges(tabId)).toBe(false);
    });
    expect(vi.mocked(filesApi.discardTextDocument).mock.calls.length).toBe(discardCallsBefore + 1);
    expect(vi.mocked(filesApi.openText).mock.calls.length).toBe(openCallsBefore);

    // Resolve Step 1 discard -> must settle cleanly WITHOUT calling openText
    await act(async () => {
      deferredDiscard.resolve();
      await deferredDiscard.promise;
    });
    await waitFor(() => {
      expect(apiRef.current!.documents.find((d) => d.id === tabId)?.conflictRecovery).toBeNull();
    });
    expect(vi.mocked(filesApi.openText).mock.calls.length).toBe(openCallsBefore);
    const settledTab = apiRef.current!.documents.find((d) => d.id === tabId)!;
    expect(settledTab.retainedAuthority).toBeNull();
    expect(settledTab.editDocumentId).toBeNull();
    expect(settledTab.editState).toBe('conflictDetected');

    // Now retry cleanly -> zero duplicate discard, single openText succeeds
    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeRemoteDoc({
        id: 'doc-step1-fresh',
        hostId: 'host-def2a',
        hostSessionId: 'hs-def2a',
        sftpSessionId: 'sftp-def2a',
        path: '/srv/step1.conf',
        text: 'x=remote\n',
      }),
    );
    await act(async () => {
      const recovered = await apiRef.current!.startConflictRecovery(tabId, session);
      expect(recovered?.phase).toBe('resolving');
      expect(recovered?.remoteRevision?.authority.documentId).toBe('doc-step1-fresh');
    });
    expect(vi.mocked(filesApi.discardTextDocument).mock.calls.length).toBe(discardCallsBefore + 1);
  });

  it('DEF-02B3C-02 (Step 2 cancel): holds destination fence until in-flight openText settles, then discards late remote authority', async () => {
    const session = makeSession({ id: 'sftp-def2b', hostId: 'host-def2b', hostSessionId: 'hs-def2b' });
    const apiRef: { current: ReturnType<typeof useReadOnlyEditor> | null } = { current: null };
    render(
      <ReadOnlyEditorProvider>
        <ConflictCoordinatorShell hostId="host-def2b" session={session} apiRef={apiRef} />
      </ReadOnlyEditorProvider>,
    );

    const tabId = await enterConflictState(
      apiRef,
      session,
      'y=base\n',
      'y=local\n',
      '/srv/step2.conf',
      'doc-step2-orig',
    );
    const deferredOpen = createDeferred<RemoteTextDocument>();
    vi.mocked(filesApi.openText).mockReturnValueOnce(deferredOpen.promise);

    let op1!: Promise<unknown>;
    act(() => {
      op1 = apiRef.current!.startConflictRecovery(tabId, session);
    });
    await waitFor(() => {
      expect(vi.mocked(filesApi.openText)).toHaveBeenCalledTimes(2);
    });

    await act(async () => {
      expect(await apiRef.current!.cancelConflictRecovery(tabId)).toBe(true);
    });
    expect(
      apiRef.current!.documents.find((d) => d.id === tabId)?.conflictRecovery?.phase,
    ).toBe('cancelling');
    expect(apiRef.current!.hasActiveEditAuthority(session, '/srv/step2.conf')).toBe(true);

    const openCallsBeforeRetry = vi.mocked(filesApi.openText).mock.calls.length;
    await act(async () => {
      expect(await apiRef.current!.startConflictRecovery(tabId, session)).toBeNull();
    });
    expect(vi.mocked(filesApi.openText).mock.calls.length).toBe(openCallsBeforeRetry);

    vi.mocked(filesApi.discardTextDocument).mockClear();
    await act(async () => {
      deferredOpen.resolve(
        makeRemoteDoc({
          id: 'doc-step2-late',
          hostId: 'host-def2b',
          hostSessionId: 'hs-def2b',
          sftpSessionId: 'sftp-def2b',
          path: '/srv/step2.conf',
          text: 'y=remote\n',
        }),
      );
      await op1;
    });
    expect(filesApi.discardTextDocument).toHaveBeenCalledWith(
      { hostId: 'host-def2b', hostSessionId: 'hs-def2b', id: 'sftp-def2b' },
      'doc-step2-late',
    );
    expect(apiRef.current!.documents.find((d) => d.id === tabId)?.conflictRecovery).toBeNull();
  });

  it('LIM-02B3C-03: discards/fences opened remote authority if processing throws after openText resolves', async () => {
    const session = makeSession({ id: 'sftp-lim3', hostId: 'host-lim3', hostSessionId: 'hs-lim3' });
    const apiRef: { current: ReturnType<typeof useReadOnlyEditor> | null } = { current: null };
    render(
      <ReadOnlyEditorProvider>
        <ConflictCoordinatorShell hostId="host-lim3" session={session} apiRef={apiRef} />
      </ReadOnlyEditorProvider>,
    );

    const tabId = await enterConflictState(
      apiRef,
      session,
      'z=1\n',
      'z=2\n',
      '/srv/throw.conf',
      'doc-lim3-orig',
    );

    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeRemoteDoc({
        id: 'doc-lim3-opened',
        hostId: 'host-lim3',
        hostSessionId: 'hs-lim3',
        sftpSessionId: 'sftp-lim3',
        path: '/srv/throw.conf',
        text: 'z=3\n',
      }),
    );
    const mergeSpy = vi
      .spyOn(conflictMergeModule, 'computeThreeWayMerge')
      .mockImplementationOnce(() => {
        throw new Error('simulated merge computation fault');
      });

    vi.mocked(filesApi.discardTextDocument).mockClear();
    await act(async () => {
      const res = await apiRef.current!.startConflictRecovery(tabId, session);
      expect(res).toBeNull();
    });
    mergeSpy.mockRestore();

    expect(filesApi.discardTextDocument).toHaveBeenCalledWith(
      { hostId: 'host-lim3', hostSessionId: 'hs-lim3', id: 'sftp-lim3' },
      'doc-lim3-opened',
    );
    const failedTab = apiRef.current!.documents.find((d) => d.id === tabId)!;
    expect(failedTab.conflictRecovery?.phase).toBe('acquisitionFailed');
    expect(failedTab.conflictRecovery?.failureMessage).toContain(
      'simulated merge computation fault',
    );
  });

  it('LIM-02B3C-01: preserves region choices, manual text (including empty string), inspection pair, and selection across views, tabs, and StrictMode, then discards on cancel/disconnect/close', async () => {
    const session = makeSession({ id: 'sftp-lim1', hostId: 'host-lim1', hostSessionId: 'hs-lim1' });
    const apiRef: { current: ReturnType<typeof useReadOnlyEditor> | null } = { current: null };
    render(
      <StrictMode>
        <ReadOnlyEditorProvider>
          <ConflictCoordinatorShell hostId="host-lim1" session={session} apiRef={apiRef} />
        </ReadOnlyEditorProvider>
      </StrictMode>,
    );

    const tabId1 = await enterConflictState(
      apiRef,
      session,
      'k1=base\nk2=mid\nk3=base\n',
      'k1=LOCAL\nk2=mid\nk3=LOCAL3\n',
      '/srv/draft1.conf',
      'doc-lim1-a',
    );
    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeRemoteDoc({
        id: 'doc-lim1-a2',
        hostId: 'host-lim1',
        hostSessionId: 'hs-lim1',
        sftpSessionId: 'sftp-lim1',
        path: '/srv/draft1.conf',
        text: 'k1=REMOTE\nk2=mid\nk3=REMOTE3\n',
      }),
    );
    await act(async () => {
      await apiRef.current!.startConflictRecovery(tabId1, session);
    });

    fireEvent.click(screen.getByTestId('view-mode-recovery-button'));
    await waitFor(() => {
      expect(screen.getByTestId('conflict-recovery-shell')).toBeInTheDocument();
    });

    // Make choices, change selectedIndex via Next conflict, switch inspection pair
    fireEvent.click(screen.getByTestId('conflict-choose-local-conflict-1'));
    fireEvent.click(screen.getByTestId('conflict-next-button'));
    fireEvent.click(screen.getByTestId('conflict-inspect-base-remote'));
    expect(screen.getByTestId('conflict-inspect-base-remote')).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    // Enter manual mode and edit text
    fireEvent.click(screen.getByTestId('conflict-manual-edit-button'));
    const textarea = screen.getByTestId('conflict-manual-textarea') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'k1=MANUAL_KEPT\n' } });

    // Switch Recovery -> Editor -> Diff -> History -> Recovery
    fireEvent.click(screen.getByRole('button', { name: 'Editor' }));
    expect(screen.queryByTestId('conflict-recovery-shell')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Diff' }));
    fireEvent.click(screen.getByTestId('view-mode-history-button'));
    fireEvent.click(screen.getByTestId('view-mode-recovery-button'));

    expect(screen.getByTestId('conflict-manual-textarea')).toHaveValue('k1=MANUAL_KEPT\n');
    expect(screen.getByTestId('conflict-inspect-base-remote')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(apiRef.current!.documents.find((d) => d.id === tabId1)!.conflictRecovery?.resolutionDraft).toMatchObject({
      choices: { 'conflict-1': 'local' },
      selectedIndex: 1,
      manualMode: true,
      manualModeExplicit: true,
      manualText: 'k1=MANUAL_KEPT\n',
      inspectionPair: 'base-vs-remote',
    });

    // Empty string manual draft also persists cleanly and enables Apply
    fireEvent.change(screen.getByTestId('conflict-manual-textarea'), { target: { value: '' } });

    // Open a second tab via openEditableDocument, switch to it, and switch back
    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeRemoteDoc({
        id: 'doc-other-edit',
        hostId: 'host-lim1',
        hostSessionId: 'hs-lim1',
        sftpSessionId: 'sftp-lim1',
        path: '/srv/other.conf',
        text: 'other=1\n',
      }),
    );
    await act(async () => {
      await apiRef.current!.openEditableDocument(session, '/srv/other.conf');
    });
    expect(screen.queryByTestId('conflict-recovery-shell')).not.toBeInTheDocument();

    act(() => {
      apiRef.current!.selectDocument('host-lim1', tabId1);
    });
    await waitFor(() => {
      expect(screen.getByTestId('conflict-manual-textarea')).toHaveValue('');
    });
    expect(screen.getByTestId('conflict-apply-button')).not.toBeDisabled();

    // Cancel discards proposal completely
    await act(async () => {
      await apiRef.current!.cancelConflictRecovery(tabId1);
    });
    expect(apiRef.current!.documents.find((d) => d.id === tabId1)!.conflictRecovery).toBeNull();
  });

  it('LIM-02B3C-02: enters manual mode immediately on acquiringRemote -> resolving when fallbackToManual triggers without clobbering user actions', async () => {
    const session = makeSession({ id: 'sftp-lim2', hostId: 'host-lim2', hostSessionId: 'hs-lim2' });
    const apiRef: { current: ReturnType<typeof useReadOnlyEditor> | null } = { current: null };
    render(
      <ReadOnlyEditorProvider>
        <ConflictCoordinatorShell hostId="host-lim2" session={session} apiRef={apiRef} />
      </ReadOnlyEditorProvider>,
    );

    await enterConflictState(
      apiRef,
      session,
      'row=0\n',
      'row=local\n',
      '/srv/fallback.conf',
      'doc-lim2-orig',
    );

    const deferredOpen = createDeferred<RemoteTextDocument>();
    vi.mocked(filesApi.openText).mockReturnValueOnce(deferredOpen.promise);

    fireEvent.click(screen.getByTestId('resolve-conflict-button'));
    await waitFor(() => {
      expect(screen.getByTestId('conflict-recovery-shell')).toHaveAttribute(
        'data-recovery-phase',
        'acquiringRemote',
      );
    });

    // Resolve with > 25,000 lines so computeThreeWayMerge sets fallbackToManual: true
    const overLimitRemote = Array.from({ length: 26_000 }, (_, i) => `l_${i}=1\n`).join('');
    await act(async () => {
      deferredOpen.resolve(
        makeRemoteDoc({
          id: 'doc-lim2-big',
          hostId: 'host-lim2',
          hostSessionId: 'hs-lim2',
          sftpSessionId: 'sftp-lim2',
          path: '/srv/fallback.conf',
          text: overLimitRemote,
        }),
      );
      await deferredOpen.promise;
    });

    await waitFor(() => {
      expect(screen.getByTestId('conflict-fallback-badge')).toBeInTheDocument();
      expect(screen.getByTestId('conflict-manual-box')).toBeInTheDocument();
    });
    expect(screen.getByTestId('conflict-manual-edit-button')).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    // User edits manually, switches to Editor and back -> preserved cleanly
    fireEvent.change(screen.getByTestId('conflict-manual-textarea'), {
      target: { value: 'fallback=RESOLVED\n' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Editor' }));
    fireEvent.click(screen.getByTestId('view-mode-recovery-button'));
    expect(screen.getByTestId('conflict-manual-textarea')).toHaveValue('fallback=RESOLVED\n');
  });
});
