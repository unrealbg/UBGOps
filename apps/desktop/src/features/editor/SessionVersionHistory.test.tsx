import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createRef, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  FileOperationPlan,
  RemoteReadOnlyDocument,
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
    editorOptionsUpdates: [] as unknown[],
    diffOptionsUpdates: [] as unknown[],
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
        if (undoStack.length === 0) return false;
        const prev = undoStack.pop()!;
        redoStack.push(text);
        text = prev;
        versionId += 1;
        altVersion += 1;
        const payload = { isUndoing: true, isRedoing: false, changes: [{ text: prev, rangeLength: 0 }] };
        if (state.boundCodeModel === model) {
          for (const h of state.viewerContentHandlers) h(payload);
        }
        if (state.boundDiffModel?.modified === model) {
          for (const h of state.modContentHandlers) h(payload);
        }
        return true;
      },
      simulateRedo() {
        if (redoStack.length === 0) return false;
        const next = redoStack.pop()!;
        undoStack.push(text);
        text = next;
        versionId += 1;
        altVersion += 1;
        const payload = { isUndoing: false, isRedoing: true, changes: [{ text: next, rangeLength: 0 }] };
        if (state.boundCodeModel === model) {
          for (const h of state.viewerContentHandlers) h(payload);
        }
        if (state.boundDiffModel?.modified === model) {
          for (const h of state.modContentHandlers) h(payload);
        }
        return true;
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
      state.editorOptionsUpdates = [];
      state.diffOptionsUpdates = [];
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
        create: vi.fn((_container: HTMLElement, opts: unknown) => {
          state.editorOptionsUpdates.push(opts);
          return {
            getModel: () => state.boundCodeModel,
            setModel: (m: MockTextModel | null) => {
              state.boundCodeModel = m;
            },
            updateOptions: (o: unknown) => {
              state.editorOptionsUpdates.push(o);
            },
            layout: vi.fn(),
            focus: vi.fn(),
            saveViewState: () => null,
            restoreViewState: vi.fn(),
            setScrollTop: vi.fn(),
            setScrollLeft: vi.fn(),
            getPosition: () => ({ lineNumber: 1, column: 1 }),
            getSelections: () => [],
            getAction: () => ({ run: async () => undefined }),
            trigger: (_src: string, handlerId: string) => {
              if (handlerId === 'undo') return state.boundCodeModel?.simulateUndo() ?? false;
              if (handlerId === 'redo') return state.boundCodeModel?.simulateRedo() ?? false;
              return false;
            },
            onDidChangeModelContent: (fn: (e: unknown) => void) => {
              state.viewerContentHandlers.add(fn);
              return { dispose: () => state.viewerContentHandlers.delete(fn) };
            },
            onDidChangeCursorPosition: () => ({ dispose: () => {} }),
            onKeyDown: (fn: (e: unknown) => void) => {
              state.viewerKeyDownHandlers.add(fn);
              return { dispose: () => state.viewerKeyDownHandlers.delete(fn) };
            },
            dispose: vi.fn(),
          };
        }),
        createDiffEditor: vi.fn((container: HTMLElement, opts: unknown) => {
          state.diffOptionsUpdates.push(opts);
          origDom = makePaneDom('editor original');
          modDom = makePaneDom('editor modified');
          container.appendChild(origDom);
          container.appendChild(modDom);
          const originalEditor = {
            getContainerDomNode: () => origDom,
            getDomNode: () => origDom,
            updateOptions: vi.fn(),
            onKeyDown: (fn: (e: unknown) => void) => {
              state.origKeyDownHandlers.add(fn);
              return { dispose: () => state.origKeyDownHandlers.delete(fn) };
            },
          };
          const modifiedEditor = {
            getContainerDomNode: () => modDom,
            getDomNode: () => modDom,
            getModel: () => state.boundDiffModel?.modified ?? null,
            updateOptions: vi.fn(),
            focus: vi.fn(),
            saveViewState: () => null,
            restoreViewState: vi.fn(),
            setScrollTop: vi.fn(),
            setScrollLeft: vi.fn(),
            getPosition: () => ({ lineNumber: 1, column: 1 }),
            getSelections: () => [],
            getAction: () => ({ run: async () => undefined }),
            trigger: (_src: string, handlerId: string) => {
              if (handlerId === 'undo') return state.boundDiffModel?.modified.simulateUndo() ?? false;
              if (handlerId === 'redo') return state.boundDiffModel?.modified.simulateRedo() ?? false;
              return false;
            },
            onDidChangeModelContent: (fn: (e: unknown) => void) => {
              state.modContentHandlers.add(fn);
              return { dispose: () => state.modContentHandlers.delete(fn) };
            },
            onDidChangeCursorPosition: () => ({ dispose: () => {} }),
            onKeyDown: (fn: (e: unknown) => void) => {
              state.modKeyDownHandlers.add(fn);
              return { dispose: () => state.modKeyDownHandlers.delete(fn) };
            },
          };
          return {
            getOriginalEditor: () => originalEditor,
            getModifiedEditor: () => modifiedEditor,
            getModel: () => state.boundDiffModel,
            createViewModel: (pair: { original: MockTextModel; modified: MockTextModel }) => ({
              model: pair,
              dispose: vi.fn(),
            }),
            setModel: (
              val:
                | { original: MockTextModel; modified: MockTextModel }
                | { model: { original: MockTextModel; modified: MockTextModel } }
                | null,
            ) => {
              if (!val) {
                state.boundDiffModel = null;
                return;
              }
              state.boundDiffModel = 'model' in val ? val.model : val;
              for (const fn of state.diffUpdateHandlers) fn();
            },
            getLineChanges: () => [],
            getDiffComputationResult: () => ({ quitEarly: false }),
            updateOptions: vi.fn((o: unknown) => state.diffOptionsUpdates.push(o)),
            layout: vi.fn(),
            goToDiff: vi.fn(),
            onDidUpdateDiff: (fn: () => void) => {
              state.diffUpdateHandlers.add(fn);
              return { dispose: () => state.diffUpdateHandlers.delete(fn) };
            },
            dispose: () => {
              origDom.remove();
              modDom.remove();
            },
          };
        }),
      },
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

import { filesApi } from '../../api/client';
import {
  applyHistoryRestoreToRetainedModel,
  getEphemeralDiffModelCount,
  getRetainedDocumentMetadata,
  getRetainedMetadataCount,
  getRetainedModelCount,
  monaco,
  opaqueReadOnlyModelUri,
} from './monacoSetup';
import { ReadOnlyEditorPanel } from './ReadOnlyEditorPanel';
import {
  MAX_HISTORY_AGGREGATE_BYTES,
  MAX_HISTORY_VERSIONS_PER_DOCUMENT,
  ReadOnlyEditorProvider,
  peekRegisteredModelGeneration,
  registerReadOnlyModelRestorer,
  useReadOnlyEditor,
} from './ReadOnlyEditorRegistry';
import { SessionVersionHistoryStore } from './sessionVersionHistory';
import { MAX_EDITOR_PAYLOAD_BYTES, MAX_LOCAL_BUFFER_BYTES, MAX_UNDO_STEPS } from './textCodec';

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
  const text = overrides.text ?? 'line1=alpha\n';
  return {
    id: overrides.id ?? 'remote-doc-1',
    hostId: overrides.hostId ?? 'host-1',
    hostSessionId: overrides.hostSessionId ?? 'hsession-1',
    sftpSessionId: overrides.sftpSessionId ?? 'sftp-1',
    path: overrides.path ?? '/srv/ubgops/alpha.conf',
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
        sizeBytes: '24',
      },
    ],
    hostId: session.hostId,
    hostSessionId: session.hostSessionId,
    sftpSessionId: session.id,
  };
}

function makeCompletedJob(session: SftpSessionInfo, path: string, id = 'job-1'): TransferJob {
  return {
    id,
    hostId: session.hostId,
    hostSessionId: session.hostSessionId,
    sftpSessionId: session.id,
    direction: 'upload',
    sourceDisplay: 'Local editor buffer',
    destinationDisplay: path,
    state: 'completed',
    confirmedBytes: '24',
    totalBytes: '24',
    error: null,
    retryable: false,
  };
}

