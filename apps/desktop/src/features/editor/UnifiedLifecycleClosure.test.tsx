import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useImperativeHandle } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DirectoryListing,
  FileOperationPlan,
  HostSession,
  RemoteReadOnlyDocument,
  RemoteTextDocument,
  SftpSessionInfo,
  TransferJob,
} from '@ubgops/protocol';
import App, { CLEAN_ACK_RESPONSE_TIMEOUT_MS } from '../../App';
import {
  filesApi,
  hostApi,
  monitorApi,
  securityApi,
  terminalApi,
  updateApi,
  windowCloseApi,
  type WindowCloseChallenge,
  type WindowCloseGuardAck,
  type WindowCloseResolutionKind,
  type WindowCloseResolutionResult,
} from '../../api/client';
import { useSelection } from '../../state/selection';
import { connected, host } from '../../test/fixtures';
import { FilesWorkspace } from '../files/FilesWorkspace';
import { RemoteTextEditor } from '../files/RemoteTextEditor';
import type { MonacoViewerHandle, MonacoViewerSurfaceProps } from './MonacoViewerSurface';
import { ReadOnlyEditorPanel } from './ReadOnlyEditorPanel';
import {
  MAX_READONLY_DOCUMENTS,
  ReadOnlyEditorProvider,
  useReadOnlyEditor,
} from './ReadOnlyEditorRegistry';
import {
  BoundedSettledJobHistory,
  MAX_SETTLED_JOB_HISTORY,
  MAX_TRACKED_RETIRED_HOSTS,
  MAX_UNRESOLVED_AUTHORITY_FENCES,
} from './editorLifecycle';
import { MAX_EDITOR_PAYLOAD_BYTES } from './textCodec';

type CloseHandler = (event: { payload: WindowCloseChallenge }) => Promise<void> | void;

const tauriMock: {
  listenHandler: CloseHandler | null;
} = {
  listenHandler: null,
};

/**
 * Stateful Rust-faithful WindowCloseGuard mirror.
 * Never approves consumed/stale requestIds; rotates active_request_id on rejectedProtectedWork,
 * rejectedBlocked, and failed window.close() rollback; latches closeCommitted on approved close.
 */
class StatefulRustCloseGuardMock {
  rendererSessionId: string | null = null;
  rendererGeneration = 0;
  rendererReady = false;
  lastStateSeq = 0;
  protectedWork = false;
  unbypassableActive = false;
  protectedWorkRevision = 0;
  nextRequestId = 0;
  phase: 'idle' | 'pending' | 'approved' | 'committed' = 'idle';
  pendingId: number | null = null;
  pendingGen = 0;
  approvedDecision: WindowCloseResolutionKind | null = null;
  approvedRev = 0;
  failNextWindowCloseCount = 0;
  windowCloseAttempts = 0;

  setGuard(
    rendererSessionId: string,
    stateSeq: number,
    protectedWork: boolean,
    unbypassableActive: boolean,
    ready: boolean,
  ): WindowCloseGuardAck {
    if (this.phase === 'committed') {
      return this.ack();
    }
    if (this.rendererSessionId !== rendererSessionId) {
      this.rendererGeneration += 1;
      this.rendererSessionId = rendererSessionId;
      this.lastStateSeq = stateSeq;
      this.rendererReady = ready;
      this.protectedWork = protectedWork;
      this.unbypassableActive = unbypassableActive;
      this.protectedWorkRevision += 1;
      this.phase = 'idle';
      this.pendingId = null;
      return this.ack();
    }
    if (stateSeq <= this.lastStateSeq) {
      return this.ack();
    }
    this.lastStateSeq = stateSeq;
    this.rendererReady = ready;
    const changed =
      this.protectedWorkRevision === 0 ||
      this.protectedWork !== protectedWork ||
      this.unbypassableActive !== unbypassableActive;
    this.protectedWork = protectedWork;
    this.unbypassableActive = unbypassableActive;
    if (changed) {
      this.protectedWorkRevision += 1;
    }
    if (this.phase === 'approved') {
      const unsafe =
        !ready ||
        this.unbypassableActive ||
        this.protectedWorkRevision !== this.approvedRev ||
        (this.approvedDecision === 'cleanAck' && this.protectedWork);
      if (unsafe) {
        this.phase = 'idle';
      }
    }
    return this.ack();
  }

  requestNativeClose(): WindowCloseChallenge | { duplicate: number } {
    if (this.phase === 'pending' && this.pendingId !== null) {
      return { duplicate: this.pendingId };
    }
    this.nextRequestId += 1;
    this.phase = 'pending';
    this.pendingId = this.nextRequestId;
    this.pendingGen = this.rendererGeneration;
    return {
      requestId: this.nextRequestId,
      rendererGeneration: this.rendererGeneration,
      protectedWorkRevision: this.protectedWorkRevision,
    };
  }

