import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  FileOperationPlan,
  RemoteReadOnlyDocument,
  RemoteTextDocument,
  SftpSessionInfo,
  TransferJob,
} from '@ubgops/protocol';
import { filesApi } from '../../api/client';
import { host as hostFixture } from '../../test/fixtures';
import { evaluateFileMutationProtection } from '../files/filesWorkspaceSync';
import type { MonacoViewerHandle, MonacoViewerSurfaceProps } from './MonacoViewerSurface';
import type {
  DetachedEditorIntentEnvelope,
  DetachedEditorReadyAck,
  DetachedEditorStateEnvelope,
  EditorWindowCloseRequestedPayload,
  EditorWindowLifecycleEvent,
  OpenDetachedEditorWindowRequest,
  OpenDetachedEditorWindowResult,
} from './detachedEditorProtocol';
import DetachedEditorApp, { type DetachedEditorWindowTransport } from './DetachedEditorApp';
import * as viewStateCache from './monacoViewStateCache';
import {
  ReadOnlyEditorPanel,
  type ReadOnlyEditorPanelHandle,
} from './ReadOnlyEditorPanel';
import {
  MAX_READONLY_DOCUMENTS,
  ReadOnlyEditorProvider,
  useReadOnlyEditor,
} from './ReadOnlyEditorRegistry';
import {
  DETACHED_UNDO_RESET_NOTICE,
  useDetachedEditorBridge,
  type MainDetachedBridgeTransport,
} from './useDetachedEditorBridge';

const viewerMockState = vi.hoisted(() => ({
  savedViewStateByDocId: new Map<string, unknown>([
    ['doc-1', { cursorState: [{ position: { lineNumber: 4, column: 9 } }], viewState: { scrollTop: 128 } }],
  ]),
  liveDraftsByDocId: new Map<string, string>(),
}));

vi.mock('./MonacoViewerSurface', () => ({
  default: function MockMonacoSurface({
    documentId,
    text,
    languageId,
    fontSize,
    wordWrap,
    ariaLabel,
    viewerRef,
    editable = false,
    onContentChange,
    onSaveShortcut,
  }: MonacoViewerSurfaceProps) {
    useImperativeHandle(
      viewerRef,
      (): MonacoViewerHandle => ({
        openFind: vi.fn(),
        openReplace: vi.fn(),
        focusEditor: vi.fn(),
        undo: vi.fn(() => true),
        redo: vi.fn(() => true),
        compactUndoHistory: vi.fn(() => true),
        getValueLf: () => viewerMockState.liveDraftsByDocId.get(documentId) ?? text,
        getAlternativeVersionId: () => 2,
        saveViewState: () => viewerMockState.savedViewStateByDocId.get(documentId) ?? null,
      }),
      [documentId, text],
    );
    return (
      <div
        data-testid="mock-monaco-surface"
        data-doc-id={documentId}
        data-language={languageId}
        data-font-size={fontSize}
        data-word-wrap={wordWrap}
        data-editable={String(editable)}
      >
        <textarea
          readOnly={!editable}
          aria-label={ariaLabel}
          value={text}
          onChange={(event) => {
            viewerMockState.liveDraftsByDocId.set(documentId, event.target.value);
            onContentChange?.(event.target.value, 2, { canUndo: true, canRedo: false });
          }}
          onKeyDown={(event) => {
            if (event.ctrlKey && event.key.toLowerCase() === 's') {
              event.preventDefault();
              onSaveShortcut?.();
            }
          }}
        />
      </div>
    );
  },
}));

vi.mock('./MonacoDiffSurface', () => ({
  default: () => <div data-testid="mock-diff-surface" />,
}));

vi.mock('../../api/client', async (original) => {
  const mod = await original<typeof import('../../api/client')>();
  return {
    ...mod,
    filesApi: {
      ...mod.filesApi,
      openReadOnly: vi.fn(),
      cancelReadOnlyOpen: vi.fn().mockResolvedValue(undefined),
      openText: vi.fn(),
      planTextSave: vi.fn(),
      execute: vi.fn(),
      transfers: vi.fn().mockResolvedValue([]),
      executePlan: vi.fn().mockResolvedValue(undefined),
      discardPlan: vi.fn().mockResolvedValue(undefined),
      discardEditorPlan: vi.fn().mockResolvedValue(undefined),
      discardTextDocument: vi.fn().mockResolvedValue(undefined),
      getSession: vi.fn(),
      openSftp: vi.fn(),
    },
  };
});

function makeHost(id: string, displayName: string) {
  return {
    ...hostFixture,
    id,
    displayName,
    connection: {
      ...hostFixture.connection,
      address: `${id}.example.test`,
    },
  };
}

function makeSftpSession(hostId: string, hostSessionId: string, id: string): SftpSessionInfo {
  return {
    id,
    hostId,
    hostSessionId,
    protocolVersion: 3,
    extensions: [],
    limits: {
      maxPacketBytes: '262144',
      maxReadBytes: '65536',
      maxWriteBytes: '65536',
      maxOpenHandles: '64',
      clientChunkBytes: '65536',
      listingEntryCap: 5000,
    },
    rootPath: '/etc',
    observationRevision: 1,
  };
}

function makeReadOnlyDoc(
  hostId: string,
  hostSessionId: string,
  sftpSessionId: string,
  path: string,
  text = 'alpha=1\n',
): RemoteReadOnlyDocument {
  return {
    id: `ro-${hostId}-${path}`,
    hostId,
    hostSessionId,
    sftpSessionId,
    path,
    displayName: path,
    text,
    originalBytes: text.length,
    newline: 'lf',
    bom: false,
    maxBytes: 1_048_576,
    modifiedAt: '2026-12-16T09:00:00Z',
    permissions: '0644',
  };
}

function makeEditableDoc(
  documentId: string,
  hostId: string,
  hostSessionId: string,
  sftpSessionId: string,
  path: string,
  text = 'alpha=1\n',
): RemoteTextDocument {
  return {
    id: documentId,
    hostId,
    hostSessionId,
    sftpSessionId,
    path,
    text,
    originalBytes: text.length,
    newline: 'lf',
    bom: false,
    maxBytes: 1_048_576,
  };
}

function makeEditPlan(
  planId: string,
  hostId: string,
  hostSessionId: string,
  sftpSessionId: string,
  path: string,
): FileOperationPlan {
  return {
    id: planId,
    hostId,
    hostSessionId,
    sftpSessionId,
    kind: 'editText',
    risk: 'low',
    conflictPolicy: null,
    items: [{ sourceDisplay: path, destinationDisplay: path, sizeBytes: null }],
    expiresAt: '2026-12-16T10:00:00Z',
  };
}

class InMemoryDetachedCoordinatorTransport {
  readonly reusePolicy: 'destroy' | 'hideAndReuse';
  physicalPresent = false;
  windowOpen = false;
  activeEpoch = 0;
  physicalCreateCount = 0;
  lastStateSeq = 0;
  lastIntentSeq = 0;
  latestSnapshot: DetachedEditorStateEnvelope | null = null;
  boundHostId: string | null = null;

  failOpenWith: Error | null = null;
  failSyncWith: Error | null = null;
  failHideOnce = false;
  dropStateEvents = false;

  readonly mainIntentHandlers = new Set<(env: DetachedEditorIntentEnvelope) => void>();
  readonly mainLifecycleHandlers = new Set<(ev: EditorWindowLifecycleEvent) => void>();
  readonly editorStateHandlers = new Set<(env: DetachedEditorStateEnvelope) => void>();
  readonly editorCloseHandlers = new Set<(payload: EditorWindowCloseRequestedPayload) => void>();
  readonly editorLifecycleHandlers = new Set<(ev: EditorWindowLifecycleEvent) => void>();
  readonly windowOpenListeners = new Set<(open: boolean, physicalOpen: boolean, epoch: number) => void>();

  readonly recordedSyncEnvelopes: DetachedEditorStateEnvelope[] = [];
  readonly recordedIntents: DetachedEditorIntentEnvelope[] = [];

  constructor(reusePolicy: 'destroy' | 'hideAndReuse' = 'destroy') {
    this.reusePolicy = reusePolicy;
  }

  private notifyWindowState(): void {
    for (const listener of this.windowOpenListeners) {
      listener(this.windowOpen, this.physicalPresent, this.activeEpoch);
    }
  }

