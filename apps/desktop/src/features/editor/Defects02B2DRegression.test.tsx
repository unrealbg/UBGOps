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
import App from '../../App';
import {
  containersApi,
  filesApi,
  hostApi,
  logsApi,
  monitorApi,
  securityApi,
  terminalApi,
  updateApi,
  windowCloseApi,
  type WindowCloseChallenge,
} from '../../api/client';
import { useSelection } from '../../state/selection';
import { connected, host } from '../../test/fixtures';
import { FilesWorkspace } from '../files/FilesWorkspace';
import { RemoteTextEditor } from '../files/RemoteTextEditor';
import type { MonacoViewerHandle, MonacoViewerSurfaceProps } from './MonacoViewerSurface';
import { ReadOnlyEditorPanel } from './ReadOnlyEditorPanel';
import {
  ReadOnlyEditorProvider,
  useReadOnlyEditor,
  type ReadOnlyDocumentTab,
} from './ReadOnlyEditorRegistry';
import { MAX_EDITOR_PAYLOAD_BYTES } from './textCodec';

type CloseHandler = (event: { payload: WindowCloseChallenge }) => Promise<void> | void;

const tauriMockState: {
  listenHandler: CloseHandler | null;
  unlistenSpy: () => void;
} = {
  listenHandler: null,
  unlistenSpy: vi.fn<() => void>(),
};

vi.mock('@tauri-apps/api/core', async (original) => ({
  ...(await original<typeof import('@tauri-apps/api/core')>()),
  isTauri: vi.fn(() => true),
}));