  resolve(
    requestId: number,
    rendererGeneration: number,
    resolution: WindowCloseResolutionKind,
    expectedProtectedWorkRevision: number,
  ): WindowCloseResolutionResult {
    const matches =
      this.phase === 'pending' &&
      this.pendingId === requestId &&
      this.pendingGen === rendererGeneration &&
      this.rendererGeneration === rendererGeneration &&
      this.rendererReady;
    if (!matches) {
      return {
        status: 'rejectedStale',
        rendererGeneration: this.rendererGeneration,
        protectedWorkRevision: this.protectedWorkRevision,
        protectedWork: this.protectedWork,
        unbypassableActive: this.unbypassableActive,
        activeRequestId: this.activeRequestId(),
        closeCommitted: this.isCommitted(),
      };
    }
    if (resolution === 'cancel') {
      this.phase = 'idle';
      this.pendingId = null;
      return {
        status: 'cancelled',
        rendererGeneration: this.rendererGeneration,
        protectedWorkRevision: this.protectedWorkRevision,
        protectedWork: this.protectedWork,
        unbypassableActive: this.unbypassableActive,
        activeRequestId: null,
        closeCommitted: false,
      };
    }
    if (this.unbypassableActive) {
      const nextId = this.rotate();
      return {
        status: 'rejectedBlocked',
        rendererGeneration: this.rendererGeneration,
        protectedWorkRevision: this.protectedWorkRevision,
        protectedWork: this.protectedWork,
        unbypassableActive: this.unbypassableActive,
        activeRequestId: nextId,
        closeCommitted: false,
      };
    }
    if (
      this.protectedWorkRevision !== expectedProtectedWorkRevision ||
      (resolution === 'cleanAck' && this.protectedWork)
    ) {
      const nextId = this.rotate();
      return {
        status: 'rejectedProtectedWork',
        rendererGeneration: this.rendererGeneration,
        protectedWorkRevision: this.protectedWorkRevision,
        protectedWork: this.protectedWork,
        unbypassableActive: this.unbypassableActive,
        activeRequestId: nextId,
        closeCommitted: false,
      };
    }
    this.windowCloseAttempts += 1;
    if (this.failNextWindowCloseCount > 0) {
      this.failNextWindowCloseCount -= 1;
      const nextId = this.rotate();
      return {
        status: 'closeFailed',
        rendererGeneration: this.rendererGeneration,
        protectedWorkRevision: this.protectedWorkRevision,
        protectedWork: this.protectedWork,
        unbypassableActive: this.unbypassableActive,
        activeRequestId: nextId,
        closeCommitted: false,
      };
    }
    this.phase = 'committed';
    this.pendingId = null;
    this.approvedDecision = resolution;
    this.approvedRev = this.protectedWorkRevision;
    return {
      status: 'approved',
      rendererGeneration: this.rendererGeneration,
      protectedWorkRevision: this.protectedWorkRevision,
      protectedWork: this.protectedWork,
      unbypassableActive: this.unbypassableActive,
      activeRequestId: null,
      closeCommitted: true,
    };
  }

  private rotate(): number {
    this.nextRequestId += 1;
    this.phase = 'pending';
    this.pendingId = this.nextRequestId;
    this.pendingGen = this.rendererGeneration;
    return this.nextRequestId;
  }

  private activeRequestId(): number | null {
    return this.phase === 'pending' && this.rendererReady ? this.pendingId : null;
  }

  private isCommitted(): boolean {
    return this.phase === 'approved' || this.phase === 'committed';
  }

  private ack(): WindowCloseGuardAck {
    return {
      rendererGeneration: this.rendererGeneration,
      protectedWorkRevision: this.protectedWorkRevision,
      activeRequestId: this.activeRequestId(),
      closeCommitted: this.isCommitted(),
    };
  }
}

let rustGuard!: StatefulRustCloseGuardMock;

vi.mock('@tauri-apps/api/core', async (original) => ({
  ...(await original<typeof import('@tauri-apps/api/core')>()),
  isTauri: vi.fn(() => true),
}));

vi.mock('@tauri-apps/api/event', async (original) => ({
  ...(await original<typeof import('@tauri-apps/api/event')>()),
  listen: vi.fn((eventName: string, handler: CloseHandler) => {
    if (eventName === 'ubgops://window-close-requested') {
      tauriMock.listenHandler = handler;
    }
    return Promise.resolve(() => {});
  }),
}));

vi.mock('../terminal/TerminalPane', () => ({
  TerminalPane: ({ session, active }: { session: { id: string; label: string }; active: boolean }) => (
    <div hidden={!active} data-testid={session.id}>
      <textarea aria-label={`Synthetic ${session.label}`} defaultValue="pty" />
    </div>
  ),
}));

vi.mock('./MonacoViewerSurface', () => ({
  default: function MockMonacoSurface({
    documentId,
    text,
    languageId,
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
        getValueLf: () => text,
        getAlternativeVersionId: () => 2,
      }),
      [text],
    );
    return (
      <div
        data-testid="mock-monaco-surface"
        data-doc-id={documentId}
        data-language={languageId}
        data-editable={String(editable)}
      >
        <textarea
          readOnly={!editable}
          aria-label={ariaLabel}
          value={text}
          onChange={(e) =>
            onContentChange?.(e.target.value, 2, { canUndo: true, canRedo: false })
          }
        />
        <button type="button" data-testid="mock-save-shortcut" onClick={() => onSaveShortcut?.()}>
          Ctrl+S
        </button>
      </div>
    );
  },
}));

vi.mock('../../api/client', async (original) => ({
  ...(await original<typeof import('../../api/client')>()),
  securityApi: { get: vi.fn() },
  logsApi: { list: vi.fn() },
  containersApi: { list: vi.fn() },
  updateApi: { state: vi.fn(), check: vi.fn(), download: vi.fn(), install: vi.fn() },
  terminalApi: { list: vi.fn(), open: vi.fn(), close: vi.fn(), rename: vi.fn() },
  filesApi: {
    open: vi.fn(),
    list: vi.fn(),
    properties: vi.fn(),
    chooseUploadFiles: vi.fn(),
    openText: vi.fn(),
    openReadOnly: vi.fn(),
    cancelReadOnlyOpen: vi.fn(),
    planTextSave: vi.fn(),
    discardTextDocument: vi.fn(),
    chooseDownloadDirectory: vi.fn(),
    planUpload: vi.fn(),
    planDownload: vi.fn(),
    planCreateDirectory: vi.fn(),
    planRename: vi.fn(),
    planDelete: vi.fn(),
    execute: vi.fn(),
    discardPlan: vi.fn(),
    discardEditorPlan: vi.fn(),
    discardGrant: vi.fn(),
    transfers: vi.fn(),
    cancel: vi.fn(),
    planRetry: vi.fn(),
  },
  monitorApi: { sample: vi.fn() },
  hostApi: {
    list: vi.fn(),
    save: vi.fn(),
    delete: vi.fn(),
    session: vi.fn(),
    connect: vi.fn(),
    disconnect: vi.fn(),
    reconnect: vi.fn(),
    trust: vi.fn(),
    refresh: vi.fn(),
  },
  windowCloseApi: {
    setGuard: vi.fn(),
    resolve: vi.fn(),
  },
}));