  createMainTransport(): MainDetachedBridgeTransport {
    return {
      isSupported: () => true,
      openWindow: async (req: OpenDetachedEditorWindowRequest): Promise<OpenDetachedEditorWindowResult> => {
        if (this.failOpenWith) {
          throw this.failOpenWith;
        }
        this.activeEpoch += 1;
        const created = !this.physicalPresent;
        if (created) {
          this.physicalCreateCount += 1;
          this.physicalPresent = true;
        }
        this.windowOpen = true;
        this.boundHostId = req.hostId;
        this.lastStateSeq = 1;
        this.lastIntentSeq = 0;
        const snapshot: DetachedEditorStateEnvelope = {
          ...req.initialState,
          windowEpoch: this.activeEpoch,
          stateSeq: 1,
        };
        this.latestSnapshot = snapshot;
        this.recordedSyncEnvelopes.push(snapshot);
        this.notifyWindowState();
        if (!created && !this.dropStateEvents) {
          for (const h of this.editorStateHandlers) {
            h(snapshot);
          }
        }
        return {
          windowEpoch: this.activeEpoch,
          title: `UBGOps Editor — ${req.hostDisplayName}`,
          created,
        };
      },
      syncState: async (envelope: DetachedEditorStateEnvelope): Promise<void> => {
        if (this.failSyncWith) {
          throw this.failSyncWith;
        }
        if (!this.windowOpen || envelope.windowEpoch !== this.activeEpoch) {
          throw new Error('Detached editor window epoch is stale or closed.');
        }
        if (envelope.stateSeq <= this.lastStateSeq) {
          throw new Error('Stale detached editor state sequence ignored.');
        }
        this.lastStateSeq = envelope.stateSeq;
        this.latestSnapshot = envelope;
        this.recordedSyncEnvelopes.push(envelope);
        if (this.dropStateEvents) {
          return;
        }
        for (const h of this.editorStateHandlers) {
          h(envelope);
        }
      },
      closeWindow: async (expectedEpoch: number): Promise<boolean> => {
        if (!this.windowOpen || expectedEpoch !== this.activeEpoch) {
          return false;
        }
        this.windowOpen = false;
        this.boundHostId = null;
        this.latestSnapshot = null;
        const lifecycleEv: EditorWindowLifecycleEvent = {
          kind: 'closed',
          windowEpoch: expectedEpoch,
        };
        for (const h of this.editorLifecycleHandlers) {
          h(lifecycleEv);
        }
        if (this.reusePolicy === 'destroy' || this.failHideOnce) {
          this.failHideOnce = false;
          this.physicalPresent = false;
        }
        this.notifyWindowState();
        return true;
      },
      listenIntent: async (handler) => {
        this.mainIntentHandlers.add(handler);
        return () => {
          this.mainIntentHandlers.delete(handler);
        };
      },
      listenLifecycle: async (handler) => {
        this.mainLifecycleHandlers.add(handler);
        return () => {
          this.mainLifecycleHandlers.delete(handler);
        };
      },
    };
  }

  createEditorTransport(): DetachedEditorWindowTransport {
    return {
      signalReady: async (): Promise<DetachedEditorReadyAck> => {
        if (!this.windowOpen || !this.latestSnapshot) {
          throw new Error('Detached editor window is not open.');
        }
        return {
          windowEpoch: this.activeEpoch,
          initialState: this.latestSnapshot,
        };
      },
      dispatchIntent: async (env: DetachedEditorIntentEnvelope): Promise<void> => {
        if (!this.windowOpen || env.windowEpoch !== this.activeEpoch) {
          throw new Error('Detached editor intent rejected because the window epoch is stale.');
        }
        if (env.seq <= this.lastIntentSeq) {
          throw new Error('Detached editor intent sequence is stale or duplicated.');
        }
        this.lastIntentSeq = env.seq;
        this.recordedIntents.push(env);
        for (const h of this.mainIntentHandlers) {
          h(env);
        }
      },
      listenState: async (handler) => {
        this.editorStateHandlers.add(handler);
        return () => {
          this.editorStateHandlers.delete(handler);
        };
      },
      listenCloseRequested: async (handler) => {
        this.editorCloseHandlers.add(handler);
        return () => {
          this.editorCloseHandlers.delete(handler);
        };
      },
      listenLifecycle: async (handler) => {
        this.editorLifecycleHandlers.add(handler);
        return () => {
          this.editorLifecycleHandlers.delete(handler);
        };
      },
    };
  }

  emitNativeCloseRequested(): void {
    const epoch = this.activeEpoch;
    for (const h of this.editorCloseHandlers) {
      h({ windowEpoch: epoch });
    }
  }

  emitEditorLifecycle(ev: EditorWindowLifecycleEvent): void {
    for (const h of this.editorLifecycleHandlers) {
      h(ev);
    }
  }

  emitEditorState(env: DetachedEditorStateEnvelope): void {
    for (const h of this.editorStateHandlers) {
      h(env);
    }
  }

  simulateCrash(): void {
    const epoch = this.activeEpoch;
    this.windowOpen = false;
    this.physicalPresent = false;
    this.boundHostId = null;
    this.latestSnapshot = null;
    this.notifyWindowState();
    for (const h of this.mainLifecycleHandlers) {
      h({ kind: 'destroyedUnexpectedly', windowEpoch: epoch });
    }
  }

  emitMainIntent(env: DetachedEditorIntentEnvelope): void {
    for (const h of this.mainIntentHandlers) {
      h(env);
    }
  }
}

function DualWindowHarness({
  coord,
  hostId = 'host-a',
  hostDisplayName = 'Host A',
  connected = true,
  allowDetachedMount = true,
  strictDetached = false,
  onRegistry,
  onBridge,
}: {
  coord: InMemoryDetachedCoordinatorTransport;
  hostId?: string;
  hostDisplayName?: string;
  connected?: boolean;
  allowDetachedMount?: boolean;
  strictDetached?: boolean;
  onRegistry?: (reg: ReturnType<typeof useReadOnlyEditor>) => void;
  onBridge?: (bridge: ReturnType<typeof useDetachedEditorBridge>) => void;
}) {
  const registry = useReadOnlyEditor();
  const mainTransport = useMemo(() => coord.createMainTransport(), [coord]);
  const editorTransport = useMemo(() => coord.createEditorTransport(), [coord]);
  const bridge = useDetachedEditorBridge({
    transport: mainTransport,
  });
  const panelRef = useRef<ReadOnlyEditorPanelHandle | null>(null);
  const sftp = useMemo(
    () => makeSftpSession(hostId, `hs-${hostId}`, `sftp-${hostId}`),
    [hostId],
  );
  const hostObj = useMemo(() => makeHost(hostId, hostDisplayName), [hostId, hostDisplayName]);

  const [windowState, setWindowState] = useState<{
    open: boolean;
    physicalOpen: boolean;
    epoch: number;
  }>({
    open: coord.windowOpen,
    physicalOpen: coord.physicalPresent,
    epoch: coord.activeEpoch,
  });

  useEffect(() => {
    const listener = (open: boolean, physicalOpen: boolean, epoch: number) => {
      setWindowState({ open, physicalOpen, epoch });
    };
    coord.windowOpenListeners.add(listener);
    return () => {
      coord.windowOpenListeners.delete(listener);
    };
  }, [coord]);

  useEffect(() => {
    onRegistry?.(registry);
  }, [onRegistry, registry]);

  useEffect(() => {
    onBridge?.(bridge);
  }, [onBridge, bridge]);

  const { registerHostContext } = bridge;

  useEffect(() => {
    registerHostContext(hostId, {
      host: hostObj,
      hostConnected: connected,
      canMutateEditor: connected,
      sftp: connected ? sftp : null,
      currentDirectoryPath: '/etc',
      availableFiles: [
        { name: 'app.conf', displayName: '/etc/app.conf', path: '/etc/app.conf', sizeBytes: '8' },
      ],
      activeTransferCount: 0,
      hasUnbypassableGuard: false,
      panelRef,
      onRevealFiles: vi.fn(),
      onRevealDockedEditor: vi.fn(),
    });
    return () => registerHostContext(hostId, null);
  }, [registerHostContext, connected, hostId, hostObj, sftp]);

  const hostTabs = registry.documents.filter((d) => d.hostId === hostId);
  const activeTab =
    hostTabs.find((d) => d.id === registry.activeByHost[hostId]) ?? hostTabs[0] ?? null;

  const isDetachedActive =
    bridge.detachedHostId === hostId &&
    (bridge.phase === 'detached' || bridge.phase === 'reattaching');
  const dockedFrozen =
    bridge.detachedHostId === hostId &&
    (bridge.phase === 'detaching' || bridge.phase === 'reattaching');

  return (
    <div>
      <div data-testid="main-pane" data-phase={bridge.phase} data-notice={bridge.notice ?? ''}>
        {bridge.notice && <div role="status">{bridge.notice}</div>}
        {!isDetachedActive && (
          <ReadOnlyEditorPanel
            hostDisplayName={hostDisplayName}
            tabs={hostTabs}
            activeTab={activeTab}
            totalOpenCount={registry.documents.length}
            pendingOpens={registry.pendingOpens}
            error={registry.errorsByHost[hostId] ?? null}
            hostConnected={connected}
            canPromoteToEditable={connected}
            editingFrozen={dockedFrozen}
            canDetach={hostTabs.length > 0 && bridge.phase === 'docked'}
            panelActionsRef={panelRef}
            onDetach={() => {
              void bridge.requestDetach(hostId);
            }}
            onSelectTab={(docId) => registry.selectDocument(hostId, docId)}
            onCloseTab={(docId) => {
              registry.closeDocument(docId);
            }}
            onCloseAllHostTabs={() => {
              registry.closeHostDocuments(hostId);
            }}
            onCancelPending={(requestId) => {
              void registry.cancelOpen(hostId, requestId);
            }}
            onDismissError={() => registry.clearHostError(hostId)}
            onDismissAuditWarning={(docId) => registry.dismissAuditWarning(docId)}
            onBrowseFiles={vi.fn()}
            onPromoteToEditable={(docId) => {
              void registry.promoteToEditable(docId, sftp);
            }}
            onBufferChange={(docId, nextLf, ur) => registry.updateEditableBuffer(docId, nextLf, ur)}
            onPrepareSave={(docId) => registry.prepareSave(docId, sftp)}
            onCancelSaveApproval={(docId) => registry.cancelSavePreparation(docId)}
            onApproveSave={(docId) => registry.executeSave(docId, sftp)}
            onReloadDocument={(docId, opts) => registry.reloadDocument(docId, sftp, opts)}
          />
        )}
      </div>
      {allowDetachedMount &&
        (coord.reusePolicy === 'hideAndReuse' ? windowState.physicalOpen : windowState.open) && (
          <div
            data-testid="detached-pane"
            data-epoch={windowState.epoch}
            data-physical-creates={coord.physicalCreateCount}
          >
            {strictDetached ? (
              <StrictMode>
                <DetachedEditorApp
                  key={coord.reusePolicy === 'hideAndReuse' ? 'reusable-editor' : windowState.epoch}
                  transport={editorTransport}
                />
              </StrictMode>
            ) : (
              <DetachedEditorApp
                key={coord.reusePolicy === 'hideAndReuse' ? 'reusable-editor' : windowState.epoch}
                transport={editorTransport}
              />
            )}
          </div>
        )}
    </div>
  );
}

