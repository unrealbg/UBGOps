import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  DirectoryListing,
  FileOperationPlan,
  Host,
  HostSession,
  RemoteEntry,
  RemoteReadOnlyDocument,
  RemoteTextDocument,
  SftpSessionInfo,
  TransferJob,
} from '@ubgops/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fit: vi.fn(),
  focus: vi.fn(),
  writeText: vi.fn().mockResolvedValue(undefined),
  readText: vi.fn().mockResolvedValue(''),
  textareaById: new Map<string, HTMLTextAreaElement>(),
}));

vi.mock('@tauri-apps/api/core', async (original) => ({
  ...(await original<typeof import('@tauri-apps/api/core')>()),
  isTauri: () => true,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  readText: mocks.readText,
  writeText: mocks.writeText,
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = mocks.fit;
    dispose() {}
  },
}));

vi.mock('@xterm/addon-search', () => ({
  SearchAddon: class {
    findNext = vi.fn(() => false);
    findPrevious = vi.fn(() => false);
    clearDecorations() {}
    dispose() {}
  },
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols: number;
    rows: number;
    textarea: HTMLTextAreaElement | null = null;
    constructor(options: { cols: number; rows: number }) {
      this.cols = options.cols;
      this.rows = options.rows;
    }
    loadAddon() {}
    open(element: HTMLElement) {
      const wrap = document.createElement('div');
      wrap.className = 'xterm';
      const textarea = document.createElement('textarea');
      const tid = element.getAttribute('data-terminal-id') ?? 'term';
      textarea.setAttribute('aria-label', `Xterm input ${tid}`);
      this.textarea = textarea;
      mocks.textareaById.set(tid, textarea);
      wrap.append(textarea);
      element.append(wrap);
    }
    onData() {
      return { dispose() {} };
    }
    onBinary() {
      return { dispose() {} };
    }
    attachCustomKeyEventHandler() {}
    write(_data: Uint8Array, cb?: () => void) {
      cb?.();
    }
    focus() {
      mocks.focus(this.textarea?.getAttribute('aria-label') ?? 'unknown');
      this.textarea?.focus();
    }
    clear() {}
    dispose() {}
    hasSelection() {
      return false;
    }
    getSelection() {
      return '';
    }
    paste() {}
    selectAll() {}
  },
}));

vi.mock('../editor/MonacoViewerSurface', () => ({
  default: ({
    documentId,
    text,
    editable,
    visible = true,
    ariaLabel,
    onContentChange,
  }: {
    documentId: string;
    text: string;
    editable?: boolean;
    visible?: boolean;
    ariaLabel: string;
    onContentChange?: (
      nextLf: string,
      altVer: number,
      undoRedo: { canUndo: boolean; canRedo: boolean },
    ) => void;
  }) => (
    <div data-testid="mock-monaco-surface" data-doc-id={documentId} data-visible={String(visible)}>
      <textarea
        aria-label={ariaLabel}
        readOnly={!editable}
        value={text}
        onChange={(e) => onContentChange?.(e.target.value, 2, { canUndo: true, canRedo: false })}
      />
    </div>
  ),
}));

vi.mock('../editor/MonacoDiffSurface', () => ({
  default: ({
    documentId,
    originalText,
    modifiedText,
    visible = true,
    ariaLabel,
  }: {
    documentId: string;
    originalText: string;
    modifiedText: string;
    visible?: boolean;
    ariaLabel: string;
  }) => (
    <div
      data-testid="mock-monaco-diff"
      data-doc-id={documentId}
      data-visible={String(visible)}
      aria-label={ariaLabel}
    >
      <pre>{originalText}</pre>
      <pre>{modifiedText}</pre>
    </div>
  ),
}));

vi.mock('../../api/client', async (original) => ({
  ...(await original<typeof import('../../api/client')>()),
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
  updateApi: { state: vi.fn(), check: vi.fn(), download: vi.fn(), install: vi.fn() },
  monitorApi: { sample: vi.fn() },
  terminalApi: {
    list: vi.fn(),
    open: vi.fn(),
    poll: vi.fn(),
    write: vi.fn(),
    resize: vi.fn(),
    close: vi.fn(),
    rename: vi.fn(),
  },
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
  windowCloseApi: {
    setGuard: vi.fn(),
    resolve: vi.fn(),
  },
}));

import App from '../../App';
import {
  filesApi,
  hostApi,
  monitorApi,
  terminalApi,
  updateApi,
  windowCloseApi,
} from '../../api/client';
import { useSelection } from '../../state/selection';
import { FilesWorkspace } from '../files/FilesWorkspace';
import {
  MAX_CONFIRMED_DIR_INVALIDATIONS_PER_SESSION,
  ReadOnlyEditorProvider,
  useReadOnlyEditor,
} from '../editor/ReadOnlyEditorRegistry';
import { WorkspaceSplitLayout } from './WorkspaceSplitLayout';
import {
  WORKSPACE_LAYOUT_STORAGE_KEY,
  saveWorkspaceLayoutPreferences,
} from './workspaceLayoutPersistence';
import type { HostSftpCoordinatorState } from './useHostSftpSession';

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const hostA: Host = {
  id: 'host-a',
  displayName: 'Alpha Gateway',
  connection: { hostname: 'alpha.example.test', port: 22, username: 'ops', authentication: 'password' },
};

const hostB: Host = {
  id: 'host-b',
  displayName: 'Beta Worker',
  connection: { hostname: 'beta.example.test', port: 2222, username: 'deploy', authentication: 'privateKey' },
};

function makeSession(hostId: string, hostSessionId: string, rev = 2): HostSession {
  return {
    hostId,
    hostSessionId,
    state: 'connected',
    error: null,
    identity: null,
    capabilities: [],
    discovery: null,
    observationRevision: rev,
    sftpChannel: { state: 'absent', sftpSessionId: null },
  };
}