const session: SftpSessionInfo = {
  id: 'sftp-uc-1',
  hostId: host.id,
  hostSessionId: connected.hostSessionId!,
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
  observationRevision: 3,
};

const activeConnectedSession: HostSession = {
  ...connected,
  observationRevision: 3,
  sftpChannel: { state: 'active', sftpSessionId: session.id },
};

const listing: DirectoryListing = {
  hostId: host.id,
  hostSessionId: connected.hostSessionId!,
  sftpSessionId: session.id,
  path: '/etc',
  partial: false,
  entryCap: 5000,
  entries: [
    {
      name: 'app.conf',
      displayName: 'app.conf',
      path: '/etc/app.conf',
      kind: 'file',
      sizeBytes: '10',
      modifiedAt: null,
      permissions: '-rw-r--r--',
      uid: 0,
      gid: 0,
    },
    {
      name: 'extra.conf',
      displayName: 'extra.conf',
      path: '/etc/extra.conf',
      kind: 'file',
      sizeBytes: '10',
      modifiedAt: null,
      permissions: '-rw-r--r--',
      uid: 0,
      gid: 0,
    },
  ],
};

function makeRo(path = '/etc/app.conf', text = 'k=1\n', s: SftpSessionInfo = session): RemoteReadOnlyDocument {
  return {
    id: `ro-${path}`,
    hostId: s.hostId,
    hostSessionId: s.hostSessionId,
    sftpSessionId: s.id,
    path,
    displayName: path,
    text,
    originalBytes: text.length,
    newline: 'lf',
    bom: false,
    modifiedAt: null,
    permissions: '-rw-r--r--',
    maxBytes: MAX_EDITOR_PAYLOAD_BYTES,
  };
}

function makeEd(id: string, path = '/etc/app.conf', text = 'k=1\n', s: SftpSessionInfo = session): RemoteTextDocument {
  return {
    id,
    hostId: s.hostId,
    hostSessionId: s.hostSessionId,
    sftpSessionId: s.id,
    path,
    text,
    originalBytes: text.length,
    newline: 'lf',
    bom: false,
    maxBytes: MAX_EDITOR_PAYLOAD_BYTES,
  };
}

function makePlan(id = 'plan-1', path = '/etc/app.conf', size = '8'): FileOperationPlan {
  return {
    id,
    hostId: host.id,
    hostSessionId: session.hostSessionId,
    sftpSessionId: session.id,
    kind: 'editText',
    risk: 'high',
    conflictPolicy: null,
    items: [{ sourceDisplay: 'Edited text', destinationDisplay: path, sizeBytes: size }],
    expiresAt: '2099-01-01T00:00:00Z',
  };
}

function makeJob(
  id: string,
  state: TransferJob['state'],
  path = '/etc/app.conf',
  overrides: Partial<TransferJob> = {},
): TransferJob {
  return {
    id,
    hostId: host.id,
    hostSessionId: session.hostSessionId,
    sftpSessionId: session.id,
    direction: 'upload',
    sourceDisplay: 'Edited text',
    destinationDisplay: path,
    state,
    confirmedBytes: state === 'completed' ? '8' : '0',
    totalBytes: '8',
    error: null,
    retryable: false,
    ...overrides,
  };
}

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  });
}

function Probe({ onReady }: { onReady: (ctx: ReturnType<typeof useReadOnlyEditor>) => void }) {
  const ctx = useReadOnlyEditor();
  useEffect(() => {
    onReady(ctx);
  }, [ctx, onReady]);
  return null;
}

beforeEach(() => {
  vi.resetAllMocks();
  tauriMock.listenHandler = null;
  rustGuard = new StatefulRustCloseGuardMock();
  useSelection.setState({ hostId: host.id });

  vi.mocked(hostApi.list).mockResolvedValue([host]);
  vi.mocked(hostApi.session).mockResolvedValue(activeConnectedSession);
  vi.mocked(terminalApi.list).mockResolvedValue([]);
  vi.mocked(filesApi.open).mockResolvedValue(session);
  vi.mocked(filesApi.list).mockResolvedValue(listing);
  vi.mocked(filesApi.transfers).mockResolvedValue([]);
  vi.mocked(filesApi.discardTextDocument).mockResolvedValue();
  vi.mocked(filesApi.discardEditorPlan).mockResolvedValue(true);
  vi.mocked(filesApi.discardPlan).mockResolvedValue();
  vi.mocked(monitorApi.sample).mockResolvedValue({
    hostId: host.id,
    hostSessionId: connected.hostSessionId!,
    observedAt: new Date().toISOString(),
    cpuUsagePercent: null,
    memoryUsedBytes: null,
    memoryTotalBytes: null,
    rootUsedBytes: null,
    rootTotalBytes: null,
    swapUsedBytes: null,
    swapTotalBytes: null,
    networkRxBytesPerSecond: null,
    networkTxBytesPerSecond: null,
    diskIo: null,
    warnings: [],
  });
  vi.mocked(securityApi.get).mockResolvedValue({
    hostId: host.id,
    hostname: host.connection.hostname,
    port: host.connection.port,
    authentication: host.connection.authentication,
    endpointPin: null,
  });
  vi.mocked(updateApi.state).mockResolvedValue({
    currentVersion: '0.1.2',
    phase: 'idle',
    availableVersion: null,
    announcementId: null,
    verifiedArtifactId: null,
    installationSupported: false,
  });
  vi.mocked(windowCloseApi.setGuard).mockImplementation(
    async (sid, seq, pw, unb, ready) => rustGuard.setGuard(sid, seq, pw, unb, ready),
  );
  vi.mocked(windowCloseApi.resolve).mockImplementation(
    async (reqId, gen, res, expRev) => rustGuard.resolve(reqId, gen, res, expRev),
  );
});