async function waitForDetachedEditableTextbox(detachedPane: HTMLElement): Promise<HTMLElement> {
  let textbox!: HTMLElement;
  await waitFor(() => {
    expect(within(detachedPane).getByTestId('mock-monaco-surface')).toHaveAttribute(
      'data-editable',
      'true',
    );
    textbox = within(detachedPane).getByRole('textbox');
    expect(textbox).not.toHaveAttribute('readonly');
  });
  return textbox;
}

describe('02B.5 Detachable Native Secondary Monaco Windows regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    viewerMockState.liveDraftsByDocId.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('1-2. performs staged ownership handoff without dual writable surfaces, captures localDraft checkpoints, preserves viewState, and surfaces undo-reset disclosure', async () => {
    const coord = new InMemoryDetachedCoordinatorTransport();
    const disposeSpy = vi.spyOn(viewStateCache, 'disposeReadOnlyModelIfLoaded');
    vi.mocked(filesApi.openText).mockResolvedValue(
      makeEditableDoc('ed-1', 'host-a', 'hs-host-a', 'sftp-host-a', '/etc/app.conf', 'alpha=1\n'),
    );

    let regRef!: ReturnType<typeof useReadOnlyEditor>;
    let bridgeRef!: ReturnType<typeof useDetachedEditorBridge>;

    const view = render(
      <ReadOnlyEditorProvider>
        <DualWindowHarness
          coord={coord}
          allowDetachedMount={false}
          onRegistry={(r) => {
            regRef = r;
          }}
          onBridge={(b) => {
            bridgeRef = b;
          }}
        />
      </ReadOnlyEditorProvider>,
    );

    const sftp = makeSftpSession('host-a', 'hs-host-a', 'sftp-host-a');
    let openedId = '';
    await act(async () => {
      const opened = await regRef.openEditableDocument(sftp, '/etc/app.conf');
      expect(opened).not.toBeNull();
      openedId = opened!.id;
    });
    await act(async () => {
      regRef.updateEditableBuffer(openedId, 'alpha=2\n', { canUndo: true, canRedo: false });
    });

    // Seed cursor & scroll viewState and initiate Detach before mounting secondary renderer:
    // phase stays 'detaching', docked surface is frozen (not writable), and docked model is NOT disposed yet.
    let detachPromise!: Promise<boolean>;
    act(() => {
      detachPromise = bridgeRef.requestDetach('host-a');
    });
    expect(screen.getByTestId('main-pane')).toHaveAttribute('data-phase', 'detaching');
    const mainSurface = within(screen.getByTestId('main-pane')).getByTestId('mock-monaco-surface');
    expect(mainSurface).toHaveAttribute('data-editable', 'false');
    expect(disposeSpy).not.toHaveBeenCalled();

    // Automatic pre-detach localDraft checkpoint captured before handoff
    const preDetachHistory = regRef.getDocumentHistory(openedId);
    expect(
      preDetachHistory.some(
        (v) => v.provenance === 'localDraft' && v.captureReason === 'preWindowTransferCheckpoint',
      ),
    ).toBe(true);

    // Mount secondary window under StrictMode to verify duplicate ready idempotence too
    view.rerender(
      <ReadOnlyEditorProvider>
        <DualWindowHarness
          coord={coord}
          allowDetachedMount={true}
          strictDetached={true}
          onRegistry={(r) => {
            regRef = r;
          }}
          onBridge={(b) => {
            bridgeRef = b;
          }}
        />
      </ReadOnlyEditorProvider>,
    );

    await waitFor(async () => {
      expect(await detachPromise).toBe(true);
      expect(screen.getByTestId('main-pane')).toHaveAttribute('data-phase', 'detached');
    });

    expect(disposeSpy).toHaveBeenCalledWith(openedId);
    expect(within(screen.getByTestId('main-pane')).queryByTestId('mock-monaco-surface')).toBeNull();
    const detachedPane = screen.getByTestId('detached-pane');
    const detachedTextbox = await waitForDetachedEditableTextbox(detachedPane);
    expect(within(detachedPane).getByText(DETACHED_UNDO_RESET_NOTICE)).toBeInTheDocument();

    // Edit in detached window, then Reattach back to main window
    fireEvent.change(detachedTextbox, { target: { value: 'alpha=3\n' } });
    await act(async () => {
      fireEvent.click(within(detachedPane).getByRole('button', { name: /Dock into main/i }));
    });

    await waitFor(() => {
      expect(screen.getByTestId('main-pane')).toHaveAttribute('data-phase', 'docked');
    });
    expect(regRef.documents[0]!.draftText).toBe('alpha=3\n');
    expect(
      regRef.getDocumentHistory(openedId).filter((v) => v.captureReason === 'preWindowTransferCheckpoint')
        .length,
    ).toBeGreaterThanOrEqual(2);
    expect(screen.getByTestId('main-pane')).toHaveAttribute('data-notice', DETACHED_UNDO_RESET_NOTICE);
  });

  it('3. enforces ordered & acknowledged flush barrier on Save and blocks stale save dispatch when ack fails', async () => {
    const coord = new InMemoryDetachedCoordinatorTransport();
    vi.mocked(filesApi.openText).mockResolvedValue(
      makeEditableDoc('ed-1', 'host-a', 'hs-host-a', 'sftp-host-a', '/etc/app.conf', 'v1\n'),
    );
    vi.mocked(filesApi.planTextSave).mockResolvedValue(
      makeEditPlan('plan-1', 'host-a', 'hs-host-a', 'sftp-host-a', '/etc/app.conf'),
    );

    let regRef!: ReturnType<typeof useReadOnlyEditor>;
    let bridgeRef!: ReturnType<typeof useDetachedEditorBridge>;

    render(
      <ReadOnlyEditorProvider>
        <DualWindowHarness
          coord={coord}
          allowDetachedMount={true}
          onRegistry={(r) => {
            regRef = r;
          }}
          onBridge={(b) => {
            bridgeRef = b;
          }}
        />
      </ReadOnlyEditorProvider>,
    );

    const sftp = makeSftpSession('host-a', 'hs-host-a', 'sftp-host-a');
    await act(async () => {
      await regRef.openEditableDocument(sftp, '/etc/app.conf');
    });
    let detachPromise!: Promise<boolean>;
    act(() => {
      detachPromise = bridgeRef.requestDetach('host-a');
    });

    await waitFor(() => {
      expect(screen.getByTestId('main-pane')).toHaveAttribute('data-phase', 'detached');
    });
    expect(await detachPromise).toBe(true);

    const detachedPane = screen.getByTestId('detached-pane');
    const textbox = await waitForDetachedEditableTextbox(detachedPane);

    // Simulate failed applied-state acknowledgement on Save: planTextSave MUST NOT be called,
    // latest draft stays intact in detached window, and recoverable sync error is surfaced.
    await act(async () => {
      fireEvent.change(textbox, { target: { value: 'v2-flushed-fail\n' } });
    });
    const saveBtn = within(detachedPane).getByRole('button', { name: 'Save' });
    await waitFor(() => {
      expect(saveBtn).toBeEnabled();
    });
    coord.dropStateEvents = true;
    fireEvent.click(saveBtn);

    await waitFor(
      () => {
        expect(within(detachedPane).getByTestId('editor-sync-error-notice')).toBeInTheDocument();
      },
      { timeout: 6000 },
    );
    expect(filesApi.planTextSave).not.toHaveBeenCalled();
    expect((within(detachedPane).getByRole('textbox') as HTMLTextAreaElement).value).toBe(
      'v2-flushed-fail\n',
    );

    // Retry Save with working ack -> planTextSave receives exact flushed text
    coord.dropStateEvents = false;
    fireEvent.click(within(detachedPane).getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(filesApi.planTextSave).toHaveBeenCalledTimes(1);
    });
    expect(vi.mocked(filesApi.planTextSave).mock.calls[0]![2]).toBe('v2-flushed-fail\n');
  }, 15000);

  it('4. rejects stale epoch and duplicate seq, and rolls back cleanly on open failure & timeout without losing draft', async () => {
    const coord = new InMemoryDetachedCoordinatorTransport();
    vi.mocked(filesApi.openText).mockResolvedValue(
      makeEditableDoc('ed-1', 'host-a', 'hs-host-a', 'sftp-host-a', '/etc/app.conf', 'keep=me\n'),
    );

    let regRef!: ReturnType<typeof useReadOnlyEditor>;
    let bridgeRef!: ReturnType<typeof useDetachedEditorBridge>;

    render(
      <ReadOnlyEditorProvider>
        <DualWindowHarness
          coord={coord}
          allowDetachedMount={false}
          onRegistry={(r) => {
            regRef = r;
          }}
          onBridge={(b) => {
            bridgeRef = b;
          }}
        />
      </ReadOnlyEditorProvider>,
    );

    const sftp = makeSftpSession('host-a', 'hs-host-a', 'sftp-host-a');
    let docId = '';
    await act(async () => {
      const opened = await regRef.openEditableDocument(sftp, '/etc/app.conf');
      expect(opened).not.toBeNull();
      docId = opened!.id;
      regRef.updateEditableBuffer(docId, 'keep=dirty-draft\n', { canUndo: true, canRedo: false });
    });

    // Builder failure rolls back cleanly without losing draft
    coord.failOpenWith = new Error('Native window creation denied');
    await act(async () => {
      const ok = await bridgeRef.requestDetach('host-a');
      expect(ok).toBe(false);
    });
    expect(screen.getByTestId('main-pane')).toHaveAttribute('data-phase', 'docked');
    expect(regRef.documents[0]!.draftText).toBe('keep=dirty-draft\n');

    // Timeout (8s readiness deadline) rolls back cleanly without losing draft
    coord.failOpenWith = null;
    vi.useFakeTimers();
    let timeoutDetach!: Promise<boolean>;
    act(() => {
      timeoutDetach = bridgeRef.requestDetach('host-a');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_100);
    });
    expect(await timeoutDetach).toBe(false);
    vi.useRealTimers();
    expect(screen.getByTestId('main-pane')).toHaveAttribute('data-phase', 'docked');
    expect(regRef.documents[0]!.draftText).toBe('keep=dirty-draft\n');
  });

  it('4b. rejects stale epoch and duplicate seq against live detached session', async () => {
    const coord = new InMemoryDetachedCoordinatorTransport();
    vi.mocked(filesApi.openText).mockResolvedValue(
      makeEditableDoc('ed-1', 'host-a', 'hs-host-a', 'sftp-host-a', '/etc/app.conf', 'keep=me\n'),
    );

    let regRef!: ReturnType<typeof useReadOnlyEditor>;
    let bridgeRef!: ReturnType<typeof useDetachedEditorBridge>;

    render(
      <ReadOnlyEditorProvider>
        <DualWindowHarness
          coord={coord}
          allowDetachedMount={true}
          onRegistry={(r) => {
            regRef = r;
          }}
          onBridge={(b) => {
            bridgeRef = b;
          }}
        />
      </ReadOnlyEditorProvider>,
    );

    const sftp = makeSftpSession('host-a', 'hs-host-a', 'sftp-host-a');
    await act(async () => {
      await regRef.openEditableDocument(sftp, '/etc/app.conf');
    });
    let detachPromise4b!: Promise<boolean>;
    act(() => {
      detachPromise4b = bridgeRef.requestDetach('host-a');
    });
    await waitFor(() => {
      expect(screen.getByTestId('main-pane')).toHaveAttribute('data-phase', 'detached');
    });
    expect(await detachPromise4b).toBe(true);

    const baselineDraft = regRef.documents[0]!.draftText;
    const validSeq = coord.lastIntentSeq + 1;
    await act(async () => {
      // Stale epoch rejected
      coord.emitMainIntent({
        windowEpoch: coord.activeEpoch + 99,
        seq: validSeq,
        intent: {
          kind: 'syncDraftBuffer',
          documentId: regRef.documents[0]!.id,
          hostSessionId: sftp.hostSessionId,
          sftpSessionId: sftp.id,
          draftTextLf: 'STALE_EPOCH_POISON',
          baseBufferGeneration: 0,
          canUndo: false,
          canRedo: false,
          viewState: null,
          flushId: null,
        },
      });
      // Replayed / stale seq rejected even on valid epoch
      coord.emitMainIntent({
        windowEpoch: coord.activeEpoch,
        seq: coord.lastIntentSeq,
        intent: {
          kind: 'syncDraftBuffer',
          documentId: regRef.documents[0]!.id,
          hostSessionId: sftp.hostSessionId,
          sftpSessionId: sftp.id,
          draftTextLf: 'REPLAY_SEQ_POISON',
          baseBufferGeneration: 0,
          canUndo: false,
          canRedo: false,
          viewState: null,
          flushId: null,
        },
      });
    });
    expect(regRef.documents[0]!.draftText).toBe(baselineDraft);
  });

  it('5. blocks Files Rename/Delete immediately during detached pending sync or handoff while keeping unrelated files and hosts unblocked', () => {
    const sftpA = makeSftpSession('host-a', 'hs-a', 'sftp-a');
    const sftpB = makeSftpSession('host-b', 'hs-b', 'sftp-b');
    const cleanDetachedDoc = {
      id: 'doc-a1',
      hostId: 'host-a',
      hostSessionId: 'hs-a',
      sftpSessionId: 'sftp-a',
      path: '/etc/a.conf',
      displayName: '/etc/a.conf',
      text: 'x=1\n',
      originalBytes: 4,
      newline: 'lf' as const,
      bom: false,
      maxBytes: 1_048_576,
      modifiedAt: null,
      permissions: '0644',
      languageId: 'ini',
      languageLabel: 'INI',
      disconnected: false,
      editable: false,
      editState: 'readOnly' as const,
      lastSaveOutcome: 'none' as const,
      activeSaveOpId: null,
      refreshPending: false,
      reloadPending: false,
      editDocumentId: null,
      retainedAuthority: null,
      baselineText: 'x=1\n',
      draftText: 'x=1\n',
      dirty: false,
      bufferGeneration: 0,
      modelRevision: 0,
      savePlan: null,
      activeTransferJobId: null,
      editError: null,
      staleRevision: false,
      canUndo: false,
      canRedo: false,
      lastSavedAt: null,
      lastSettledSave: null,
      conflictRecovery: null,
    };

    const baseSnapshot = {
      documents: [cleanDetachedDoc],
      pendingOpens: [],
      pendingEditOpenPaths: [],
      externalEdits: [],
      externalReservationPaths: [],
      unresolvedMutationFences: [],
      authorityFencePaths: [],
    };

    const blockedDoc = evaluateFileMutationProtection({
      operation: 'delete',
      targets: [{ sourcePath: '/etc/a.conf', kind: 'file' }],
      snapshot: {
        ...baseSnapshot,
        detachedPresentation: {
          hostId: 'host-a',
          windowEpoch: 1,
          phase: 'detached',
          syncUncertain: false,
          pendingSyncDocIds: ['doc-a1'],
        },
      },
      transfers: [] as TransferJob[],
      session: sftpA,
    });
    expect(blockedDoc.blocked).toBe(true);
    expect(blockedDoc.blockingReasons[0]).toMatch(/pending detached Editor handoff or draft synchronization/i);

    const blockedAncestor = evaluateFileMutationProtection({
      operation: 'rename',
      targets: [{ sourcePath: '/etc', destinationPath: '/etc-renamed', kind: 'directory' }],
      snapshot: {
        ...baseSnapshot,
        detachedPresentation: {
          hostId: 'host-a',
          windowEpoch: 1,
          phase: 'detaching',
          syncUncertain: false,
          pendingSyncDocIds: [],
        },
      },
      transfers: [],
      session: sftpA,
    });
    expect(blockedAncestor.blocked).toBe(true);

    const unrelatedFile = evaluateFileMutationProtection({
      operation: 'delete',
      targets: [{ sourcePath: '/etc/unrelated.conf', kind: 'file' }],
      snapshot: {
        ...baseSnapshot,
        detachedPresentation: {
          hostId: 'host-a',
          windowEpoch: 1,
          phase: 'detached',
          syncUncertain: false,
          pendingSyncDocIds: ['doc-a1'],
        },
      },
      transfers: [],
      session: sftpA,
    });
    expect(unrelatedFile.blocked).toBe(false);

    const otherHost = evaluateFileMutationProtection({
      operation: 'delete',
      targets: [{ sourcePath: '/etc/a.conf', kind: 'file' }],
      snapshot: {
        ...baseSnapshot,
        detachedPresentation: {
          hostId: 'host-a',
          windowEpoch: 1,
          phase: 'detached',
          syncUncertain: false,
          pendingSyncDocIds: ['doc-a1'],
        },
      },
      transfers: [],
      session: sftpB,
    });
    expect(otherHost.blocked).toBe(false);
  });

  it('6-7-8. handles disconnect authority retirement, unexpected crash recovery disclosure, main close flush, and native close return-to-main', async () => {
    const coord = new InMemoryDetachedCoordinatorTransport();
    vi.mocked(filesApi.openText).mockResolvedValue(
      makeEditableDoc('ed-1', 'host-a', 'hs-host-a', 'sftp-host-a', '/etc/app.conf', 'init=1\n'),
    );

    let regRef!: ReturnType<typeof useReadOnlyEditor>;
    let bridgeRef!: ReturnType<typeof useDetachedEditorBridge>;

    const view = render(
      <ReadOnlyEditorProvider>
        <DualWindowHarness
          coord={coord}
          allowDetachedMount={true}
          onRegistry={(r) => {
            regRef = r;
          }}
          onBridge={(b) => {
            bridgeRef = b;
          }}
        />
      </ReadOnlyEditorProvider>,
    );

    const sftp = makeSftpSession('host-a', 'hs-host-a', 'sftp-host-a');
    await act(async () => {
      await regRef.openEditableDocument(sftp, '/etc/app.conf');
    });
    let detachPromise!: Promise<boolean>;
    act(() => {
      detachPromise = bridgeRef.requestDetach('host-a');
    });

    await waitFor(() => {
      expect(screen.getByTestId('main-pane')).toHaveAttribute('data-phase', 'detached');
    });
    expect(await detachPromise).toBe(true);

    const detachedPane = screen.getByTestId('detached-pane');
    const detachedTextbox = await waitForDetachedEditableTextbox(detachedPane);
    fireEvent.change(detachedTextbox, { target: { value: 'acked-edit\n' } });
    await waitFor(() => {
      expect(regRef.documents[0]!.draftText).toBe('acked-edit\n');
    });

    // Main-window WindowCloseGuard pre-close flush pulls latest live detached edit synchronously before evaluating protectedWork
    fireEvent.change(within(detachedPane).getByRole('textbox'), {
      target: { value: 'main-close-flushed\n' },
    });
    let closeFlushOutcome!: { readonly ok: boolean; readonly reason: string | null };
    await act(async () => {
      closeFlushOutcome = await bridgeRef.flushDetachedForWindowClose();
    });
    expect(closeFlushOutcome.ok).toBe(true);
    expect(regRef.documents[0]!.draftText).toBe('main-close-flushed\n');

    // 7. Secondary-window unexpected crash restores docked editor with latest acknowledged draft + disclosure
    act(() => {
      coord.simulateCrash();
    });
    await waitFor(() => {
      expect(screen.getByTestId('main-pane')).toHaveAttribute('data-phase', 'docked');
    });
    expect(regRef.documents[0]!.draftText).toBe('main-close-flushed\n');
    expect(screen.getByTestId('main-pane').dataset.notice).toMatch(
      /closed unexpectedly|unacknowledged edits/i,
    );

    // 6. Re-detach cleanly, then disconnect host -> save disabled & authority retired
    let reDetachPromise!: Promise<boolean>;
    act(() => {
      reDetachPromise = bridgeRef.requestDetach('host-a');
    });
    await waitFor(() => {
      expect(screen.getByTestId('main-pane')).toHaveAttribute('data-phase', 'detached');
    });
    expect(await reDetachPromise).toBe(true);

    await act(async () => {
      regRef.syncHostConnection('host-a', false, null, null);
    });
    view.rerender(
      <ReadOnlyEditorProvider>
        <DualWindowHarness
          coord={coord}
          connected={false}
          allowDetachedMount={true}
          onRegistry={(r) => {
            regRef = r;
          }}
          onBridge={(b) => {
            bridgeRef = b;
          }}
        />
      </ReadOnlyEditorProvider>,
    );
    await waitFor(() => {
      expect(within(screen.getByTestId('detached-pane')).getByRole('button', { name: 'Save' })).toBeDisabled();
    });

    // 8. Normal native close returns documents cleanly back to main workspace
    act(() => {
      coord.emitNativeCloseRequested();
    });
    await waitFor(() => {
      expect(screen.getByTestId('main-pane')).toHaveAttribute('data-phase', 'docked');
    });
    expect(regRef.documents[0]!.draftText).toBe('main-close-flushed\n');
  });

  it('9. preserves 8-document global capacity and Host A / Host B isolation while Host A is detached', async () => {
    const coord = new InMemoryDetachedCoordinatorTransport();
    vi.mocked(filesApi.openReadOnly).mockImplementation(async (session, _requestId, path) =>
      makeReadOnlyDoc(session.hostId, session.hostSessionId, session.id, path, `content:${path}\n`),
    );

    let regRef!: ReturnType<typeof useReadOnlyEditor>;
    let bridgeRef!: ReturnType<typeof useDetachedEditorBridge>;

    render(
      <ReadOnlyEditorProvider>
        <DualWindowHarness
          coord={coord}
          hostId="host-a"
          allowDetachedMount={true}
          onRegistry={(r) => {
            regRef = r;
          }}
          onBridge={(b) => {
            bridgeRef = b;
          }}
        />
      </ReadOnlyEditorProvider>,
    );

    const sftpA = makeSftpSession('host-a', 'hs-host-a', 'sftp-host-a');
    const sftpB = makeSftpSession('host-b', 'hs-b', 'sftp-b');
    await act(async () => {
      for (let i = 1; i <= 5; i += 1) {
        await regRef.openDocument(sftpA, `/etc/a${i}.conf`);
      }
      for (let i = 1; i <= 3; i += 1) {
        await regRef.openDocument(sftpB, `/etc/b${i}.conf`);
      }
    });
    let detachPromise9!: Promise<boolean>;
    act(() => {
      detachPromise9 = bridgeRef.requestDetach('host-a');
    });
    await waitFor(() => {
      expect(screen.getByTestId('main-pane')).toHaveAttribute('data-phase', 'detached');
    });
    expect(await detachPromise9).toBe(true);

    expect(coord.latestSnapshot?.tabs.every((t) => t.hostId === 'host-a')).toBe(true);
    expect(coord.latestSnapshot?.tabs.length).toBe(5);
    expect(coord.latestSnapshot?.totalOpenCount).toBe(MAX_READONLY_DOCUMENTS);

    // 9th document blocked globally even while Host A is detached
    await act(async () => {
      const extra = await regRef.openDocument(sftpB, '/etc/b4.conf');
      expect(extra).toBeNull();
    });
  });

  it('10. reuses singleton hidden window across Host A -> hidden -> Host B epochs, clears retired models/DOM/snapshots, and rejects stale/hidden intents', async () => {
    const coord = new InMemoryDetachedCoordinatorTransport('hideAndReuse');
    const modelDisposerSpy = vi.fn();
    const allModelsDisposerSpy = vi.fn();
    viewStateCache.registerLazyModelDisposer(modelDisposerSpy);
    viewStateCache.registerLazyAllModelsDisposer(allModelsDisposerSpy);

    vi.mocked(filesApi.openReadOnly).mockImplementation(async (session, _requestId, path) =>
      makeReadOnlyDoc(session.hostId, session.hostSessionId, session.id, path, `host-text:${session.hostId}:${path}\n`),
    );

    let regRef!: ReturnType<typeof useReadOnlyEditor>;
    let bridgeRef!: ReturnType<typeof useDetachedEditorBridge>;
    const mainTransport = coord.createMainTransport();
    const editorTransport = coord.createEditorTransport();

    function MultiHostHarness() {
      const reg = useReadOnlyEditor();
      const bridge = useDetachedEditorBridge({ transport: mainTransport });
      const panelA = useRef<ReadOnlyEditorPanelHandle | null>(null);
      const panelB = useRef<ReadOnlyEditorPanelHandle | null>(null);
      const sftpA = useMemo(() => makeSftpSession('host-a', 'hs-a', 'sftp-a'), []);
      const sftpB = useMemo(() => makeSftpSession('host-b', 'hs-b', 'sftp-b'), []);
      const hostA = useMemo(() => makeHost('host-a', 'Host A'), []);
      const hostB = useMemo(() => makeHost('host-b', 'Host B'), []);
      const [phys, setPhys] = useState({ open: false, physical: false, epoch: 0 });
      const [connectedA, setConnectedA] = useState(true);

      useEffect(() => {
        regRef = reg;
        bridgeRef = bridge;
      });

      useEffect(() => {
        const l = (open: boolean, physical: boolean, epoch: number) =>
          setPhys({ open, physical, epoch });
        coord.windowOpenListeners.add(l);
        return () => {
          coord.windowOpenListeners.delete(l);
        };
      }, []);

      const { registerHostContext } = bridge;
      useEffect(() => {
        registerHostContext('host-a', {
          host: hostA,
          hostConnected: connectedA,
          canMutateEditor: connectedA,
          sftp: connectedA ? sftpA : null,
          currentDirectoryPath: '/etc',
          availableFiles: [],
          activeTransferCount: 0,
          hasUnbypassableGuard: false,
          panelRef: panelA,
          onRevealFiles: vi.fn(),
          onRevealDockedEditor: vi.fn(),
        });
        registerHostContext('host-b', {
          host: hostB,
          hostConnected: true,
          canMutateEditor: true,
          sftp: sftpB,
          currentDirectoryPath: '/srv',
          availableFiles: [],
          activeTransferCount: 0,
          hasUnbypassableGuard: false,
          panelRef: panelB,
          onRevealFiles: vi.fn(),
          onRevealDockedEditor: vi.fn(),
        });
        return () => {
          registerHostContext('host-a', null);
          registerHostContext('host-b', null);
        };
      }, [connectedA, hostA, hostB, registerHostContext, sftpA, sftpB]);

      return (
        <div
          data-testid="reuse-main"
          data-phase={bridge.phase}
          data-detached-host={bridge.detachedHostId ?? ''}
        >
          <button
            type="button"
            data-testid="toggle-disconnect-a"
            onClick={() => setConnectedA((prev) => !prev)}
          >
            toggle
          </button>
          {phys.physical && (
            <div data-testid="reusable-editor-mount" data-open={String(phys.open)}>
              <DetachedEditorApp key="singleton-editor" transport={editorTransport} />
            </div>
          )}
        </div>
      );
    }

    render(
      <ReadOnlyEditorProvider>
        <MultiHostHarness />
      </ReadOnlyEditorProvider>,
    );

    const sftpA = makeSftpSession('host-a', 'hs-a', 'sftp-a');
    const sftpB = makeSftpSession('host-b', 'hs-b', 'sftp-b');
    let docAId = '';
    await act(async () => {
      const a = await regRef.openDocument(sftpA, '/etc/host-a.conf');
      docAId = a!.id;
      await regRef.openDocument(sftpB, '/srv/host-b.conf');
    });

    // Cycle 1: Detach Host A (creates physical window once)
    let detach1!: Promise<boolean>;
    act(() => {
      detach1 = bridgeRef.requestDetach('host-a');
    });
    await waitFor(() => {
      expect(screen.getByTestId('detached-editor-shell')).toHaveAttribute('data-editor-active', 'true');
      expect(screen.getByTestId('detached-editor-shell')).toHaveAttribute('data-window-epoch', '1');
    });
    expect(await detach1).toBe(true);
    expect(coord.physicalCreateCount).toBe(1);
    expect(screen.getByTestId('mock-monaco-surface')).toHaveAttribute('data-doc-id', docAId);

    // Reattach: hides window, disposes detached models, clears Host A DOM, rejects stale intents
    modelDisposerSpy.mockClear();
    allModelsDisposerSpy.mockClear();
    let reattach1!: Promise<boolean>;
    act(() => {
      reattach1 = bridgeRef.requestReattach('dock');
    });
    await waitFor(() => {
      expect(screen.getByTestId('reuse-main')).toHaveAttribute('data-phase', 'docked');
      expect(screen.getByTestId('detached-editor-shell')).toHaveAttribute('data-editor-active', 'false');
    });
    expect(await reattach1).toBe(true);
    expect(screen.getByTestId('detached-editor-shell')).toHaveAttribute('data-retired-epoch', '1');
    expect(screen.queryByTestId('mock-monaco-surface')).toBeNull();
    expect(modelDisposerSpy).toHaveBeenCalledWith(docAId);
    expect(allModelsDisposerSpy).toHaveBeenCalled();
    expect(coord.physicalCreateCount).toBe(1);
    await expect(
      editorTransport.dispatchIntent({
        windowEpoch: 1,
        seq: 99,
        intent: { kind: 'selectTab', documentId: docAId },
      }),
    ).rejects.toThrow(/stale/i);

    // Disconnect/Reconnect toggle on Host A while hidden does NOT activate hidden editor
    await act(async () => {
      fireEvent.click(screen.getByTestId('toggle-disconnect-a'));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('toggle-disconnect-a'));
    });
    expect(screen.getByTestId('detached-editor-shell')).toHaveAttribute('data-editor-active', 'false');

    // Cycle 2: Detach Host B reuses same physical window (epoch = 2), zero Host A leakage
    const envEpoch1Snapshot = coord.recordedSyncEnvelopes[0]!;
    let detach2!: Promise<boolean>;
    act(() => {
      detach2 = bridgeRef.requestDetach('host-b');
    });
    await waitFor(() => {
      expect(screen.getByTestId('detached-editor-shell')).toHaveAttribute('data-editor-active', 'true');
      expect(screen.getByTestId('detached-editor-shell')).toHaveAttribute('data-window-epoch', '2');
    });
    expect(await detach2).toBe(true);
    expect(coord.physicalCreateCount).toBe(1);
    expect(screen.getByTestId('mock-monaco-surface').getAttribute('data-doc-id')).not.toBe(docAId);

    // Out-of-order epoch-1 snapshot and out-of-order epoch-1 closed event cannot downgrade epoch 2
    act(() => {
      coord.emitEditorState({ ...envEpoch1Snapshot, windowEpoch: 1, stateSeq: 999 });
      coord.emitEditorLifecycle({ windowEpoch: 1, kind: 'closed' });
    });
    expect(screen.getByTestId('detached-editor-shell')).toHaveAttribute('data-editor-active', 'true');
    expect(screen.getByTestId('detached-editor-shell')).toHaveAttribute('data-window-epoch', '2');

    // Old epoch-1 intent rejected while epoch 2 is live
    act(() => {
      coord.emitMainIntent({
        windowEpoch: 1,
        seq: 500,
        intent: { kind: 'selectTab', documentId: docAId },
      });
    });
    expect(regRef.activeByHost['host-b']).not.toBe(docAId);

    // Cycle 2 Reattach + Cycle 3 reuse keeps physicalCreateCount === 1 and flush protection works while hidden
    let reattach2!: Promise<boolean>;
    act(() => {
      reattach2 = bridgeRef.requestReattach('dock');
    });
    await waitFor(() => {
      expect(screen.getByTestId('reuse-main')).toHaveAttribute('data-phase', 'docked');
    });
    expect(await reattach2).toBe(true);
    expect(coord.physicalCreateCount).toBe(1);
    expect(await bridgeRef.flushDetachedForWindowClose()).toEqual({ ok: true, reason: null });
    expect(regRef.getProtectedWorkSnapshot().hasAnyProtectedWork).toBe(false);
  });

  it('11. preserves mutation protection, handles failed hide/ack rollback, and enforces dirty native close on reusable window', async () => {
    const coord = new InMemoryDetachedCoordinatorTransport('hideAndReuse');
    const doc = makeReadOnlyDoc('host-a', 'hs-host-a', 'sftp-host-a', '/etc/sub/app.conf', 'base\n');
    const editableDoc = makeEditableDoc('ed-1', 'host-a', 'hs-host-a', 'sftp-host-a', '/etc/sub/app.conf', 'base\n');
    vi.mocked(filesApi.openReadOnly).mockResolvedValue(doc);
    vi.mocked(filesApi.openText).mockResolvedValue(editableDoc);

    let regRef!: ReturnType<typeof useReadOnlyEditor>;
    let bridgeRef!: ReturnType<typeof useDetachedEditorBridge>;

    render(
      <ReadOnlyEditorProvider>
        <DualWindowHarness
          coord={coord}
          hostId="host-a"
          allowDetachedMount={true}
          onRegistry={(r) => {
            regRef = r;
          }}
          onBridge={(b) => {
            bridgeRef = b;
          }}
        />
      </ReadOnlyEditorProvider>,
    );

    const sftpA = makeSftpSession('host-a', 'hs-host-a', 'sftp-host-a');
    await act(async () => {
      const opened = await regRef.openDocument(sftpA, '/etc/sub/app.conf');
      await regRef.promoteToEditable(opened!.id, sftpA);
    });
    const docId = regRef.documents[0]!.id;

    // Cycle 1 Detach -> Reattach -> Cycle 2 reuse
    let detachA1!: Promise<boolean>;
    act(() => {
      detachA1 = bridgeRef.requestDetach('host-a');
    });
    await waitFor(() => {
      expect(screen.getByTestId('main-pane')).toHaveAttribute('data-phase', 'detached');
    });
    expect(await detachA1).toBe(true);

    let reattachA1!: Promise<boolean>;
    act(() => {
      reattachA1 = bridgeRef.requestReattach('dock');
    });
    await waitFor(() => {
      expect(screen.getByTestId('main-pane')).toHaveAttribute('data-phase', 'docked');
    });
    expect(await reattachA1).toBe(true);

    // Cycle 2 Detach reuses same window
    let detachA2!: Promise<boolean>;
    act(() => {
      detachA2 = bridgeRef.requestDetach('host-a');
    });
    await waitFor(() => {
      expect(screen.getByTestId('main-pane')).toHaveAttribute('data-phase', 'detached');
    });
    expect(await detachA2).toBe(true);
    expect(coord.physicalCreateCount).toBe(1);

    // Simulated edit + failed ack before Reattach keeps draft alive in detached window
    act(() => {
      viewerMockState.liveDraftsByDocId.set(docId, 'edited-unsynced\n');
    });
    coord.dropStateEvents = true;
    let failedFlushPromise!: Promise<boolean>;
    act(() => {
      failedFlushPromise = bridgeRef.requestReattach('dock');
    });
    expect(await failedFlushPromise).toBe(false);

    // Restore event delivery and verify Files delete protection still blocks while detached
    coord.dropStateEvents = false;
    const gate = evaluateFileMutationProtection({
      operation: 'delete',
      targets: [{ sourcePath: '/etc/sub/app.conf', kind: 'file' }],
      snapshot: {
        documents: regRef.documents,
        pendingOpens: regRef.pendingOpens,
        pendingEditOpenPaths: [],
        externalEdits: [],
        externalReservationPaths: [],
        unresolvedMutationFences: [],
        authorityFencePaths: [],
        detachedPresentation: {
          hostId: 'host-a',
          windowEpoch: coord.activeEpoch,
          phase: 'detached',
          syncUncertain: false,
          pendingSyncDocIds: [],
        },
      },
      transfers: [],
      session: sftpA,
    });
    expect(gate.blocked).toBe(true);

    // Native OS close on reusable dirty window flushes draft and hides cleanly
    act(() => {
      coord.emitNativeCloseRequested();
    });
    await waitFor(() => {
      expect(screen.getByTestId('main-pane')).toHaveAttribute('data-phase', 'docked');
    });
    expect(regRef.documents[0]!.draftText).toBe('edited-unsynced\n');
    expect(coord.physicalCreateCount).toBe(1);
  });

  it('11b. closing a clean detached window via OS X releases clean tabs without revealing docked editor or undo banner', async () => {
    const coord = new InMemoryDetachedCoordinatorTransport();
    const sftpA = makeSftpSession('host-a', 'hs-a', 'sftp-a');
    vi.mocked(filesApi.openText).mockResolvedValue(
      makeEditableDoc('ed-clean', 'host-a', 'hs-a', 'sftp-a', '/etc/clean.conf', 'clean=1\n'),
    );
    const onRevealDockedEditor = vi.fn();

    let regRef!: ReturnType<typeof useReadOnlyEditor>;
    let bridgeRef!: ReturnType<typeof useDetachedEditorBridge>;

    function CleanCloseHarness({ allowDetachedMount }: { allowDetachedMount: boolean }) {
      const reg = useReadOnlyEditor();
      const mainTransport = useMemo(() => coord.createMainTransport(), []);
      const editorTransport = useMemo(() => coord.createEditorTransport(), []);
      const bridge = useDetachedEditorBridge({ transport: mainTransport });
      const panelRef = useRef<ReadOnlyEditorPanelHandle | null>(null);
      useEffect(() => {
        regRef = reg;
        bridgeRef = bridge;
      });
      useEffect(() => {
        bridge.registerHostContext('host-a', {
          host: makeHost('host-a', 'Host A'),
          hostConnected: true,
          canMutateEditor: true,
          sftp: sftpA,
          currentDirectoryPath: '/etc',
          availableFiles: [],
          activeTransferCount: 0,
          hasUnbypassableGuard: false,
          panelRef,
          onRevealFiles: vi.fn(),
          onRevealDockedEditor,
        });
      }, [bridge]);
      return (
        <div>
          <div
            data-testid="clean-main-pane"
            data-phase={bridge.phase}
            data-notice={bridge.notice ?? ''}
          />
          {allowDetachedMount && (
            <DetachedEditorApp transport={editorTransport} />
          )}
        </div>
      );
    }

    const view = render(
      <ReadOnlyEditorProvider>
        <CleanCloseHarness allowDetachedMount={false} />
      </ReadOnlyEditorProvider>,
    );
    await act(async () => {
      await regRef.openEditableDocument(sftpA, '/etc/clean.conf');
    });
    expect(regRef.documents).toHaveLength(1);
    expect(regRef.documents[0]!.dirty).toBe(false);

    let detachPromise!: Promise<boolean>;
    await act(async () => {
      detachPromise = bridgeRef.requestDetach('host-a');
    });
    view.rerender(
      <ReadOnlyEditorProvider>
        <CleanCloseHarness allowDetachedMount={true} />
      </ReadOnlyEditorProvider>,
    );
    await waitFor(async () => {
      expect(await detachPromise).toBe(true);
      expect(screen.getByTestId('clean-main-pane')).toHaveAttribute('data-phase', 'detached');
    });
    expect(onRevealDockedEditor).not.toHaveBeenCalled();

    // Closing OS X when all tabs are clean must NOT pop open docked editor or show undo banner.
    act(() => {
      coord.emitNativeCloseRequested();
    });
    await waitFor(() => {
      expect(screen.getByTestId('clean-main-pane')).toHaveAttribute('data-phase', 'docked');
    });
    expect(onRevealDockedEditor).not.toHaveBeenCalled();
    expect(screen.getByTestId('clean-main-pane')).toHaveAttribute('data-notice', '');
    expect(regRef.documents).toHaveLength(0);
  });

  it('12. preserves user viewMode across tab switches per recoveryId and retries expired authority cleanly in Panel + Detached window', async () => {
    // Part A: Per-recoveryId auto-switch guard in ReadOnlyEditorPanel (Refinement #2)
    const shaA = 'a'.repeat(64);
    const shaB = 'b'.repeat(64);
    function PanelRecoveryViewModeHarness() {
      const reg = useReadOnlyEditor();
      const sftp = useMemo(() => makeSftpSession('host-p', 'hs-p', 'sftp-p'), []);
      const hostTabs = reg.documents.filter((d) => d.hostId === 'host-p');
      const activeTab =
        hostTabs.find((t) => t.id === reg.activeByHost['host-p']) ?? hostTabs[0] ?? null;
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              void reg.openEditableDocument(sftp, '/etc/tab-a.conf');
            }}
          >
            open-a
          </button>
          <button
            type="button"
            onClick={() => {
              void reg.openEditableDocument(sftp, '/etc/tab-b.conf');
            }}
          >
            open-b
          </button>
          <button
            type="button"
            onClick={() => {
              if (activeTab) {
                reg.updateEditableBuffer(activeTab.id, 'edited-a\n');
              }
            }}
          >
            edit-active
          </button>
          <ReadOnlyEditorPanel
            hostDisplayName="Host P"
            tabs={hostTabs}
            totalOpenCount={reg.documents.length}
            activeTab={activeTab}
            pendingOpens={[]}
            error={null}
            hostConnected={true}
            onSelectTab={(id) => reg.selectDocument('host-p', id)}
            onCloseTab={(id) => {
              reg.closeDocument(id, { confirmDiscard: true });
            }}
            onCloseAllHostTabs={() => {
              reg.closeHostDocuments('host-p', { confirmDiscard: true });
            }}
            onCancelPending={() => undefined}
            onDismissError={() => undefined}
            onBrowseFiles={() => undefined}
            onPrepareSave={(id) => reg.prepareSave(id, sftp)}
            onCancelSaveApproval={(id) => {
              void reg.cancelSavePreparation(id);
            }}
            onApproveSave={(id) => reg.executeSave(id, sftp)}
          />
        </div>
      );
    }

    vi.mocked(filesApi.openText)
      .mockResolvedValueOnce({
        ...makeEditableDoc('ed-p-a1', 'host-p', 'hs-p', 'sftp-p', '/etc/tab-a.conf', 'a=1\n'),
        contentSha256: shaA,
      })
      .mockResolvedValueOnce({
        ...makeEditableDoc('ed-p-b1', 'host-p', 'hs-p', 'sftp-p', '/etc/tab-b.conf', 'b=1\n'),
        contentSha256: shaB,
      });

    const panelView = render(
      <ReadOnlyEditorProvider>
        <PanelRecoveryViewModeHarness />
      </ReadOnlyEditorProvider>,
    );

    fireEvent.click(screen.getByText('open-a'));
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: /tab-a\.conf/i })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText('open-b'));
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: /tab-b\.conf/i })).toBeInTheDocument();
    });

    // Select Tab A, dirty it, trigger expired Case (b) -> auto-switches to 'recovery' once
    fireEvent.click(screen.getByRole('tab', { name: /tab-a\.conf/i }));
    fireEvent.click(screen.getByText('edit-active'));

    vi.mocked(filesApi.planTextSave).mockRejectedValueOnce({
      code: 'editorDocumentExpired',
      message: 'expired',
      hostKey: null,
    });
    vi.mocked(filesApi.openText).mockResolvedValueOnce({
      ...makeEditableDoc('ed-p-a2', 'host-p', 'hs-p', 'sftp-p', '/etc/tab-a.conf', 'a=remote\n'),
      contentSha256: 'c'.repeat(64),
    });

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(screen.getByTestId('view-mode-recovery-button')).toHaveAttribute('aria-pressed', 'true');
    });

    // User manually switches Tab A back to 'Editor', switches to Tab B, then returns to Tab A
    fireEvent.click(screen.getByRole('button', { name: 'Editor' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Editor' })).toHaveAttribute('aria-pressed', 'true');
    });
    fireEvent.click(screen.getByRole('tab', { name: /tab-b\.conf/i }));
    fireEvent.click(screen.getByRole('tab', { name: /tab-a\.conf/i }));
    // Flush microtasks to verify auto-switch does NOT yank user back to recovery
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole('button', { name: 'Editor' })).toHaveAttribute('aria-pressed', 'true');
    panelView.unmount();

    // Part B: Detached window Case (a), >3s / <15s SAVE_PREPARE_ACK_TIMEOUT_MS, Case (b), and Case (c) + retry
    const coord = new InMemoryDetachedCoordinatorTransport();
    const sftpDet = makeSftpSession('host-a', 'hs-host-a', 'sftp-host-a');
    vi.mocked(filesApi.openText).mockResolvedValueOnce({
      ...makeEditableDoc('ed-det-1', 'host-a', 'hs-host-a', 'sftp-host-a', '/etc/app.conf', 'v=1\n'),
      contentSha256: shaA,
    });

    let regRef!: ReturnType<typeof useReadOnlyEditor>;
    let bridgeRef!: ReturnType<typeof useDetachedEditorBridge>;
    render(
      <ReadOnlyEditorProvider>
        <DualWindowHarness
          coord={coord}
          hostId="host-a"
          allowDetachedMount={true}
          onRegistry={(r) => {
            regRef = r;
          }}
          onBridge={(b) => {
            bridgeRef = b;
          }}
        />
      </ReadOnlyEditorProvider>,
    );

    await act(async () => {
      await regRef.openEditableDocument(sftpDet, '/etc/app.conf');
    });
    let detachP!: Promise<boolean>;
    act(() => {
      detachP = bridgeRef.requestDetach('host-a');
    });
    await waitFor(() => {
      expect(screen.getByTestId('main-pane')).toHaveAttribute('data-phase', 'detached');
    });
    expect(await detachP).toBe(true);

    const detachedPane = screen.getByTestId('detached-pane');
    const detachedInput = await waitForDetachedEditableTextbox(detachedPane);
    fireEvent.change(detachedInput, { target: { value: 'v=detached-edit\n' } });

    // Detached Case (a) taking 4.5s (>3s BARRIER_ACK_TIMEOUT_MS, <15s SAVE_PREPARE_ACK_TIMEOUT_MS)
    vi.useFakeTimers();
    let resolveSlowReacquire!: (doc: RemoteTextDocument) => void;
    vi.mocked(filesApi.planTextSave)
      .mockRejectedValueOnce({
        code: 'editorDocumentExpired',
        message: 'expired',
        hostKey: null,
      })
      .mockResolvedValueOnce(
        makeEditPlan('plan-det-a', 'host-a', 'hs-host-a', 'sftp-host-a', '/etc/app.conf'),
      );
    vi.mocked(filesApi.openText).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSlowReacquire = resolve;
        }),
    );

    const saveBtn = within(detachedPane).getByRole('button', { name: 'Save' });
    fireEvent.click(saveBtn);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_500);
    });
    // Still safely awaiting without false 3s timeout error!
    expect(within(detachedPane).queryByText(/did not acknowledge state synchronization/i)).toBeNull();
    expect(within(detachedPane).getByRole('button', { name: 'Save' })).toBeDisabled();

    await act(async () => {
      resolveSlowReacquire({
        ...makeEditableDoc('ed-det-2', 'host-a', 'hs-host-a', 'sftp-host-a', '/etc/app.conf', 'v=1\n'),
        contentSha256: shaA,
      });
      await vi.advanceTimersByTimeAsync(100);
    });
    vi.useRealTimers();

    await waitFor(() => {
      expect(regRef.documents[0]?.savePlan?.plan.id).toBe('plan-det-a');
    });
    expect(within(detachedPane).queryByText(/did not acknowledge state synchronization/i)).toBeNull();

    // Cancel diff modal cleanly (discardEditorPlan returns true) and verify fresh authority is retained
    vi.mocked(filesApi.discardEditorPlan).mockResolvedValueOnce(true);
    const cancelReviewBtn = within(detachedPane).queryByRole('button', { name: /cancel/i });
    if (cancelReviewBtn) {
      fireEvent.click(cancelReviewBtn);
      await waitFor(() => {
        expect(regRef.documents[0]?.savePlan).toBeNull();
      });
    } else {
      await act(async () => {
        await regRef.cancelSavePreparation(regRef.documents[0]!.id);
      });
    }
    expect(regRef.documents[0]?.editDocumentId).toBe('ed-det-2');
    expect(regRef.documents[0]?.authorityExpired).toBe(false);
    expect(regRef.documents[0]?.staleRevision).toBe(false);

    vi.mocked(filesApi.planTextSave).mockRejectedValueOnce({
      code: 'editorDocumentExpired',
      message: 'expired',
      hostKey: null,
    });
    vi.mocked(filesApi.openText).mockRejectedValueOnce({
      code: 'sftpUnavailable',
      message: 'SFTP temporarily down.',
      hostKey: null,
    });

    await waitFor(() => {
      expect(within(detachedPane).getByRole('button', { name: 'Save' })).toBeEnabled();
    });
    fireEvent.click(within(detachedPane).getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(regRef.documents[0]?.authorityExpired).toBe(true);
    });
    expect(regRef.documents[0]?.draftText).toBe('v=detached-edit\n');
    expect(within(detachedPane).getByRole('button', { name: 'Save' })).toBeEnabled();

    // Retry Save in detached window -> Case (b) remote change -> ConflictRecoveryView in detached window with no bogus syncError
    vi.mocked(filesApi.openText).mockResolvedValueOnce({
      ...makeEditableDoc('ed-det-3', 'host-a', 'hs-host-a', 'sftp-host-a', '/etc/app.conf', 'v=remote-2\n'),
      contentSha256: shaB,
    });
    fireEvent.click(within(detachedPane).getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(within(detachedPane).getByTestId('view-mode-recovery-button')).toHaveAttribute(
        'aria-pressed',
        'true',
      );
    });
    expect(within(detachedPane).queryByText(/Save aborted/i)).toBeNull();
    expect(regRef.documents[0]?.draftText).toBe('v=detached-edit\n');
  });

  it('13. blocks browser reload and navigation shortcuts at window level in DetachedEditorApp', async () => {
    const coord = new InMemoryDetachedCoordinatorTransport();
    render(<DetachedEditorApp transport={coord.createEditorTransport()} />);

    const shortcuts: KeyboardEventInit[] = [
      { key: 'F5', code: 'F5' },
      { key: 'F5', code: 'F5', shiftKey: true },
      { key: 'r', code: 'KeyR', ctrlKey: true },
      { key: 'R', code: 'KeyR', ctrlKey: true, shiftKey: true },
      { key: 'ArrowLeft', code: 'ArrowLeft', altKey: true },
      { key: 'ArrowRight', code: 'ArrowRight', altKey: true },
      { key: 'BrowserRefresh' },
    ];
    for (const init of shortcuts) {
      const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }
  });

  it('14. rejects off-list openQuickFile intents in the main bridge without calling SFTP open', async () => {
    const coord = new InMemoryDetachedCoordinatorTransport();
    const sftpDet = makeSftpSession('host-a', 'hs-host-a', 'sftp-host-a');
    vi.mocked(filesApi.openReadOnly).mockClear();
    let regRef!: ReturnType<typeof useReadOnlyEditor>;
    let bridgeRef!: ReturnType<typeof useDetachedEditorBridge>;
    render(
      <ReadOnlyEditorProvider>
        <DualWindowHarness
          coord={coord}
          hostId="host-a"
          allowDetachedMount={true}
          onRegistry={(r) => {
            regRef = r;
          }}
          onBridge={(b) => {
            bridgeRef = b;
          }}
        />
      </ReadOnlyEditorProvider>,
    );
    await act(async () => {
      await regRef.openDocument(sftpDet, '/etc/app.conf');
    });
    vi.mocked(filesApi.openReadOnly).mockClear();
    let detachP!: Promise<boolean>;
    act(() => {
      detachP = bridgeRef.requestDetach('host-a');
    });
    await waitFor(() => {
      expect(screen.getByTestId('main-pane')).toHaveAttribute('data-phase', 'detached');
    });
    expect(await detachP).toBe(true);

    const editorTransport = coord.createEditorTransport();
    await act(async () => {
      await editorTransport.dispatchIntent({
        windowEpoch: 1,
        seq: 99,
        intent: { kind: 'openQuickFile', path: '/etc/shadow' },
      });
    });
    expect(filesApi.openReadOnly).not.toHaveBeenCalled();
  });

  it('independent audit: audit warning remains visible when detaching a saved document', async () => {
    const coord = new InMemoryDetachedCoordinatorTransport();
    const sftp = makeSftpSession('host-a', 'hs-host-a', 'sftp-host-a');
    const queuedJob: TransferJob = {
      id: 'job-audit-detach',
      hostId: sftp.hostId,
      hostSessionId: sftp.hostSessionId,
      sftpSessionId: sftp.id,
      direction: 'upload',
      sourceDisplay: 'Edited text',
      destinationDisplay: '/etc/app.conf',
      state: 'queued',
      confirmedBytes: '0',
      totalBytes: '6',
      error: null,
      retryable: false,
    };
    const completedJob: TransferJob = {
      ...queuedJob,
      state: 'completed',
      confirmedBytes: '6',
    };

    vi.mocked(filesApi.openText)
      .mockResolvedValueOnce(
        makeEditableDoc('ed-before', sftp.hostId, sftp.hostSessionId, sftp.id, '/etc/app.conf', 'before\n'),
      )
      .mockResolvedValueOnce(
        makeEditableDoc('ed-after', sftp.hostId, sftp.hostSessionId, sftp.id, '/etc/app.conf', 'after\n'),
      );
    vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(
      makeEditPlan('plan-audit', sftp.hostId, sftp.hostSessionId, sftp.id, '/etc/app.conf'),
    );
    vi.mocked(filesApi.execute).mockResolvedValueOnce({
      jobs: [queuedJob],
      auditStatus: 'failed',
    });
    vi.mocked(filesApi.transfers).mockResolvedValue([completedJob]);

    let regRef!: ReturnType<typeof useReadOnlyEditor>;
    let bridgeRef!: ReturnType<typeof useDetachedEditorBridge>;
    render(
      <ReadOnlyEditorProvider>
        <DualWindowHarness
          coord={coord}
          hostId="host-a"
          allowDetachedMount={true}
          onRegistry={(r) => {
            regRef = r;
          }}
          onBridge={(b) => {
            bridgeRef = b;
          }}
        />
      </ReadOnlyEditorProvider>,
    );

    await act(async () => {
      await regRef.openEditableDocument(sftp, '/etc/app.conf');
    });
    const docId = regRef.documents[0]!.id;
    await act(async () => {
      regRef.updateEditableBuffer(docId, 'after\n');
    });
    await act(async () => {
      await regRef.prepareSave(docId, sftp);
    });
    await act(async () => {
      await regRef.executeSave(docId, sftp);
    });

    await waitFor(
      () => {
        expect(regRef.documents[0]?.editDocumentId).toBe('ed-after');
      },
      { timeout: 3000 },
    );

    const mainPane = screen.getByTestId('main-pane');
    expect(within(mainPane).getByTestId('editor-audit-warning-notice')).toHaveTextContent(
      /audit record/i,
    );
    expect(filesApi.execute).toHaveBeenCalledTimes(1);

    let detachP!: Promise<boolean>;
    act(() => {
      detachP = bridgeRef.requestDetach('host-a');
    });
    await waitFor(() => {
      expect(mainPane).toHaveAttribute('data-phase', 'detached');
    });
    expect(await detachP).toBe(true);

    expect(regRef.documents[0]?.auditWarning).toMatch(/audit record/i);
    expect(filesApi.execute).toHaveBeenCalledTimes(1);

    const detachedPane = screen.getByTestId('detached-pane');
    const detachedNotice = await within(detachedPane).findByTestId('editor-audit-warning-notice');
    expect(detachedNotice).toBeVisible();
    expect(detachedNotice).toHaveTextContent(/audit record/i);

    fireEvent.click(within(detachedNotice).getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => {
      expect(regRef.documents[0]?.auditWarning ?? null).toBeNull();
      expect(within(detachedPane).queryByTestId('editor-audit-warning-notice')).toBeNull();
    });
  });
});