function makeSftp(
  hostId: string,
  hostSessionId: string,
  id: string,
  rootPath = `/${hostId}`,
  rev = 3,
): SftpSessionInfo {
  return {
    id,
    hostId,
    hostSessionId,
    protocolVersion: 3,
    rootPath,
    extensions: [],
    limits: {
      maxPacketBytes: '262144',
      maxReadBytes: '65536',
      maxWriteBytes: '65536',
      maxOpenHandles: '64',
      clientChunkBytes: '65536',
      listingEntryCap: 5000,
    },
    observationRevision: rev,
  };
}

function makeCoordinator(sftp: SftpSessionInfo | null, connected = true): HostSftpCoordinatorState {
  return {
    sftp,
    sftpStale: false,
    sftpError: null,
    opening: false,
    connected,
    hostSessionId: sftp?.hostSessionId ?? null,
    ownsConnection: connected,
    retryOpen: () => {},
    clearError: () => {},
  };
}

function makeEntry(
  path: string,
  kind: RemoteEntry['kind'] = 'file',
  sizeBytes: string | null = '12',
): RemoteEntry {
  const parts = path.split('/');
  const name = parts[parts.length - 1] || '/';
  return {
    path,
    name,
    displayName: name,
    kind,
    sizeBytes,
    modifiedAt: null,
    permissions: kind === 'directory' ? 'drwxr-xr-x' : '-rw-r--r--',
    uid: 1000,
    gid: 1000,
  };
}

function makeListing(
  session: Pick<SftpSessionInfo, 'hostId' | 'hostSessionId' | 'id'>,
  path: string,
  entries: RemoteEntry[],
): DirectoryListing {
  return {
    hostId: session.hostId,
    hostSessionId: session.hostSessionId,
    sftpSessionId: session.id,
    path,
    entries,
    partial: false,
    entryCap: 5000,
  };
}

function makePlan(
  session: Pick<SftpSessionInfo, 'hostId' | 'hostSessionId' | 'id'>,
  id: string,
  kind: FileOperationPlan['kind'],
  destinationDisplay: string,
  sourceDisplay = destinationDisplay,
): FileOperationPlan {
  return {
    id,
    hostId: session.hostId,
    hostSessionId: session.hostSessionId,
    sftpSessionId: session.id,
    kind,
    risk: kind === 'delete' ? 'high' : 'moderate',
    conflictPolicy: null,
    items: [{ sourceDisplay, destinationDisplay, sizeBytes: '14' }],
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  };
}

function makeTextDoc(
  session: Pick<SftpSessionInfo, 'hostId' | 'hostSessionId' | 'id'>,
  path: string,
  text: string,
  id: string,
): RemoteTextDocument {
  return {
    id,
    hostId: session.hostId,
    hostSessionId: session.hostSessionId,
    sftpSessionId: session.id,
    path,
    text,
    originalBytes: text.length,
    newline: 'lf',
    bom: false,
    maxBytes: 1_048_576,
  };
}

function makeRoDoc(
  session: Pick<SftpSessionInfo, 'hostId' | 'hostSessionId' | 'id'>,
  path: string,
  text: string,
  id: string,
): RemoteReadOnlyDocument {
  return {
    id,
    hostId: session.hostId,
    hostSessionId: session.hostSessionId,
    sftpSessionId: session.id,
    path,
    displayName: path,
    text,
    originalBytes: text.length,
    newline: 'lf',
    bom: false,
    maxBytes: 1_048_576,
    modifiedAt: null,
    permissions: '-rw-r--r--',
  };
}

function RegistryCapture({ onReady }: { onReady: (api: ReturnType<typeof useReadOnlyEditor>) => void }) {
  const api = useReadOnlyEditor();
  useEffect(() => {
    onReady(api);
  }, [api, onReady]);
  return null;
}