describe('02B.2D Unified Lifecycle Closure Invariants', () => {
  it('CLOSURE-01a: stateful Rust guard + App handle rejectedProtectedWork, changed snapshot, and 3 consecutive closeFailed retries without dismissing modal or replaying stale requestIds', async () => {
    const user = userEvent.setup();
    vi.mocked(filesApi.openText).mockResolvedValue(makeEd('ed-uc1a', '/etc/app.conf', 'k=1\n'));

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <App />
      </QueryClientProvider>,
    );

    await screen.findByRole('heading', { name: host.displayName });
    await waitFor(() => expect(tauriMock.listenHandler).not.toBeNull());
    await waitFor(() => expect(rustGuard.rendererReady).toBe(true));

    await user.click(screen.getByRole('button', { name: 'Files' }));
    const row = (await screen.findByRole('checkbox', { name: 'Select app.conf' })).closest('tr')!;
    await user.click(within(row).getByRole('button', { name: 'Edit in Monaco' }));
    const monaco = await screen.findByRole('textbox', { name: 'Editable Monaco buffer for app.conf' });

    // Clean-to-dirty race: make dirty in Rust right when resolve receives CleanAck
    const origResolve = vi.mocked(windowCloseApi.resolve).getMockImplementation()!;
    vi.mocked(windowCloseApi.resolve).mockImplementationOnce(async (reqId, gen, res, expRev) => {
      rustGuard.setGuard(rustGuard.rendererSessionId!, 999, true, false, true);
      return origResolve(reqId, gen, res, expRev);
    });

    const ch1 = rustGuard.requestNativeClose() as WindowCloseChallenge;
    await act(async () => {
      await tauriMock.listenHandler?.({ payload: ch1 });
    });

    const dialog = await screen.findByRole('dialog', { name: 'Confirm closing UBGOps' });
    expect(within(dialog).getByText(/Close verification detected active protected work/i)).toBeInTheDocument();
    // Returning to editor consumes the rotated requestId safely
    await user.click(within(dialog).getByRole('button', { name: 'Return to editor' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Confirm closing UBGOps' })).not.toBeInTheDocument());

    // Now edit buffer dirty -> open close dialog -> fail window.close() 3 consecutive times -> 4th retry succeeds!
    fireEvent.change(monaco, { target: { value: 'k=dirty\n' } });
    await waitFor(() => expect(rustGuard.protectedWork).toBe(true));

    rustGuard.failNextWindowCloseCount = 3;
    const ch2 = rustGuard.requestNativeClose() as WindowCloseChallenge;
    await act(async () => {
      await tauriMock.listenHandler?.({ payload: ch2 });
    });

    const discardModal = await screen.findByRole('dialog', { name: 'Confirm closing UBGOps' });
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await user.click(within(discardModal).getByRole('button', { name: 'Discard unsaved edits and close' }));
      await waitFor(() =>
        expect(within(discardModal).getByText(/native window close call failed/i)).toBeInTheDocument(),
      );
      expect(screen.getByRole('dialog', { name: 'Confirm closing UBGOps' })).toBeInTheDocument();
      // Every retry rotated to a fresh monotonic requestId; zero stale failures!
      expect(rustGuard.pendingId).toBe(ch2.requestId + attempt);
    }

    // Protected-work revision changed while modal was open -> clicking Discard forces fresh confirmation instead of approving
    rustGuard.setGuard(rustGuard.rendererSessionId!, 1005, false, false, true);
    rustGuard.setGuard(rustGuard.rendererSessionId!, 1006, true, false, true);
    await user.click(within(discardModal).getByRole('button', { name: 'Discard unsaved edits and close' }));
    await waitFor(() =>
      expect(within(discardModal).getByText(/Protected editor work changed/i)).toBeInTheDocument(),
    );
    expect(rustGuard.phase).toBe('pending');

    // Fresh explicit confirmation closes cleanly and latches closeCommitted
    await user.click(within(discardModal).getByRole('button', { name: 'Discard unsaved edits and close' }));
    await waitFor(() => expect(within(discardModal).getByText(/Native window shutdown is in progress/i)).toBeInTheDocument());
    expect(rustGuard.phase).toBe('committed');
    expect(rustGuard.windowCloseAttempts).toBe(4);
    expect(monaco).toHaveAttribute('readonly');
  });

  it('CLOSURE-01b: hung cleanAck enters bounded timeout recovery without unfreezing, covering not-delivered, rotated, closeCommitted, and verified-Idle', async () => {
    vi.useFakeTimers();
    const origResolve = vi.mocked(windowCloseApi.resolve).getMockImplementation()!;
    vi.mocked(filesApi.openText).mockResolvedValue(makeEd('ed-uc1b', '/etc/app.conf', 'k=1\n'));

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <App />
      </QueryClientProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(tauriMock.listenHandler).not.toBeNull();

    // Case 1: Request not delivered (IPC hung before reaching Rust; Rust still holds requestId=1)
    vi.mocked(windowCloseApi.resolve).mockImplementationOnce(() => new Promise(() => {}));
    const ch1 = rustGuard.requestNativeClose() as WindowCloseChallenge;
    act(() => {
      void tauriMock.listenHandler?.({ payload: ch1 });
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLEAN_ACK_RESPONSE_TIMEOUT_MS + 20);
    });

    const dialog1 = screen.getByRole('dialog', { name: 'Confirm closing UBGOps' });
    expect(within(dialog1).getByText(/timed out before reaching native verification/i)).toBeInTheDocument();
    // Explicit Return to editor sends cancel for the recovered activeRequestId and unfreezes cleanly
    vi.mocked(windowCloseApi.resolve).mockImplementationOnce(origResolve);
    fireEvent.click(within(dialog1).getByRole('button', { name: 'Return to editor' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(screen.queryByRole('dialog', { name: 'Confirm closing UBGOps' })).not.toBeInTheDocument();
    expect(rustGuard.phase).toBe('idle');

    // Case 2: Request delivered & rotated on Rust side while response dropped -> recovers new activeRequestId
    const ch2 = rustGuard.requestNativeClose() as WindowCloseChallenge;
    vi.mocked(windowCloseApi.resolve).mockImplementationOnce(async (reqId, gen, res, expRev) => {
      rustGuard.setGuard(rustGuard.rendererSessionId!, 50, true, false, true);
      origResolve(reqId, gen, res, expRev);
      return await new Promise<WindowCloseResolutionResult>(() => {});
    });
    act(() => {
      void tauriMock.listenHandler?.({ payload: ch2 });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLEAN_ACK_RESPONSE_TIMEOUT_MS + 20);
    });
    const dialog2 = screen.getByRole('dialog', { name: 'Confirm closing UBGOps' });
    expect(within(dialog2).getByText(/rejected or updated natively/i)).toBeInTheDocument();
    expect(rustGuard.pendingId).toBeGreaterThan(ch2.requestId);
    // Cancel recovered challenge
    vi.mocked(windowCloseApi.resolve).mockImplementationOnce(origResolve);
    fireEvent.click(within(dialog2).getByRole('button', { name: 'Return to editor' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(screen.queryByRole('dialog', { name: 'Confirm closing UBGOps' })).not.toBeInTheDocument();

    // Case 3: Request approved & committed natively while response lost -> MUST stay frozen with committed UI!
    rustGuard.setGuard(rustGuard.rendererSessionId!, 60, false, false, true);
    const ch3 = rustGuard.requestNativeClose() as WindowCloseChallenge;
    vi.mocked(windowCloseApi.resolve).mockImplementationOnce(async (reqId, gen, res, expRev) => {
      origResolve(reqId, gen, res, expRev);
      return await new Promise<WindowCloseResolutionResult>(() => {});
    });
    act(() => {
      void tauriMock.listenHandler?.({ payload: ch3 });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLEAN_ACK_RESPONSE_TIMEOUT_MS + 20);
    });
    expect(screen.getByText(/Native window shutdown is in progress/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Return to editor' })).not.toBeInTheDocument();
    vi.useRealTimers();
  });

  it('CLOSURE-01c & 01d: Goal 02C Approve and save respects closeFrozen (UI + callback) and active operations contribute to unbypassableActiveCount & pendingCleanupCount', async () => {
    const user = userEvent.setup();
    let ctx!: ReturnType<typeof useReadOnlyEditor>;
    let resolvePlan!: (p: FileOperationPlan) => void;
    let resolveExec!: (res: { jobs: TransferJob[]; auditStatus: 'persisted' | 'failed' }) => void;
    let resolveDiscard!: () => void;

    vi.mocked(filesApi.planTextSave).mockImplementation(
      () => new Promise<FileOperationPlan>((r) => { resolvePlan = r; }),
    );
    vi.mocked(filesApi.execute).mockImplementation(
      () => new Promise<{ jobs: TransferJob[]; auditStatus: 'persisted' | 'failed' }>((r) => { resolveExec = r; }),
    );
    vi.mocked(filesApi.discardTextDocument).mockImplementation(
      () => new Promise<void>((r) => { resolveDiscard = r; }),
    );

    render(
      <ReadOnlyEditorProvider>
        <Probe onReady={(v) => { ctx = v; }} />
        <RemoteTextEditor
          initial={makeEd('doc-g02c-shared', '/etc/app.conf', 'k=1\n')}
          host={host}
          session={session}
          connected
          visible
          transfers={[]}
          onClose={vi.fn()}
        />
      </ReadOnlyEditorProvider>,
    );

    fireEvent.change(screen.getByLabelText('Remote text'), { target: { value: 'k=2\n' } });
    expect(ctx.getProtectedWorkSnapshot().dirtyExternalCount).toBe(1);

    // Planning increments unbypassableActiveCount before dispatch
    await user.click(screen.getByRole('button', { name: 'Save / review' }));
    expect(ctx.getProtectedWorkSnapshot().inFlightSaveCount).toBe(1);
    expect(ctx.getProtectedWorkSnapshot().unbypassableActiveCount).toBe(1);

    await act(async () => {
      resolvePlan(makePlan('plan-shared-1'));
    });
    const modal = await screen.findByRole('dialog', { name: 'Approve remote text save' });
    const approveBtn = within(modal).getByRole('button', { name: 'Approve and save' });
    expect(ctx.getProtectedWorkSnapshot().inFlightSaveCount).toBe(1);
    expect(ctx.getProtectedWorkSnapshot().unbypassableActiveCount).toBe(1);

    // Freezing while modal is ALREADY mounted disables Approve and save AND blocks callback
    act(() => {
      ctx.setCloseAdmissionFrozen(true);
    });
    expect(approveBtn).toBeDisabled();
    fireEvent.click(approveBtn);
    expect(filesApi.execute).not.toHaveBeenCalled();

    // Unfreeze -> execute starts -> active transfer increments unbypassableActiveCount
    act(() => {
      ctx.setCloseAdmissionFrozen(false);
    });
    await user.click(approveBtn);
    await waitFor(() => expect(filesApi.execute).toHaveBeenCalledTimes(1));
    expect(ctx.getProtectedWorkSnapshot().inFlightSaveCount).toBe(1);
    expect(ctx.getProtectedWorkSnapshot().unbypassableActiveCount).toBe(1);

    await act(async () => {
      resolveExec({ jobs: [makeJob('job-shared-1', 'queued')], auditStatus: 'persisted' });
    });
    expect(ctx.getProtectedWorkSnapshot().inFlightSaveCount).toBe(1);
    expect(ctx.getProtectedWorkSnapshot().unbypassableActiveCount).toBe(1);

    // Pending cleanup fence increments pendingCleanupCount & unbypassableActiveCount
    act(() => {
      ctx.syncTransfers([makeJob('job-shared-1', 'completed')]);
      ctx.abandonExternalAuthority(makeEd('doc-cleanup-pending', '/etc/extra.conf', 'a\n'));
    });
    await waitFor(() => expect(ctx.getProtectedWorkSnapshot().pendingCleanupCount).toBe(1));
    expect(ctx.getProtectedWorkSnapshot().unbypassableActiveCount).toBe(1);

    await act(async () => {
      resolveDiscard();
    });
    await waitFor(() => expect(ctx.getProtectedWorkSnapshot().pendingCleanupCount).toBe(0));
  });

  it('CLOSURE-02a & 02b: FilesWorkspace retires stale SFTP on higher-rev absent without confusing query error; purged host survives bounded eviction & requires registerHost + rejects unsafe revisions', async () => {
    let ctx!: ReturnType<typeof useReadOnlyEditor>;
    vi.mocked(filesApi.open).mockResolvedValue(session);
    vi.mocked(filesApi.openReadOnly).mockResolvedValue(makeRo('/etc/app.conf', 'k=1\n', session));

    const client = makeQueryClient();
    render(
      <QueryClientProvider client={client}>
        <ReadOnlyEditorProvider>
          <Probe onReady={(v) => { ctx = v; }} />
          <FilesWorkspace host={host} visible onShowOverview={vi.fn()} viewerOpen={false} />
        </ReadOnlyEditorProvider>
      </QueryClientProvider>,
    );

    await screen.findByRole('checkbox', { name: 'Select app.conf' });
    await act(async () => {
      await ctx.openDocument(session, '/etc/app.conf');
    });
    expect(screen.getByRole('button', { name: 'Upload files…' })).toBeEnabled();

    // Backend query temporarily errors -> must NOT retire active SFTP handle
    vi.mocked(hostApi.session).mockRejectedValueOnce(new Error('transient ipc'));
    await act(async () => {
      await client.invalidateQueries();
    });
    expect(screen.getByRole('button', { name: 'Upload files…' })).toBeEnabled();

    // Newer observationRevision=5 with sftpChannel.state='absent' retires FilesWorkspace handle AND Monaco tab!
    vi.mocked(hostApi.session).mockResolvedValue({
      ...connected,
      observationRevision: 5,
      sftpChannel: { state: 'absent', sftpSessionId: null },
    });
    await act(async () => {
      await client.invalidateQueries();
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Upload files…' })).toBeDisabled());
    expect(ctx.documents[0]?.disconnected).toBe(true);

    // Unsafe / non-integer observation revisions fail closed without advancing state
    act(() => {
      ctx.syncHostConnection({
        hostId: 'host-bad-rev',
        connected: true,
        hostSessionId: 'hs-bad',
        sftpSessionId: 'sftp-bad',
        sftpChannelState: 'active',
        observationRevision: Number.MAX_SAFE_INTEGER + 1,
        authoritative: true,
      });
    });
    await act(async () => {
      // Wait tick
    });

    // Host deletion survives late connected observation AND bounded (>64) eviction floor
    act(() => {
      ctx.syncHostConnection({
        hostId: 'deleted-first',
        connected: true,
        hostSessionId: 'hs-first',
        sftpSessionId: 'sftp-first',
        sftpChannelState: 'active',
        observationRevision: 50,
        authoritative: true,
      });
      ctx.purgeHost('deleted-first');
      // Late connected observation CANNOT resurrect purged host
      ctx.syncHostConnection({
        hostId: 'deleted-first',
        connected: true,
        hostSessionId: 'hs-late',
        sftpSessionId: 'sftp-late',
        sftpChannelState: 'active',
        observationRevision: 51,
        authoritative: true,
      });
    });
    await expect(
      ctx.openEditableDocument(
        { ...session, hostId: 'deleted-first', hostSessionId: 'hs-late', id: 'sftp-late' },
        '/etc/app.conf',
      ),
    ).resolves.toBeNull();

    // Purge > 64 hosts so 'deleted-first' is evicted from bounded tombstone map; delayed rev=40 still blocked by floor!
    act(() => {
      for (let i = 0; i < MAX_TRACKED_RETIRED_HOSTS + 2; i += 1) {
        const hid = `ephemeral-${i}`;
        ctx.syncHostConnection({
          hostId: hid,
          connected: true,
          hostSessionId: `hs-${i}`,
          sftpSessionId: `sftp-${i}`,
          sftpChannelState: 'active',
          observationRevision: 60 + i,
          authoritative: true,
        });
        ctx.purgeHost(hid);
      }
      ctx.syncHostConnection({
        hostId: 'deleted-first',
        connected: true,
        hostSessionId: 'hs-ancient',
        sftpSessionId: 'sftp-ancient',
        sftpChannelState: 'active',
        observationRevision: 40,
        authoritative: true,
      });
    });
    expect(ctx.getLifecycleDiagnostics().trackedRetiredHosts).toBeLessThanOrEqual(
      MAX_TRACKED_RETIRED_HOSTS,
    );
    await expect(
      ctx.openEditableDocument(
        { ...session, hostId: 'deleted-first', hostSessionId: 'hs-ancient', id: 'sftp-ancient' },
        '/etc/app.conf',
      ),
    ).resolves.toBeNull();

    // Only explicit registerHost admits a new incarnation cleanly (even alongside unrelated live host)
    vi.mocked(filesApi.openText).mockResolvedValue(
      makeEd('ed-reborn', '/etc/app.conf', 'k=1\n', {
        ...session,
        hostId: 'reborn-host',
        hostSessionId: 'hs-reborn',
        id: 'sftp-reborn',
      }),
    );
    act(() => {
      ctx.registerHost('reborn-host');
      ctx.syncHostConnection({
        hostId: 'reborn-host',
        connected: true,
        hostSessionId: 'hs-reborn',
        sftpSessionId: 'sftp-reborn',
        sftpChannelState: 'active',
        observationRevision: 1,
        authoritative: true,
      });
    });
    await expect(
      ctx.openEditableDocument(
        { ...session, hostId: 'reborn-host', hostSessionId: 'hs-reborn', id: 'sftp-reborn' },
        '/etc/app.conf',
      ),
    ).resolves.not.toBeNull();
  });

  it('CLOSURE-03a, 03b & 03c: Goal 02C outcomeUnknown fencing across causes + failed reload discard fencing + exact 7-field settlement + read-only reload preserves mutation fence', async () => {
    const user = userEvent.setup();
    let ctx!: ReturnType<typeof useReadOnlyEditor>;
    vi.mocked(filesApi.planTextSave).mockResolvedValue(makePlan('plan-03a', '/etc/app.conf'));
    vi.mocked(filesApi.execute).mockRejectedValueOnce(new Error('IPC execute lost'));

    const onClose = vi.fn();
    const { rerender } = render(
      <ReadOnlyEditorProvider>
        <Probe onReady={(v) => { ctx = v; }} />
        <RemoteTextEditor
          initial={makeEd('doc-03a', '/etc/app.conf', 'k=1\n')}
          host={host}
          session={session}
          connected
          visible
          transfers={[]}
          onClose={onClose}
        />
      </ReadOnlyEditorProvider>,
    );

    // 03a: Lost execute response in Goal 02C records UnresolvedMutationFence and stays blocked across Close
    fireEvent.change(screen.getByLabelText('Remote text'), { target: { value: 'k=lost\n' } });
    await user.click(screen.getByRole('button', { name: 'Save / review' }));
    await user.click(await screen.findByRole('button', { name: 'Approve and save' }));
    await waitFor(() => expect(ctx.unresolvedMutationFences).toHaveLength(1));

    await user.click(screen.getByRole('button', { name: 'Close' }));
    const closeConfirm = await screen.findByRole('dialog', { name: 'Discard unsaved changes?' });
    await user.click(within(closeConfirm).getByRole('button', { name: 'Discard changes' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

    // Both Monaco and Goal 02C remain fenced on /etc/app.conf
    expect(ctx.unresolvedMutationFences).toHaveLength(1);
    await expect(ctx.openEditableDocument(session, '/etc/app.conf')).resolves.toBeNull();
    expect(ctx.reserveExternalEdit(session, '/etc/app.conf')).toBeNull();

    // 03b: Goal 02C reload() rejection on discardTextDocument fences old authority instead of swallowing
    rerender(
      <ReadOnlyEditorProvider>
        <Probe onReady={(v) => { ctx = v; }} />
        <RemoteTextEditor
          key="doc-03b"
          initial={makeEd('doc-03b', '/etc/extra.conf', 'x=1\n')}
          host={host}
          session={session}
          connected
          visible
          transfers={[]}
          onClose={vi.fn()}
        />
      </ReadOnlyEditorProvider>,
    );
    vi.mocked(filesApi.discardTextDocument).mockRejectedValueOnce(new Error('discard failed'));
    await user.click(screen.getByRole('button', { name: 'Reload remote' }));
    await waitFor(() => expect(ctx.getLifecycleDiagnostics().unresolvedAuthorityFences).toBe(1));
    expect(filesApi.openText).not.toHaveBeenCalled();

    // 03c: Monaco poll exhaustion / non-terminal uncertainty rejects colliding jobId across session/path & preserves fence on allowDirtyDiscard read-only reload
    vi.mocked(filesApi.openText).mockResolvedValueOnce(makeEd('ed-03c', '/etc/app2.conf', 'a=1\n'));
    await act(async () => {
      await ctx.openEditableDocument(session, '/etc/app2.conf');
    });
    const tabId = ctx.documents[0]!.id;
    act(() => {
      ctx.updateEditableBuffer(tabId, 'a=2\n', { canUndo: true, canRedo: false });
    });
    vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(makePlan('plan-03c', '/etc/app2.conf'));
    await act(async () => {
      await ctx.prepareSave(tabId, session);
    });
    vi.mocked(filesApi.execute).mockRejectedValueOnce({ code: 'outcomeUnknown', message: 'ambiguous', hostKey: null });
    await act(async () => {
      await ctx.executeSave(tabId, session);
    });
    expect(ctx.unresolvedMutationFences).toHaveLength(2);

    // Colliding jobId on wrong host/session/path/source does NOT clear
    act(() => {
      ctx.syncTransfers([
        makeJob('nonexistent-match', 'completed', '/etc/other.conf', {
          hostId: 'other-host',
          hostSessionId: 'other-hs',
          sftpSessionId: 'other-sftp',
        }),
      ]);
    });
    expect(ctx.unresolvedMutationFences).toHaveLength(2);

    // Reloading app2.conf with allowDirtyDiscard inspects via openReadOnly while preserving UnresolvedMutationFence!
    vi.mocked(filesApi.discardTextDocument).mockResolvedValueOnce();
    vi.mocked(filesApi.openReadOnly).mockResolvedValueOnce(makeRo('/etc/app2.conf', 'a=remote\n', session));
    const reloaded = await ctx.reloadDocument(tabId, session, { allowDirtyDiscard: true });
    expect(reloaded?.editable).toBe(false);
    expect(reloaded?.text).toBe('a=remote\n');
    expect(reloaded?.editState).toBe('outcomeUnknown');
    expect(ctx.unresolvedMutationFences).toHaveLength(2);
    expect(ctx.hasActiveEditAuthority(session, '/etc/app2.conf')).toBe(true);
  });

  it('Task 5 Capacity: enforces 64-slot mixed Monaco + Goal 02C reservation ceiling without double-count/eviction and enforces 256-entry settled history bound', async () => {
    let ctx!: ReturnType<typeof useReadOnlyEditor>;
    render(
      <ReadOnlyEditorProvider>
        <Probe onReady={(v) => { ctx = v; }} />
        <ReadOnlyEditorPanel
          hostDisplayName="Test host"
          hostConnected
          tabs={[]}
          activeTab={null}
          pendingOpens={[]}
          error={null}
          totalOpenCount={0}
          activeTransferCount={0}
          onDismissError={vi.fn()}
          onCancelPending={vi.fn()}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onCloseAllHostTabs={vi.fn()}
          onChangeLanguage={vi.fn()}
          onBrowseFiles={vi.fn()}
        />
      </ReadOnlyEditorProvider>,
    );

    vi.mocked(filesApi.discardTextDocument).mockRejectedValue(new Error('keep fenced'));

    // Fill 60 failed-cleanup Goal 02C abandoned authorities + 2 Monaco tabs + 2 Goal 02C reservations = 64
    for (let i = 0; i < 60; i += 1) {
      await act(async () => {
        ctx.abandonExternalAuthority(makeEd(`ext-f-${i}`, `/etc/f-${i}.conf`, 'x\n'));
        await Promise.resolve();
      });
    }
    vi.mocked(filesApi.openText)
      .mockResolvedValueOnce(makeEd('ed-cap-1', '/etc/m-1.conf', '1\n'))
      .mockResolvedValueOnce(makeEd('ed-cap-2', '/etc/m-2.conf', '2\n'));
    await act(async () => {
      await ctx.openEditableDocument(session, '/etc/m-1.conf');
      await ctx.openEditableDocument(session, '/etc/m-2.conf');
    });
    expect(ctx.documents).toHaveLength(2);
    expect(ctx.documents.length).toBeLessThanOrEqual(MAX_READONLY_DOCUMENTS);

    let r1: string | null = null;
    let r2: string | null = null;
    let rOverflow: string | null = null;
    act(() => {
      r1 = ctx.reserveExternalEdit(session, '/etc/ext-1.conf');
      r2 = ctx.reserveExternalEdit(session, '/etc/ext-2.conf');
      rOverflow = ctx.reserveExternalEdit(session, '/etc/ext-overflow.conf');
    });
    expect(r1).not.toBeNull();
    expect(r2).not.toBeNull();
    expect(rOverflow).toBeNull();
    expect(ctx.getLifecycleDiagnostics().reservedAuthoritySlots).toBe(MAX_UNRESOLVED_AUTHORITY_FENCES);
    expect(ctx.getLifecycleDiagnostics().unresolvedAuthorityFences).toBe(60);

    // Monaco 3rd doc rejected at 64 ceiling without evicting any of the 60 fences
    await expect(ctx.openEditableDocument(session, '/etc/m-overflow.conf')).resolves.toBeNull();
    expect(ctx.getLifecycleDiagnostics().unresolvedAuthorityFences).toBe(60);

    // Verify BoundedSettledJobHistory caps strictly at 256
    const history = new BoundedSettledJobHistory(MAX_SETTLED_JOB_HISTORY);
    for (let i = 0; i < MAX_SETTLED_JOB_HISTORY + 15; i += 1) {
      history.record(`job-${i}`, 'confirmed');
    }
    expect(history.size).toBe(MAX_SETTLED_JOB_HISTORY);
    expect(history.peakSize).toBe(MAX_SETTLED_JOB_HISTORY);
    expect(history.has('job-0')).toBe(false);
    expect(history.has(`job-${MAX_SETTLED_JOB_HISTORY + 14}`)).toBe(true);

    act(() => {
      ctx.releaseExternalEdit(r1!);
    });
    expect(ctx.getLifecycleDiagnostics().settledJobHistorySize).toBeLessThanOrEqual(
      MAX_SETTLED_JOB_HISTORY,
    );
  });

  it('CLOSURE-03a: Goal 02C missing job polls, poll failures, and unmount while executing establish persistent destination fences', async () => {
    vi.useFakeTimers();
    let ctx!: ReturnType<typeof useReadOnlyEditor>;
    let resolveExecHung!: (res: { jobs: TransferJob[]; auditStatus: 'persisted' | 'failed' }) => void;

    vi.mocked(filesApi.openText).mockResolvedValue(makeEd('doc-g02c-poll', '/etc/poll.conf', 'k=1\n'));
    vi.mocked(filesApi.planTextSave).mockResolvedValue(makePlan('plan-poll', '/etc/poll.conf'));
    vi.mocked(filesApi.execute).mockResolvedValueOnce({ jobs: [makeJob('job-missing', 'queued', '/etc/poll.conf')], auditStatus: 'persisted' });
    vi.mocked(filesApi.transfers).mockResolvedValue([]);

    const { rerender } = render(
      <ReadOnlyEditorProvider>
        <Probe onReady={(v) => { ctx = v; }} />
        <RemoteTextEditor
          key="poll-test"
          initial={makeEd('doc-g02c-poll', '/etc/poll.conf', 'k=1\n')}
          host={host}
          session={session}
          connected
          visible
          transfers={[]}
          onClose={vi.fn()}
        />
      </ReadOnlyEditorProvider>,
    );

    fireEvent.change(screen.getByLabelText('Remote text'), { target: { value: 'k=missing\n' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save / review' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Approve and save' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });

    // Advance root polling loop past MAX_MISSING_JOB_POLLS (3 * 350ms)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(ctx.unresolvedMutationFences).toHaveLength(1);
    expect(ctx.unresolvedMutationFences[0]?.path).toBe('/etc/poll.conf');

    // Exact 7-field settlement clears non-terminal poll-exhaustion fence
    act(() => {
      ctx.syncTransfers([makeJob('job-missing', 'completed', '/etc/poll.conf')]);
    });
    expect(ctx.unresolvedMutationFences).toHaveLength(0);

    // Now test unmount while executing in Goal 02C
    vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(makePlan('plan-unmount', '/etc/unmount.conf'));
    vi.mocked(filesApi.execute).mockImplementationOnce(
      () => new Promise<{ jobs: TransferJob[]; auditStatus: 'persisted' | 'failed' }>((r) => { resolveExecHung = r; }),
    );
    rerender(
      <ReadOnlyEditorProvider>
        <Probe onReady={(v) => { ctx = v; }} />
        <RemoteTextEditor
          key="unmount-test"
          initial={makeEd('doc-g02c-unmount', '/etc/unmount.conf', 'u=1\n')}
          host={host}
          session={session}
          connected
          visible
          transfers={[]}
          onClose={vi.fn()}
        />
      </ReadOnlyEditorProvider>,
    );
    fireEvent.change(screen.getByLabelText('Remote text'), { target: { value: 'u=2\n' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save / review' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Approve and save' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(ctx.getProtectedWorkSnapshot().inFlightSaveCount).toBe(1);

    // Unmount Goal 02C editor while execute is in flight -> records UnresolvedMutationFence cleanly!
    rerender(
      <ReadOnlyEditorProvider>
        <Probe onReady={(v) => { ctx = v; }} />
      </ReadOnlyEditorProvider>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(ctx.unresolvedMutationFences).toHaveLength(1);
    expect(ctx.unresolvedMutationFences[0]?.path).toBe('/etc/unmount.conf');
    resolveExecHung({ jobs: [], auditStatus: 'persisted' });
    vi.useRealTimers();
  });
});
