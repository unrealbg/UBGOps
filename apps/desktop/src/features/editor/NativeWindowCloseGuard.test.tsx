import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DirectoryListing,
  FileOperationPlan,
  RemoteTextDocument,
  SftpSessionInfo,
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
} from '../../api/client';
import { useSelection } from '../../state/selection';
import { connected, host } from '../../test/fixtures';
import type { WindowCloseChallenge } from '../../api/client';
import { MAX_EDITOR_PAYLOAD_BYTES } from './textCodec';

type CloseHandler = (event: { payload: WindowCloseChallenge }) => Promise<void> | void;

const tauriMockState: {
  listenHandler: CloseHandler | null;
  unlistenSpy: () => void;
  deferredListen: boolean;
  resolveListen: ((unlisten: () => void) => void) | null;
} = {
  listenHandler: null,
  unlistenSpy: vi.fn<() => void>(),
  deferredListen: false,
  resolveListen: null,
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
      if (tauriMockState.deferredListen) {
        return new Promise<() => void>((resolve) => {
          tauriMockState.resolveListen = resolve;
        });
      }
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
  default: ({
    documentId,
    text,
    ariaLabel,
    editable = false,
    onContentChange,
  }: {
    documentId: string;
    text: string;
    ariaLabel: string;
    editable?: boolean;
    onContentChange?: (
      valueLf: string,
      alternativeVersionId: number,
      undoRedo: { canUndo: boolean; canRedo: boolean },
    ) => void;
  }) => (
    <div data-testid="mock-monaco-surface" data-doc-id={documentId}>
      <textarea
        readOnly={!editable}
        aria-label={ariaLabel}
        value={text}
        onChange={(event) => {
          onContentChange?.(event.target.value, 2, { canUndo: true, canRedo: false });
        }}
      />
    </div>
  ),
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
  id: 'sftp-close-1',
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
      name: 'guard.conf',
      displayName: 'guard.conf',
      path: '/etc/guard.conf',
      kind: 'file',
      sizeBytes: '5',
      modifiedAt: null,
      permissions: '-rw-r--r--',
      uid: 0,
      gid: 0,
    },
  ],
};

function makeEd(id: string, text = 'k=1\n'): RemoteTextDocument {
  return {
    id,
    hostId: host.id,
    hostSessionId: session.hostSessionId,
    sftpSessionId: session.id,
    path: '/etc/guard.conf',
    text,
    originalBytes: text.length,
    newline: 'lf',
    bom: false,
    maxBytes: MAX_EDITOR_PAYLOAD_BYTES,
  };
}

function makePlan(id = 'plan-close'): FileOperationPlan {
  return {
    id,
    hostId: host.id,
    hostSessionId: session.hostSessionId,
    sftpSessionId: session.id,
    kind: 'editText',
    risk: 'high',
    conflictPolicy: null,
    items: [{ sourceDisplay: 'Edited text', destinationDisplay: '/etc/guard.conf', sizeBytes: '5' }],
    expiresAt: '2099-01-01T00:00:00Z',
  };
}

function renderAppWithHost() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
  return client;
}