function CoordinatorShell({
  hostId = 'host-1',
  apiRef,
  withPanel = true,
}: {
  hostId?: string;
  apiRef: { current: ReturnType<typeof useReadOnlyEditor> | null };
  withPanel?: boolean;
}) {
  const api = useReadOnlyEditor();
  useEffect(() => {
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
      onChangeLanguage={(id, lang) => api.setDocumentLanguage(id, lang)}
      onBufferChange={(id, next, ur) => api.updateEditableBuffer(id, next, ur)}
    />
  );
}

describe('02B.3B Session Version History', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockMonaco.reset();
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('1-4: enforces chronological ordering, 5-version cap, exact 20 MiB UTF-8 accounting, and 3-tier deterministic eviction', () => {
    const store = new SessionVersionHistoryStore();
    expect(MAX_HISTORY_VERSIONS_PER_DOCUMENT).toBe(5);
    expect(MAX_HISTORY_AGGREGATE_BYTES).toBe(20 * 1024 * 1024);

    // Reject single entry larger than 20 MiB aggregate budget without disturbing existing items
    const docSeed = store.recordVersion(
      {
        documentId: 'seed-doc',
        hostId: 'h1',
        hostSessionId: 'hs1',
        sftpSessionId: 's1',
        path: '/srv/ubgops/seed.conf',
        provenance: 'confirmedRemote',
        captureReason: 'initialOpen',
        text: 'é\n', // 3 UTF-8 bytes
        newline: 'crLf',
        bom: true,
        bufferGeneration: 0,
        modelRevision: 0,
      },
      { openTabIds: new Set(['seed-doc']), activeTabIds: new Set(['seed-doc']) },
    );
    expect(docSeed?.payloadBytes).toBe(3);
    expect(docSeed?.encodedBytes).toBe(7); // 3 BOM + 3 UTF-8 + 1 CRLF
    expect(docSeed?.hasTrailingNewline).toBe(true);

    const oversized = 'x'.repeat(MAX_HISTORY_AGGREGATE_BYTES + 1);
    const rejectedGiant = store.recordVersion(
      {
        documentId: 'huge',
        hostId: 'h1',
        hostSessionId: 'hs1',
        sftpSessionId: 's1',
        path: '/srv/ubgops/huge.conf',
        provenance: 'localDraft',
        captureReason: 'preSaveDraft',
        text: oversized,
        newline: 'lf',
        bom: false,
        bufferGeneration: 1,
        modelRevision: 0,
      },
      { openTabIds: new Set(['seed-doc', 'huge']), activeTabIds: new Set(['seed-doc']) },
    );
    expect(rejectedGiant).toBeNull();
    expect(store.getStats().totalVersions).toBe(1);

    const capStore = new SessionVersionHistoryStore();

    // 5-version per-document limit & chronological order
    for (let i = 1; i <= 7; i += 1) {
      capStore.recordVersion(
        {
          documentId: 'doc-cap',
          hostId: 'h1',
          hostSessionId: 'hs1',
          sftpSessionId: 's1',
          path: '/srv/ubgops/cap.conf',
          provenance: i % 2 === 1 ? 'confirmedRemote' : 'localDraft',
          captureReason: i === 1 ? 'initialOpen' : 'saveConfirmed',
          text: `version-${i}\n`,
          newline: 'lf',
          bom: false,
          saveOpId: i,
          bufferGeneration: i,
          modelRevision: 0,
        },
        { openTabIds: new Set(['doc-cap']), activeTabIds: new Set(['doc-cap']) },
      );
    }
    const capVersions = capStore.getDocumentVersions('doc-cap');
    expect(capVersions).toHaveLength(5);
    expect(capVersions.map((v) => v.text)).toEqual([
      'version-7\n',
      'version-6\n',
      'version-5\n',
      'version-4\n',
      'version-3\n',
    ]);
    expect(capVersions.map((v) => v.sequence)).toEqual([7, 6, 5, 4, 3]);
    expect(capStore.getStats().evictionCount).toBe(2);

    // 3-tier aggregate 20 MiB eviction: closed tabs first -> inactive open tabs -> active tab
    store.clearAll();
    const chunk5MiB = 'a'.repeat(5 * 1024 * 1024);
    const context = {
      openTabIds: new Set(['inactive-tab', 'active-tab']),
      activeTabIds: new Set(['active-tab']),
    };
    const closedEntry = store.recordVersion(
      {
        documentId: 'closed-tab',
        hostId: 'h1',
        hostSessionId: 'hs1',
        sftpSessionId: 's1',
        path: '/srv/ubgops/closed.conf',
        provenance: 'confirmedRemote',
        captureReason: 'initialOpen',
        text: chunk5MiB,
        newline: 'lf',
        bom: false,
        bufferGeneration: 0,
        modelRevision: 0,
      },
      context,
    )!;
    const inactiveEntry = store.recordVersion(
      {
        documentId: 'inactive-tab',
        hostId: 'h1',
        hostSessionId: 'hs1',
        sftpSessionId: 's1',
        path: '/srv/ubgops/inactive.conf',
        provenance: 'confirmedRemote',
        captureReason: 'initialOpen',
        text: chunk5MiB,
        newline: 'lf',
        bom: false,
        bufferGeneration: 0,
        modelRevision: 0,
      },
      context,
    )!;
    const activeOldEntry = store.recordVersion(
      {
        documentId: 'active-tab',
        hostId: 'h1',
        hostSessionId: 'hs1',
        sftpSessionId: 's1',
        path: '/srv/ubgops/active.conf',
        provenance: 'confirmedRemote',
        captureReason: 'initialOpen',
        text: chunk5MiB,
        newline: 'lf',
        bom: false,
        bufferGeneration: 0,
        modelRevision: 0,
      },
      context,
    )!;
    // 15 MiB currently in store; adding 6 MiB forces Tier 1 closed-tab eviction first
    const chunk6MiB = 'b'.repeat(6 * 1024 * 1024);
    store.recordVersion(
      {
        documentId: 'active-tab',
        hostId: 'h1',
        hostSessionId: 'hs1',
        sftpSessionId: 's1',
        path: '/srv/ubgops/active.conf',
        provenance: 'localDraft',
        captureReason: 'preSaveDraft',
        text: chunk6MiB,
        newline: 'lf',
        bom: false,
        bufferGeneration: 1,
        modelRevision: 0,
      },
      context,
    );
    expect(store.getVersion('closed-tab', closedEntry.versionId)).toBeNull();
    expect(store.getVersion('inactive-tab', inactiveEntry.versionId)).not.toBeNull();
    expect(store.getVersion('active-tab', activeOldEntry.versionId)).not.toBeNull();
    expect(store.getStats().totalPayloadBytes).toBeLessThanOrEqual(MAX_HISTORY_AGGREGATE_BYTES);

    // Next 6 MiB on active tab forces Tier 2 inactive open tab eviction before Tier 3 active tab old entry
    store.recordVersion(
      {
        documentId: 'active-tab',
        hostId: 'h1',
        hostSessionId: 'hs1',
        sftpSessionId: 's1',
        path: '/srv/ubgops/active.conf',
        provenance: 'confirmedRemote',
        captureReason: 'saveConfirmed',
        text: chunk6MiB,
        newline: 'lf',
        bom: false,
        saveOpId: 10,
        bufferGeneration: 1,
        modelRevision: 0,
      },
      context,
    );
    expect(store.getVersion('inactive-tab', inactiveEntry.versionId)).toBeNull();
    expect(store.getVersion('active-tab', activeOldEntry.versionId)).not.toBeNull();
    expect(store.getStats().totalPayloadBytes).toBeLessThanOrEqual(MAX_HISTORY_AGGREGATE_BYTES);
  });

  it('5, 11, 15, 17, 18: coordinator integration preserves active buffer, baseline, save plan, DEF-09 concurrent edits, and requires fresh Save+Approve after restore', async () => {
    const session = makeSession();
    const path = '/srv/ubgops/alpha.conf';
    const initialDoc = makeRemoteDoc({ id: 'remote-a1', path, text: 'line=v1\n' });
    const postSaveDoc = makeRemoteDoc({ id: 'remote-a2', path, text: 'line=v2-saved\n' });

    vi.spyOn(filesApi, 'openText')
      .mockResolvedValueOnce(initialDoc)
      .mockResolvedValueOnce(postSaveDoc);
    vi.spyOn(filesApi, 'planTextSave')
      .mockResolvedValueOnce(makeSavePlan(session, path, 'plan-t1'))
      .mockResolvedValueOnce(makeSavePlan(session, path, 'plan-restored'));
    let resolveExecute!: (res: { jobs: TransferJob[]; auditStatus: 'persisted' | 'failed' }) => void;
    const executeSpy = vi.spyOn(filesApi, 'execute').mockImplementationOnce(
      () =>
        new Promise<{ jobs: TransferJob[]; auditStatus: 'persisted' | 'failed' }>((resolve) => {
          resolveExecute = resolve;
        }),
    );

    const apiRef = createRef<ReturnType<typeof useReadOnlyEditor> | null>() as {
      current: ReturnType<typeof useReadOnlyEditor> | null;
    };

    render(
      <ReadOnlyEditorProvider>
        <CoordinatorShell apiRef={apiRef} />
      </ReadOnlyEditorProvider>,
    );

    const tab = await act(async () => apiRef.current!.openEditableDocument(session, path));
    expect(tab).not.toBeNull();
    const docId = tab!.id;

    // Keystrokes alone never fabricate history snapshots
    act(() => {
      apiRef.current!.updateEditableBuffer(docId, 'line=v2-k1\n');
      apiRef.current!.updateEditableBuffer(docId, 'line=v2-k2\n');
      apiRef.current!.updateEditableBuffer(docId, 'line=v2-saved\n');
    });
    expect(apiRef.current!.getDocumentHistory(docId)).toHaveLength(1);
    expect(apiRef.current!.getDocumentHistory(docId)[0]!.provenance).toBe('confirmedRemote');

    // Prepare save captures preSaveDraft
    await act(async () => {
      await apiRef.current!.prepareSave(docId, session);
    });
    let versions = apiRef.current!.getDocumentHistory(docId);
    expect(versions).toHaveLength(2);
    expect(versions[0]!.provenance).toBe('localDraft');
    expect(versions[0]!.captureReason).toBe('preSaveDraft');

    // Start T1 save, then continue T2 local edits while save is in flight (DEF-09)
    let savePromise!: Promise<TransferJob | null>;
    act(() => {
      savePromise = apiRef.current!.executeSave(docId, session);
    });
    act(() => {
      apiRef.current!.updateEditableBuffer(docId, 'line=v3-concurrent-t2\n');
    });

    await act(async () => {
      resolveExecute({ jobs: [makeCompletedJob(session, path, 'job-t1')], auditStatus: 'persisted' });
      await savePromise;
    });

    const tabAfterT1 = apiRef.current!.documents.find((d) => d.id === docId)!;
    expect(tabAfterT1.baselineText).toBe('line=v2-saved\n');
    expect(tabAfterT1.draftText).toBe('line=v3-concurrent-t2\n');
    expect(tabAfterT1.dirty).toBe(true);

    // T1 confirmed save recorded exact T1 snapshot as confirmedRemote, without mislabeling T2
    versions = apiRef.current!.getDocumentHistory(docId);
    expect(versions[0]!.provenance).toBe('confirmedRemote');
    expect(versions[0]!.captureReason).toBe('saveConfirmed');
    expect(versions[0]!.text).toBe('line=v2-saved\n');

    // Restore v1 locally via History UI -> dirty T2 buffer must be auto-checkpointed and remote untouched
    fireEvent.click(screen.getByTestId('view-mode-history-button'));
    const v1Entry = versions.find((v) => v.text === 'line=v1\n')!;
    fireEvent.click(screen.getByTestId(`history-version-item-${v1Entry.versionId}`));
    expect(screen.getByTestId('history-readonly-badge')).toHaveTextContent('Preview: Read-only');

    const restoreBtn = screen.getByTestId('history-restore-button');
    fireEvent.click(restoreBtn);

    const tabAfterRestore = apiRef.current!.documents.find((d) => d.id === docId)!;
    expect(tabAfterRestore.draftText).toBe('line=v1\n');
    expect(tabAfterRestore.baselineText).toBe('line=v2-saved\n');
    expect(tabAfterRestore.dirty).toBe(true);
    expect(executeSpy).toHaveBeenCalledTimes(1); // Restore NEVER wrote remotely
    expect(screen.getByTestId('history-restore-notice')).toHaveTextContent(
      'Remote file remains unchanged until Save and Approve',
    );

    const versionsAfterRestore = apiRef.current!.getDocumentHistory(docId);
    const checkpoint = versionsAfterRestore.find(
      (v) => v.captureReason === 'preRestoreCheckpoint',
    );
    expect(checkpoint).toBeDefined();
    expect(checkpoint!.provenance).toBe('localDraft');
    expect(checkpoint!.text).toBe('line=v3-concurrent-t2\n');

    // Saving restored snapshot requires fresh plan & explicit approval
    executeSpy.mockResolvedValueOnce({ jobs: [makeCompletedJob(session, path, 'job-restored')], auditStatus: 'persisted' });
    await act(async () => {
      await apiRef.current!.prepareSave(docId, session);
    });
    expect(filesApi.planTextSave).toHaveBeenCalledTimes(2);
    expect(filesApi.planTextSave).toHaveBeenLastCalledWith(
      { hostId: session.hostId, hostSessionId: session.hostSessionId, id: session.id },
      'remote-a2',
      'line=v1\n',
    );
    await act(async () => {
      await apiRef.current!.executeSave(docId, session);
    });
    expect(executeSpy).toHaveBeenCalledTimes(2);
    expect(executeSpy).toHaveBeenLastCalledWith(
      { hostId: session.hostId, hostSessionId: session.hostSessionId, id: session.id },
      'plan-restored',
    );
  });

  it('6, 7, 14: enforces cross-document isolation, cross-host isolation, session retirement, reconnect, purgeHost, and unmount purge without discarding dirty local edits', async () => {
    const s1 = makeSession({ id: 'sftp-h1', hostId: 'host-1', hostSessionId: 'hs-h1' });
    const s2 = makeSession({ id: 'sftp-h2', hostId: 'host-2', hostSessionId: 'hs-h2' });

    vi.spyOn(filesApi, 'openText')
      .mockResolvedValueOnce(
        makeRemoteDoc({
          id: 'doc-h1-a',
          hostId: 'host-1',
          hostSessionId: 'hs-h1',
          sftpSessionId: 'sftp-h1',
          path: '/srv/ubgops/a.conf',
          text: 'host1-a\n',
        }),
      )
      .mockResolvedValueOnce(
        makeRemoteDoc({
          id: 'doc-h1-b',
          hostId: 'host-1',
          hostSessionId: 'hs-h1',
          sftpSessionId: 'sftp-h1',
          path: '/srv/ubgops/b.conf',
          text: 'host1-b\n',
        }),
      )
      .mockResolvedValueOnce(
        makeRemoteDoc({
          id: 'doc-h2-a',
          hostId: 'host-2',
          hostSessionId: 'hs-h2',
          sftpSessionId: 'sftp-h2',
          path: '/srv/ubgops/c.conf',
          text: 'host2-c\n',
        }),
      );
    vi.spyOn(filesApi, 'discardTextDocument').mockResolvedValue(undefined);

    const apiRef = createRef<ReturnType<typeof useReadOnlyEditor> | null>() as {
      current: ReturnType<typeof useReadOnlyEditor> | null;
    };

    const { unmount } = render(
      <ReadOnlyEditorProvider>
        <CoordinatorShell apiRef={apiRef} hostId="host-1" />
      </ReadOnlyEditorProvider>,
    );

    const tabA = await act(async () =>
      apiRef.current!.openEditableDocument(s1, '/srv/ubgops/a.conf'),
    );
    const tabB = await act(async () =>
      apiRef.current!.openEditableDocument(s1, '/srv/ubgops/b.conf'),
    );
    const tabH2 = await act(async () =>
      apiRef.current!.openEditableDocument(s2, '/srv/ubgops/c.conf'),
    );

    const vA = apiRef.current!.getDocumentHistory(tabA!.id)[0]!;
    // Cross-document rejection
    const crossDocRes = apiRef.current!.restoreHistoryVersion(tabB!.id, vA.versionId);
    expect(crossDocRes.ok).toBe(false);
    expect(apiRef.current!.documents.find((d) => d.id === tabB!.id)!.draftText).toBe('host1-b\n');

    // Cross-host rejection
    const crossHostRes = apiRef.current!.restoreHistoryVersion(tabH2!.id, vA.versionId);
    expect(crossHostRes.ok).toBe(false);

    // Dirty edit on tabA survives host-1 session retirement/disconnect while retired session history clears
    act(() => {
      apiRef.current!.updateEditableBuffer(tabA!.id, 'host1-a-unsaved-dirty\n');
      apiRef.current!.syncHostConnection({
        hostId: 'host-1',
        connected: false,
        hostSessionId: null,
        sftpSessionId: null,
        observationRevision: 2,
      });
    });

    const retiredTabA = apiRef.current!.documents.find((d) => d.id === tabA!.id)!;
    expect(retiredTabA.disconnected).toBe(true);
    expect(retiredTabA.dirty).toBe(true);
    expect(retiredTabA.draftText).toBe('host1-a-unsaved-dirty\n'); // protected dirty buffer kept!
    expect(apiRef.current!.getDocumentHistory(tabA!.id)).toHaveLength(0); // retired history cleared
    expect(apiRef.current!.getDocumentHistory(tabH2!.id)).toHaveLength(1); // host-2 unaffected!

    // Reconnecting host-1 with new session does not transfer old session history
    act(() => {
      apiRef.current!.syncHostConnection({
        hostId: 'host-1',
        connected: true,
        hostSessionId: 'hs-h1-new',
        sftpSessionId: 'sftp-h1-new',
        observationRevision: 3,
      });
    });
    expect(apiRef.current!.getDocumentHistory(tabA!.id)).toHaveLength(0);

    // Tab close & purgeHost clear remaining history
    act(() => {
      expect(apiRef.current!.closeDocument(tabB!.id)).toBe(true);
      apiRef.current!.purgeHost('host-2');
    });
    expect(apiRef.current!.getHistoryBudgetStats().totalVersions).toBe(0);

    unmount();
    expect(getRetainedModelCount()).toBe(0);
    expect(getEphemeralDiffModelCount()).toBe(0);
  });

  it('8, 9, 10, 12, 13, 19, 20: preserves CRLF/BOM/no-trailing-NL, read-only preview/compare, Undo/Redo, stale modelGeneration, close-freeze, 1 MiB/1.5 MiB caps, and zero model leaks under stress', async () => {
    const session = makeSession();
    const path = '/srv/ubgops/win.ini';
    const doc = makeRemoteDoc({
      id: 'remote-crlf',
      path,
      text: 'k1=one\nk2=two', // intentional no trailing newline + CRLF + BOM
      newline: 'crLf',
      bom: true,
    });
    vi.spyOn(filesApi, 'openText').mockResolvedValue(doc);
    vi.spyOn(filesApi, 'planTextSave');

    const apiRef = createRef<ReturnType<typeof useReadOnlyEditor> | null>() as {
      current: ReturnType<typeof useReadOnlyEditor> | null;
    };

    const { unmount } = render(
      <ReadOnlyEditorProvider>
        <CoordinatorShell apiRef={apiRef} />
      </ReadOnlyEditorProvider>,
    );

    const tab = await act(async () => apiRef.current!.openEditableDocument(session, path));
    const docId = tab!.id;

    // Wait for MonacoViewerSurface to mount retained authoritative model
    await waitFor(() => {
      expect(mockMonaco.state.boundCodeModel).not.toBeNull();
    });
    const initialModelGen = peekRegisteredModelGeneration(docId)!;
    expect(initialModelGen).toBeGreaterThan(0);

    const vInitial = apiRef.current!.getDocumentHistory(docId)[0]!;
    expect(vInitial.bom).toBe(true);
    expect(vInitial.newline).toBe('crLf');
    expect(vInitial.hasTrailingNewline).toBe(false);

    // Edit interactively in Monaco so Undo/Redo stack has baseline -> current
    act(() => {
      mockMonaco.state.boundCodeModel!.simulateUserEdit('k1=one\nk2=edited');
    });

    // Switch to History view -> Preview & Compare -> verify read-only & ephemeral model tracking
    fireEvent.click(screen.getByTestId('view-mode-history-button'));
    await waitFor(() => {
      expect(screen.getByTestId('monaco-history-preview-surface')).toBeInTheDocument();
    });
    expect(getEphemeralDiffModelCount()).toBe(1);

    // Attempt DOM mutation event inside preview surface (must be blocked by attachStrictReadOnlyDomGuards)
    const previewEl = screen.getByTestId('monaco-history-preview-surface');
    const pasteEvt = new Event('paste', { bubbles: true, cancelable: true });
    previewEl.dispatchEvent(pasteEvt);
    expect(pasteEvt.defaultPrevented).toBe(true);
    expect(
      mockMonaco.api.editor.getModel(opaqueReadOnlyModelUri(docId))!.getValue(),
    ).toBe('k1=one\nk2=edited');

    // Switch to Compare with buffer mode -> verify read-only on both panes + ephemeral models
    fireEvent.click(screen.getByRole('button', { name: 'Compare with buffer' }));
    await waitFor(() => {
      expect(screen.getByTestId('monaco-history-compare-diff-surface')).toBeInTheDocument();
    });
    expect(getEphemeralDiffModelCount()).toBe(2); // original preview disposed, 2 compare ephemeral models live
    expect(screen.getByTestId('history-compare-diff-pane-roles')).toHaveTextContent(
      'Original: History Snapshot (Read-only) · Modified: Current Buffer (Read-only)',
    );

    // Stale modelGeneration must reject cleanly
    const staleRes = apiRef.current!.restoreHistoryVersion(docId, vInitial.versionId, {
      expectedModelGeneration: initialModelGen + 99,
    });
    expect(staleRes.ok).toBe(false);
    expect(staleRes.reason).toContain('generation');

    // Close freeze must reject cleanly
    act(() => {
      apiRef.current!.setCloseAdmissionFrozen(true);
    });
    const frozenRes = apiRef.current!.restoreHistoryVersion(docId, vInitial.versionId);
    expect(frozenRes.ok).toBe(false);
    expect(frozenRes.reason).toContain('closing');
    act(() => {
      apiRef.current!.setCloseAdmissionFrozen(false);
    });

    // Valid Restore via UI button -> restores text into authoritative Monaco model with Undo/Redo preserved
    fireEvent.click(screen.getByTestId('history-restore-button'));
    await waitFor(() => {
      expect(screen.getByTestId('monaco-viewer-surface')).toBeInTheDocument();
    });
    expect(getEphemeralDiffModelCount()).toBe(0);
    expect(apiRef.current!.documents[0]!.draftText).toBe('k1=one\nk2=two');
    expect(apiRef.current!.documents[0]!.bom).toBe(true);
    expect(apiRef.current!.documents[0]!.newline).toBe('crLf');

    // Undo in Monaco reverts the restore; Redo re-applies it!
    const liveModel = mockMonaco.api.editor.getModel(opaqueReadOnlyModelUri(docId))!;
    act(() => {
      expect(liveModel.simulateUndo()).toBe(true);
    });
    expect(apiRef.current!.documents[0]!.draftText).toBe('k1=one\nk2=edited');
    act(() => {
      expect(liveModel.simulateRedo()).toBe(true);
    });
    expect(apiRef.current!.documents[0]!.draftText).toBe('k1=one\nk2=two');

    // Oversized 1.1 MiB (> 1 MiB safe-save cap, <= 1.5 MiB local cap) restores locally with warning & prepareSave still rejects
    const overSafeSave = 'z'.repeat(1_150_000);
    act(() => {
      apiRef.current!.updateEditableBuffer(docId, overSafeSave);
    });
    await act(async () => {
      await apiRef.current!.discardChanges(docId); // captures 1.15 MiB buffer as preDiscardCheckpoint!
    });
    const overSafeEntry = apiRef.current!
      .getDocumentHistory(docId)
      .find((v) => v.payloadBytes === 1_150_000)!;
    expect(overSafeEntry).toBeDefined();

    const restoreLarge = apiRef.current!.restoreHistoryVersion(docId, overSafeEntry.versionId);
    expect(restoreLarge.ok).toBe(true);
    expect(restoreLarge.saveLimitWarning).toContain('1 MiB');
    const prepLarge = await act(async () => apiRef.current!.prepareSave(docId, session));
    expect(prepLarge).toBeNull();
    expect(filesApi.planTextSave).not.toHaveBeenCalled();

    // Bounded Undo steps compaction safety check on restore
    const restoreBack = apiRef.current!.restoreHistoryVersion(docId, vInitial.versionId);
    expect(restoreBack.ok).toBe(true);
    expect(restoreBack.dirtyDraftCheckpointCreated).toBe(true);

    // Rapid preview / compare / editor switching stress loop leaves zero leaked ephemeral models
    fireEvent.click(screen.getByTestId('view-mode-history-button'));
    for (let i = 0; i < 15; i += 1) {
      fireEvent.click(screen.getByRole('button', { name: i % 2 === 0 ? 'Compare with buffer' : 'Preview' }));
    }
    fireEvent.click(screen.getByRole('button', { name: 'Editor' }));
    await waitFor(() => {
      expect(screen.getByTestId('monaco-viewer-surface')).toBeInTheDocument();
    });
    expect(getEphemeralDiffModelCount()).toBe(0);

    // Close & unmount cleanups
    act(() => {
      apiRef.current!.closeDocument(docId, { confirmDiscard: true });
    });
    unmount();
    expect(getEphemeralDiffModelCount()).toBe(0);
    expect(getRetainedModelCount()).toBe(0);
    expect(getRetainedMetadataCount()).toBe(0);
    expect(monaco.editor.getModels()).toHaveLength(0);
    expect(MAX_UNDO_STEPS).toBe(500);
  });

  it('16: classifies OutcomeUnknown as uncertainOutcome (never confirmedRemote) and blocks restore while destination is fenced', async () => {
    const session = makeSession();
    const path = '/srv/ubgops/ambiguous.conf';
    const doc = makeRemoteDoc({ id: 'remote-ambig', path, text: 'safe=1\n' });

    vi.spyOn(filesApi, 'openText').mockResolvedValue(doc);
    vi.spyOn(filesApi, 'planTextSave').mockResolvedValue(makeSavePlan(session, path, 'plan-unk'));
    vi.spyOn(filesApi, 'execute').mockRejectedValue(new Error('network timeout after dispatch'));

    const apiRef = createRef<ReturnType<typeof useReadOnlyEditor> | null>() as {
      current: ReturnType<typeof useReadOnlyEditor> | null;
    };

    render(
      <ReadOnlyEditorProvider>
        <CoordinatorShell apiRef={apiRef} />
      </ReadOnlyEditorProvider>,
    );

    const tab = await act(async () => apiRef.current!.openEditableDocument(session, path));
    const docId = tab!.id;
    const vInitial = apiRef.current!.getDocumentHistory(docId)[0]!;

    act(() => {
      apiRef.current!.updateEditableBuffer(docId, 'safe=2-uncertain\n');
    });
    await act(async () => {
      await apiRef.current!.prepareSave(docId, session);
    });
    await act(async () => {
      await apiRef.current!.executeSave(docId, session);
    });

    const settledTab = apiRef.current!.documents.find((d) => d.id === docId)!;
    expect(settledTab.editState).toBe('outcomeUnknown');

    const versions = apiRef.current!.getDocumentHistory(docId);
    const uncertain = versions[0]!;
    expect(uncertain.provenance).toBe('uncertainOutcome');
    expect(uncertain.captureReason).toBe('outcomeUnknown');
    expect(uncertain.text).toBe('safe=2-uncertain\n');
    expect(versions.filter((v) => v.provenance === 'confirmedRemote')).toHaveLength(1);

    // Restoring while destination has an unresolved mutation fence / outcomeUnknown is blocked
    const blockedRestore = apiRef.current!.restoreHistoryVersion(docId, vInitial.versionId);
    expect(blockedRestore.ok).toBe(false);
    expect(blockedRestore.reason).toContain('unresolved');

    fireEvent.click(screen.getByTestId('view-mode-history-button'));
    expect(screen.getByTestId(`history-provenance-${uncertain.versionId}`)).toHaveTextContent(
      'Uncertain outcome',
    );
    expect(screen.getByTestId('history-restore-button')).toBeDisabled();
  });

  it('10, 12, 19: enforces bounded undo compaction during restore, stale bufferGeneration rejection, and >1.5 MiB local ceiling rejection', async () => {
    const session = makeSession();
    const path = '/srv/ubgops/undo-bounds.conf';
    const doc = makeRemoteDoc({ id: 'remote-undo', path, text: 'initial\n' });
    vi.spyOn(filesApi, 'openText').mockResolvedValue(doc);

    const apiRef = createRef<ReturnType<typeof useReadOnlyEditor> | null>() as {
      current: ReturnType<typeof useReadOnlyEditor> | null;
    };

    const { unmount } = render(
      <ReadOnlyEditorProvider>
        <CoordinatorShell apiRef={apiRef} />
      </ReadOnlyEditorProvider>,
    );

    const tab = await act(async () => apiRef.current!.openEditableDocument(session, path));
    const docId = tab!.id;
    await waitFor(() => {
      expect(mockMonaco.state.boundCodeModel).not.toBeNull();
    });

    const vInitial = apiRef.current!.getDocumentHistory(docId)[0]!;
    act(() => {
      mockMonaco.state.boundCodeModel!.simulateUserEdit('modified\n');
    });

    // Stale bufferGeneration must reject cleanly
    const staleBufRes = apiRef.current!.restoreHistoryVersion(docId, vInitial.versionId, {
      expectedBufferGeneration: 0,
    });
    expect(staleBufRes.ok).toBe(false);
    expect(staleBufRes.reason).toContain('buffer changed');

    // Saturate undoSteps to MAX_UNDO_STEPS so restore triggers bounded compaction
    const meta = getRetainedDocumentMetadata(docId);
    meta.undoSteps = MAX_UNDO_STEPS;

    const compactedRes = apiRef.current!.restoreHistoryVersion(docId, vInitial.versionId, {
      expectedModelGeneration: meta.modelGeneration,
    });
    expect(compactedRes.ok).toBe(true);
    expect(compactedRes.compactedUndoHistory).toBe(true);
    expect(meta.undoSteps).toBe(0);
    expect(mockMonaco.api.editor.getModel(opaqueReadOnlyModelUri(docId))!.getValue()).toBe('initial\n');

    // Version exceeding MAX_LOCAL_BUFFER_BYTES (1.5 MiB) is rejected cleanly by restoreHistoryVersion
    const hugePath = '/srv/ubgops/huge-local.conf';
    const hugeText = 'w'.repeat(MAX_LOCAL_BUFFER_BYTES + 128);
    vi.spyOn(filesApi, 'openText').mockResolvedValueOnce(
      makeRemoteDoc({ id: 'remote-huge', path: hugePath, text: hugeText }),
    );
    const hugeTab = await act(async () => apiRef.current!.openEditableDocument(session, hugePath));
    const vHuge = apiRef.current!.getDocumentHistory(hugeTab!.id)[0]!;
    const hugeRestoreRes = apiRef.current!.restoreHistoryVersion(hugeTab!.id, vHuge.versionId);
    expect(hugeRestoreRes.ok).toBe(false);
    expect(hugeRestoreRes.reason).toContain('ceiling');

    unmount();
  });

  it('A1 regression: preserves initialOpen->promoteToEditable and saveConfirmed->reloadConfirmed with identical text while deduplicating exact repeats', async () => {
    const store = new SessionVersionHistoryStore();
    const storeContext = { openTabIds: new Set(['doc-a1']), activeTabIds: new Set(['doc-a1']) };
    const scope = {
      hostId: 'host-a1',
      hostSessionId: 'hs-a1',
      sftpSessionId: 'sftp-a1',
      path: '/srv/ubgops/a1.conf',
    };

    const vInit = store.recordVersion({
      documentId: 'doc-a1',
      revisionDocumentId: 'ro-1',
      ...scope,
      provenance: 'confirmedRemote',
      captureReason: 'initialOpen',
      text: 'same-body\n',
      newline: 'lf',
      bom: false,
      bufferGeneration: 0,
      modelRevision: 0,
      saveOpId: null,
    }, storeContext);
    const vInitDup = store.recordVersion({
      documentId: 'doc-a1',
      revisionDocumentId: 'ro-1',
      ...scope,
      provenance: 'confirmedRemote',
      captureReason: 'initialOpen',
      text: 'same-body\n',
      newline: 'lf',
      bom: false,
      bufferGeneration: 0,
      modelRevision: 0,
      saveOpId: null,
    }, storeContext);
    const vPromote = store.recordVersion({
      documentId: 'doc-a1',
      revisionDocumentId: 'edit-2',
      ...scope,
      provenance: 'confirmedRemote',
      captureReason: 'promoteToEditable',
      text: 'same-body\n',
      newline: 'lf',
      bom: false,
      bufferGeneration: 0,
      modelRevision: 1,
      saveOpId: null,
    }, storeContext);
    const vSave1 = store.recordVersion({
      documentId: 'doc-a1',
      revisionDocumentId: 'edit-2',
      ...scope,
      provenance: 'confirmedRemote',
      captureReason: 'saveConfirmed',
      text: 'same-body\n',
      newline: 'lf',
      bom: false,
      bufferGeneration: 1,
      modelRevision: 1,
      saveOpId: 1,
    }, storeContext);
    const vSave2 = store.recordVersion({
      documentId: 'doc-a1',
      revisionDocumentId: 'edit-2',
      ...scope,
      provenance: 'confirmedRemote',
      captureReason: 'saveConfirmed',
      text: 'same-body\n',
      newline: 'lf',
      bom: false,
      bufferGeneration: 2,
      modelRevision: 1,
      saveOpId: 2,
    }, storeContext);
    const vReload = store.recordVersion({
      documentId: 'doc-a1',
      revisionDocumentId: 'edit-3',
      ...scope,
      provenance: 'confirmedRemote',
      captureReason: 'reloadConfirmed',
      text: 'same-body\n',
      newline: 'lf',
      bom: false,
      bufferGeneration: 3,
      modelRevision: 2,
      saveOpId: null,
    }, storeContext);

    expect(vInit).not.toBeNull();
    expect(vInitDup?.versionId).toBe(vInit?.versionId);
    expect(vPromote?.versionId).not.toBe(vInit?.versionId);
    expect(vSave1?.versionId).not.toBe(vPromote?.versionId);
    expect(vSave2?.versionId).not.toBe(vSave1?.versionId);
    expect(vReload?.versionId).not.toBe(vSave2?.versionId);
    expect(store.getDocumentVersions('doc-a1', scope)).toHaveLength(5);

    // Verify full lifecycle through ReadOnlyEditorProvider as well
    const session = makeSession({ id: 's-a1', hostId: 'host-a1', hostSessionId: 'h-a1' });
    const path = '/srv/ubgops/lifecycle-a1.conf';
    const roDoc: RemoteReadOnlyDocument = {
      id: 'ro-1',
      hostId: session.hostId,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      displayName: 'lifecycle-a1.conf',
      path,
      text: 'alpha=1\n',
      originalBytes: 8,
      newline: 'lf',
      bom: false,
      maxBytes: MAX_EDITOR_PAYLOAD_BYTES,
      modifiedAt: null,
      permissions: '-rw-r--r--',
    };
    vi.spyOn(filesApi, 'openReadOnly').mockResolvedValueOnce(roDoc);
    vi.spyOn(filesApi, 'discardTextDocument').mockResolvedValue(undefined);
    vi.spyOn(filesApi, 'openText')
      .mockResolvedValueOnce(makeRemoteDoc({ id: 'edit-2', hostId: session.hostId, hostSessionId: session.hostSessionId, sftpSessionId: session.id, path, text: 'alpha=1\n' }))
      .mockResolvedValueOnce(makeRemoteDoc({ id: 'edit-2b', hostId: session.hostId, hostSessionId: session.hostSessionId, sftpSessionId: session.id, path, text: 'alpha=1\n' }))
      .mockResolvedValueOnce(makeRemoteDoc({ id: 'edit-3', hostId: session.hostId, hostSessionId: session.hostSessionId, sftpSessionId: session.id, path, text: 'alpha=1\n' }));
    vi.spyOn(filesApi, 'planTextSave').mockResolvedValueOnce(makeSavePlan(session, path, 'plan-a1'));
    vi.spyOn(filesApi, 'execute').mockResolvedValueOnce({ jobs: [makeCompletedJob(session, path, 'job-a1')], auditStatus: 'persisted' });

    const apiRef = createRef<ReturnType<typeof useReadOnlyEditor> | null>();
    const { unmount } = render(
      <ReadOnlyEditorProvider>
        <CoordinatorShell hostId={session.hostId} apiRef={apiRef} />
      </ReadOnlyEditorProvider>,
    );

    const roTab = await act(async () => apiRef.current!.openDocument(session, path));
    expect(apiRef.current!.getDocumentHistory(roTab!.id).map((v) => v.captureReason)).toEqual(['initialOpen']);

    const edTab = await act(async () => apiRef.current!.promoteToEditable(roTab!.id, session));
    expect(apiRef.current!.getDocumentHistory(edTab!.id).map((v) => v.captureReason)).toEqual([
      'promoteToEditable',
      'initialOpen',
    ]);

    await act(async () => {
      await apiRef.current!.prepareSave(edTab!.id, session);
      await apiRef.current!.executeSave(edTab!.id, session);
    });
    expect(apiRef.current!.getDocumentHistory(edTab!.id)[0]?.captureReason).toBe('saveConfirmed');

    await act(async () => {
      await apiRef.current!.reloadDocument(edTab!.id, session);
    });
    const reasons = apiRef.current!.getDocumentHistory(edTab!.id).map((v) => v.captureReason);
    expect(reasons).toEqual([
      'reloadConfirmed',
      'saveConfirmed',
      'promoteToEditable',
      'initialOpen',
    ]);

    unmount();
  });

  it('A2 regression: isolates history by 5-tuple owner and rejects writes to retired owners', () => {
    const store = new SessionVersionHistoryStore();
    const ownerOne = {
      hostId: 'h1',
      hostSessionId: 'hs1',
      sftpSessionId: 's1',
      path: '/srv/a.conf',
    };
    const ownerTwo = {
      hostId: 'h2',
      hostSessionId: 'hs2',
      sftpSessionId: 's2',
      path: '/srv/b.conf',
    };

    const a2Ctx = {
      openTabIds: new Set(['doc-one', 'doc-two', 'shared-doc-id', 'doc-h3']),
      activeTabIds: new Set(['shared-doc-id']),
    };

    // Active distinct documentIds remain completely isolated across scopes
    store.recordVersion({
      documentId: 'doc-one',
      revisionDocumentId: 'r1',
      ...ownerOne,
      provenance: 'confirmedRemote',
      captureReason: 'initialOpen',
      text: 'host-one-text\n',
      newline: 'lf',
      bom: false,
      bufferGeneration: 0,
      modelRevision: 0,
      saveOpId: null,
    }, a2Ctx);
    store.recordVersion({
      documentId: 'doc-two',
      revisionDocumentId: 'r2',
      ...ownerTwo,
      provenance: 'confirmedRemote',
      captureReason: 'initialOpen',
      text: 'host-two-text\n',
      newline: 'lf',
      bom: false,
      bufferGeneration: 0,
      modelRevision: 0,
      saveOpId: null,
    }, a2Ctx);
    expect(store.getDocumentVersions('doc-one', ownerOne).map((v) => v.text)).toEqual([
      'host-one-text\n',
    ]);
    // Wrong scope query against doc-one never returns foreign data
    expect(store.getDocumentVersions('doc-one', ownerTwo)).toEqual([]);

    // Reusing shared documentId on ownerTwo retires ownerOne and isolates ownerTwo cleanly
    const a = store.recordVersion({
      documentId: 'shared-doc-id',
      revisionDocumentId: 'rs1',
      ...ownerOne,
      provenance: 'confirmedRemote',
      captureReason: 'initialOpen',
      text: 'shared-one\n',
      newline: 'lf',
      bom: false,
      bufferGeneration: 0,
      modelRevision: 0,
      saveOpId: null,
    }, a2Ctx);
    const b = store.recordVersion({
      documentId: 'shared-doc-id',
      revisionDocumentId: 'rs2',
      ...ownerTwo,
      provenance: 'confirmedRemote',
      captureReason: 'initialOpen',
      text: 'shared-two\n',
      newline: 'lf',
      bom: false,
      bufferGeneration: 0,
      modelRevision: 0,
      saveOpId: null,
    }, a2Ctx);

    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(store.getDocumentVersions('shared-doc-id', ownerOne)).toEqual([]);
    expect(store.getDocumentVersions('shared-doc-id', ownerTwo).map((v) => v.text)).toEqual([
      'shared-two\n',
    ]);
    expect(store.getDocumentVersions('shared-doc-id').map((v) => v.text)).toEqual([
      'shared-two\n',
    ]);

    // Retired ownerOne must not accept late writes
    const lateOldWrite = store.recordVersion({
      documentId: 'shared-doc-id',
      revisionDocumentId: 'r1-late',
      ...ownerOne,
      provenance: 'confirmedRemote',
      captureReason: 'saveConfirmed',
      text: 'stale-write\n',
      newline: 'lf',
      bom: false,
      bufferGeneration: 1,
      modelRevision: 1,
      saveOpId: 9,
    }, a2Ctx);
    expect(lateOldWrite).toBeNull();

    // Reusing documentId after clearHost must stay retired & reject resurrected writes
    store.clearHost('h2');
    expect(store.getDocumentVersions('shared-doc-id', ownerTwo)).toEqual([]);
    const lateClearedWrite = store.recordVersion({
      documentId: 'shared-doc-id',
      revisionDocumentId: 'r2-late',
      ...ownerTwo,
      provenance: 'confirmedRemote',
      captureReason: 'saveConfirmed',
      text: 'resurrected\n',
      newline: 'lf',
      bom: false,
      bufferGeneration: 1,
      modelRevision: 1,
      saveOpId: 10,
    }, a2Ctx);
    expect(lateClearedWrite).toBeNull();

    // clearUnregisteredHosts drops removed host buckets immediately
    const ownerThree = {
      hostId: 'h3',
      hostSessionId: 'hs3',
      sftpSessionId: 's3',
      path: '/srv/c.conf',
    };
    store.recordVersion({
      documentId: 'doc-h3',
      revisionDocumentId: 'r3',
      ...ownerThree,
      provenance: 'confirmedRemote',
      captureReason: 'initialOpen',
      text: 'h3-text\n',
      newline: 'lf',
      bom: false,
      bufferGeneration: 0,
      modelRevision: 0,
      saveOpId: null,
    }, a2Ctx);
    expect(store.getDocumentVersions('doc-h3', ownerThree)).toHaveLength(1);
    store.clearUnregisteredHosts(new Set(['h1']));
    expect(store.getDocumentVersions('doc-h3', ownerThree)).toEqual([]);
  });

  it('A3 regression: blocks retired-session and unregistered-host history capture while preserving settlement fences', async () => {
    const s1 = makeSession({ id: 's1', hostId: 'h1', hostSessionId: 'hs1' });
    const s2 = makeSession({ id: 's2', hostId: 'h1', hostSessionId: 'hs2' });
    const path = '/srv/ubgops/a3.conf';

    vi.spyOn(filesApi, 'discardTextDocument').mockResolvedValue(undefined);
    vi.spyOn(filesApi, 'openText')
      .mockResolvedValueOnce(makeRemoteDoc({ id: 'ed-1', hostId: 'h1', hostSessionId: 'hs1', sftpSessionId: 's1', path, text: 'v1\n' }))
      .mockResolvedValueOnce(makeRemoteDoc({ id: 'ed-2', hostId: 'h1', hostSessionId: 'hs2', sftpSessionId: 's2', path, text: 'v2\n' }));

    const apiRef = createRef<ReturnType<typeof useReadOnlyEditor> | null>();
    const { unmount } = render(
      <ReadOnlyEditorProvider>
        <CoordinatorShell hostId="h1" apiRef={apiRef} />
      </ReadOnlyEditorProvider>,
    );

    const tab = await act(async () => apiRef.current!.openEditableDocument(s1, path));
    const docId = tab!.id;
    act(() => {
      apiRef.current!.syncRegisteredHosts(['h1']);
      apiRef.current!.syncHostConnection({
        hostId: 'h1',
        connected: true,
        hostSessionId: 'hs1',
        sftpSessionId: 's1',
        observationRevision: 1,
      });
      apiRef.current!.updateEditableBuffer(docId, 'dirty-old-session\n');
    });

    // Disconnect -> reload / discard must not capture checkpoints under retired (hs1, s1)
    act(() => {
      apiRef.current!.syncHostConnection({
        hostId: 'h1',
        connected: false,
        hostSessionId: null,
        sftpSessionId: null,
        observationRevision: 2,
      });
    });
    expect(apiRef.current!.getDocumentHistory(docId)).toEqual([]);

    // Disconnected discardChanges clears local dirty state without capturing preDiscardCheckpoint
    act(() => {
      apiRef.current!.discardChanges(docId);
    });
    expect(apiRef.current!.documents[0]?.dirty).toBe(false);
    expect(apiRef.current!.getDocumentHistory(docId)).toEqual([]);

    // Dirty again, reconnect as s2, reloadDocument must only record reloadConfirmed under s2
    act(() => {
      apiRef.current!.updateEditableBuffer(docId, 'dirty-before-s2-reload\n');
      apiRef.current!.syncHostConnection({
        hostId: 'h1',
        connected: true,
        hostSessionId: 'hs2',
        sftpSessionId: 's2',
        observationRevision: 3,
      });
    });
    await act(async () => {
      await apiRef.current!.reloadDocument(docId, s2, { allowDirtyDiscard: true });
    });
    expect(apiRef.current!.getDocumentHistory(docId).map((v) => v.captureReason)).toEqual([
      'reloadConfirmed',
    ]);

    // Unregister host while executeSave is in flight -> settlement completes without repopulating history
    const pathSave = '/srv/ubgops/a3-save.conf';
    const sessionSave = makeSession({ id: 's-save', hostId: 'h-save', hostSessionId: 'hs-save' });
    vi.spyOn(filesApi, 'openText').mockResolvedValueOnce(
      makeRemoteDoc({
        id: 'ed-save',
        hostId: sessionSave.hostId,
        hostSessionId: sessionSave.hostSessionId,
        sftpSessionId: sessionSave.id,
        path: pathSave,
        text: 'before-save\n',
      }),
    );
    vi.spyOn(filesApi, 'planTextSave').mockResolvedValueOnce(makeSavePlan(sessionSave, pathSave, 'plan-unreg'));
    let resolveExecute!: (res: { jobs: TransferJob[]; auditStatus: 'persisted' | 'failed' }) => void;
    vi.spyOn(filesApi, 'execute').mockImplementationOnce(
      () =>
        new Promise<{ jobs: TransferJob[]; auditStatus: 'persisted' | 'failed' }>((resolve) => {
          resolveExecute = resolve;
        }),
    );

    act(() => {
      apiRef.current!.syncRegisteredHosts(['h1', 'h-save']);
      apiRef.current!.syncHostConnection({
        hostId: 'h-save',
        connected: true,
        hostSessionId: 'hs-save',
        sftpSessionId: 's-save',
        observationRevision: 1,
      });
    });
    const saveTab = await act(async () => apiRef.current!.openEditableDocument(sessionSave, pathSave));
    act(() => {
      apiRef.current!.updateEditableBuffer(saveTab!.id, 'edited-save\n');
    });
    await act(async () => {
      await apiRef.current!.prepareSave(saveTab!.id, sessionSave);
    });
    let savePromise!: Promise<TransferJob | null>;
    act(() => {
      savePromise = apiRef.current!.executeSave(saveTab!.id, sessionSave);
    });
    await act(async () => {
      apiRef.current!.syncRegisteredHosts(['h1']);
      resolveExecute({ jobs: [makeCompletedJob(sessionSave, pathSave, 'job-unreg')], auditStatus: 'persisted' });
      await savePromise;
    });
    expect(apiRef.current!.getDocumentHistory(saveTab!.id)).toEqual([]);
    expect(apiRef.current!.documents.find((d) => d.id === saveTab!.id)?.dirty).toBe(false);

    unmount();
  });

  it('A4 regression: failed, throwing, partial-mutation, and reentrant restores preserve history & reconcile buffer state atomically', async () => {
    const session = makeSession({ id: 's-a4', hostId: 'host-a4', hostSessionId: 'hs-a4' });
    const path = '/srv/ubgops/a4.conf';
    vi.spyOn(filesApi, 'discardTextDocument').mockResolvedValue(undefined);
    const openSpy = vi.spyOn(filesApi, 'openText');
    openSpy.mockResolvedValueOnce(
      makeRemoteDoc({ id: 'ed-a4-0', hostId: session.hostId, hostSessionId: session.hostSessionId, sftpSessionId: session.id, path, text: 'base-0\n' }),
    );
    for (let i = 1; i < MAX_HISTORY_VERSIONS_PER_DOCUMENT; i += 1) {
      openSpy.mockResolvedValueOnce(
        makeRemoteDoc({ id: `ed-a4-${i}`, hostId: session.hostId, hostSessionId: session.hostSessionId, sftpSessionId: session.id, path, text: `snap-${i}\n` }),
      );
    }

    const apiRef = createRef<ReturnType<typeof useReadOnlyEditor> | null>();
    const { unmount } = render(
      <ReadOnlyEditorProvider>
        <CoordinatorShell hostId={session.hostId} apiRef={apiRef} />
      </ReadOnlyEditorProvider>,
    );

    const tab = await act(async () => apiRef.current!.openEditableDocument(session, path));
    const docId = tab!.id;

    // Fill to MAX_HISTORY_VERSIONS_PER_DOCUMENT via genuine clean reloads
    for (let i = 1; i < MAX_HISTORY_VERSIONS_PER_DOCUMENT; i += 1) {
      await act(async () => {
        await apiRef.current!.reloadDocument(docId, session);
      });
    }
    const beforeHistory = apiRef.current!.getDocumentHistory(docId);
    expect(beforeHistory).toHaveLength(MAX_HISTORY_VERSIONS_PER_DOCUMENT);
    const oldestId = beforeHistory[beforeHistory.length - 1]!.versionId;

    act(() => {
      apiRef.current!.updateEditableBuffer(docId, 'current-dirty\n');
    });
    const preFailBufGen = apiRef.current!.documents[0]!.bufferGeneration;

    // 1) Restorer returning rejection (no mutation) -> history & bufferGeneration untouched
    registerReadOnlyModelRestorer(() => ({
      ok: false,
      staleGeneration: false,
      appliedToModel: false,
      canUndo: false,
      canRedo: false,
      compacted: false,
    }));
    const rejectedRes = apiRef.current!.restoreHistoryVersion(docId, oldestId);
    expect(rejectedRes.ok).toBe(false);
    expect(apiRef.current!.getDocumentHistory(docId)).toHaveLength(MAX_HISTORY_VERSIONS_PER_DOCUMENT);
    expect(apiRef.current!.getDocumentHistory(docId).some((v) => v.versionId === oldestId)).toBe(true);
    expect(apiRef.current!.getDocumentHistory(docId)[0]?.text).not.toBe('current-dirty\n');
    expect(apiRef.current!.documents[0]!.bufferGeneration).toBe(preFailBufGen);

    // 2) Restorer throwing uncaught error -> caught cleanly, state untouched
    registerReadOnlyModelRestorer(() => {
      throw new Error('simulated restorer crash');
    });
    const threwRes = apiRef.current!.restoreHistoryVersion(docId, oldestId);
    expect(threwRes.ok).toBe(false);
    expect(threwRes.reason).toContain('threw an error');
    expect(apiRef.current!.documents[0]!.draftText).toBe('current-dirty\n');
    expect(apiRef.current!.documents[0]!.bufferGeneration).toBe(preFailBufGen);

    // 3) Restorer mutating model mid-failure (partialMutation: true) -> coordinator reconciles draftText without creating preRestoreCheckpoint
    registerReadOnlyModelRestorer(() => ({
      ok: false,
      staleGeneration: false,
      appliedToModel: false,
      canUndo: true,
      canRedo: false,
      compacted: false,
      partialMutation: true,
      recoveredTextLf: 'partially-applied\n',
    }));
    let partialRes!: ReturnType<ReturnType<typeof useReadOnlyEditor>['restoreHistoryVersion']>;
    act(() => {
      partialRes = apiRef.current!.restoreHistoryVersion(docId, oldestId);
    });
    expect(partialRes.ok).toBe(false);
    expect(partialRes.partialMutation).toBe(true);
    expect(apiRef.current!.documents[0]!.draftText).toBe('partially-applied\n');
    expect(apiRef.current!.documents[0]!.bufferGeneration).toBe(preFailBufGen + 1);
    expect(apiRef.current!.getDocumentHistory(docId).some((v) => v.text === 'current-dirty\n')).toBe(
      false,
    );

    // 4) Concurrent bufferGeneration drift mid-restorer -> aborts without overwriting newer draft or creating checkpoint
    registerReadOnlyModelRestorer(() => {
      apiRef.current!.updateEditableBuffer(docId, 'concurrent-newer-edit\n');
      return {
        ok: true,
        staleGeneration: false,
        appliedToModel: true,
        canUndo: true,
        canRedo: false,
        compacted: false,
      };
    });
    let driftRes!: ReturnType<ReturnType<typeof useReadOnlyEditor>['restoreHistoryVersion']>;
    act(() => {
      driftRes = apiRef.current!.restoreHistoryVersion(docId, oldestId);
    });
    expect(driftRes.ok).toBe(false);
    expect(apiRef.current!.documents[0]!.draftText).toBe('concurrent-newer-edit\n');

    registerReadOnlyModelRestorer(null);
    unmount();
  });

  it('A4 tainted undo regression: purges NUL tainted undo frames synchronously and aborts stale recovery timers via restoreEpoch', async () => {
    const session = makeSession({ id: 's-nul', hostId: 'host-nul', hostSessionId: 'hs-nul' });
    const path = '/srv/ubgops/a4-nul.conf';
    vi.spyOn(filesApi, 'openText').mockResolvedValueOnce(
      makeRemoteDoc({ id: 'ed-nul', hostId: session.hostId, hostSessionId: session.hostSessionId, sftpSessionId: session.id, path, text: 'clean-v1\n' }),
    );

    const apiRef = createRef<ReturnType<typeof useReadOnlyEditor> | null>();
    const { unmount } = render(
      <ReadOnlyEditorProvider>
        <CoordinatorShell hostId={session.hostId} apiRef={apiRef} />
      </ReadOnlyEditorProvider>,
    );

    const tab = await act(async () => apiRef.current!.openEditableDocument(session, path));
    const docId = tab!.id;
    await waitFor(() => {
      expect(mockMonaco.state.boundCodeModel).not.toBeNull();
    });

    const v1 = apiRef.current!.getDocumentHistory(docId)[0]!;
    const meta = getRetainedDocumentMetadata(docId);
    const model = mockMonaco.state.boundCodeModel!;

    // User makes a valid edit ('clean-v2\n'), then types NUL -> invalid-to-valid leaves clean-v2 as revert target
    act(() => {
      model.simulateUserEdit('clean-v2\n');
    });
    const epochBeforeTaint = meta.restoreEpoch;
    act(() => {
      model.simulateUserEdit('tainted\u0000edit\n');
    });
    expect(meta.pendingInvalidRecovery).not.toBeNull();

    // Direct call with bad generation must NOT clear pendingInvalidRecovery
    const rejectedApply = applyHistoryRestoreToRetainedModel(
      docId,
      'clean-v1\n',
      meta.modelGeneration + 99,
      'lf',
      false,
    );
    expect(rejectedApply.ok).toBe(false);
    expect(meta.pendingInvalidRecovery).not.toBeNull();

    // Restoring v1 clears pendingInvalidRecovery, increments restoreEpoch, and ensures Undo cannot resurrect NUL
    const restoreRes = apiRef.current!.restoreHistoryVersion(docId, v1.versionId);
    expect(restoreRes.ok).toBe(true);
    expect(meta.pendingInvalidRecovery).toBeNull();
    expect(meta.restoreEpoch).toBeGreaterThan(epochBeforeTaint);
    expect(model.getValue()).toBe('clean-v1\n');

    // Attempt Undo repeatedly: neither Undo nor Redo may ever produce '\0'
    for (let step = 0; step < 3; step += 1) {
      act(() => {
        model.simulateUndo();
      });
      expect(model.getValue()).not.toContain('\u0000');
    }

    // Restoring with invalid payload cannot enter or pollute buffer/history
    const badTextRestore = applyHistoryRestoreToRetainedModel(
      docId,
      'bad\u0000snapshot\n',
      meta.modelGeneration,
      'lf',
      false,
    );
    expect(badTextRestore.ok).toBe(false);

    unmount();
  });

  it('A5 & LIM-02B3B-02 regression: projects save-cap overflow and clearing accurately in both LF->CRLF+BOM and CRLF+BOM->LF directions', async () => {
    const session = makeSession({ id: 's-enc', hostId: 'host-enc', hostSessionId: 'hs-enc' });
    const path = '/srv/ubgops/a5-enc.conf';

    // Direction 1: LF version with many lines fits under 1 MiB as LF, overflows under CRLF+BOM
    const lineCount = 5000;
    const lineBody = `${'x'.repeat(208)}\n`; // 209 bytes * 5000 = 1,045,000 <= 1,048,576; CRLF+BOM = 1,050,003 > 1,048,576
    const manyLineLf = lineBody.repeat(lineCount);
    expect(new TextEncoder().encode(manyLineLf).length).toBeLessThanOrEqual(MAX_EDITOR_PAYLOAD_BYTES);

    vi.spyOn(filesApi, 'discardTextDocument').mockResolvedValue(undefined);
    vi.spyOn(filesApi, 'openText')
      .mockResolvedValueOnce(
        makeRemoteDoc({
          id: 'ed-enc-1',
          hostId: session.hostId,
          hostSessionId: session.hostSessionId,
          sftpSessionId: session.id,
          path,
          text: manyLineLf,
          newline: 'lf',
          bom: false,
        }),
      )
      .mockResolvedValueOnce(
        makeRemoteDoc({
          id: 'ed-enc-2',
          hostId: session.hostId,
          hostSessionId: session.hostSessionId,
          sftpSessionId: session.id,
          path,
          text: 'short-remote\n',
          newline: 'crLf',
          bom: true,
        }),
      )
      .mockResolvedValueOnce(
        makeRemoteDoc({
          id: 'ed-enc-3',
          hostId: session.hostId,
          hostSessionId: session.hostSessionId,
          sftpSessionId: session.id,
          path,
          text: 'short-lf-remote\n',
          newline: 'lf',
          bom: false,
        }),
      );

    const apiRef = createRef<ReturnType<typeof useReadOnlyEditor> | null>();
    const { unmount } = render(
      <ReadOnlyEditorProvider>
        <CoordinatorShell hostId={session.hostId} apiRef={apiRef} />
      </ReadOnlyEditorProvider>,
    );

    const tab = await act(async () => apiRef.current!.openEditableDocument(session, path));
    const docId = tab!.id;
    const vLfNearCap = apiRef.current!.getDocumentHistory(docId)[0]!;

    // Switch remote to CRLF+BOM (force clean reload)
    await act(async () => {
      await apiRef.current!.reloadDocument(docId, session, { allowDirtyDiscard: true });
    });

    fireEvent.click(screen.getByTestId('view-mode-history-button'));
    fireEvent.click(screen.getByTestId(`history-version-item-${vLfNearCap.versionId}`));
    expect(screen.getByTestId('history-projected-encoding')).toHaveTextContent('Restores as: CRLF BOM');
    expect(screen.getByTestId('history-save-cap-warning')).toHaveTextContent(
      /Exceeds 1 MiB remote save limit under CRLF\+BOM/,
    );
    expect(screen.getByTestId('history-restore-button')).toBeEnabled();

    // Direction 2: restore manyLineLf locally onto CRLF+BOM tab -> triggers saveLimitWarning; then reload clean to LF (no BOM) creates CRLF+BOM preReloadCheckpoint > 1 MiB whose projected LF size is <= 1 MiB
    let cappedLocalRestore!: ReturnType<ReturnType<typeof useReadOnlyEditor>['restoreHistoryVersion']>;
    act(() => {
      cappedLocalRestore = apiRef.current!.restoreHistoryVersion(docId, vLfNearCap.versionId);
    });
    expect(cappedLocalRestore.ok).toBe(true);
    expect(cappedLocalRestore.saveLimitWarning).toContain('safe-save limit');
    await act(async () => {
      await apiRef.current!.reloadDocument(docId, session, { allowDirtyDiscard: true });
    });
    const checkpoints = apiRef.current!
      .getDocumentHistory(docId)
      .filter((v) => v.captureReason === 'preReloadCheckpoint');
    expect(checkpoints).toHaveLength(1);
    const vCrlfCheckpoint = checkpoints[0]!;
    expect(vCrlfCheckpoint.encodedBytes).toBeGreaterThan(MAX_EDITOR_PAYLOAD_BYTES);
    expect(vCrlfCheckpoint.payloadBytes).toBeLessThanOrEqual(MAX_EDITOR_PAYLOAD_BYTES);

    fireEvent.click(screen.getByTestId(`history-version-item-${vCrlfCheckpoint.versionId}`));
    expect(screen.getByTestId('history-projected-encoding')).toHaveTextContent('Restores as: LF');
    expect(screen.queryByTestId('history-save-cap-warning')).toBeNull();
    expect(screen.getByTestId('history-restore-button')).toBeEnabled();

    unmount();
  });
});
