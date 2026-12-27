import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect } from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  DirectoryListing,
  FileOperationPlan,
  Host,
  HostSession,
  RemoteEntry,
  RemoteTextDocument,
  SftpSessionInfo,
  TransferJob,
} from '@ubgops/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', async (original) => ({
  ...(await original<typeof import('@tauri-apps/api/core')>()),
  isTauri: () => true,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  readText: vi.fn().mockResolvedValue(''),
  writeText: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../editor/MonacoViewerSurface', () => ({
  default: ({
    documentId,
    text,
    editable,
    ariaLabel,
  }: {
    documentId: string;
    text: string;
    editable?: boolean;
    ariaLabel: string;
  }) => (
    <div data-testid="mock-monaco-surface" data-doc-id={documentId} aria-label={ariaLabel}>
      <textarea aria-label={ariaLabel} readOnly={!editable} value={text} onChange={() => {}} />
    </div>
  ),
}));

vi.mock('../editor/MonacoDiffSurface', () => ({
  default: ({ documentId, ariaLabel }: { documentId: string; ariaLabel: string }) => (
    <div data-testid="mock-monaco-diff" data-doc-id={documentId} aria-label={ariaLabel} />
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
  MAX_RETAINED_HOST_UNRESOLVED_MUTATIONS,
  MAX_TRACKED_INVALIDATION_SESSIONS,
  MAX_TRACKED_RETAINED_MUTATION_HOSTS,
  ReadOnlyEditorProvider,
  useReadOnlyEditor,
} from '../editor/ReadOnlyEditorRegistry';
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

function makeHost(id: string, displayName = `Host ${id}`): Host {
  return {
    id,
    displayName,
    connection: {
      hostname: `${id}.example.test`,
      port: 22,
      username: 'ops',
      authentication: 'password',
    },
  };
}

const hostA = makeHost('host-a', 'Alpha Gateway');
const hostB = makeHost('host-b', 'Beta Worker');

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

function makeUploadJob(
  session: Pick<SftpSessionInfo, 'hostId' | 'hostSessionId' | 'id'>,
  id: string,
  destinationDisplay: string,
  state: TransferJob['state'],
  error: TransferJob['error'] = null,
): TransferJob {
  return {
    id,
    hostId: session.hostId,
    hostSessionId: session.hostSessionId,
    sftpSessionId: session.id,
    direction: 'upload',
    sourceDisplay: 'Edited text',
    destinationDisplay,
    state,
    confirmedBytes: state === 'completed' ? '10' : '2',
    totalBytes: '10',
    error,
    retryable: false,
  };
}

function RegistryCapture({ onReady }: { onReady: (api: ReturnType<typeof useReadOnlyEditor>) => void }) {
  const api = useReadOnlyEditor();
  useEffect(() => {
    onReady(api);
  }, [api, onReady]);
  return null;
}

describe('02B.4C Second Corrective Regressions (R2: A1, A2, B1, B2, C2, D2)', () => {
  beforeEach(() => {
    window.localStorage.clear();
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
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    );

    vi.mocked(hostApi.list).mockResolvedValue([hostA, hostB]);
    vi.mocked(hostApi.session).mockImplementation(async (id) => makeSession(id, `hs-${id}`));
    vi.mocked(updateApi.state).mockResolvedValue({
      currentVersion: '0.1.2',
      phase: 'idle',
      availableVersion: null,
      announcementId: null,
      verifiedArtifactId: null,
      installationSupported: false,
    });
    vi.mocked(monitorApi.sample).mockResolvedValue({
      hostId: hostA.id,
      hostSessionId: 'hs-host-a',
      observedAt: new Date().toISOString(),
      cpuUsagePercent: 10,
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
    });
    vi.mocked(terminalApi.list).mockResolvedValue([]);
    vi.mocked(terminalApi.poll).mockImplementation(() => new Promise(() => {}));
    vi.mocked(terminalApi.resize).mockResolvedValue(undefined);
    vi.mocked(terminalApi.write).mockResolvedValue(undefined);
    vi.mocked(terminalApi.close).mockResolvedValue(undefined);
    vi.mocked(filesApi.transfers).mockResolvedValue([]);
    vi.mocked(filesApi.discardPlan).mockResolvedValue(undefined);
    vi.mocked(filesApi.discardEditorPlan).mockResolvedValue(true);
    vi.mocked(filesApi.discardTextDocument).mockResolvedValue(undefined);
    vi.mocked(filesApi.cancelReadOnlyOpen).mockResolvedValue(true);
    vi.mocked(filesApi.open).mockImplementation(async (id) =>
      makeSftp(id, `hs-${id}`, `sftp-${id}`),
    );
    vi.mocked(filesApi.list).mockImplementation(async (session, path) => {
      const p = path ?? `/${session.hostId}`;
      return makeListing(session, p, [
        makeEntry(`${p}/app.conf`, 'file', '12'),
        makeEntry(`${p}/other.txt`, 'file', '20'),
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
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  // ===========================================================================
  // A1: In-flight refresh generation deduplication
  // ===========================================================================
  describe('A1 [REV-02B4C-01]: Exact in-flight refresh generation tracking without duplicate enqueue', () => {
    it('executes exactly 2 refreshes (no redundant 3rd call) when a newer save arrives during an active refresh', async () => {
      const sftpA = makeSftp(hostA.id, 'hs-a1', 'sftp-a1', '/host-a/d00');
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
      });
      let reg!: ReturnType<typeof useReadOnlyEditor>;

      const renderUi = (visible: boolean) => (
        <QueryClientProvider client={client}>
          <ReadOnlyEditorProvider>
            <RegistryCapture onReady={(api) => { reg = api; }} />
            <FilesWorkspace
              host={hostA}
              visible={visible}
              sftpCoordinator={makeCoordinator(sftpA)}
              onShowOverview={() => {}}
            />
          </ReadOnlyEditorProvider>
        </QueryClientProvider>
      );

      const view = render(renderUi(true));
      await screen.findByDisplayValue('/host-a/d00');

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

      // Trigger >32 directory invalidations while hidden so overflowSeq is active
      view.rerender(renderUi(false));
      vi.mocked(filesApi.list).mockClear();

      act(() => {
        for (let i = 0; i <= 33; i += 1) {
          const extId = `ext-${i}`;
          expect(reg.registerExternalEdit(sftpA, `/host-a/d${String(i).padStart(2, '0')}/f.conf`, extId)).toBe(true);
          const op = reg.beginExternalOperation(extId, 'executing');
          expect(op.ok).toBe(true);
          if (op.ok) reg.settleExternalSave(extId, op.saveOpId, 'confirmed');
          reg.releaseExternalEdit(extId);
        }
      });

      const firstRefresh = createDeferred<DirectoryListing>();
      const secondRefresh = createDeferred<DirectoryListing>();
      let callCount = 0;
      vi.mocked(filesApi.list).mockImplementation(async () => {
        callCount += 1;
        if (callCount === 1) return firstRefresh.promise;
        if (callCount === 2) return secondRefresh.promise;
        return makeListing(sftpA, '/host-a/d00', [makeEntry('/host-a/d00/unexpected.conf', 'file', '1')]);
      });

      view.rerender(renderUi(true));
      await waitFor(() => expect(callCount).toBe(1));

      // Newer save arrives BEFORE firstRefresh resolves -> stays pending for Refresh #2
      act(() => {
        expect(reg.registerExternalEdit(sftpA, '/host-a/d00/newer.conf', 'ext-newer')).toBe(true);
        const op = reg.beginExternalOperation('ext-newer', 'executing');
        expect(op.ok).toBe(true);
        if (op.ok) reg.settleExternalSave('ext-newer', op.saveOpId, 'confirmed');
        reg.releaseExternalEdit('ext-newer');
      });

      await act(async () => {
        firstRefresh.resolve(makeListing(sftpA, '/host-a/d00', [makeEntry('/host-a/d00/f.conf', 'file', '20')]));
      });
      await waitFor(() => expect(callCount).toBe(2));

      await act(async () => {
        secondRefresh.resolve(makeListing(sftpA, '/host-a/d00', [makeEntry('/host-a/d00/newer.conf', 'file', '25')]));
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
      expect(callCount).toBe(2);
      expect(
        reg
          .getSessionConfirmedInvalidations(sftpA)
          .directories.some((d) => d.parentPath === '/host-a/d00'),
      ).toBe(false);
    });

    it('does not acknowledge refresh failure, avoids retry loops, and invalidates stale refresh on navigation or session rotation', async () => {
      const sftp1 = makeSftp(hostA.id, 'hs-a1', 'sftp-1', '/host-a');
      const sftp2 = makeSftp(hostA.id, 'hs-a2', 'sftp-2', '/host-a', 4);
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
      });
      let reg!: ReturnType<typeof useReadOnlyEditor>;

      const renderUi = (visible: boolean, coord = makeCoordinator(sftp1)) => (
        <QueryClientProvider client={client}>
          <ReadOnlyEditorProvider>
            <RegistryCapture onReady={(api) => { reg = api; }} />
            <FilesWorkspace
              host={hostA}
              visible={visible}
              sftpCoordinator={coord}
              onShowOverview={() => {}}
            />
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
          sftpSessionId: 'sftp-1',
          sftpChannelState: 'active',
          observationRevision: 10,
        });
        reg.registerExternalEdit(sftp1, '/host-a/app.conf', 'ext-fail');
      });

      // 1. Refresh failure leaves invalidation unacknowledged and does not loop
      vi.mocked(filesApi.list).mockClear();
      vi.mocked(filesApi.list).mockRejectedValueOnce(new Error('Stat failed temporarily'));
      await act(async () => {
        reg.settleExternalSave('ext-fail', 1, 'confirmed');
      });
      await screen.findByTestId('files-refresh-error-notice');
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
      expect(vi.mocked(filesApi.list)).toHaveBeenCalledTimes(1);
      expect(reg.getSessionConfirmedInvalidations(sftp1).directories).toHaveLength(1);

      // Manual Retry clears refreshError and acknowledges exact invalidation
      vi.mocked(filesApi.list).mockResolvedValueOnce(
        makeListing(sftp1, '/host-a', [makeEntry('/host-a/app.conf', 'file', '44')]),
      );
      await userEvent.click(screen.getByRole('button', { name: 'Retry refresh' }));
      await waitFor(() => expect(screen.queryByTestId('files-refresh-error-notice')).not.toBeInTheDocument());
      expect(reg.getSessionConfirmedInvalidations(sftp1).directories).toEqual([]);

      // 2. Navigation / session change invalidates stale in-flight refresh ownership
      const staleRefresh = createDeferred<DirectoryListing>();
      vi.mocked(filesApi.list).mockImplementationOnce(() => staleRefresh.promise);
      await act(async () => {
        reg.settleExternalSave('ext-fail', 2, 'confirmed');
      });
      await waitFor(() => expect(vi.mocked(filesApi.list)).toHaveBeenCalledTimes(3));

      // Rotate session to sftp-2 before sftp-1 refresh settles
      vi.mocked(filesApi.list).mockImplementation(async (session, path) =>
        makeListing(session, path ?? '/host-a', [makeEntry('/host-a/fresh-sftp2.conf', 'file', '55')]),
      );
      act(() => {
        reg.syncHostConnection({
          hostId: hostA.id,
          connected: true,
          hostSessionId: 'hs-a2',
          sftpSessionId: 'sftp-2',
          sftpChannelState: 'active',
          observationRevision: 11,
        });
      });
      view.rerender(renderUi(true, makeCoordinator(sftp2)));
      await screen.findByRole('checkbox', { name: 'Select fresh-sftp2.conf' });

      // Stale sftp-1 refresh resolves late -> must NOT overwrite sftp-2 listing!
      await act(async () => {
        staleRefresh.resolve(makeListing(sftp1, '/host-a', [makeEntry('/host-a/stale-sftp1.conf', 'file', '11')]));
      });
      expect(screen.queryByRole('checkbox', { name: 'Select stale-sftp1.conf' })).not.toBeInTheDocument();
      expect(screen.getByRole('checkbox', { name: 'Select fresh-sftp2.conf' })).toBeInTheDocument();
    });
  });

  // ===========================================================================
  // A2: Invalidation session capacity (>16 live sessions) & >32 dirs
  // ===========================================================================
  describe('A2 [REV-02B4C-01]: Bounded invalidation capacity across >16 live sessions and >32 directories', () => {
    it('handles exactly 16, 17, and 25 live sessions without silent loss, wrong-host refresh, or polling loops', async () => {
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
      });
      let reg!: ReturnType<typeof useReadOnlyEditor>;
      const host1 = makeHost('host-1', 'Host 1');
      const sftp1 = makeSftp('host-1', 'hs-1', 'sftp-1', '/host-1/etc');

      const renderHost1 = (visible: boolean, coord = makeCoordinator(sftp1)) => (
        <QueryClientProvider client={client}>
          <ReadOnlyEditorProvider>
            <RegistryCapture onReady={(api) => { reg = api; }} />
            <FilesWorkspace
              host={host1}
              visible={visible}
              sftpCoordinator={coord}
              onShowOverview={() => {}}
            />
          </ReadOnlyEditorProvider>
        </QueryClientProvider>
      );

      // Start Host 1 visible so initial mount load finishes first, then hide Host 1
      const view = render(renderHost1(true));
      await screen.findByDisplayValue('/host-1/etc');
      view.rerender(renderHost1(false));

      // Connect and save on exactly 16 live sessions -> no global overflow yet
      act(() => {
        for (let i = 1; i <= MAX_TRACKED_INVALIDATION_SESSIONS; i += 1) {
          const hid = `host-${i}`;
          const sid = `hs-${i}`;
          const sfid = `sftp-${i}`;
          const sftp = makeSftp(hid, sid, sfid, `/${hid}/etc`);
          reg.registerHost(hid);
          reg.syncHostConnection({
            hostId: hid,
            connected: true,
            hostSessionId: sid,
            sftpSessionId: sfid,
            sftpChannelState: 'active',
            observationRevision: 10,
          });
          const extId = `ext-${i}`;
          expect(reg.registerExternalEdit(sftp, `/${hid}/etc/a.conf`, extId)).toBe(true);
          const op = reg.beginExternalOperation(extId, 'executing');
          expect(op.ok).toBe(true);
          if (op.ok) reg.settleExternalSave(extId, op.saveOpId, 'confirmed');
          reg.releaseExternalEdit(extId);
        }
      });
      expect(reg.getSessionConfirmedInvalidations(sftp1).directories).toHaveLength(1);
      expect(reg.getSessionConfirmedInvalidations(sftp1).overflowSeq).toBeNull();

      // Repeated capacity pressure: 17th through 25th live sessions save concurrently
      act(() => {
        for (let i = MAX_TRACKED_INVALIDATION_SESSIONS + 1; i <= 25; i += 1) {
          const hid = `host-${i}`;
          const sid = `hs-${i}`;
          const sfid = `sftp-${i}`;
          const sftp = makeSftp(hid, sid, sfid, `/${hid}/etc`);
          reg.registerHost(hid);
          reg.syncHostConnection({
            hostId: hid,
            connected: true,
            hostSessionId: sid,
            sftpSessionId: sfid,
            sftpChannelState: 'active',
            observationRevision: 10,
          });
          const extId = `ext-${i}`;
          expect(reg.registerExternalEdit(sftp, `/${hid}/etc/a.conf`, extId)).toBe(true);
          const op = reg.beginExternalOperation(extId, 'executing');
          expect(op.ok).toBe(true);
          if (op.ok) reg.settleExternalSave(extId, op.saveOpId, 'confirmed');
          reg.releaseExternalEdit(extId);
        }
      });

      // Host 1 still retains a conservative overflowSeq; Host 25 (activated after prior evictions) is clean on overflowSeq
      const snap1 = reg.getSessionConfirmedInvalidations(sftp1);
      expect(snap1.overflowSeq).not.toBeNull();
      const sftp25 = makeSftp('host-25', 'hs-25', 'sftp-25', '/host-25/etc');
      expect(reg.getSessionConfirmedInvalidations(sftp25).directories).toHaveLength(1);

      // Hidden Host 1 reveal refreshes Host 1 ONCE with Host 1's exact session & path, with zero polling loop
      vi.mocked(filesApi.list).mockClear();
      vi.mocked(filesApi.list).mockResolvedValue(
        makeListing(sftp1, '/host-1/etc', [makeEntry('/host-1/etc/refreshed.conf', 'file', '99')]),
      );
      view.rerender(renderHost1(true));
      await screen.findByRole('checkbox', { name: 'Select refreshed.conf' });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
      expect(vi.mocked(filesApi.list)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(filesApi.list)).toHaveBeenCalledWith(sftp1, '/host-1/etc');

      // Retirement & purgeHost cleanup
      const sftp1b = makeSftp('host-1', 'hs-1', 'sftp-1b', '/host-1/etc', 4);
      act(() => {
        reg.syncHostConnection({
          hostId: 'host-1',
          connected: true,
          hostSessionId: 'hs-1',
          sftpSessionId: 'sftp-1b',
          sftpChannelState: 'active',
          observationRevision: 11,
        });
      });
      expect(reg.getSessionConfirmedInvalidations(sftp1)).toEqual({
        directories: [],
        overflowSeq: null,
      });
      expect(reg.getSessionConfirmedInvalidations(sftp1b)).toEqual({
        directories: [],
        overflowSeq: null,
      });

      act(() => {
        reg.purgeHost('host-25');
      });
      expect(reg.getSessionConfirmedInvalidations(sftp25)).toEqual({
        directories: [],
        overflowSeq: null,
      });
    });

    it('preserves newer invalidations across older acks and handles >32 directory invalidations in one session without polling', async () => {
      const sftpA = makeSftp(hostA.id, 'hs-a1', 'sftp-a1', '/host-a/dir-0');
      let reg!: ReturnType<typeof useReadOnlyEditor>;
      render(
        <ReadOnlyEditorProvider>
          <RegistryCapture onReady={(api) => { reg = api; }} />
        </ReadOnlyEditorProvider>,
      );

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
        for (let i = 0; i <= MAX_CONFIRMED_DIR_INVALIDATIONS_PER_SESSION + 5; i += 1) {
          const extId = `ext-dir-${i}`;
          reg.registerExternalEdit(sftpA, `/host-a/dir-${i}/f.conf`, extId);
          reg.settleExternalSave(extId, i + 1, 'confirmed');
          reg.releaseExternalEdit(extId);
        }
      });

      const snap = reg.getSessionConfirmedInvalidations(sftpA);
      expect(snap.directories.length).toBeLessThanOrEqual(MAX_CONFIRMED_DIR_INVALIDATIONS_PER_SESSION);
      expect(snap.overflowSeq).not.toBeNull();

      // Older ack (seq 1) must NOT clear a newer invalidation on /host-a/dir-37
      const targetDir = `/host-a/dir-${MAX_CONFIRMED_DIR_INVALIDATIONS_PER_SESSION + 5}`;
      const newestEntry = snap.directories.find((d) => d.parentPath === targetDir)!;
      expect(newestEntry).toBeDefined();
      act(() => {
        reg.acknowledgeDirectoryRefresh(sftpA, targetDir, newestEntry.seq - 1);
      });
      expect(
        reg.getSessionConfirmedInvalidations(sftpA).directories.some((d) => d.parentPath === targetDir),
      ).toBe(true);
      act(() => {
        reg.acknowledgeDirectoryRefresh(sftpA, targetDir, newestEntry.seq);
      });
      expect(
        reg.getSessionConfirmedInvalidations(sftpA).directories.some((d) => d.parentPath === targetDir),
      ).toBe(false);
    });
  });

  // ===========================================================================
  // B1: Unknown outcome vs terminal failed/cancelled job states
  // ===========================================================================
  describe('B1 [REV-02B4C-02A]: Unknown outcome latches sticky protection across terminal failed/cancelled events', () => {
    it('retains protection on failed/cancelled with error.code=outcomeUnknown, unknown-then-failed/cancelled, duplicates, stale events, discard, and reconnect, while releasing on known settlement', async () => {
      const sftp1 = makeSftp(hostA.id, 'hs-a1', 'sftp-1', '/host-a', 3);
      const sftp2 = makeSftp(hostA.id, 'hs-a2', 'sftp-2', '/host-a', 4);
      vi.mocked(filesApi.openText).mockImplementation(async (session, path) =>
        makeTextDoc(session, path, 'v=1\n', `doc-${path}`),
      );

      let reg!: ReturnType<typeof useReadOnlyEditor>;
      render(
        <ReadOnlyEditorProvider>
          <RegistryCapture onReady={(api) => { reg = api; }} />
        </ReadOnlyEditorProvider>,
      );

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

      const startPendingSave = async (path: string, planId: string, jobId: string) => {
        vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(
          makePlan(sftp1, planId, 'editText', path, 'Edited text'),
        );
        vi.mocked(filesApi.execute).mockResolvedValueOnce({ jobs: [
          makeUploadJob(sftp1, jobId, path, 'transferring'),
        ], auditStatus: 'persisted' });
        const tab = await act(async () => reg.openEditableDocument(sftp1, path));
        act(() => {
          reg.updateEditableBuffer(tab!.id, 'v=2\n');
        });
        await act(async () => {
          await reg.prepareSave(tab!.id, sftp1);
          await reg.executeSave(tab!.id, sftp1);
        });
        return tab!;
      };

      // 1. transferring -> disconnect -> failed with error.code === 'outcomeUnknown'
      const t1 = await startPendingSave('/host-a/f1.conf', 'p1', 'job-1');
      // 2. transferring -> disconnect -> cancelled with error.code === 'outcomeUnknown'
      const t2 = await startPendingSave('/host-a/f2.conf', 'p2', 'job-2');
      // 3. outcomeUnknown -> later failed without outcomeUnknown code
      const t3 = await startPendingSave('/host-a/f3.conf', 'p3', 'job-3');
      // 4. outcomeUnknown -> later cancelled without outcomeUnknown code
      const t4 = await startPendingSave('/host-a/f4.conf', 'p4', 'job-4');
      // 5. transferring -> disconnect -> known pre-commit failed (never unknown) -> releases!
      const t5 = await startPendingSave('/host-a/f5.conf', 'p5', 'job-5');

      // Mark f3 & f4 as outcomeUnknown BEFORE disconnect
      act(() => {
        reg.syncTransfers([
          makeUploadJob(sftp1, 'job-3', '/host-a/f3.conf', 'outcomeUnknown', {
            code: 'outcomeUnknown',
            message: 'Ambiguous 3',
            hostKey: null,
          }),
          makeUploadJob(sftp1, 'job-4', '/host-a/f4.conf', 'outcomeUnknown', {
            code: 'outcomeUnknown',
            message: 'Ambiguous 4',
            hostKey: null,
          }),
        ]);
      });

      // Disconnect, discard local drafts/tabs, and reconnect on sftp-2
      act(() => {
        reg.syncHostConnection({
          hostId: hostA.id,
          connected: false,
          hostSessionId: null,
          sftpSessionId: null,
          sftpChannelState: 'absent',
          observationRevision: 11,
        });
      });
      await act(async () => {
        for (const tab of [t1, t2, t3, t4, t5]) {
          await reg.discardChanges(tab.id);
          reg.closeDocument(tab.id, { confirmDiscard: true });
        }
      });
      act(() => {
        reg.syncHostConnection({
          hostId: hostA.id,
          connected: true,
          hostSessionId: 'hs-a2',
          sftpSessionId: 'sftp-2',
          sftpChannelState: 'active',
          observationRevision: 12,
        });
      });

      expect(reg.getSessionProtectionSnapshot(sftp2).retainedHostUnresolvedMutations).toHaveLength(5);

      // Stale session & unrelated job ID must NOT release anything
      act(() => {
        reg.syncTransfers([
          makeUploadJob({ hostId: hostA.id, hostSessionId: 'hs-wrong', id: 'sftp-1' }, 'job-5', '/host-a/f5.conf', 'completed'),
          makeUploadJob(sftp1, 'job-unrelated', '/host-a/f5.conf', 'completed'),
        ]);
      });
      expect(reg.getSessionProtectionSnapshot(sftp2).retainedHostUnresolvedMutations).toHaveLength(5);

      // Deliver terminal events:
      // - job-1: failed + error.code='outcomeUnknown' (stays!)
      // - job-2: cancelled + error.code='outcomeUnknown' (stays!)
      // - job-3: failed after prior outcomeUnknown (stays!)
      // - job-4: cancelled after prior outcomeUnknown (stays!)
      // - job-5: known failed without outcomeUnknown & never unknown -> releases cleanly!
      act(() => {
        reg.syncTransfers([
          makeUploadJob(sftp1, 'job-1', '/host-a/f1.conf', 'failed', {
            code: 'outcomeUnknown',
            message: 'Still unknown',
            hostKey: null,
          }),
          makeUploadJob(sftp1, 'job-2', '/host-a/f2.conf', 'cancelled', {
            code: 'outcomeUnknown',
            message: 'Cancel ambiguous',
            hostKey: null,
          }),
          makeUploadJob(sftp1, 'job-3', '/host-a/f3.conf', 'failed', {
            code: 'connection',
            message: 'Late failed poll',
            hostKey: null,
          }),
          makeUploadJob(sftp1, 'job-4', '/host-a/f4.conf', 'cancelled', null),
          makeUploadJob(sftp1, 'job-5', '/host-a/f5.conf', 'failed', {
            code: 'sftpDenied',
            message: 'Permission denied before write',
            hostKey: null,
          }),
        ]);
      });

      // Duplicate terminal events are idempotent and never weaken protection
      act(() => {
        reg.syncTransfers([
          makeUploadJob(sftp1, 'job-1', '/host-a/f1.conf', 'completed'),
          makeUploadJob(sftp1, 'job-3', '/host-a/f3.conf', 'completed'),
          makeUploadJob(sftp1, 'job-5', '/host-a/f5.conf', 'failed', {
            code: 'sftpDenied',
            message: 'Permission denied before write',
            hostKey: null,
          }),
        ]);
      });

      const remainingPaths = reg
        .getSessionProtectionSnapshot(sftp2)
        .retainedHostUnresolvedMutations?.map((m) => m.path)
        .sort();
      expect(remainingPaths).toEqual([
        '/host-a/f1.conf',
        '/host-a/f2.conf',
        '/host-a/f3.conf',
        '/host-a/f4.conf',
      ]);
    });
  });

  // ===========================================================================
  // B2: Host-isolated bounded capacity admission & overflow
  // ===========================================================================
  describe('B2 [REV-02B4C-02A]: Host-isolated capacity admission without cross-host contamination', () => {
    it('enforces capacity-minus-one, exact capacity, pre-dispatch rejection, known-outcome release, unknown non-release, host-isolated overflow, and 32-host global ceiling', async () => {
      const sftpA = makeSftp(hostA.id, 'hs-a1', 'sftp-a1', '/host-a');
      const sftpB = makeSftp(hostB.id, 'hs-b1', 'sftp-b1', '/host-b');
      vi.mocked(filesApi.openText).mockImplementation(async (session, path) =>
        makeTextDoc(session, path, 'x=1\n', `doc-${session.hostId}-${path}`),
      );
      vi.mocked(filesApi.planTextSave).mockImplementation(async (session, _docId, _text) =>
        makePlan(session, `plan-save-${Date.now()}`, 'editText', `/${session.hostId}/app.conf`, 'Edited text'),
      );

      let reg!: ReturnType<typeof useReadOnlyEditor>;
      render(
        <ReadOnlyEditorProvider>
          <RegistryCapture onReady={(api) => { reg = api; }} />
        </ReadOnlyEditorProvider>,
      );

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
        // Fill Host A to capacity minus one (63 entries)
        for (let i = 0; i < MAX_RETAINED_HOST_UNRESOLVED_MUTATIONS - 1; i += 1) {
          reg.recordHostUnresolvedFileMutation(
            sftpA,
            `plan-a-${i}`,
            `/host-a/f-${i}.conf`,
            undefined,
            'Unknown',
          );
        }
      });

      const snapA63 = reg.getSessionProtectionSnapshot(sftpA);
      expect(snapA63.retainedHostReservedSlots).toBe(63);
      expect(snapA63.retainedHostProtectionOverflow).toBe(false);

      // Rename requiring 2 slots at 63/64 is rejected cleanly before dispatch without poisoning Host A
      const renameAt63 = reg.beginFileMutationExecution(sftpA, {
        operation: 'rename',
        planId: 'plan-ren-63',
        sourcePath: '/host-a/src.conf',
        destinationPath: '/host-a/dst.conf',
      });
      expect(renameAt63.ok).toBe(false);
      expect(reg.getSessionProtectionSnapshot(sftpA).retainedHostProtectionOverflow).toBe(false);

      // Delete requiring 1 slot at 63/64 reaches exact capacity (64/64)
      const deleteAt63 = reg.beginFileMutationExecution(sftpA, {
        operation: 'delete',
        planId: 'plan-del-64',
        sourcePath: '/host-a/del64.conf',
      });
      expect(deleteAt63.ok).toBe(true);
      if (!deleteAt63.ok) return;
      expect(reg.markFileMutationDispatched(deleteAt63.reservationId)).toBe(true);

      // At exact 64/64: 65th file mutation, Monaco executeSave, and external execute are ALL rejected before dispatch
      const extraFile = reg.beginFileMutationExecution(sftpA, {
        operation: 'delete',
        planId: 'plan-del-65',
        sourcePath: '/host-a/del65.conf',
      });
      expect(extraFile.ok).toBe(false);

      const tabA = await act(async () => reg.openEditableDocument(sftpA, '/host-a/app.conf'));
      act(() => {
        reg.updateEditableBuffer(tabA!.id, 'x=2\n');
      });
      await act(async () => {
        await reg.prepareSave(tabA!.id, sftpA);
      });
      const saveResultAt64 = await act(async () => reg.executeSave(tabA!.id, sftpA));
      expect(saveResultAt64).toBeNull();
      expect(filesApi.execute).not.toHaveBeenCalled();

      expect(reg.registerExternalEdit(sftpA, '/host-a/ext65.conf', 'ext-65')).toBe(true);
      const extExecAt64 = reg.beginExternalOperation('ext-65', 'executing');
      expect(extExecAt64.ok).toBe(false);

      // Unknown outcome on 64th does NOT release capacity
      act(() => {
        reg.settleFileMutationExecution(deleteAt63.reservationId, sftpA, 'plan-del-64', {
          outcome: 'unestablished',
          sourcePath: '/host-a/del64.conf',
          reason: 'Unknown',
        });
      });
      expect(reg.getSessionProtectionSnapshot(sftpA).retainedHostUnresolvedMutations).toHaveLength(64);
      expect(reg.getSessionProtectionSnapshot(sftpA).retainedHostReservedSlots).toBe(64);

      // Host B remains completely healthy while Host A is saturated and even after Host A directly overflows
      expect(reg.getSessionProtectionSnapshot(sftpB).retainedHostProtectionOverflow).toBe(false);
      act(() => {
        // Direct overflow call on Host A preserves all 64 existing entries and marks ONLY Host A overflowed
        reg.recordHostUnresolvedFileMutation(sftpA, 'plan-a-overflow', '/host-a/overflow.conf', undefined, 'Overflow');
      });
      expect(reg.getSessionProtectionSnapshot(sftpA).retainedHostUnresolvedMutations).toHaveLength(64);
      expect(reg.getSessionProtectionSnapshot(sftpA).retainedHostProtectionOverflow).toBe(true);
      expect(reg.getSessionProtectionSnapshot(sftpB).retainedHostProtectionOverflow).toBe(false);

      // Host B can still execute, disconnect, reconnect, reject stale events, and settle known outcomes cleanly
      const resB = reg.beginFileMutationExecution(sftpB, {
        operation: 'delete',
        planId: 'plan-b-1',
        sourcePath: '/host-b/app.conf',
      });
      expect(resB.ok).toBe(true);
      if (!resB.ok) return;
      expect(reg.markFileMutationDispatched(resB.reservationId)).toBe(true);
      act(() => {
        reg.syncHostConnection({
          hostId: hostB.id,
          connected: false,
          hostSessionId: null,
          sftpSessionId: null,
          sftpChannelState: 'absent',
          observationRevision: 11,
        });
        reg.syncHostConnection({
          hostId: hostB.id,
          connected: true,
          hostSessionId: 'hs-b2',
          sftpSessionId: 'sftp-b2',
          sftpChannelState: 'active',
          observationRevision: 12,
        });
      });
      const sftpB2 = makeSftp(hostB.id, 'hs-b2', 'sftp-b2', '/host-b', 4);
      expect(reg.getSessionProtectionSnapshot(sftpB2).retainedHostReservedSlots).toBe(1);

      // Stale session settlement does NOT release Host B's capacity
      act(() => {
        reg.settleFileMutationExecution(resB.reservationId, sftpB2, 'plan-b-1', { outcome: 'confirmed' });
      });
      expect(reg.getSessionProtectionSnapshot(sftpB2).retainedHostReservedSlots).toBe(1);

      // Exact identity settlement releases Host B's capacity cleanly
      act(() => {
        reg.settleFileMutationExecution(resB.reservationId, sftpB, 'plan-b-1', { outcome: 'confirmed' });
      });
      expect(reg.getSessionProtectionSnapshot(sftpB2).retainedHostReservedSlots).toBe(0);
      expect(reg.getSessionProtectionSnapshot(sftpB2).retainedHostProtectionOverflow).toBe(false);

      // Global 32-host limit rejects 33rd host cleanly without poisoning Host 33 or evicting Host A..32
      act(() => {
        for (let h = 1; h <= MAX_TRACKED_RETAINED_MUTATION_HOSTS; h += 1) {
          const hid = h === 1 ? hostA.id : `multi-host-${h}`;
          const sf = h === 1 ? sftpA : makeSftp(hid, `hs-${h}`, `sftp-${h}`, `/${hid}`);
          if (h > 1) {
            reg.registerHost(hid);
            reg.syncHostConnection({
              hostId: hid,
              connected: true,
              hostSessionId: `hs-${h}`,
              sftpSessionId: `sftp-${h}`,
              sftpChannelState: 'active',
              observationRevision: 10,
            });
            reg.recordHostUnresolvedFileMutation(sf, `p-${h}`, `/${hid}/f.conf`, undefined, 'Unknown');
          }
        }
      });
      const host33 = 'multi-host-33';
      const sftp33 = makeSftp(host33, 'hs-33', 'sftp-33', `/${host33}`);
      act(() => {
        reg.registerHost(host33);
        reg.syncHostConnection({
          hostId: host33,
          connected: true,
          hostSessionId: 'hs-33',
          sftpSessionId: 'sftp-33',
          sftpChannelState: 'active',
          observationRevision: 10,
        });
      });
      const snap33 = reg.getSessionProtectionSnapshot(sftp33);
      expect(snap33.globalRetainedHostCapacityFull).toBe(true);
      expect(snap33.retainedHostProtectionOverflow).toBe(false);
      const admit33 = reg.beginFileMutationExecution(sftp33, {
        operation: 'delete',
        planId: 'plan-33',
        sourcePath: `/${host33}/a.conf`,
      });
      expect(admit33.ok).toBe(false);
    });
  });

  // ===========================================================================
  // C2: In-flight file mutation protection across disconnect, disposal, & reconnect
  // ===========================================================================
  describe('C2 [REV-02B4C-02B]: Dispatched file mutation protection preserved across disconnect, SFTP replacement, and disposal', () => {
    it('protects delete and rename source/destination across disconnect + connection error, clears only on exact non-unknown settlement, and leaves unrelated host usable', async () => {
      const sftp1 = makeSftp(hostA.id, 'hs-a1', 'sftp-1', '/host-a', 3);
      const sftp2 = makeSftp(hostA.id, 'hs-a2', 'sftp-2', '/host-a', 4);
      const sftpB = makeSftp(hostB.id, 'hs-b1', 'sftp-b1', '/host-b', 3);
      vi.mocked(filesApi.list).mockImplementation(async (session) =>
        makeListing(session, `/${session.hostId}`, [
          makeEntry(`/${session.hostId}/a.conf`, 'file', '10'),
          makeEntry(`/${session.hostId}/other.txt`, 'file', '20'),
        ]),
      );
      vi.mocked(filesApi.planDelete).mockImplementation(async (session, path) =>
        makePlan(session, `plan-del-${path.split('/').pop()}`, 'delete', path),
      );
      vi.mocked(filesApi.planRename).mockImplementation(async (session, path, newName) =>
        makePlan(session, `plan-ren-${newName}`, 'rename', `/host-a/${newName}`, path),
      );
      const execDef = createDeferred<{ jobs: TransferJob[]; auditStatus: 'persisted' | 'failed' }>();
      vi.mocked(filesApi.execute).mockImplementation(async () => execDef.promise);

      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
      });
      let reg!: ReturnType<typeof useReadOnlyEditor>;
      let activeSftp = sftp1;
      let isConnected = true;
      const renderUi = () => (
        <QueryClientProvider client={client}>
          <ReadOnlyEditorProvider>
            <RegistryCapture onReady={(api) => { reg = api; }} />
            <FilesWorkspace
              host={hostA}
              visible
              sftpCoordinator={makeCoordinator(activeSftp, isConnected)}
              onShowOverview={() => {}}
            />
          </ReadOnlyEditorProvider>
        </QueryClientProvider>
      );

      const view = render(renderUi());
      await screen.findByDisplayValue('/host-a');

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

      // 1-4. Dispatch delete, disconnect, reconnect sftp-2, reject with 'connection'
      await userEvent.click(screen.getByRole('checkbox', { name: 'Select a.conf' }));
      await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
      const dlg = await screen.findByRole('dialog', { name: 'Approve file operation' });
      await userEvent.click(within(dlg).getByRole('button', { name: 'Approve and execute' }));
      await waitFor(() => expect(filesApi.execute).toHaveBeenCalledTimes(1));

      isConnected = false;
      act(() => {
        reg.syncHostConnection({
          hostId: hostA.id,
          connected: false,
          hostSessionId: null,
          sftpSessionId: null,
          sftpChannelState: 'absent',
          observationRevision: 11,
        });
      });
      view.rerender(renderUi());

      isConnected = true;
      activeSftp = sftp2;
      act(() => {
        reg.syncHostConnection({
          hostId: hostA.id,
          connected: true,
          hostSessionId: 'hs-a2',
          sftpSessionId: 'sftp-2',
          sftpChannelState: 'active',
          observationRevision: 12,
        });
      });
      view.rerender(renderUi());

      await act(async () => {
        execDef.reject({ code: 'connection', message: 'SFTP transport dropped' });
      });

      // 5-6. Conflicting editor AND file operations on /host-a/a.conf remain blocked on sftp-2!
      expect(await act(async () => reg.openEditableDocument(sftp2, '/host-a/a.conf'))).toBeNull();
      expect(reg.reserveExternalEdit(sftp2, '/host-a/a.conf')).toBeNull();
      await userEvent.click(screen.getByRole('checkbox', { name: 'Select a.conf' }));
      await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
      expect(screen.getByRole('alert')).toHaveTextContent(/retained unresolved mutation/i);

      // Unrelated host-b remains completely usable
      expect(reg.reserveExternalEdit(sftpB, '/host-b/a.conf')).not.toBeNull();

      // Rename protects BOTH source and destination across disconnect, whereas disconnect BEFORE dispatch leaves 0 fence
      const preDispatch = reg.beginFileMutationExecution(sftp2, {
        operation: 'rename',
        planId: 'plan-pre-only',
        sourcePath: '/host-a/pre.conf',
        destinationPath: '/host-a/pre-new.conf',
        initialPhase: 'reserved',
      });
      expect(preDispatch.ok).toBe(true);

      const dispatchedRename = reg.beginFileMutationExecution(sftp2, {
        operation: 'rename',
        planId: 'plan-ren-live',
        sourcePath: '/host-a/src.conf',
        destinationPath: '/host-a/dst.conf',
      });
      expect(dispatchedRename.ok).toBe(true);
      if (!dispatchedRename.ok) return;
      expect(reg.markFileMutationDispatched(dispatchedRename.reservationId)).toBe(true);

      const sftp3 = makeSftp(hostA.id, 'hs-a3', 'sftp-3', '/host-a', 5);
      act(() => {
        reg.syncHostConnection({
          hostId: hostA.id,
          connected: false,
          hostSessionId: null,
          sftpSessionId: null,
          sftpChannelState: 'absent',
          observationRevision: 13,
        });
        reg.syncHostConnection({
          hostId: hostA.id,
          connected: true,
          hostSessionId: 'hs-a3',
          sftpSessionId: 'sftp-3',
          sftpChannelState: 'active',
          observationRevision: 14,
        });
      });

      const retainedPaths = reg
        .getSessionProtectionSnapshot(sftp3)
        .retainedHostUnresolvedMutations?.map((m) => m.path)
        .sort();
      expect(retainedPaths).toEqual(['/host-a/a.conf', '/host-a/dst.conf', '/host-a/src.conf']);
      expect(retainedPaths).not.toContain('/host-a/pre.conf');

      // Late confirmed settlement on sftp2 clears provisional rename source+dest (idempotent on duplicate)
      act(() => {
        reg.settleFileMutationExecution(dispatchedRename.reservationId, sftp2, 'plan-ren-live', {
          outcome: 'confirmed',
        });
        reg.settleFileMutationExecution(dispatchedRename.reservationId, sftp2, 'plan-ren-live', {
          outcome: 'confirmed',
        });
      });
      expect(
        reg.getSessionProtectionSnapshot(sftp3).retainedHostUnresolvedMutations?.map((m) => m.path),
      ).toEqual(['/host-a/a.conf']);
    });

    it('retains protection on FilesWorkspace unmount during in-flight execute and releases on late confirmed completion', async () => {
      const sftp1 = makeSftp(hostA.id, 'hs-a1', 'sftp-1', '/host-a', 3);
      const sftp2 = makeSftp(hostA.id, 'hs-a2', 'sftp-2', '/host-a', 4);
      vi.mocked(filesApi.list).mockResolvedValue(
        makeListing(sftp1, '/host-a', [makeEntry('/host-a/unmount.conf', 'file', '10')]),
      );
      vi.mocked(filesApi.planDelete).mockResolvedValueOnce(
        makePlan(sftp1, 'plan-del-unmount', 'delete', '/host-a/unmount.conf'),
      );
      const execDef = createDeferred<{ jobs: TransferJob[]; auditStatus: 'persisted' | 'failed' }>();
      vi.mocked(filesApi.execute).mockImplementationOnce(() => execDef.promise);

      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
      });
      let reg!: ReturnType<typeof useReadOnlyEditor>;
      const renderShell = (showFiles: boolean) => (
        <QueryClientProvider client={client}>
          <ReadOnlyEditorProvider>
            <RegistryCapture onReady={(api) => { reg = api; }} />
            {showFiles && (
              <FilesWorkspace
                host={hostA}
                visible
                sftpCoordinator={makeCoordinator(sftp1)}
                onShowOverview={() => {}}
              />
            )}
          </ReadOnlyEditorProvider>
        </QueryClientProvider>
      );

      const view = render(renderShell(true));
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

      await userEvent.click(screen.getByRole('checkbox', { name: 'Select unmount.conf' }));
      await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
      const dlg = await screen.findByRole('dialog', { name: 'Approve file operation' });
      await userEvent.click(within(dlg).getByRole('button', { name: 'Approve and execute' }));
      await waitFor(() => expect(filesApi.execute).toHaveBeenCalledTimes(1));

      // Unmount FilesWorkspace while execute is still pending
      view.rerender(renderShell(false));
      expect(
        reg.getSessionProtectionSnapshot(sftp2).retainedHostUnresolvedMutations?.some((m) => m.path === '/host-a/unmount.conf'),
      ).toBe(true);

      // Late confirmed settlement clears provisional entry
      await act(async () => {
        execDef.resolve({ jobs: [], auditStatus: 'persisted' });
      });
      expect(reg.getSessionProtectionSnapshot(sftp2).retainedHostUnresolvedMutations).toEqual([]);
    });
  });

  // ===========================================================================
  // D2: Admission checks across beginExternalOperation, startConflictRecovery & siblings
  // ===========================================================================
  describe('D2 [REV-02B4C-02B]: Admission checks block conflicting operations and release cleanly afterwards', () => {
    it('blocks beginExternalOperation, startConflictRecovery, commitExternalEdit, replaceExternalAuthority, and reloadDocument against rename source/dest and ancestor directories, while allowing non-conflicting and post-release operations', async () => {
      const sftpA = makeSftp(hostA.id, 'hs-a1', 'sftp-a1', '/host-a');
      const sftpB = makeSftp(hostB.id, 'hs-b1', 'sftp-b1', '/host-b');
      vi.mocked(filesApi.openText).mockImplementation(async (s, path) =>
        makeTextDoc(s, path, 'server=1\n', `ed-${s.hostId}-${path}`),
      );
      vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(
        makePlan(sftpA, 'plan-conf', 'editText', '/host-a/dir/app.conf', 'Edited'),
      );
      vi.mocked(filesApi.execute).mockRejectedValueOnce({ code: 'conflict', message: 'Revision changed' });

      let reg!: ReturnType<typeof useReadOnlyEditor>;
      render(
        <ReadOnlyEditorProvider>
          <RegistryCapture onReady={(api) => { reg = api; }} />
        </ReadOnlyEditorProvider>,
      );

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
      });

      // Setup conflictDetected Monaco tab on /host-a/dir/app.conf
      const tab = await act(async () => reg.openEditableDocument(sftpA, '/host-a/dir/app.conf'));
      act(() => {
        reg.updateEditableBuffer(tab!.id, 'local=2\n');
      });
      await act(async () => {
        await reg.prepareSave(tab!.id, sftpA);
        await reg.executeSave(tab!.id, sftpA);
      });

      // Setup external edits on rename-dest descendant, non-conflicting path, and independent host
      expect(reg.registerExternalEdit(sftpA, '/host-a/dir-new/q.conf', 'ext-dest')).toBe(true);
      expect(reg.registerExternalEdit(sftpA, '/host-a/safe.conf', 'ext-safe')).toBe(true);
      expect(reg.registerExternalEdit(sftpB, '/host-b/dir/app.conf', 'ext-host-b')).toBe(true);
      const pendingExtRes = reg.reserveExternalEdit(sftpA, '/host-a/dir/pending.conf');
      expect(pendingExtRes).not.toBeNull();

      // Activate ancestor directory rename reservation /host-a/dir -> /host-a/dir-new
      const renRes = reg.beginFileMutationExecution(sftpA, {
        operation: 'rename',
        planId: 'plan-ren-dir',
        sourcePath: '/host-a/dir',
        destinationPath: '/host-a/dir-new',
      });
      expect(renRes.ok).toBe(true);
      if (!renRes.ok) return;

      // Conflicting destination external edit blocked on planning, executing, reloading; cancellingPlan stays allowed
      expect(reg.beginExternalOperation('ext-dest', 'planning').ok).toBe(false);
      expect(reg.beginExternalOperation('ext-dest', 'executing').ok).toBe(false);
      expect(reg.beginExternalOperation('ext-dest', 'reloading').ok).toBe(false);
      expect(reg.beginExternalOperation('ext-dest', 'cancellingPlan').ok).toBe(true);
      reg.endExternalOperation('ext-dest');

      // Pending external commit & authority replacement blocked under ancestor mutation
      expect(reg.commitExternalEdit(pendingExtRes!, 'ext-pending-commit')).toBe(false);
      expect(
        reg.replaceExternalAuthority(
          {
            id: 'ext-dest',
            hostId: hostA.id,
            hostSessionId: 'hs-a1',
            sftpSessionId: 'sftp-a1',
            path: '/host-a/dir-new/q.conf',
          },
          {
            id: 'ext-dest-2',
            hostId: hostA.id,
            hostSessionId: 'hs-a1',
            sftpSessionId: 'sftp-a1',
            path: '/host-a/dir-new/q.conf',
          },
          { oldAlreadyDiscarded: true },
        ),
      ).toBe(false);

      // startConflictRecovery blocked synchronously with zero openText / discardTextDocument calls
      vi.mocked(filesApi.openText).mockClear();
      vi.mocked(filesApi.discardTextDocument).mockClear();
      const blockedRec = await act(async () => reg.startConflictRecovery(tab!.id, sftpA));
      expect(blockedRec).toBeNull();
      expect(filesApi.openText).not.toHaveBeenCalled();
      expect(filesApi.discardTextDocument).not.toHaveBeenCalled();

      // Non-conflicting path and independent host remain admitted
      expect(reg.beginExternalOperation('ext-safe', 'planning').ok).toBe(true);
      reg.endExternalOperation('ext-safe');
      expect(reg.beginExternalOperation('ext-host-b', 'planning').ok).toBe(true);
      reg.endExternalOperation('ext-host-b');

      // Release reservation cleanly -> previously blocked operations are admitted!
      reg.endFileMutationExecution(renRes.reservationId);
      expect(reg.beginExternalOperation('ext-dest', 'planning').ok).toBe(true);
      reg.endExternalOperation('ext-dest');
      const okRec = await act(async () => reg.startConflictRecovery(tab!.id, sftpA));
      expect(okRec).not.toBeNull();
      expect(okRec?.phase).toBe('resolving');
    });
  });
});