beforeEach(() => {
  vi.resetAllMocks();
  tauriMockState.listenHandler = null;
  tauriMockState.unlistenSpy = vi.fn<() => void>();
  tauriMockState.deferredListen = false;
  tauriMockState.resolveListen = null;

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

describe('Task 7 Option A Native Window Close Guard Handshake', () => {
  it('stays fail-closed until listen settles, then marks ready and auto-resolves clean closes', async () => {
    tauriMockState.deferredListen = true;
    renderAppWithHost();

    // Before listener resolves, ready guard must NOT be sent
    expect(windowCloseApi.setGuard).not.toHaveBeenCalled();

    await act(async () => {
      tauriMockState.resolveListen?.(tauriMockState.unlistenSpy);
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(windowCloseApi.setGuard).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Number),
        false,
        false,
        true,
      ),
    );

    // Clean window-close challenge resolves cleanAck and freezes admission
    await act(async () => {
      await tauriMockState.listenHandler?.({
        payload: { requestId: 10, rendererGeneration: 1, protectedWorkRevision: 1 },
      });
    });

    expect(windowCloseApi.resolve).toHaveBeenCalledWith(10, 1, 'cleanAck', 1);
    expect(screen.queryByText('Confirm closing UBGOps')).toBeNull();
  });

  it('protects dirty Monaco edits, blocks close during active saves, distinguishes outcomeUnknown, and supports Cancel / Confirm', async () => {
    vi.mocked(filesApi.openText).mockResolvedValueOnce(makeEd('ed-close-1'));
    renderAppWithHost();

    await screen.findByRole('heading', { name: host.displayName });
    await userEvent.click(screen.getByRole('button', { name: 'Files' }));
    await screen.findByRole('checkbox', { name: 'Select guard.conf' });

    const row = screen.getByRole('checkbox', { name: 'Select guard.conf' }).closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: 'Edit in Monaco' }));
    await screen.findByText('Editable clean');

    // Make dirty -> setGuard flips protectedWork=true even before close request
    const guardEditor = await screen.findByRole('textbox', {
      name: 'Editable Monaco buffer for guard.conf',
    });
    fireEvent.change(guardEditor, {
      target: { value: 'k=2\n' },
    });
    await waitFor(() =>
      expect(windowCloseApi.setGuard).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.any(Number),
        true,
        false,
        true,
      ),
    );

    // Close requested while dirty -> prompts modal, does NOT approve close yet
    await act(async () => {
      await tauriMockState.listenHandler?.({
        payload: { requestId: 21, rendererGeneration: 1, protectedWorkRevision: 1 },
      });
    });
    expect(windowCloseApi.resolve).not.toHaveBeenCalledWith(
      21,
      1,
      'cleanAck',
      expect.any(Number),
    );
    expect(windowCloseApi.resolve).not.toHaveBeenCalledWith(
      21,
      1,
      'confirmedDiscard',
      expect.any(Number),
    );
    await screen.findByText('Confirm closing UBGOps');
    expect(screen.getByText(/unsaved edited file/)).toBeInTheDocument();

    // Cancel preserves dirty buffer and calls resolve(21, 1, 'cancel', rev)
    await userEvent.click(screen.getByRole('button', { name: 'Return to editor' }));
    expect(windowCloseApi.resolve).toHaveBeenLastCalledWith(21, 1, 'cancel', 1);
    expect(
      screen.getByRole('textbox', { name: 'Editable Monaco buffer for guard.conf' }),
    ).toHaveValue('k=2\n');

    // Start active save execution -> unbypassableActiveCount blocks close button completely
    vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(makePlan());
    vi.mocked(filesApi.execute).mockImplementationOnce(() => new Promise(() => {}));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Approve remote text save');
    await userEvent.click(screen.getByRole('button', { name: 'Approve and Save' }));
    await screen.findByText('Saving');

    await act(async () => {
      await tauriMockState.listenHandler?.({
        payload: { requestId: 22, rendererGeneration: 1, protectedWorkRevision: 1 },
      });
    });
    const closeModal = await screen.findByRole('dialog', { name: 'Confirm closing UBGOps' });
    expect(within(closeModal).getByText(/Cannot close right now:/)).toBeInTheDocument();
    expect(within(closeModal).queryByRole('button', { name: /Discard/i })).toBeNull();
    await userEvent.click(within(closeModal).getByRole('button', { name: 'Return to editor' }));
    expect(windowCloseApi.resolve).toHaveBeenLastCalledWith(22, 1, 'cancel', 1);
  });

  it('protects outcomeUnknown settlement and dirty Goal 02C RemoteTextEditor buffers', async () => {
    vi.mocked(filesApi.openText)
      .mockResolvedValueOnce(makeEd('ed-02c-1', 'old\n'))
      .mockResolvedValueOnce(makeEd('ed-unk-1', 'u1\n'));

    renderAppWithHost();
    await screen.findByRole('heading', { name: host.displayName });
    await userEvent.click(screen.getByRole('button', { name: 'Files' }));
    await screen.findByRole('checkbox', { name: 'Select guard.conf' });

    // Open Goal 02C RemoteTextEditor, edit text (dirty-before-IPC!), verify setGuard flips true and close modal protects it
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select guard.conf' }));
    const actionsBar = document.querySelector('.files-actions') as HTMLElement;
    await userEvent.click(within(actionsBar).getByRole('button', { name: 'Edit' }));
    const goal02cInput = await screen.findByRole('textbox', { name: 'Remote text' });
    fireEvent.change(goal02cInput, { target: { value: 'old-edited\n' } });

    await waitFor(() =>
      expect(windowCloseApi.setGuard).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.any(Number),
        true,
        false,
        true,
      ),
    );

    await act(async () => {
      await tauriMockState.listenHandler?.({
        payload: { requestId: 31, rendererGeneration: 1, protectedWorkRevision: 1 },
      });
    });
    await screen.findByText('Confirm closing UBGOps');
    expect(screen.getByText(/unsaved edited file/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Discard unsaved edits and close' }));
    expect(windowCloseApi.resolve).toHaveBeenLastCalledWith(31, 1, 'confirmedDiscard', 1);
  });

  it('warns distinctly on outcomeUnknown remote save and requires explicit discard-anyway confirmation', async () => {
    vi.mocked(filesApi.openText).mockResolvedValueOnce(makeEd('ed-unk', 'u1\n'));
    vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(makePlan('plan-unk'));
    vi.mocked(filesApi.execute).mockRejectedValueOnce({
      code: 'outcomeUnknown',
      message: 'IPC timed out during remote save settlement',
      hostKey: null,
    });

    renderAppWithHost();
    await screen.findByRole('heading', { name: host.displayName });
    await userEvent.click(screen.getByRole('button', { name: 'Files' }));
    await screen.findByRole('checkbox', { name: 'Select guard.conf' });

    const row = screen.getByRole('checkbox', { name: 'Select guard.conf' }).closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: 'Edit in Monaco' }));
    await screen.findByText('Editable clean');

    const unkEditor = await screen.findByRole('textbox', {
      name: 'Editable Monaco buffer for guard.conf',
    });
    fireEvent.change(unkEditor, {
      target: { value: 'u2\n' },
    });
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Approve remote text save');
    await userEvent.click(screen.getByRole('button', { name: 'Approve and Save' }));
    await waitFor(() =>
      expect(screen.getByTestId('editor-status-badge')).toHaveTextContent('Outcome unknown'),
    );

    await act(async () => {
      await tauriMockState.listenHandler?.({
        payload: { requestId: 41, rendererGeneration: 1, protectedWorkRevision: 1 },
      });
    });
    await screen.findByText('Confirm closing UBGOps');
    expect(screen.getByText(/Unconfirmed remote save or unsettled write authority:/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Discard and close anyway' }));
    expect(windowCloseApi.resolve).toHaveBeenLastCalledWith(41, 1, 'confirmedDiscard', 1);
  });
});