describe('02B.4C Corrective Regressions (REV-02B4C-01 through REV-02B4C-05)', () => {
  let observers: Array<{ callback: ResizeObserverCallback; notify: () => void }> = [];
  let boxWidth = 1000;
  let rectSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    boxWidth = 1000;
    observers = [];
    mocks.fit.mockClear();
    mocks.focus.mockClear();
    mocks.writeText.mockClear();
    mocks.readText.mockClear();
    mocks.textareaById.clear();
    useSelection.setState({ hostId: null });

    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      writable: true,
      value: function showModal(this: HTMLDialogElement) {
        this.setAttribute('open', '');
      },
    });
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {
      configurable: true,
      writable: true,
      value: function close(this: HTMLDialogElement) {
        this.removeAttribute('open');
      },
    });

    vi.stubGlobal(
      'ResizeObserver',
      class {
        callback: ResizeObserverCallback;
        constructor(callback: ResizeObserverCallback) {
          this.callback = callback;
          observers.push({
            callback,
            notify: () => callback([], this as unknown as ResizeObserver),
          });
        }
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    );

    vi.stubGlobal(
      'PointerEvent',
      class extends MouseEvent {
        pointerId: number;
        constructor(type: string, init: PointerEventInit = {}) {
          super(type, init);
          this.pointerId = init.pointerId ?? 0;
        }
      },
    );

    rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function getRect(this: HTMLElement) {
        if (this.classList.contains('files-breadcrumbs')) {
          return {
            width: Math.min(720, boxWidth),
            height: 28,
            top: 0,
            left: 0,
            bottom: 28,
            right: Math.min(720, boxWidth),
            x: 0,
            y: 0,
            toJSON: () => ({}),
          } as DOMRect;
        }
        return {
          width: boxWidth,
          height: 700,
          top: 0,
          left: 0,
          bottom: 700,
          right: boxWidth,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      });

    vi.mocked(hostApi.list).mockResolvedValue([hostA, hostB]);
    vi.mocked(hostApi.session).mockImplementation(async (id) =>
      id === hostB.id ? makeSession(hostB.id, 'hs-b1') : makeSession(hostA.id, 'hs-a1'),
    );
    vi.mocked(updateApi.state).mockResolvedValue({
      currentVersion: '0.1.2',
      phase: 'idle',
      availableVersion: null,
      announcementId: null,
      verifiedArtifactId: null,
      installationSupported: false,
    });
    vi.mocked(monitorApi.sample).mockImplementation(async (hostId, hostSessionId) => ({
      hostId,
      hostSessionId,
      observedAt: new Date().toISOString(),
      cpuUsagePercent: 18,
      memoryUsedBytes: 100,
      memoryTotalBytes: 1000,
      rootUsedBytes: null,
      rootTotalBytes: null,
      swapUsedBytes: null,
      swapTotalBytes: null,
      networkRxBytesPerSecond: null,
      networkTxBytesPerSecond: null,
      diskIo: null,
      warnings: [],
    }));
    vi.mocked(terminalApi.list).mockResolvedValue([]);
    vi.mocked(terminalApi.open).mockImplementation(async (id, size) => ({
      id: `${id}-term-1`,
      hostId: id,
      hostSessionId: id === hostB.id ? 'hs-b1' : 'hs-a1',
      label: 'Shell 1',
      size,
      state: 'open',
      error: null,
    }));
    vi.mocked(terminalApi.poll).mockImplementation(() => new Promise(() => {}));
    vi.mocked(terminalApi.resize).mockResolvedValue(undefined);
    vi.mocked(terminalApi.write).mockResolvedValue(undefined);
    vi.mocked(terminalApi.close).mockResolvedValue(undefined);
    vi.mocked(filesApi.transfers).mockResolvedValue([]);
    vi.mocked(filesApi.discardPlan).mockResolvedValue(undefined);
    vi.mocked(filesApi.discardEditorPlan).mockResolvedValue(true);
    vi.mocked(filesApi.discardTextDocument).mockResolvedValue(undefined);
    vi.mocked(filesApi.open).mockImplementation(async (id) =>
      id === hostB.id ? makeSftp(hostB.id, 'hs-b1', 'sftp-b1') : makeSftp(hostA.id, 'hs-a1', 'sftp-a1'),
    );
    vi.mocked(filesApi.list).mockImplementation(async (session, path) => {
      const p = path ?? `/${session.hostId}`;
      return makeListing(session, p, [
        makeEntry(`${p}/app.conf`, 'file', '12'),
        makeEntry(`${p}/notes.txt`, 'file', '24'),
      ]);
    });
    vi.mocked(windowCloseApi.setGuard).mockImplementation(async (_id, seq) => ({
      rendererGeneration: 1,
      appliedSeq: seq,
      protectedWorkRevision: seq,
      activeRequestId: null,
      closeCommitted: false,
    }));
  });

  afterEach(() => {
    rectSpy.mockRestore();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  // ===========================================================================
  // REV-02B4C-01: Bounded, identity-aware confirmed-save directory invalidation
  // ===========================================================================
  describe('REV-02B4C-01: Confirmed-save invalidation completeness, coalescing, overflow, and cleanup', () => {
    it('delivers same-batch Host A + Host B confirmed saves without loss and invalidates distinct same-host directories', async () => {
      const sftpA = makeSftp(hostA.id, 'hs-a1', 'sftp-a1', '/host-a/etc');
      const sftpB = makeSftp(hostB.id, 'hs-b1', 'sftp-b1', '/host-b/srv');
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
      });
      let reg!: ReturnType<typeof useReadOnlyEditor>;

      render(
        <QueryClientProvider client={client}>
          <ReadOnlyEditorProvider>
            <RegistryCapture onReady={(api) => { reg = api; }} />
            <FilesWorkspace host={hostA} visible sftpCoordinator={makeCoordinator(sftpA)} onShowOverview={() => {}} />
            <FilesWorkspace host={hostB} visible sftpCoordinator={makeCoordinator(sftpB)} onShowOverview={() => {}} />
          </ReadOnlyEditorProvider>
        </QueryClientProvider>,
      );

      await screen.findByDisplayValue('/host-a/etc');
      await screen.findByDisplayValue('/host-b/srv');

      act(() => {
        reg.registerHost(hostA.id);
        reg.registerHost(hostB.id);
        reg.syncHostConnection({
          hostId: hostA.id,
          connected: true,
          hostSessionId: 'hs-a1',
          sftpSessionId: 'sftp-a1',
          sftpChannelState: 'active',
          observationRevision: 10,
        });
        reg.syncHostConnection({
          hostId: hostB.id,
          connected: true,
          hostSessionId: 'hs-b1',
          sftpSessionId: 'sftp-b1',
          sftpChannelState: 'active',
          observationRevision: 10,
        });
        reg.registerExternalEdit(sftpA, '/host-a/etc/a.conf', 'ext-a');
        reg.registerExternalEdit(sftpA, '/host-a/other/c.conf', 'ext-a-other');
        reg.registerExternalEdit(sftpB, '/host-b/srv/b.conf', 'ext-b');
      });

      vi.mocked(filesApi.list).mockClear();

      // Same-batch confirmed saves across two hosts and two directories
      await act(async () => {
        reg.settleExternalSave('ext-a', 1, 'confirmed');
        reg.settleExternalSave('ext-a-other', 2, 'confirmed');
        reg.settleExternalSave('ext-b', 3, 'confirmed');
      });

      await waitFor(() => expect(vi.mocked(filesApi.list)).toHaveBeenCalledTimes(2));
      const refreshed = vi.mocked(filesApi.list).mock.calls.map(([s, p]) => `${s.hostId}:${p}`).sort();
      expect(refreshed).toEqual(['host-a:/host-a/etc', 'host-b:/host-b/srv']);

      // Repeated saves on same directory while hidden coalesce, and /host-a/other remains invalidated
      const snap = reg.getSessionConfirmedInvalidations(sftpA);
      expect(snap.directories.map((d) => d.parentPath)).toEqual(['/host-a/other']);
    });

    it('preserves selection across coalesced saves, rejects stale navigation refresh, handles refresh retry, and ignores non-confirmed outcomes', async () => {
      const sftpA = makeSftp(hostA.id, 'hs-a1', 'sftp-a1', '/host-a');
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
      });
      let reg!: ReturnType<typeof useReadOnlyEditor>;

      const renderUi = (visible: boolean, coord = makeCoordinator(sftpA)) => (
        <QueryClientProvider client={client}>
          <ReadOnlyEditorProvider>
            <RegistryCapture onReady={(api) => { reg = api; }} />
            <FilesWorkspace host={hostA} visible={visible} sftpCoordinator={coord} onShowOverview={() => {}} />
          </ReadOnlyEditorProvider>
        </QueryClientProvider>
      );

      const view = render(renderUi(true));
      await screen.findByDisplayValue('/host-a');

      act(() => {
        reg.registerHost(hostA.id);
        reg.syncHostConnection({
          hostId: hostA.id,
          connected: true,
          hostSessionId: 'hs-a1',
          sftpSessionId: 'sftp-a1',
          sftpChannelState: 'active',
          observationRevision: 10,
        });
        reg.registerExternalEdit(sftpA, '/host-a/app.conf', 'ext-a1');
      });

      await userEvent.click(screen.getByRole('checkbox', { name: 'Select notes.txt' }));
      expect(screen.getByRole('checkbox', { name: 'Select notes.txt' })).toBeChecked();

      // Negative outcomes: cancelled / failed / outcomeUnknown must trigger zero invalidations
      vi.mocked(filesApi.list).mockClear();
      await act(async () => {
        reg.settleExternalSave('ext-a1', 10, 'cancelled');
        reg.settleExternalSave('ext-a1', 11, 'failed');
        reg.settleExternalSave('ext-a1', 12, 'outcomeUnknown');
      });
      expect(vi.mocked(filesApi.list)).not.toHaveBeenCalled();

      // Hide Files -> repeated confirmed saves in same directory coalesce into 1 entry
      view.rerender(renderUi(false));
      await act(async () => {
        reg.settleExternalSave('ext-a1', 13, 'confirmed');
        reg.settleExternalSave('ext-a1', 14, 'confirmed');
      });
      expect(vi.mocked(filesApi.list)).not.toHaveBeenCalled();
      expect(reg.getSessionConfirmedInvalidations(sftpA).directories).toHaveLength(1);

      // Reveal -> refresh failure shows separate warning, preserves selection, Retry succeeds
      vi.mocked(filesApi.list).mockRejectedValueOnce(new Error('temporary SFTP stat failure'));
      view.rerender(renderUi(true));
      await screen.findByTestId('files-refresh-error-notice');
      expect(screen.getByRole('checkbox', { name: 'Select notes.txt' })).toBeChecked();

      vi.mocked(filesApi.list).mockResolvedValueOnce(
        makeListing(sftpA, '/host-a', [
          makeEntry('/host-a/app.conf', 'file', '88'),
          makeEntry('/host-a/notes.txt', 'file', '24'),
        ]),
      );
      await userEvent.click(screen.getByRole('button', { name: 'Retry refresh' }));
      await waitFor(() => expect(screen.queryByTestId('files-refresh-error-notice')).not.toBeInTheDocument());
      expect(screen.getByText('88')).toBeInTheDocument();
      expect(screen.getByRole('checkbox', { name: 'Select notes.txt' })).toBeChecked();

      // Stale generation transition retires old invalidations cleanly
      act(() => {
        reg.syncHostConnection({
          hostId: hostA.id,
          connected: true,
          hostSessionId: 'hs-a1',
          sftpSessionId: 'sftp-a2',
          sftpChannelState: 'active',
          observationRevision: 11,
        });
      });
      expect(reg.getSessionConfirmedInvalidations(sftpA).directories).toHaveLength(0);
    });

    it('handles capacity overflow (>32 directories) conservatively without dropping unconsumed invalidation and cleans up on purgeHost', async () => {
      const sftpA = makeSftp(hostA.id, 'hs-a1', 'sftp-a1', '/host-a');
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
      });
      let reg!: ReturnType<typeof useReadOnlyEditor>;

      render(
        <QueryClientProvider client={client}>
          <ReadOnlyEditorProvider>
            <RegistryCapture onReady={(api) => { reg = api; }} />
            <FilesWorkspace host={hostA} visible sftpCoordinator={makeCoordinator(sftpA)} onShowOverview={() => {}} />
          </ReadOnlyEditorProvider>
        </QueryClientProvider>,
      );
      await screen.findByDisplayValue('/host-a');

      act(() => {
        reg.registerHost(hostA.id);
        reg.syncHostConnection({
          hostId: hostA.id,
          connected: true,
          hostSessionId: 'hs-a1',
          sftpSessionId: 'sftp-a1',
          sftpChannelState: 'active',
          observationRevision: 10,
        });
      });

      // Exceed MAX_CONFIRMED_DIR_INVALIDATIONS_PER_SESSION (32) starting with /host-a
      act(() => {
        reg.registerExternalEdit(sftpA, '/host-a/app.conf', 'ext-0');
        reg.settleExternalSave('ext-0', 100, 'confirmed');
      });
      await waitFor(() => expect(reg.getSessionConfirmedInvalidations(sftpA).directories).toHaveLength(0));

      // Now simulate overflow across 33 distinct other directories
      act(() => {
        for (let i = 1; i <= MAX_CONFIRMED_DIR_INVALIDATIONS_PER_SESSION + 2; i += 1) {
          reg.registerExternalEdit(sftpA, `/other-${i}/f.txt`, `ext-${i}`);
          reg.settleExternalSave(`ext-${i}`, 200 + i, 'confirmed');
        }
      });

      const snap = reg.getSessionConfirmedInvalidations(sftpA);
      expect(snap.directories.length).toBeLessThanOrEqual(MAX_CONFIRMED_DIR_INVALIDATIONS_PER_SESSION);
      expect(snap.overflowSeq).not.toBeNull();

      // purgeHost clears all invalidations cleanly
      act(() => {
        reg.purgeHost(hostA.id);
      });
      expect(reg.getSessionConfirmedInvalidations(sftpA)).toEqual({ directories: [], overflowSeq: null });
    });
  });

  // ===========================================================================
  // REV-02B4C-02A: Host-scoped protection retained across SFTP generations
  // ===========================================================================
  describe('REV-02B4C-02A: Protection across SFTP generations without resurrecting obsolete authority', () => {
    it('retains protection for dirty and descendant open tabs across SFTP transition without resurrecting obsolete authority or affecting Host B', async () => {
      const sftp1 = makeSftp(hostA.id, 'hs-a1', 'sftp-1', '/host-a', 3);
      const sftp2 = makeSftp(hostA.id, 'hs-a1', 'sftp-2', '/host-a', 4);
      const sftpB = makeSftp(hostB.id, 'hs-b1', 'sftp-b1', '/host-b', 3);
      vi.mocked(filesApi.openText).mockImplementation(async (session, path) =>
        makeTextDoc(session, path, 'cfg=1\n', `doc-${path}`),
      );
      vi.mocked(filesApi.planDelete).mockImplementation(async (session, path) =>
        makePlan(session, `plan-del-${path}`, 'delete', path),
      );
      vi.mocked(filesApi.list).mockImplementation(async (session, path) => {
        const p = path ?? `/${session.hostId}`;
        if (p === '/host-a') {
          return makeListing(session, p, [
            makeEntry('/host-a/nested', 'directory', null),
            makeEntry('/host-a/nested/app.conf', 'file', '12'),
            makeEntry('/host-a/other.txt', 'file', '10'),
          ]);
        }
        return makeListing(session, p, [makeEntry(`${p}/other.txt`, 'file', '10')]);
      });

      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
      });
      let reg!: ReturnType<typeof useReadOnlyEditor>;

      const renderView = (coordA: HostSftpCoordinatorState) => (
        <QueryClientProvider client={client}>
          <ReadOnlyEditorProvider>
            <RegistryCapture onReady={(api) => { reg = api; }} />
            <FilesWorkspace host={hostA} visible sftpCoordinator={coordA} onShowOverview={() => {}} />
            <FilesWorkspace host={hostB} visible sftpCoordinator={makeCoordinator(sftpB)} onShowOverview={() => {}} />
          </ReadOnlyEditorProvider>
        </QueryClientProvider>
      );

      const view = render(renderView(makeCoordinator(sftp1)));
      await screen.findByDisplayValue('/host-a');
      await screen.findByDisplayValue('/host-b');

      act(() => {
        reg.registerHost(hostA.id);
        reg.registerHost(hostB.id);
        reg.syncHostConnection({
          hostId: hostA.id,
          connected: true,
          hostSessionId: 'hs-a1',
          sftpSessionId: 'sftp-1',
          sftpChannelState: 'active',
          observationRevision: 10,
        });
        reg.syncHostConnection({
          hostId: hostB.id,
          connected: true,
          hostSessionId: 'hs-b1',
          sftpSessionId: 'sftp-b1',
          sftpChannelState: 'active',
          observationRevision: 10,
        });
      });

      const tab = await act(async () => reg.openEditableDocument(sftp1, '/host-a/nested/app.conf'));
      act(() => {
        reg.updateEditableBuffer(tab!.id, 'edited-dirty\n');
      });

      // Transition Host A from sftp-1 -> sftp-2
      act(() => {
        reg.syncHostConnection({
          hostId: hostA.id,
          connected: true,
          hostSessionId: 'hs-a1',
          sftpSessionId: 'sftp-2',
          sftpChannelState: 'active',
          observationRevision: 11,
        });
      });
      view.rerender(renderView(makeCoordinator(sftp2)));

      // Obsolete tab MUST NOT regain authority on sftp-2
      const stalePrep = await act(async () => reg.prepareSave(tab!.id, sftp2));
      expect(stalePrep).toBeNull();

      // Directory delete of /host-a/nested on sftp-2 affecting old-generation descendant MUST be blocked!
      const filesA = screen.getByRole('region', { name: `Files on ${hostA.displayName}` });
      await userEvent.click(within(filesA).getByRole('checkbox', { name: 'Select nested' }));
      await userEvent.click(within(filesA).getByRole('button', { name: 'Delete' }));
      expect(within(filesA).getByRole('alert')).toHaveTextContent(/earlier session/i);
      expect(filesApi.planDelete).not.toHaveBeenCalled();

      // Host B remains completely unaffected
      const filesB = screen.getByRole('region', { name: `Files on ${hostB.displayName}` });
      await userEvent.click(within(filesB).getByRole('checkbox', { name: 'Select other.txt' }));
      await userEvent.click(within(filesB).getByRole('button', { name: 'Delete' }));
      await screen.findByRole('dialog', { name: 'Approve file operation' });
      expect(filesApi.planDelete).toHaveBeenCalledWith(sftpB, '/host-b/other.txt');
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));

      // Legitimate resolution: discard + close non-unknown dirty tab permits subsequent delete of nested/
      await act(async () => {
        await reg.discardChanges(tab!.id);
        reg.closeDocument(tab!.id);
      });
      await userEvent.click(within(filesA).getByRole('button', { name: 'Delete' }));
      await screen.findByRole('dialog', { name: 'Approve file operation' });
      expect(filesApi.planDelete).toHaveBeenCalledWith(sftp2, '/host-a/nested');
    });

    it('retains outcomeUnknown protection across reconnect and local discardChanges until exact transfer settles, while admitting clean read-only with warning', async () => {
      const sftp1 = makeSftp(hostA.id, 'hs-a1', 'sftp-1', '/host-a', 3);
      const sftp2 = makeSftp(hostA.id, 'hs-a2', 'sftp-2', '/host-a', 4);
      vi.mocked(filesApi.openText).mockImplementation(async (session, path) =>
        makeTextDoc(session, path, 'k=1\n', `ed-${path}`),
      );
      vi.mocked(filesApi.openReadOnly).mockImplementation(async (session, _requestId, path) =>
        makeRoDoc(session, path, 'ro\n', `ro-${path}`),
      );
      vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(
        makePlan(sftp1, 'plan-save-unknown', 'editText', '/host-a/app.conf', 'Edited text'),
      );
      vi.mocked(filesApi.execute).mockResolvedValueOnce({ jobs: [
        {
          id: 'job-unknown-1',
          hostId: hostA.id,
          hostSessionId: 'hs-a1',
          sftpSessionId: 'sftp-1',
          direction: 'upload',
          sourceDisplay: 'Edited text',
          destinationDisplay: '/host-a/app.conf',
          state: 'transferring',
          confirmedBytes: '0',
          totalBytes: '10',
          error: null,
          retryable: false,
        },
      ], auditStatus: 'persisted' });
      vi.mocked(filesApi.planDelete).mockImplementation(async (session, path) =>
        makePlan(session, `plan-del-${path}`, 'delete', path),
      );

      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
      });
      let reg!: ReturnType<typeof useReadOnlyEditor>;

      const renderUi = (coord: HostSftpCoordinatorState) => (
        <QueryClientProvider client={client}>
          <ReadOnlyEditorProvider>
            <RegistryCapture onReady={(api) => { reg = api; }} />
            <FilesWorkspace host={hostA} visible sftpCoordinator={coord} onShowOverview={() => {}} />
          </ReadOnlyEditorProvider>
        </QueryClientProvider>
      );

      const view = render(renderUi(makeCoordinator(sftp1)));
      await screen.findByDisplayValue('/host-a');

      act(() => {
        reg.registerHost(hostA.id);
        reg.syncHostConnection({
          hostId: hostA.id,
          connected: true,
          hostSessionId: 'hs-a1',
          sftpSessionId: 'sftp-1',
          sftpChannelState: 'active',
          observationRevision: 10,
        });
      });

      const roTab = await act(async () => reg.openDocument(sftp1, '/host-a/notes.txt'));
      expect(roTab?.editable).toBe(false);

      const editTab = await act(async () => reg.openEditableDocument(sftp1, '/host-a/app.conf'));
      act(() => {
        reg.updateEditableBuffer(editTab!.id, 'k=2\n');
      });
      await act(async () => {
        await reg.prepareSave(editTab!.id, sftp1);
        await reg.executeSave(editTab!.id, sftp1);
      });

      // Disconnect while save job-unknown-1 is transferring -> transitions to outcomeUnknown, then reconnect hs-a2 / sftp-2
      act(() => {
        reg.syncHostConnection({
          hostId: hostA.id,
          connected: false,
          hostSessionId: null,
          sftpSessionId: null,
          sftpChannelState: 'absent',
          observationRevision: 11,
        });
        reg.syncHostConnection({
          hostId: hostA.id,
          connected: true,
          hostSessionId: 'hs-a2',
          sftpSessionId: 'sftp-2',
          sftpChannelState: 'active',
          observationRevision: 12,
        });
      });
      view.rerender(renderUi(makeCoordinator(sftp2)));

      // Clean retained read-only notes.txt -> permitted WITH warning banner!
      await userEvent.click(screen.getByRole('checkbox', { name: 'Select notes.txt' }));
      await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
      await screen.findByTestId('files-open-doc-warning');
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await userEvent.click(screen.getByRole('checkbox', { name: 'Select notes.txt' }));

      // Disconnected outcomeUnknown app.conf -> blocked, EVEN after local discardChanges + closeDocument!
      await act(async () => {
        await reg.discardChanges(editTab!.id);
        reg.closeDocument(editTab!.id, { confirmDiscard: true });
      });
      await userEvent.click(screen.getByRole('checkbox', { name: 'Select app.conf' }));
      await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
      expect(screen.getByRole('alert')).toHaveTextContent(/retained unresolved mutation/i);

      // Legitimate terminal settlement of exact job-unknown-1 lifts retained fence -> Delete admitted!
      act(() => {
        reg.syncTransfers([
          {
            id: 'job-unknown-1',
            hostId: hostA.id,
            hostSessionId: 'hs-a1',
            sftpSessionId: 'sftp-1',
            direction: 'upload',
            sourceDisplay: 'Edited text',
            destinationDisplay: '/host-a/app.conf',
            state: 'failed',
            confirmedBytes: '0',
            totalBytes: '10',
            error: { code: 'transfer', message: 'Transfer failed safely', hostKey: null },
            retryable: false,
          },
        ]);
      });
      await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
      await screen.findByRole('dialog', { name: 'Approve file operation' });
    });
  });

  // ===========================================================================
  // REV-02B4C-02B: 4-stage async admission, partial batch cleanup, & editor exclusion
  // ===========================================================================
  describe('REV-02B4C-02B: Async file-operation revalidation, partial batch disposition, and synchronous editor exclusion', () => {
    it('revalidates after async planning, detects conflicting dirty/transfer changes between multi-plan steps, preserves partial outcomes, and fences unknown execute outcomes', async () => {
      const sftpA = makeSftp(hostA.id, 'hs-a1', 'sftp-a1', '/host-a');
      vi.mocked(filesApi.openText).mockImplementation(async (session, path) =>
        makeTextDoc(session, path, 'x=1\n', `ed-${path}`),
      );
      vi.mocked(filesApi.list).mockResolvedValue(
        makeListing(sftpA, '/host-a', [
          makeEntry('/host-a/a.conf', 'file', '10'),
          makeEntry('/host-a/b.conf', 'file', '20'),
          makeEntry('/host-a/c.conf', 'file', '30'),
        ]),
      );

      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
      });
      let reg!: ReturnType<typeof useReadOnlyEditor>;

      render(
        <QueryClientProvider client={client}>
          <ReadOnlyEditorProvider>
            <RegistryCapture onReady={(api) => { reg = api; }} />
            <FilesWorkspace host={hostA} visible sftpCoordinator={makeCoordinator(sftpA)} onShowOverview={() => {}} />
          </ReadOnlyEditorProvider>
        </QueryClientProvider>,
      );
      await screen.findByDisplayValue('/host-a');

      act(() => {
        reg.registerHost(hostA.id);
        reg.syncHostConnection({
          hostId: hostA.id,
          connected: true,
          hostSessionId: 'hs-a1',
          sftpSessionId: 'sftp-a1',
          sftpChannelState: 'active',
          observationRevision: 10,
        });
      });

      // 1. New dirty state arriving DURING async planRename discards created plan without publishing approval
      const renamePlanDeferred = createDeferred<FileOperationPlan>();
      vi.mocked(filesApi.planRename).mockImplementationOnce(() => renamePlanDeferred.promise);

      await userEvent.click(screen.getByRole('checkbox', { name: 'Select c.conf' }));
      await userEvent.click(screen.getByRole('button', { name: 'Rename' }));
      const dlg = await screen.findByRole('dialog', { name: 'Rename remote entry' });
      const input = within(dlg).getByRole('textbox', { name: 'Name' });
      await userEvent.clear(input);
      await userEvent.type(input, 'b.conf');
      await userEvent.click(within(dlg).getByRole('button', { name: 'Review plan' }));

      // Destination /host-a/b.conf becomes dirty while planRename is awaiting!
      act(() => {
        reg.registerExternalEdit(sftpA, '/host-a/b.conf', 'ext-dest-race');
        reg.setExternalEditDirty('ext-dest-race', true);
      });
      await act(async () => {
        renamePlanDeferred.resolve(
          makePlan(sftpA, 'plan-ren-race', 'rename', '/host-a/b.conf', '/host-a/c.conf'),
        );
      });

      await waitFor(() => expect(filesApi.discardPlan).toHaveBeenCalledWith(sftpA, 'plan-ren-race'));
      expect(screen.queryByRole('dialog', { name: 'Approve file operation' })).not.toBeInTheDocument();
      expect(screen.getByRole('alert')).toHaveTextContent(/quick-editor/i);

      act(() => {
        reg.releaseExternalEdit('ext-dest-race');
      });
      await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));

      // 2. Multi-plan delete: a.conf succeeds, b.conf becomes protected mid-batch -> discards ONLY plan-b
      vi.mocked(filesApi.discardPlan).mockClear();
      vi.mocked(filesApi.planDelete).mockImplementation(async (session, path) =>
        makePlan(session, `plan-del-${path.split('/').pop()}`, 'delete', path),
      );
      const execADeferred = createDeferred<{ jobs: TransferJob[]; auditStatus: 'persisted' | 'failed' }>();
      const executed: string[] = [];
      vi.mocked(filesApi.execute).mockImplementation(async (_session, planId) => {
        executed.push(planId);
        if (planId === 'plan-del-a.conf') return execADeferred.promise;
        return { jobs: [], auditStatus: 'persisted' };
      });

      await userEvent.click(screen.getByRole('checkbox', { name: 'Select c.conf' }));
      await userEvent.click(screen.getByRole('checkbox', { name: 'Select a.conf' }));
      await userEvent.click(screen.getByRole('checkbox', { name: 'Select b.conf' }));
      await userEvent.click(screen.getByRole('button', { name: 'Delete' }));

      const approval = await screen.findByRole('dialog', { name: 'Approve file operation' });
      await userEvent.click(within(approval).getByRole('button', { name: 'Approve and execute' }));
      await waitFor(() => expect(executed).toEqual(['plan-del-a.conf']));

      // Conflicting editor admission MUST be blocked synchronously while plan-del-a.conf is executing!
      const blockedEd = await act(async () => reg.openEditableDocument(sftpA, '/host-a/a.conf'));
      expect(blockedEd).toBeNull();
      const blockedRes = reg.reserveExternalEdit(sftpA, '/host-a/a.conf');
      expect(blockedRes).toBeNull();

      // Open dirty b.conf while plan-del-a.conf is still executing -> must stop before plan-del-b.conf
      await act(async () => {
        const bTab = await reg.openEditableDocument(sftpA, '/host-a/b.conf');
        reg.updateEditableBuffer(bTab!.id, 'dirty-mid-batch');
      });

      await act(async () => {
        execADeferred.resolve({ jobs: [], auditStatus: 'persisted' });
      });

      await waitFor(() => expect(filesApi.discardPlan).toHaveBeenCalledWith(sftpA, 'plan-del-b.conf'));
      expect(filesApi.discardPlan).not.toHaveBeenCalledWith(sftpA, 'plan-del-a.conf');
      expect(executed).toEqual(['plan-del-a.conf']);
      expect(screen.getByRole('alert')).toHaveTextContent(/Completed \/host-a\/a\.conf; stopped before "\/host-a\/b\.conf"/i);
    });

    it('detects new conflicting transfer between plans and records outcomeUnknown file mutation without auto-replay', async () => {
      const sftpA = makeSftp(hostA.id, 'hs-a1', 'sftp-a1', '/host-a');
      let transferPollResult: TransferJob[] = [];
      vi.mocked(filesApi.transfers).mockImplementation(async () => transferPollResult);
      vi.mocked(filesApi.list).mockResolvedValue(
        makeListing(sftpA, '/host-a', [
          makeEntry('/host-a/a.conf', 'file', '10'),
          makeEntry('/host-a/b.conf', 'file', '20'),
        ]),
      );
      vi.mocked(filesApi.planDelete).mockImplementation(async (session, path) =>
        makePlan(session, `plan-del-${path.split('/').pop()}`, 'delete', path),
      );
      const execADeferred = createDeferred<{ jobs: TransferJob[]; auditStatus: 'persisted' | 'failed' }>();
      vi.mocked(filesApi.execute).mockImplementation(async (_session, planId) => {
        if (planId === 'plan-del-a.conf') return execADeferred.promise;
        return { jobs: [], auditStatus: 'persisted' };
      });

      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
      });
      render(
        <QueryClientProvider client={client}>
          <ReadOnlyEditorProvider>
            <FilesWorkspace host={hostA} visible sftpCoordinator={makeCoordinator(sftpA)} onShowOverview={() => {}} />
          </ReadOnlyEditorProvider>
        </QueryClientProvider>,
      );
      await screen.findByDisplayValue('/host-a');

      await userEvent.click(screen.getByRole('checkbox', { name: 'Select a.conf' }));
      await userEvent.click(screen.getByRole('checkbox', { name: 'Select b.conf' }));
      await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
      const approval = await screen.findByRole('dialog', { name: 'Approve file operation' });
      await userEvent.click(within(approval).getByRole('button', { name: 'Approve and execute' }));

      // While plan-del-a.conf runs, an upload transfer targeting b.conf appears and poll delivers it -> plan-del-b.conf is blocked!
      transferPollResult = [
        {
          id: 'tx-b-live',
          hostId: hostA.id,
          hostSessionId: 'hs-a1',
          sftpSessionId: 'sftp-a1',
          direction: 'upload',
          sourceDisplay: '/local/b.conf',
          destinationDisplay: '/host-a/b.conf',
          state: 'transferring',
          confirmedBytes: '1',
          totalBytes: '20',
          error: null,
          retryable: false,
        },
      ];
      await waitFor(() => expect(vi.mocked(filesApi.transfers).mock.calls.length).toBeGreaterThan(1));
      await act(async () => {
        execADeferred.reject({ code: 'outcomeUnknown', message: 'SFTP write stalled without confirmation' });
      });

      await waitFor(() => expect(filesApi.discardPlan).toHaveBeenCalledWith(sftpA, 'plan-del-b.conf'));
      expect(screen.getByRole('alert')).toHaveTextContent(/SFTP write stalled without confirmation/i);
      expect(filesApi.execute).toHaveBeenCalledTimes(1);

      // Retained unresolved file mutation fence keeps blocking further delete attempts on a.conf
      await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
      await userEvent.click(screen.getByRole('checkbox', { name: 'Select b.conf' }));
      await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
      expect(screen.getByRole('alert')).toHaveTextContent(/retained unresolved mutation/i);
    });
  });

  // ===========================================================================
  // REV-02B4C-04 & REV-02B4C-05: Cancelled splitter drag & CommandPalette labels
  // ===========================================================================
  describe('REV-02B4C-04 & REV-02B4C-05: Cancelled splitter drags and collapsed Command Palette labels', () => {
    it('does not persist pointercancel or lostpointercapture splitter drags on either axis and restores initial fractions', () => {
      const onLeftChange = vi.fn();
      const onEditorChange = vi.fn();
      const onLeftCommit = vi.fn((fraction: number) =>
        saveWorkspaceLayoutPreferences({
          leftFraction: fraction,
          editorFraction: 0.48,
          defaultPanels: { files: true, editor: true, terminal: true },
        }),
      );
      const onEditorCommit = vi.fn((fraction: number) =>
        saveWorkspaceLayoutPreferences({
          leftFraction: 0.3,
          editorFraction: fraction,
          defaultPanels: { files: true, editor: true, terminal: true },
        }),
      );

      render(
        <WorkspaceSplitLayout
          requested={{ files: true, editor: true, terminal: true }}
          maximizedPane={null}
          leftFraction={0.3}
          editorFraction={0.48}
          onLeftFractionChange={onLeftChange}
          onEditorFractionChange={onEditorChange}
          onLeftFractionCommit={onLeftCommit}
          onEditorFractionCommit={onEditorCommit}
          filesSlot={<div>Files</div>}
          editorSlot={<div>Editor</div>}
          terminalSlot={<div>Terminal</div>}
        />,
      );

      act(() => {
        observers.forEach((o) => o.notify());
      });

      const vSep = screen.getByRole('separator', { name: 'Resize files panel' });
      const hSep = screen.getByRole('separator', { name: 'Resize editor and terminal panels' });

      // Cancel vertical splitter drag
      fireEvent.pointerDown(vSep, { pointerId: 1, button: 0, clientX: 300 });
      fireEvent.pointerMove(vSep, { pointerId: 1, clientX: 420 });
      fireEvent.pointerCancel(vSep, { pointerId: 1 });
      expect(onLeftCommit).not.toHaveBeenCalled();
      expect(onLeftChange).toHaveBeenLastCalledWith(0.3);
      expect(window.localStorage.getItem(WORKSPACE_LAYOUT_STORAGE_KEY)).toBeNull();

      // Unexpected lostpointercapture on horizontal splitter also cancels without commit
      fireEvent.pointerDown(hSep, { pointerId: 2, button: 0, clientY: 330 });
      fireEvent.pointerMove(hSep, { pointerId: 2, clientY: 420 });
      fireEvent.lostPointerCapture(hSep, { pointerId: 2 });
      expect(onEditorCommit).not.toHaveBeenCalled();
      expect(onEditorChange).toHaveBeenLastCalledWith(0.48);
      expect(window.localStorage.getItem(WORKSPACE_LAYOUT_STORAGE_KEY)).toBeNull();

      // Completed pointerup commits once
      fireEvent.pointerDown(vSep, { pointerId: 3, button: 0, clientX: 300 });
      fireEvent.pointerMove(vSep, { pointerId: 3, clientX: 380 });
      fireEvent.pointerUp(vSep, { pointerId: 3 });
      expect(onLeftCommit).toHaveBeenCalledTimes(1);
    });

    it('labels narrow-collapsed requested panels distinctly in Command Palette without breaking transition state', async () => {
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
      });
      render(
        <QueryClientProvider client={client}>
          <App />
        </QueryClientProvider>,
      );

      await userEvent.click(await screen.findByRole('button', { name: `Open ${hostA.displayName}` }));
      await userEvent.click(screen.getByRole('button', { name: '3-pane' }));
      await screen.findByDisplayValue('/host-a');

      // Narrow container width collapses Files while requestedPanels.files remains true
      act(() => {
        boxWidth = 560;
        observers.forEach((o) => o.notify());
      });
      await screen.findByTestId('workspace-narrow-banner');

      await userEvent.click(screen.getByRole('button', { name: 'Open command palette' }));
      const palette = await screen.findByRole('dialog', { name: 'Command palette' });
      expect(
        within(palette).getByRole('option', { name: /Hide Files panel \(collapsed\)/i }),
      ).toBeEnabled();
    });
  });
});