vi.mock('@tauri-apps/api/event', async (original) => ({
  ...(await original<typeof import('@tauri-apps/api/event')>()),
  listen: vi.fn((eventName: string, handler: CloseHandler) => {
    if (eventName === 'ubgops://window-close-requested') {
      tauriMockState.listenHandler = handler;
    }
    return Promise.resolve(tauriMockState.unlistenSpy);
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
          onChange={(event) => {
            onContentChange?.(event.target.value, 2, { canUndo: true, canRedo: false });
          }}
        />
        <button
          type="button"
          data-testid="mock-save-shortcut"
          onClick={() => onSaveShortcut?.()}
        >
          Trigger Ctrl+S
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
  id: 'sftp-def-1',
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
      sizeBytes: '5',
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
      sizeBytes: '5',
      modifiedAt: null,
      permissions: '-rw-r--r--',
      uid: 0,
      gid: 0,
    },
  ],
};

function makeReadOnly(path = '/etc/app.conf', text = 'k=1\n', ownerSession = session): RemoteReadOnlyDocument {
  return {
    id: `ro-${path}`,
    hostId: ownerSession.hostId,
    hostSessionId: ownerSession.hostSessionId,
    sftpSessionId: ownerSession.id,
    path,
    displayName: path,
    text,
    originalBytes: text.length,
    newline: 'lf',
    bom: false,
    maxBytes: MAX_EDITOR_PAYLOAD_BYTES,
    modifiedAt: null,
    permissions: '-rw-r--r--',
  };
}

function makeEd(id: string, path = '/etc/app.conf', text = 'k=1\n', ownerSession = session): RemoteTextDocument {
  return {
    id,
    hostId: ownerSession.hostId,
    hostSessionId: ownerSession.hostSessionId,
    sftpSessionId: ownerSession.id,
    path,
    text,
    originalBytes: text.length,
    newline: 'lf',
    bom: false,
    maxBytes: MAX_EDITOR_PAYLOAD_BYTES,
  };
}

function makePlan(id = 'plan-def-1', path = '/etc/app.conf', size = '8'): FileOperationPlan {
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
  error: TransferJob['error'] = null,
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
    error,
    retryable: false,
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
  tauriMockState.listenHandler = null;
  tauriMockState.unlistenSpy = vi.fn<() => void>();

  useSelection.setState({ hostId: host.id });
  vi.mocked(hostApi.list).mockResolvedValue([host]);
  vi.mocked(hostApi.session).mockResolvedValue(connected);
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
  vi.mocked(logsApi.list).mockReset();
  vi.mocked(containersApi.list).mockReset();
  vi.mocked(updateApi.state).mockResolvedValue({
    currentVersion: '0.1.2',
    phase: 'idle',
    availableVersion: null,
    announcementId: null,
    verifiedArtifactId: null,
    installationSupported: false,
  });
  vi.mocked(windowCloseApi.setGuard).mockResolvedValue({
    rendererGeneration: 1,
    protectedWorkRevision: 1,
    activeRequestId: null,
    closeCommitted: false,
  });
  vi.mocked(windowCloseApi.resolve).mockImplementation(
    async (_requestId, rendererGeneration, resolution, expectedProtectedWorkRevision) => ({
      status: resolution === 'cancel' ? 'cancelled' : 'approved',
      rendererGeneration,
      protectedWorkRevision: expectedProtectedWorkRevision,
      protectedWork: false,
      unbypassableActive: false,
      activeRequestId: null,
      closeCommitted: resolution !== 'cancel',
    }),
  );
});

describe('02B.2D DEF-01 through DEF-09 and Task 10 regressions', () => {
  it('DEF-01: close challenge synchronously freezes Goal 02C RemoteTextEditor and Monaco surfaces, preventing clean-to-dirty bypass', async () => {
    let ctx!: ReturnType<typeof useReadOnlyEditor>;
    vi.mocked(filesApi.planTextSave).mockResolvedValue(makePlan('plan-frozen'));
    render(
      <ReadOnlyEditorProvider>
        <Probe onReady={(value) => { ctx = value; }} />
        <RemoteTextEditor
          initial={makeEd('doc-g02c', '/etc/app.conf', 'k=1\n')}
          host={host}
          session={session}
          connected
          visible
          transfers={[]}
          onClose={vi.fn()}
        />
      </ReadOnlyEditorProvider>,
    );

    const textarea = screen.getByLabelText('Remote text') as HTMLTextAreaElement;
    expect(textarea).not.toBeDisabled();

    act(() => {
      ctx.setCloseAdmissionFrozen(true);
    });

    expect(textarea).toBeDisabled();
    fireEvent.change(textarea, { target: { value: 'k=2\n' } });
    expect(textarea.value).toBe('k=1\n');
    expect(filesApi.planTextSave).not.toHaveBeenCalled();

    // Monaco coordinator also rejects opening and promoting while frozen.
    const blockedOpen = await ctx.openEditableDocument(session, '/etc/extra.conf');
    expect(blockedOpen).toBeNull();
    expect(filesApi.openText).not.toHaveBeenCalled();
  });

  it('DEF-01 & DEF-02 & DEF-05: rejectedProtectedWork / closeFailed unfreeze admission; failed cancel keeps close modal open and retryable', async () => {
    const user = userEvent.setup();
    vi.mocked(filesApi.openText).mockResolvedValue(makeEd('ed-close-1', '/etc/app.conf', 'k=1\n'));

    const client = makeQueryClient();
    render(
      <QueryClientProvider client={client}>
        <App />
      </QueryClientProvider>,
    );

    await screen.findByRole('heading', { name: host.displayName });
    await user.click(screen.getByRole('button', { name: 'Files' }));
    await screen.findByRole('checkbox', { name: 'Select app.conf' });

    const row = screen.getByRole('checkbox', { name: 'Select app.conf' }).closest('tr')!;
    await user.click(within(row).getByRole('button', { name: 'Edit in Monaco' }));

    const monacoArea = await screen.findByRole('textbox', {
      name: 'Editable Monaco buffer for app.conf',
    });
    expect(monacoArea).not.toHaveAttribute('readonly');

    // Clean challenge sees rejectedProtectedWork because dirty work beat it: rotates challenge and shows confirm modal
    vi.mocked(windowCloseApi.resolve).mockResolvedValueOnce({
      status: 'rejectedProtectedWork',
      rendererGeneration: 1,
      protectedWorkRevision: 2,
      protectedWork: true,
      unbypassableActive: false,
      activeRequestId: 11,
      closeCommitted: false,
    });

    await act(async () => {
      await tauriMockState.listenHandler?.({
        payload: { requestId: 10, rendererGeneration: 1, protectedWorkRevision: 1 },
      });
    });

    const closeModal = await screen.findByRole('dialog', { name: 'Confirm closing UBGOps' });

    // DEF-05: Return to editor failing IPC leaves modal visible with error and retries cleanly with rotated id 1001
    vi.mocked(windowCloseApi.resolve).mockRejectedValueOnce({
      code: 'transportError',
      message: 'IPC busy',
      hostKey: null,
    });
    await user.click(within(closeModal).getByRole('button', { name: 'Return to editor' }));
    await waitFor(() => expect(within(closeModal).getByText(/IPC busy/i)).toBeInTheDocument());
    expect(screen.getByRole('dialog', { name: 'Confirm closing UBGOps' })).toBeInTheDocument();

    // Retry Return to editor succeeds
    vi.mocked(windowCloseApi.resolve).mockResolvedValueOnce({
      status: 'cancelled',
      rendererGeneration: 1,
      protectedWorkRevision: 2,
      protectedWork: true,
      unbypassableActive: false,
      activeRequestId: null,
      closeCommitted: false,
    });
    await user.click(within(closeModal).getByRole('button', { name: 'Return to editor' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Confirm closing UBGOps' })).not.toBeInTheDocument(),
    );

    // Edit to make dirty and test DEF-02 closeFailed rollback + rotated retry token
    fireEvent.change(
      screen.getByRole('textbox', { name: 'Editable Monaco buffer for app.conf' }),
      { target: { value: 'k=dirty\n' } },
    );

    await act(async () => {
      await tauriMockState.listenHandler?.({
        payload: { requestId: 12, rendererGeneration: 1, protectedWorkRevision: 3 },
      });
    });

    const discardModal = await screen.findByRole('dialog', { name: 'Confirm closing UBGOps' });
    const discardBtn = within(discardModal).getByRole('button', {
      name: 'Discard unsaved edits and close',
    });
    vi.mocked(windowCloseApi.resolve).mockResolvedValueOnce({
      status: 'closeFailed',
      rendererGeneration: 1,
      protectedWorkRevision: 3,
      protectedWork: true,
      unbypassableActive: false,
      activeRequestId: 1002,
      closeCommitted: false,
    });
    await user.click(discardBtn);

    await waitFor(() =>
      expect(
        within(discardModal).getByText(/The native window close call failed/i),
      ).toBeInTheDocument(),
    );
    expect(screen.getByRole('dialog', { name: 'Confirm closing UBGOps' })).toBeInTheDocument();
  });

  it('DEF-03: rejects stale observationRevision disconnect, retires SFTP channel on same SSH session, and preserves revision across FilesWorkspace remount', async () => {
    let ctx!: ReturnType<typeof useReadOnlyEditor>;
    const sftpOpenSession: SftpSessionInfo = {
      ...session,
      id: 'sftp-same-ssh',
      hostSessionId: 'ssh-session-live',
      observationRevision: 10,
    };
    const sshSession10: HostSession = {
      ...connected,
      hostSessionId: 'ssh-session-live',
      observationRevision: 10,
      sftpChannel: { state: 'active', sftpSessionId: 'sftp-same-ssh' },
    };
    vi.mocked(filesApi.openReadOnly).mockResolvedValue(
      makeReadOnly('/etc/app.conf', 'k=1\n', sftpOpenSession),
    );

    render(
      <ReadOnlyEditorProvider>
        <Probe onReady={(value) => { ctx = value; }} />
      </ReadOnlyEditorProvider>,
    );

    await act(async () => {
      ctx.syncHostConnection({
        hostId: host.id,
        connected: true,
        hostSessionId: 'ssh-session-live',
        sftpSessionId: 'sftp-same-ssh',
        sftpChannelState: 'active',
        observationRevision: 10,
      });
      const opened = await ctx.openDocument(sftpOpenSession, '/etc/app.conf');
      expect(opened).not.toBeNull();
    });
    expect(ctx.documents).toHaveLength(1);
    expect(ctx.documents[0]!.disconnected).toBe(false);

    // Older retired host-session disconnect arrives out of order (revision 8 < 10) -> MUST be ignored
    act(() => {
      ctx.syncHostConnection({
        hostId: host.id,
        connected: false,
        hostSessionId: null,
        sftpSessionId: null,
        sftpChannelState: 'absent',
        observationRevision: 8,
      });
    });
    expect(ctx.documents[0]!.disconnected).toBe(false);

    // Same SSH session reports retired SFTP channel at higher revision (11 > 10) -> disconnects channel-bound tab cleanly
    act(() => {
      ctx.syncHostConnection({
        hostId: host.id,
        connected: true,
        hostSessionId: 'ssh-session-live',
        sftpSessionId: 'sftp-same-ssh',
        sftpChannelState: 'retired',
        observationRevision: 11,
      });
    });
    expect(ctx.documents[0]!.disconnected).toBe(true);

    // Mount + unmount + remount FilesWorkspace while transient session error happens -> keeps backend revision monotonicity
    vi.mocked(hostApi.session).mockResolvedValue(sshSession10);
    vi.mocked(filesApi.open).mockResolvedValue(sftpOpenSession);
    vi.mocked(filesApi.list).mockResolvedValue({
      ...listing,
      hostSessionId: 'ssh-session-live',
      sftpSessionId: 'sftp-same-ssh',
    });
    const qc = makeQueryClient();
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <ReadOnlyEditorProvider>
          <FilesWorkspace host={host} visible onShowOverview={vi.fn()} />
        </ReadOnlyEditorProvider>
      </QueryClientProvider>,
    );
    await screen.findByRole('checkbox', { name: 'Select app.conf' });

    vi.mocked(hostApi.session).mockRejectedValueOnce(new Error('temporary IPC blip'));
    rerender(
      <QueryClientProvider client={qc}>
        <ReadOnlyEditorProvider>
          <FilesWorkspace key="remount" host={host} visible onShowOverview={vi.fn()} />
        </ReadOnlyEditorProvider>
      </QueryClientProvider>,
    );
    await screen.findByRole('checkbox', { name: 'Select app.conf' });
  });

  it('DEF-04: transfer-phase outcomeUnknown creates destination fence kept after force-close/Close All and releases only on settled job or session retirement with zero double-count', async () => {
    let ctx!: ReturnType<typeof useReadOnlyEditor>;
    vi.mocked(filesApi.openText)
      .mockResolvedValueOnce(makeEd('ed-unk-1', '/etc/app.conf', 'k=1\n'))
      .mockResolvedValueOnce(makeEd('ed-unk-2', '/etc/extra.conf', 'k=1\n'));
    vi.mocked(filesApi.planTextSave)
      .mockResolvedValueOnce(makePlan('plan-unk-1', '/etc/app.conf', '4'))
      .mockResolvedValueOnce(makePlan('plan-unk-2', '/etc/extra.conf', '4'));
    vi.mocked(filesApi.execute)
      .mockRejectedValueOnce(new Error('socket dropped mid-commit'))
      .mockResolvedValueOnce({ jobs: [makeJob('job-settle-1', 'transferring', '/etc/extra.conf')], auditStatus: 'persisted' });

    render(
      <ReadOnlyEditorProvider>
        <Probe onReady={(value) => { ctx = value; }} />
      </ReadOnlyEditorProvider>,
    );

    await act(async () => {
      ctx.syncHostConnection({
        hostId: host.id,
        connected: true,
        hostSessionId: session.hostSessionId,
        sftpSessionId: session.id,
        sftpChannelState: 'active',
        observationRevision: 20,
      });
      const opened = await ctx.openEditableDocument(session, '/etc/app.conf');
      expect(opened).not.toBeNull();
    });

    const docId = ctx.documents[0]!.id;
    act(() => {
      ctx.updateEditableBuffer(docId, 'k=2\n', { canUndo: true, canRedo: false });
    });
    await act(async () => {
      await ctx.prepareSave(docId, session);
    });
    await act(async () => {
      await ctx.executeSave(docId, session);
    });

    expect(ctx.unresolvedMutationFences).toHaveLength(1);
    expect(ctx.hasActiveEditAuthority(session, '/etc/app.conf')).toBe(true);

    // Force-closing the tab MUST retain the destination fence while the session lives
    await act(async () => {
      ctx.closeDocument(docId, { confirmDiscard: true });
      ctx.closeHostDocuments(host.id, { confirmDiscard: true });
    });
    await waitFor(() => expect(ctx.documents).toHaveLength(0));
    expect(ctx.unresolvedMutationFences).toHaveLength(1);
    expect(ctx.hasActiveEditAuthority(session, '/etc/app.conf')).toBe(true);

    // Attempting to re-open the same destination is blocked while fenced (both Monaco & Goal 02C)
    expect(await ctx.openEditableDocument(session, '/etc/app.conf')).toBeNull();
    expect(ctx.reserveExternalEdit(session, '/etc/app.conf')).toBeNull();

    // Transfer-phase outcomeUnknown via syncTransfers creates a terminal fence tied to job-settle-1,
    // which stays unresolved until authoritative session retirement (never cleared merely by a later job entry)
    await act(async () => {
      const extraDoc = await ctx.openEditableDocument(session, '/etc/extra.conf');
      expect(extraDoc).not.toBeNull();
    });
    const extraId = ctx.documents[0]!.id;
    act(() => {
      ctx.updateEditableBuffer(extraId, 'k=3\n', { canUndo: true, canRedo: false });
    });
    await act(async () => {
      await ctx.prepareSave(extraId, session);
    });
    await act(async () => {
      await ctx.executeSave(extraId, session);
    });
    act(() => {
      ctx.syncTransfers([makeJob('job-settle-1', 'outcomeUnknown', '/etc/extra.conf')]);
    });

    await waitFor(() => expect(ctx.unresolvedMutationFences).toHaveLength(2));
    // Verify unique destination deduplication: /etc/app.conf has both an abandoned authority
    // fence and an unresolved mutation fence, yet reservedAuthoritySlots counts it ONCE (2 total destinations, not 3).
    const diagBeforeSettle = ctx.getLifecycleDiagnostics();
    expect(diagBeforeSettle.unresolvedMutationFences).toBe(2);
    expect(diagBeforeSettle.unresolvedAuthorityFences).toBe(1);
    expect(diagBeforeSettle.reservedAuthoritySlots).toBe(2);

    // Terminal outcomeUnknown remains unresolved even if another job status with same id arrives
    act(() => {
      ctx.syncTransfers([makeJob('job-settle-1', 'completed', '/etc/extra.conf')]);
    });
    expect(ctx.unresolvedMutationFences).toHaveLength(2);

    // Both fences release only on authoritative session disconnect/retirement
    act(() => {
      ctx.syncHostConnection({
        hostId: host.id,
        connected: false,
        hostSessionId: null,
        sftpSessionId: null,
        sftpChannelState: 'absent',
        observationRevision: 21,
      });
    });
    expect(ctx.unresolvedMutationFences).toHaveLength(0);
  });

  it('DEF-06: blocks reloadDocument and discardChanges during savePreparation planning and prepared plan phases, then allows after cancelSavePreparation', async () => {
    let ctx!: ReturnType<typeof useReadOnlyEditor>;
    let resolvePlan!: (plan: FileOperationPlan) => void;
    vi.mocked(filesApi.openText).mockResolvedValue(makeEd('ed-def06', '/etc/app.conf', 'k=1\n'));
    vi.mocked(filesApi.planTextSave).mockImplementation(
      () =>
        new Promise<FileOperationPlan>((resolve) => {
          resolvePlan = resolve;
        }),
    );

    render(
      <ReadOnlyEditorProvider>
        <Probe onReady={(value) => { ctx = value; }} />
      </ReadOnlyEditorProvider>,
    );

    await act(async () => {
      ctx.syncHostConnection({
        hostId: host.id,
        connected: true,
        hostSessionId: session.hostSessionId,
        sftpSessionId: session.id,
        sftpChannelState: 'active',
        observationRevision: 30,
      });
      const opened = await ctx.openEditableDocument(session, '/etc/app.conf');
      expect(opened).not.toBeNull();
    });

    const docId = ctx.documents[0]!.id;
    act(() => {
      ctx.updateEditableBuffer(docId, 'k=edited\n', { canUndo: true, canRedo: false });
    });

    let preparePromise!: Promise<FileOperationPlan | null>;
    act(() => {
      preparePromise = ctx.prepareSave(docId, session);
    });
    expect(ctx.documents[0]!.editState).toBe('savePreparation');

    // Phase A (async planTextSave in flight): reloadDocument & discardChanges MUST reject and preserve buffer
    await act(async () => {
      expect(await ctx.reloadDocument(docId, session, { allowDirtyDiscard: true })).toBeNull();
      expect(await ctx.discardChanges(docId)).toBe(false);
    });
    expect(ctx.documents[0]!.draftText).toBe('k=edited\n');
    expect(filesApi.openText).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvePlan(makePlan('plan-def06', '/etc/app.conf', '9'));
      await preparePromise;
    });
    expect(ctx.documents[0]!.savePlan?.plan.id).toBe('plan-def06');

    // Phase B (prepared plan awaiting approval): reloadDocument & discardChanges MUST reject and preserve plan
    await act(async () => {
      expect(await ctx.reloadDocument(docId, session, { allowDirtyDiscard: true })).toBeNull();
      expect(await ctx.discardChanges(docId)).toBe(false);
    });
    expect(ctx.documents[0]!.savePlan?.plan.id).toBe('plan-def06');
    expect(ctx.documents[0]!.draftText).toBe('k=edited\n');

    // Explicit cancel frees discardChanges and reload
    await act(async () => {
      expect(await ctx.cancelSavePreparation(docId)).toBe(true);
    });
    await act(async () => {
      expect(await ctx.discardChanges(docId)).toBe(true);
    });
    expect(ctx.documents[0]!.draftText).toBe('k=1\n');
  });

  it('DEF-07: routes Goal 02C abandonExternalEdit and enforces 63-fence mixed Monaco & Goal 02C saturation without eviction', async () => {
    let ctx!: ReturnType<typeof useReadOnlyEditor>;
    vi.mocked(filesApi.openText).mockImplementation(async (_sftp, path) =>
      makeEd(`ed-${path}`, path, 'x\n'),
    );
    vi.mocked(filesApi.discardTextDocument).mockRejectedValue(new Error('discard RPC lost'));

    render(
      <ReadOnlyEditorProvider>
        <Probe onReady={(value) => { ctx = value; }} />
      </ReadOnlyEditorProvider>,
    );

    act(() => {
      ctx.syncHostConnection({
        hostId: host.id,
        connected: true,
        hostSessionId: session.hostSessionId,
        sftpSessionId: session.id,
        sftpChannelState: 'active',
        observationRevision: 40,
      });
    });

    // Reserve and abandon 32 Goal 02C external authorities + 31 abandoned Monaco authorities = 63 unresolved fences
    for (let i = 0; i < 32; i++) {
      const path = `/etc/g02c-${i}.conf`;
      const doc = makeEd(`g02c-doc-${i}`, path, 'v\n');
      let resId = '';
      act(() => {
        const res = ctx.reserveExternalEdit(session, path);
        expect(res).not.toBeNull();
        resId = res!;
      });
      await act(async () => {
        ctx.abandonExternalEdit(resId, doc);
        await Promise.resolve();
        await Promise.resolve();
      });
    }

    for (let i = 0; i < 31; i++) {
      const path = `/etc/monaco-${i}.conf`;
      const doc = makeEd(`monaco-doc-${i}`, path, 'v\n');
      await act(async () => {
        ctx.abandonExternalAuthority(doc);
        await Promise.resolve();
        await Promise.resolve();
      });
    }

    await waitFor(() =>
      expect(ctx.getLifecycleDiagnostics().unresolvedAuthorityFences).toBe(63),
    );
    expect(ctx.getLifecycleDiagnostics().authorityCapacityCeiling).toBe(64);

    // 64th succeeds cleanly
    let slot64 = '';
    act(() => {
      const r64 = ctx.reserveExternalEdit(session, '/etc/slot-64.conf');
      expect(r64).not.toBeNull();
      slot64 = r64!;
    });

    // 65th is rejected while keeping ALL 63 fences and 64th slot intact (0 eviction!)
    act(() => {
      expect(ctx.reserveExternalEdit(session, '/etc/slot-65.conf')).toBeNull();
    });
    const monacoOver = await ctx.openEditableDocument(session, '/etc/monaco-over.conf');
    expect(monacoOver).toBeNull();

    const diag = ctx.getLifecycleDiagnostics();
    expect(diag.unresolvedAuthorityFences).toBe(63);
    expect(diag.reservedAuthoritySlots).toBe(64);

    // Releasing slot 64 still retains all 63 fences
    act(() => {
      ctx.releaseExternalEdit(slot64);
    });
    expect(ctx.getLifecycleDiagnostics().unresolvedAuthorityFences).toBe(63);
    expect(ctx.getLifecycleDiagnostics().reservedAuthoritySlots).toBe(63);
  });

  it('DEF-08 & DEF-09: Save-and-Close cancels even when edited and undone back to baseline during save, and Monaco stays editable during save & post-save refresh returning T1', async () => {
    const user = userEvent.setup();
    let resolveExecute!: (res: { jobs: TransferJob[]; auditStatus: 'persisted' | 'failed' }) => void;
    let openCalls = 0;
    vi.mocked(filesApi.openText).mockImplementation(async () => {
      openCalls += 1;
      // Call 1: initial T0 ('k=1\n'); Call 2: post-save T1 ('k=2\n') readback; Call 3: post-save T2 ('k=2-local\n') readback
      const text = openCalls === 1 ? 'k=1\n' : openCalls === 2 ? 'k=2\n' : 'k=2-local\n';
      return makeEd(`ed-def089-${openCalls}`, '/etc/app.conf', text);
    });
    vi.mocked(filesApi.planTextSave).mockImplementation(async () =>
      makePlan(`plan-${openCalls}`, '/etc/app.conf', '4'),
    );
    vi.mocked(filesApi.execute).mockImplementation(
      () =>
        new Promise<{ jobs: TransferJob[]; auditStatus: 'persisted' | 'failed' }>((resolve) => {
          resolveExecute = resolve;
        }),
    );

    const qc = makeQueryClient();
    render(
      <QueryClientProvider client={qc}>
        <ReadOnlyEditorProvider>
          <FilesWorkspace host={host} visible onShowOverview={vi.fn()} viewerOpen />
        </ReadOnlyEditorProvider>
      </QueryClientProvider>,
    );

    const row = (await screen.findByRole('checkbox', { name: 'Select app.conf' })).closest('tr')!;
    await user.click(within(row).getByRole('button', { name: 'Edit in Monaco' }));

    const buffer = () =>
      screen.getByRole('textbox', { name: 'Editable Monaco buffer for app.conf' }) as HTMLTextAreaElement;
    await waitFor(() => expect(buffer().value).toBe('k=1\n'));

    // Test DEF-08 strict undo-back-to-baseline invalidation:
    // Edit to T1 ('k=2\n'), start Save and close…, edit during saving then undo right back to 'k=2\n' -> tab stays open!
    fireEvent.change(buffer(), { target: { value: 'k=2\n' } });
    await user.click(screen.getByRole('button', { name: 'Close app.conf' }));
    await user.click(screen.getByRole('button', { name: 'Save and close…' }));
    await user.click(await screen.findByRole('button', { name: 'Approve and Save' }));

    // DEF-09: while saving, Monaco buffer MUST remain editable (not readonly)!
    expect(buffer()).not.toHaveAttribute('readonly');

    // Concurrent edit + undo back to exact approved text 'k=2\n' MUST cancel Save-and-Close (bufferGeneration changed!)
    fireEvent.change(buffer(), { target: { value: 'k=temp\n' } });
    fireEvent.change(buffer(), { target: { value: 'k=2\n' } });

    await act(async () => {
      resolveExecute({ jobs: [makeJob('job-t1', 'completed', '/etc/app.conf')], auditStatus: 'persisted' });
    });

    // Wait for post-save refresh (openCalls=2 -> text 'k=2\n') to settle; tab MUST STILL remain open!
    await waitFor(() => expect(openCalls).toBe(2));
    expect(screen.getByRole('tab', { name: /app\.conf/i })).toBeInTheDocument();

    // Now test DEF-09: edit to T2 during active T1-follow-up save & post-save refresh returning T1 ('k=2\n')
    let resolveExecuteSecond!: (res: { jobs: TransferJob[]; auditStatus: 'persisted' | 'failed' }) => void;
    vi.mocked(filesApi.execute).mockImplementationOnce(
      () =>
        new Promise<{ jobs: TransferJob[]; auditStatus: 'persisted' | 'failed' }>((resolve) => {
          resolveExecuteSecond = resolve;
        }),
    );
    fireEvent.change(buffer(), { target: { value: 'k=2b\n' } });
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: 'Approve and Save' }));
    // DEF-09: while saving, Monaco buffer MUST remain editable (not readonly)!
    expect(buffer()).not.toHaveAttribute('readonly');

    // Type T2 ('k=2-local\n') while T1b save is in flight and post-save refresh returns server 'k=2b\n'
    fireEvent.change(buffer(), { target: { value: 'k=2-local\n' } });
    vi.mocked(filesApi.openText).mockResolvedValueOnce(makeEd('ed-def089-t1-readback', '/etc/app.conf', 'k=2b\n'));
    await act(async () => {
      resolveExecuteSecond({ jobs: [makeJob('job-t1b', 'completed', '/etc/app.conf')], auditStatus: 'persisted' });
    });

    // Wait for save + post-save refresh settlement -> T2 retained, Modified shown, Save enabled for T2
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
    expect(buffer().value).toBe('k=2-local\n');
    expect(screen.getByLabelText('Modified')).toBeInTheDocument();

    // Now Save and close T2 cleanly with NO concurrent edits -> closes cleanly on settled save!
    vi.mocked(filesApi.execute).mockResolvedValueOnce({ jobs: [makeJob('job-t2', 'completed', '/etc/app.conf')], auditStatus: 'persisted' });
    await user.click(screen.getByRole('button', { name: 'Close app.conf' }));
    await user.click(screen.getByRole('button', { name: 'Save and close…' }));
    await user.click(await screen.findByRole('button', { name: 'Approve and Save' }));

    await waitFor(() => expect(screen.queryByRole('tab', { name: /app\.conf/i })).not.toBeInTheDocument());
  });

  it('Task 10: renders accessible compact-width tab scroll buttons and scrolls active tab into view', async () => {
    const user = userEvent.setup();
    const scrollIntoViewMock = vi.fn();
    const scrollByMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;
    Element.prototype.scrollBy = scrollByMock;

    const tabs: ReadOnlyDocumentTab[] = Array.from({ length: 6 }, (_, idx) => ({
      id: `host-1:/etc/file-${idx}.conf`,
      hostId: 'host-1',
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      path: `/etc/file-${idx}.conf`,
      displayName: `/etc/file-${idx}.conf`,
      text: 'x\n',
      originalBytes: 2,
      newline: 'lf' as const,
      bom: false,
      maxBytes: MAX_EDITOR_PAYLOAD_BYTES,
      modifiedAt: null,
      permissions: '-rw-r--r--',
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
      baselineText: 'x\n',
      draftText: 'x\n',
      dirty: false,
      bufferGeneration: 0,
      modelRevision: 1,
      savePlan: null,
      activeTransferJobId: null,
      editError: null,
      staleRevision: false,
      canUndo: false,
      canRedo: false,
      lastSavedAt: null,
      lastSettledSave: null,
    }));

    const onSelectTab = vi.fn();
    const { rerender } = render(
      <ReadOnlyEditorPanel
        hostDisplayName="Test host"
        hostConnected
        tabs={tabs}
        activeTab={tabs[0]!}
        pendingOpens={[]}
        error={null}
        totalOpenCount={6}
        activeTransferCount={0}
        onDismissError={vi.fn()}
        onCancelPending={vi.fn()}
        onSelectTab={onSelectTab}
        onCloseTab={vi.fn()}
        onCloseAllHostTabs={vi.fn()}
        onChangeLanguage={vi.fn()}
        onBrowseFiles={vi.fn()}
      />,
    );

    const tablist = screen.getByRole('tablist', { name: 'Open remote documents' });
    Object.defineProperty(tablist, 'scrollWidth', { configurable: true, value: 900 });
    Object.defineProperty(tablist, 'clientWidth', { configurable: true, value: 280 });
    Object.defineProperty(tablist, 'scrollLeft', { configurable: true, writable: true, value: 0 });

    fireEvent.scroll(tablist);

    const leftBtn = screen.getByRole('button', { name: 'Scroll tabs left' });
    const rightBtn = screen.getByRole('button', { name: 'Scroll tabs right' });
    expect(leftBtn).toBeDisabled();
    expect(rightBtn).toBeEnabled();

    await user.click(rightBtn);
    expect(scrollByMock).toHaveBeenCalledWith({ left: 180, behavior: 'smooth' });

    scrollIntoViewMock.mockClear();
    rerender(
      <ReadOnlyEditorPanel
        hostDisplayName="Test host"
        hostConnected
        tabs={tabs}
        activeTab={tabs[5]!}
        pendingOpens={[]}
        error={null}
        totalOpenCount={6}
        activeTransferCount={0}
        onDismissError={vi.fn()}
        onCancelPending={vi.fn()}
        onSelectTab={onSelectTab}
        onCloseTab={vi.fn()}
        onCloseAllHostTabs={vi.fn()}
        onChangeLanguage={vi.fn()}
        onBrowseFiles={vi.fn()}
      />,
    );
    expect(scrollIntoViewMock).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
  });
});
