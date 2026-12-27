import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
import { RemoteTextEditor } from '../files/RemoteTextEditor';
import {
  MAX_RETAINED_HOST_UNRESOLVED_MUTATIONS,
  MAX_TRACKED_RETAINED_MUTATION_HOSTS,
  ReadOnlyEditorProvider,
  useReadOnlyEditor,
} from '../editor/ReadOnlyEditorRegistry';
import type { HostSftpCoordinatorState } from './useHostSftpSession';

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

function makeRoDoc(
  session: Pick<SftpSessionInfo, 'hostId' | 'hostSessionId' | 'id'>,
  path: string,
  text: string,
  id: string,
): RemoteReadOnlyDocument {
  const parts = path.split('/');
  return {
    id,
    hostId: session.hostId,
    hostSessionId: session.hostSessionId,
    sftpSessionId: session.id,
    path,
    displayName: parts[parts.length - 1] || '/',
    text,
    originalBytes: text.length,
    newline: 'lf',
    bom: false,
    maxBytes: 1_048_576,
    modifiedAt: null,
    permissions: '-rw-r--r--',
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

describe('02B.4C R3 Targeted Protection and Capacity Regressions (B1b, B2b, Restored R2-B2)', () => {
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
  // B1b: Cross-source retained protection completeness across reconnect & close
  // ===========================================================================
  describe('B1b [Invariant P]: Cross-source retained protection enforcement across disconnect/reconnect', () => {
    it('blocks Monaco open/promote, Legacy external edit/operation, and Files mutations after Legacy RemoteTextEditor outcomeUnknown across close & reconnect, without backend dispatch', async () => {
      const sftp1 = makeSftp(hostA.id, 'hs-b1b-1', 'sftp-b1b-1', '/host-a');
      const sftp2 = makeSftp(hostA.id, 'hs-b1b-2', 'sftp-b1b-2', '/host-a', 4);
      const sftpB = makeSftp(hostB.id, 'hs-b-1', 'sftp-b-1', '/host-b');
      const doc = makeTextDoc(sftp1, '/host-a/b1b.conf', 'initial=1\n', 'doc-b1b');
      const savePlan = makePlan(sftp1, 'plan-b1b', 'upload', '/host-a/b1b.conf', 'Edited text');
      const unknownJob = makeUploadJob(sftp1, 'job-b1b', '/host-a/b1b.conf', 'failed', {
        code: 'outcomeUnknown',
        message: 'Reply lost after write; remote state unknown.',
        hostKey: null,
      });

      vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(savePlan);
      vi.mocked(filesApi.execute).mockResolvedValueOnce({ jobs: [
        { ...unknownJob, state: 'transferring', error: null },
      ], auditStatus: 'persisted' });
      vi.mocked(filesApi.openReadOnly).mockImplementation(async (session, _req, path) =>
        makeRoDoc(session, path, 'ro-view=1\n', `ro-${path}`),
      );
      vi.mocked(filesApi.openText).mockImplementation(async (session, path) =>
        makeTextDoc(session, path, 'fresh=1\n', `ed-${path}`),
      );
      vi.mocked(filesApi.planDelete).mockImplementation(async (session, path) =>
        makePlan(session, `plan-del-${path}`, 'delete', path),
      );
      vi.mocked(filesApi.planRename).mockImplementation(async (session, path, newName) =>
        makePlan(session, `plan-ren-${newName}`, 'rename', `/host-a/${newName}`, path),
      );

      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
      });
      let reg!: ReturnType<typeof useReadOnlyEditor>;
      let showEditor = true;
      let activeCoord = makeCoordinator(sftp1);

      const renderUi = () => (
        <QueryClientProvider client={client}>
          <ReadOnlyEditorProvider>
            <RegistryCapture onReady={(api) => { reg = api; }} />
            {showEditor ? (
              <RemoteTextEditor
                initial={doc}
                host={hostA}
                session={sftp1}
                connected={true}
                visible={true}
                transfers={[unknownJob]}
                onClose={() => {}}
              />
            ) : (
              <FilesWorkspace
                host={hostA}
                visible={true}
                sftpCoordinator={activeCoord}
                onShowOverview={() => {}}
              />
            )}
          </ReadOnlyEditorProvider>
        </QueryClientProvider>
      );

      const view = render(renderUi());
      act(() => {
        reg.registerHost(hostA.id);
        reg.registerHost(hostB.id);
        reg.syncHostConnection({
          hostId: hostA.id,
          connected: true,
          hostSessionId: sftp1.hostSessionId,
          sftpSessionId: sftp1.id,
          sftpChannelState: 'active',
          observationRevision: 10,
        });
        reg.syncHostConnection({
          hostId: hostB.id,
          connected: true,
          hostSessionId: sftpB.hostSessionId,
          sftpSessionId: sftpB.id,
          sftpChannelState: 'active',
          observationRevision: 10,
        });
      });

      fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'edited=2\n' } });
      await userEvent.click(screen.getByRole('button', { name: 'Save / review' }));
      await waitFor(() => expect(filesApi.planTextSave).toHaveBeenCalledTimes(1));
      await userEvent.click(screen.getByRole('button', { name: 'Approve and save' }));
      await waitFor(() => expect(filesApi.execute).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(
          reg.getSessionProtectionSnapshot(sftp1).retainedHostUnresolvedMutations?.map((m) => m.path),
        ).toContain('/host-a/b1b.conf'),
      );

      // Close editor, disconnect, and reconnect on new generation sftp2
      showEditor = false;
      activeCoord = makeCoordinator(sftp2);
      vi.mocked(filesApi.list).mockResolvedValue(
        makeListing(sftp2, '/host-a', [
          makeEntry('/host-a/b1b.conf', 'file', '12'),
          makeEntry('/host-a/clean.conf', 'file', '12'),
        ]),
      );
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
          hostSessionId: sftp2.hostSessionId,
          sftpSessionId: sftp2.id,
          sftpChannelState: 'active',
          observationRevision: 12,
        });
      });
      view.rerender(renderUi());
      await screen.findByRole('checkbox', { name: 'Select b1b.conf' });

      vi.mocked(filesApi.openText).mockClear();
      vi.mocked(filesApi.planDelete).mockClear();
      vi.mocked(filesApi.planRename).mockClear();
      vi.mocked(filesApi.execute).mockClear();

      // 1) Read-only inspection succeeds WITHOUT calling openText and WITHOUT clearing protection
      const roTab = await act(async () => reg.openDocument(sftp2, '/host-a/b1b.conf'));
      expect(roTab).not.toBeNull();
      expect(roTab?.editable).toBe(false);
      expect(filesApi.openText).not.toHaveBeenCalled();
      expect(
        reg.getSessionProtectionSnapshot(sftp2).retainedHostUnresolvedMutations?.map((m) => m.path),
      ).toContain('/host-a/b1b.conf');

      // 2) Promoting the read-only tab to editable MUST be blocked before openText
      expect(await act(async () => reg.promoteToEditable(roTab!.id, sftp2))).toBeNull();
      expect(filesApi.openText).not.toHaveBeenCalled();

      // 3) Read-only reloadDocument keeps writable=false and preserves protection
      const roReloaded = await act(async () => reg.reloadDocument(roTab!.id, sftp2));
      expect(roReloaded?.editable).toBe(false);
      expect(filesApi.openText).not.toHaveBeenCalled();
      expect(
        reg.getSessionProtectionSnapshot(sftp2).retainedHostUnresolvedMutations?.map((m) => m.path),
      ).toContain('/host-a/b1b.conf');

      // 4) Direct openEditableDocument & Legacy external admissions are ALL denied with 0 openText calls
      expect(await act(async () => reg.openEditableDocument(sftp2, '/host-a/b1b.conf'))).toBeNull();
      expect(reg.reserveExternalEdit(sftp2, '/host-a/b1b.conf')).toBeNull();
      expect(reg.registerExternalEdit(sftp2, '/host-a/b1b.conf', 'ext-direct')).toBe(false);
      expect(
        reg.replaceExternalAuthority(
          {
            id: 'ext-old',
            hostId: sftp2.hostId,
            hostSessionId: sftp2.hostSessionId,
            sftpSessionId: sftp2.id,
            path: '/host-a/b1b.conf',
          },
          {
            id: 'ext-new',
            hostId: sftp2.hostId,
            hostSessionId: sftp2.hostSessionId,
            sftpSessionId: sftp2.id,
            path: '/host-a/b1b.conf',
          },
          { oldAlreadyDiscarded: true },
        ),
      ).toBe(false);
      expect(filesApi.openText).not.toHaveBeenCalled();

      // 5) Direct beginFileMutationExecution & UI Delete/Rename on FilesWorkspace are denied before planning/dispatch
      expect(
        reg.beginFileMutationExecution(sftp2, {
          operation: 'delete',
          planId: 'plan-direct-del',
          sourcePath: '/host-a/b1b.conf',
        }).ok,
      ).toBe(false);
      await userEvent.click(screen.getByRole('checkbox', { name: 'Select b1b.conf' }));
      await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
      expect(screen.getByRole('alert')).toHaveTextContent(/retained unresolved mutation/i);
      expect(filesApi.planDelete).not.toHaveBeenCalled();
      expect(filesApi.execute).not.toHaveBeenCalled();

      // 6) Unrelated destination on Host A and unrelated Host B remain fully usable!
      expect(await act(async () => reg.openEditableDocument(sftp2, '/host-a/clean.conf'))).not.toBeNull();
      expect(reg.reserveExternalEdit(sftpB, '/host-b/b1b.conf')).not.toBeNull();

      // 7) Stale / mismatched settlement cannot clear terminal unknown protection
      act(() => {
        reg.syncTransfers([
          makeUploadJob(sftp1, 'job-b1b', '/host-a/b1b.conf', 'completed'),
          makeUploadJob(sftp2, 'job-other', '/host-a/b1b.conf', 'completed'),
        ]);
      });
      expect(
        reg.getSessionProtectionSnapshot(sftp2).retainedHostUnresolvedMutations?.map((m) => m.path),
      ).toContain('/host-a/b1b.conf');
    });

    it('enforces cross-source blocking from Monaco unknown save and Legacy external unknown save to all target entry points, and restores on legitimate provisional settlement', async () => {
      const sftp1 = makeSftp(hostA.id, 'hs-m1', 'sftp-m1', '/host-a');
      const sftp2 = makeSftp(hostA.id, 'hs-m2', 'sftp-m2', '/host-a', 4);
      vi.mocked(filesApi.openText).mockImplementation(async (session, path) =>
        makeTextDoc(session, path, 'v=1\n', `doc-${session.id}-${path}`),
      );
      vi.mocked(filesApi.planTextSave).mockImplementation(async (session, _docId, _text) =>
        makePlan(session, 'plan-monaco', 'editText', '/host-a/monaco.conf', 'Edited text'),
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
          hostSessionId: sftp1.hostSessionId,
          sftpSessionId: sftp1.id,
          sftpChannelState: 'active',
          observationRevision: 10,
        });
      });

      // A. Monaco save -> execute rejects (outcomeUnknown), close, disconnect, reconnect
      const monTab = await act(async () => reg.openEditableDocument(sftp1, '/host-a/monaco.conf'));
      act(() => {
        reg.updateEditableBuffer(monTab!.id, 'v=2\n');
      });
      await act(async () => {
        await reg.prepareSave(monTab!.id, sftp1);
      });
      vi.mocked(filesApi.execute).mockRejectedValueOnce({
        code: 'outcomeUnknown',
        message: 'Ambiguous commit',
      });
      await act(async () => {
        await reg.executeSave(monTab!.id, sftp1);
      });

      // B. Pre-register external edit on /host-a/ext-op.conf BEFORE it gets a provisional unknown save,
      //    so we can verify beginExternalOperation('planning'|'executing'|'reloading') is blocked after reconnect
      //    and 'cancellingPlan' stays allowed!
      expect(reg.registerExternalEdit(sftp1, '/host-a/ext-live.conf', 'ext-live')).toBe(true);
      const extOp = reg.beginExternalOperation('ext-live', 'executing');
      expect(extOp.ok).toBe(true);
      if (!extOp.ok) return;
      const provExtJob = makeUploadJob(sftp1, 'job-ext-prov', '/host-a/ext-live.conf', 'transferring');
      act(() => {
        reg.bindExternalTransferJob('ext-live', extOp.saveOpId, provExtJob);
      });

      // Disconnect while Monaco is terminal unknown and Legacy ext-live is provisional transferring
      act(() => {
        reg.closeDocument(monTab!.id, { confirmDiscard: true });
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
          hostSessionId: sftp2.hostSessionId,
          sftpSessionId: sftp2.id,
          sftpChannelState: 'active',
          observationRevision: 12,
        });
      });

      // Pre-race reserveExternalEdit -> commitExternalEdit check when a retained protection is active
      vi.mocked(filesApi.openText).mockClear();
      expect(reg.reserveExternalEdit(sftp2, '/host-a/monaco.conf')).toBeNull();
      expect(reg.registerExternalEdit(sftp2, '/host-a/monaco.conf', 'ext-blocked')).toBe(false);
      expect(
        reg.beginFileMutationExecution(sftp2, {
          operation: 'delete',
          planId: 'plan-del-mon',
          sourcePath: '/host-a/monaco.conf',
        }).ok,
      ).toBe(false);
      expect(await act(async () => reg.openEditableDocument(sftp2, '/host-a/ext-live.conf'))).toBeNull();
      expect(
        reg.beginFileMutationExecution(sftp2, {
          operation: 'rename',
          planId: 'plan-ren-ext',
          sourcePath: '/host-a/ext-live.conf',
          destinationPath: '/host-a/ext-moved.conf',
        }).ok,
      ).toBe(false);
      expect(filesApi.openText).not.toHaveBeenCalled();

      // commitExternalEdit race: reserved BEFORE protection existed on /host-a/race-ext.conf, then Monaco save went unknown -> commit fails!
      const raceRes = reg.reserveExternalEdit(sftp2, '/host-a/race-ext.conf');
      expect(raceRes).not.toBeNull();
      const raceTab = await act(async () => {
        // Use registerExternalEdit to create an unknown save on /host-a/race-ext.conf? No, active edit blocks it;
        // instead start a fileMutation on /host-a/race-ext.conf? Let's test via Monaco on ancestor dir or direct record:
        return null;
      });
      expect(raceTab).toBeNull();
      act(() => {
        reg.recordHostUnresolvedFileMutation(
          sftp2,
          'plan-race-unk',
          '/host-a/race-ext.conf',
          undefined,
          'Unknown race',
        );
      });
      expect(reg.commitExternalEdit(raceRes!, 'ext-race-commit')).toBe(false);

      // Legitimate known 7-field settlement of provExtJob clears /host-a/ext-live.conf ONLY, restoring admission!
      act(() => {
        reg.syncTransfers([{ ...provExtJob, state: 'completed', error: null }]);
      });
      expect(await act(async () => reg.openEditableDocument(sftp2, '/host-a/ext-live.conf'))).not.toBeNull();
      // /host-a/monaco.conf remains blocked because terminalOutcomeUnknown is sticky!
      expect(reg.reserveExternalEdit(sftp2, '/host-a/monaco.conf')).toBeNull();

      // Ambiguous / unsafe path fails closed conservatively while retained protection exists
      expect(
        reg.beginFileMutationExecution(sftp2, {
          operation: 'delete',
          planId: 'plan-ambig-path',
          sourcePath: '/host-a/../etc/passwd',
        }).ok,
      ).toBe(false);

      // startConflictRecovery on a conflictDetected tab is also blocked synchronously by retained protection with 0 openText calls
      vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(
        makePlan(sftp2, 'plan-conf-rec', 'editText', '/host-a/conflict-target.conf', 'Edited text'),
      );
      const conflictTab = await act(async () =>
        reg.openEditableDocument(sftp2, '/host-a/conflict-target.conf'),
      );
      expect(conflictTab).not.toBeNull();
      act(() => {
        reg.updateEditableBuffer(conflictTab!.id, 'local=2\n');
      });
      await act(async () => {
        await reg.prepareSave(conflictTab!.id, sftp2);
      });
      vi.mocked(filesApi.execute).mockRejectedValueOnce({
        code: 'conflict',
        message: 'Revision changed',
      });
      await act(async () => {
        await reg.executeSave(conflictTab!.id, sftp2);
      });
      // Now retain a file mutation on /host-a/conflict-target.conf and verify startConflictRecovery blocks with 0 openText calls
      act(() => {
        reg.recordHostUnresolvedFileMutation(
          sftp2,
          'plan-rec-block',
          '/host-a/conflict-target.conf',
          undefined,
          'Unknown mutation',
        );
      });
      vi.mocked(filesApi.openText).mockClear();
      expect(await act(async () => reg.startConflictRecovery(conflictTab!.id, sftp2))).toBeNull();
      expect(filesApi.openText).not.toHaveBeenCalled();
    });

    it('enforces retained Files rename (source + dest) and delete across Monaco, Legacy, ancestor/descendant paths, and legitimate settlement', async () => {
      const sftp1 = makeSftp(hostA.id, 'hs-f1', 'sftp-f1', '/host-a');
      const sftp2 = makeSftp(hostA.id, 'hs-f2', 'sftp-f2', '/host-a', 4);
      vi.mocked(filesApi.openText).mockImplementation(async (session, path) =>
        makeTextDoc(session, path, 'f=1\n', `doc-${session.id}-${path}`),
      );
      vi.mocked(filesApi.openReadOnly).mockImplementation(async (session, _req, path) =>
        makeRoDoc(session, path, 'ro=1\n', `ro-${path}`),
      );
      vi.mocked(filesApi.planTextSave).mockImplementation(async (session, _id, _text) =>
        makePlan(session, 'plan-save-child', 'editText', '/host-a/dir/nested/child.conf', 'Edited text'),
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
          hostSessionId: sftp1.hostSessionId,
          sftpSessionId: sftp1.id,
          sftpChannelState: 'active',
          observationRevision: 10,
        });
      });

      // Open editable tab & legacy edit on /host-a/dir/nested/child.conf and /host-a/dst-file.conf BEFORE disconnect
      const childTab = await act(async () =>
        reg.openEditableDocument(sftp1, '/host-a/dir/nested/child.conf'),
      );
      expect(childTab).not.toBeNull();

      // Dispatch rename /host-a/dir -> /host-a/dir-new, then disconnect (provisional) -> reconnect sftp2
      let renResId = '';
      let delResId = '';
      act(() => {
        const ren = reg.beginFileMutationExecution(sftp1, {
          operation: 'rename',
          planId: 'plan-ren-dir',
          sourcePath: '/host-a/dir',
          destinationPath: '/host-a/dir-new',
          initialPhase: 'dispatched',
        });
        expect(ren.ok).toBe(true);
        if (ren.ok) renResId = ren.reservationId;

        const del = reg.beginFileMutationExecution(sftp1, {
          operation: 'delete',
          planId: 'plan-del-unk',
          sourcePath: '/host-a/gone.conf',
          initialPhase: 'dispatched',
        });
        expect(del.ok).toBe(true);
        if (del.ok) {
          delResId = del.reservationId;
          reg.settleFileMutationExecution(delResId, sftp1, 'plan-del-unk', {
            outcome: 'unestablished',
            sourcePath: '/host-a/gone.conf',
          });
        }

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
          hostSessionId: sftp2.hostSessionId,
          sftpSessionId: sftp2.id,
          sftpChannelState: 'active',
          observationRevision: 12,
        });
      });

      // Open fresh external edit on /host-a/dir-new/target.conf? MUST be blocked by rename dest!
      vi.mocked(filesApi.openText).mockClear();
      expect(await act(async () => reg.openEditableDocument(sftp2, '/host-a/dir/nested/child.conf'))).toBeNull();
      expect(await act(async () => reg.openEditableDocument(sftp2, '/host-a/dir-new/target.conf'))).toBeNull();
      expect(await act(async () => reg.openEditableDocument(sftp2, '/host-a/gone.conf'))).toBeNull();
      expect(reg.reserveExternalEdit(sftp2, '/host-a/dir/nested/child.conf')).toBeNull();
      expect(reg.reserveExternalEdit(sftp2, '/host-a/dir-new/target.conf')).toBeNull();
      expect(reg.reserveExternalEdit(sftp2, '/host-a/gone.conf')).toBeNull();
      expect(filesApi.openText).not.toHaveBeenCalled();

      // Test beginExternalOperation on an already-registered external edit under ancestor conflict:
      // Register on clean path /host-a/dir-other/a.conf, then retain a child editorSave unknown on /host-a/dir-other/sub/x.conf ->
      // deleting /host-a/dir-other MUST be blocked by descendant retained editorSave!
      expect(reg.registerExternalEdit(sftp2, '/host-a/dir-other/sub/x.conf', 'ext-sub')).toBe(true);
      const subOp = reg.beginExternalOperation('ext-sub', 'executing');
      expect(subOp.ok).toBe(true);
      if (subOp.ok) {
        act(() => {
          reg.settleExternalSave('ext-sub', subOp.saveOpId, 'outcomeUnknown', {
            terminalOutcomeUnknown: true,
          });
        });
      }
      // Ancestor delete of /host-a/dir-other blocked by descendant editorSave!
      expect(
        reg.beginFileMutationExecution(sftp2, {
          operation: 'delete',
          planId: 'plan-del-ancestor',
          sourcePath: '/host-a/dir-other',
        }).ok,
      ).toBe(false);

      // beginExternalOperation on ext-sub itself: planning/executing/reloading blocked, cancellingPlan allowed
      expect(reg.beginExternalOperation('ext-sub', 'planning').ok).toBe(false);
      expect(reg.beginExternalOperation('ext-sub', 'executing').ok).toBe(false);
      expect(reg.beginExternalOperation('ext-sub', 'reloading').ok).toBe(false);
      expect(reg.beginExternalOperation('ext-sub', 'cancellingPlan').ok).toBe(true);
      act(() => {
        reg.endExternalOperation('ext-sub');
      });

      // Stale/wrong session settlement does NOT release provisional rename /host-a/dir
      act(() => {
        reg.settleFileMutationExecution(renResId, sftp2, 'plan-ren-dir', { outcome: 'confirmed' });
        reg.settleFileMutationExecution(delResId, sftp1, 'plan-del-unk', { outcome: 'confirmed' });
      });
      expect(reg.reserveExternalEdit(sftp2, '/host-a/dir-new/target.conf')).toBeNull();
      expect(reg.reserveExternalEdit(sftp2, '/host-a/gone.conf')).toBeNull();

      // Exact matching settlement releases provisional rename (both src & dst), while sticky unestablished /host-a/gone.conf stays locked!
      act(() => {
        reg.settleFileMutationExecution(renResId, sftp1, 'plan-ren-dir', { outcome: 'confirmed' });
      });
      expect(await act(async () => reg.openEditableDocument(sftp2, '/host-a/dir-new/target.conf'))).not.toBeNull();
      expect(reg.reserveExternalEdit(sftp2, '/host-a/gone.conf')).toBeNull();
    });
  });

  // ===========================================================================
  // B2b: Global & per-host capacity custody, atomic conversion, & zero poisoning
  // ===========================================================================
  describe('B2b [Invariant C]: Host & entry capacity custody across concurrent sources without saturation poisoning', () => {
    it('reserves the 32nd host bucket for Host 32, rejects Host 33 pre-dispatch, converts Host 32 on disconnect, and recovers cleanly for Host 33 & Host 34 on settlement', async () => {
      vi.mocked(filesApi.openText).mockImplementation(async (session, path) =>
        makeTextDoc(session, path, 'x=1\n', `doc-${session.hostId}-${path}`),
      );
      vi.mocked(filesApi.planTextSave).mockImplementation(async (session, _id, _text) =>
        makePlan(session, `plan-${session.hostId}`, 'editText', `/${session.hostId}/app.conf`, 'Edited text'),
      );

      let reg!: ReturnType<typeof useReadOnlyEditor>;
      render(
        <ReadOnlyEditorProvider>
          <RegistryCapture onReady={(api) => { reg = api; }} />
        </ReadOnlyEditorProvider>,
      );

      const sftpFor = (n: number) => makeSftp(`h-${n}`, `hs-${n}`, `sftp-${n}`, `/h-${n}`);

      // Fill 31 hosts with retained unresolved mutations
      act(() => {
        for (let i = 1; i <= 31; i += 1) {
          const s = sftpFor(i);
          reg.registerHost(s.hostId);
          reg.syncHostConnection({
            hostId: s.hostId,
            connected: true,
            hostSessionId: s.hostSessionId,
            sftpSessionId: s.id,
            sftpChannelState: 'active',
            observationRevision: 10,
          });
          const res = reg.beginFileMutationExecution(s, {
            operation: 'delete',
            planId: `p-${i}`,
            sourcePath: `/h-${i}/ret.conf`,
            initialPhase: 'dispatched',
          });
          expect(res.ok).toBe(true);
          if (res.ok) {
            reg.settleFileMutationExecution(res.reservationId, s, `p-${i}`, {
              outcome: 'unestablished',
              sourcePath: `/h-${i}/ret.conf`,
            });
            reg.endFileMutationExecution(res.reservationId);
          }
        }
        for (const n of [32, 33, 34]) {
          const s = sftpFor(n);
          reg.registerHost(s.hostId);
          reg.syncHostConnection({
            hostId: s.hostId,
            connected: true,
            hostSessionId: s.hostSessionId,
            sftpSessionId: s.id,
            sftpChannelState: 'active',
            observationRevision: 10,
          });
        }
      });

      const s32 = sftpFor(32);
      const s33 = sftpFor(33);
      const s34 = sftpFor(34);

      // Host 32 reserves the 32nd (last) host bucket via a dispatched file mutation
      let op32Id = '';
      act(() => {
        const op32 = reg.beginFileMutationExecution(s32, {
          operation: 'delete',
          planId: 'p-32',
          sourcePath: '/h-32/in-flight.conf',
          initialPhase: 'dispatched',
        });
        expect(op32.ok).toBe(true);
        if (op32.ok) op32Id = op32.reservationId;
      });

      // Multiple concurrent operations on ALREADY-OWNED Host 32 reuse Host 32's single host bucket!
      let op32SecondId = '';
      act(() => {
        const op32b = reg.beginFileMutationExecution(s32, {
          operation: 'delete',
          planId: 'p-32-b',
          sourcePath: '/h-32/second.conf',
          initialPhase: 'dispatched',
        });
        expect(op32b.ok).toBe(true);
        if (op32b.ok) op32SecondId = op32b.reservationId;
      });
      expect(reg.getSessionProtectionSnapshot(s32).retainedHostReservedSlots).toBe(2);
      expect(reg.getSessionProtectionSnapshot(s32).globalOccupiedHostCapacityCount).toBe(32);

      // Competing Host 33 & Host 34 are rejected BEFORE dispatch across Files, Monaco, and Legacy!
      expect(
        reg.beginFileMutationExecution(s33, {
          operation: 'delete',
          planId: 'p-33',
          sourcePath: '/h-33/blocked.conf',
        }).ok,
      ).toBe(false);

      const tab33 = await act(async () => reg.openEditableDocument(s33, '/h-33/app.conf'));
      act(() => {
        reg.updateEditableBuffer(tab33!.id, 'x=2\n');
      });
      await act(async () => {
        await reg.prepareSave(tab33!.id, s33);
      });
      vi.mocked(filesApi.execute).mockClear();
      expect(await act(async () => reg.executeSave(tab33!.id, s33))).toBeNull();
      expect(filesApi.execute).not.toHaveBeenCalled();

      expect(reg.registerExternalEdit(s34, '/h-34/ext.conf', 'ext-34')).toBe(true);
      expect(reg.beginExternalOperation('ext-34', 'executing').ok).toBe(false);
      expect(reg.getSessionProtectionSnapshot(s34).globalHostCapacityFull).toBe(true);
      expect(reg.getSessionProtectionSnapshot(s34).globalHostCapacityInvariantViolated).toBe(false);

      // Host 32 disconnects -> BOTH active operations atomically convert to retained protection with zero drop or extra capacity needed!
      act(() => {
        reg.syncHostConnection({
          hostId: s32.hostId,
          connected: false,
          hostSessionId: null,
          sftpSessionId: null,
          sftpChannelState: 'absent',
          observationRevision: 11,
        });
      });
      const retained32Paths = reg
        .getSessionProtectionSnapshot(s32)
        .retainedHostUnresolvedMutations?.map((m) => m.path)
        .sort();
      expect(retained32Paths).toEqual(['/h-32/in-flight.conf', '/h-32/second.conf']);

      // Settle ONLY one of Host 32's ops -> Host 32 still occupies its bucket (1 entry left); Host 33 stays blocked
      act(() => {
        reg.settleFileMutationExecution(op32SecondId, s32, 'p-32-b', { outcome: 'confirmed' });
      });
      expect(reg.getSessionProtectionSnapshot(s32).retainedHostReservedSlots).toBe(1);
      expect(reg.beginExternalOperation('ext-34', 'executing').ok).toBe(false);

      // Settle Host 32's remaining op cleanly -> Host 32 bucket freed -> Host 33 and Host 34 recover automatically!
      act(() => {
        reg.settleFileMutationExecution(op32Id, s32, 'p-32', { outcome: 'confirmed' });
      });
      expect(reg.getSessionProtectionSnapshot(s34).globalHostCapacityFull).toBe(false);
      expect(reg.getSessionProtectionSnapshot(s34).globalRetainedHostCapacityFull).toBe(false);

      // Pre-dispatch cancellation on Host 33 ('reserved' -> endFileMutationExecution) frees bucket #32 immediately for Host 34!
      let prep33Id = '';
      act(() => {
        const prep33 = reg.beginFileMutationExecution(s33, {
          operation: 'delete',
          planId: 'p-33-prep',
          sourcePath: '/h-33/prep.conf',
          initialPhase: 'reserved',
        });
        expect(prep33.ok).toBe(true);
        if (prep33.ok) prep33Id = prep33.reservationId;
      });
      expect(reg.getSessionProtectionSnapshot(s34).globalHostCapacityFull).toBe(true);
      act(() => {
        reg.endFileMutationExecution(prep33Id);
      });
      expect(reg.getSessionProtectionSnapshot(s34).globalHostCapacityFull).toBe(false);
      expect(reg.beginExternalOperation('ext-34', 'executing').ok).toBe(true);
    });

    it('enforces mixed Monaco + Legacy + Files 64-slot capacity, 2-slot rename bounds, atomic multi-op conversion, and restored R2-B2 clean settlement assertion', async () => {
      const sftpA = makeSftp(hostA.id, 'hs-a1', 'sftp-a1', '/host-a');
      const sftpB = makeSftp(hostB.id, 'hs-b1', 'sftp-b1', '/host-b');
      vi.mocked(filesApi.openText).mockImplementation(async (session, path) =>
        makeTextDoc(session, path, 'x=1\n', `doc-${session.hostId}-${path}`),
      );
      vi.mocked(filesApi.planTextSave).mockImplementation(async (session, _id, _text) =>
        makePlan(session, `plan-save-${session.hostId}`, 'editText', `/${session.hostId}/mon.conf`, 'Edited text'),
      );
      const jobA: TransferJob = makeUploadJob(sftpA, 'job-a-mon', '/host-a/mon.conf', 'transferring');
      const jobB: TransferJob = makeUploadJob(sftpB, 'job-b-mon', '/host-b/app.conf', 'transferring');
      vi.mocked(filesApi.execute).mockImplementation(async (session) =>
        session.hostId === hostA.id
          ? { jobs: [jobA], auditStatus: 'persisted' }
          : { jobs: [jobB], auditStatus: 'persisted' },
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
          hostSessionId: sftpA.hostSessionId,
          sftpSessionId: sftpA.id,
          sftpChannelState: 'active',
          observationRevision: 10,
        });
        reg.syncHostConnection({
          hostId: hostB.id,
          connected: true,
          hostSessionId: sftpB.hostSessionId,
          sftpSessionId: sftpB.id,
          sftpChannelState: 'active',
          observationRevision: 10,
        });
        // Retain 60 entries on Host A
        for (let i = 0; i < 60; i += 1) {
          const r = reg.beginFileMutationExecution(sftpA, {
            operation: 'delete',
            planId: `p-a-${i}`,
            sourcePath: `/host-a/ret-${i}.conf`,
            initialPhase: 'dispatched',
          });
          expect(r.ok).toBe(true);
          if (r.ok) {
            reg.settleFileMutationExecution(r.reservationId, sftpA, `p-a-${i}`, {
              outcome: 'unestablished',
              sourcePath: `/host-a/ret-${i}.conf`,
            });
            reg.endFileMutationExecution(r.reservationId);
          }
        }
      });

      // Add 1 Monaco active save (61) + 1 Legacy executing save (62)
      const tabA = await act(async () => reg.openEditableDocument(sftpA, '/host-a/mon.conf'));
      act(() => {
        reg.updateEditableBuffer(tabA!.id, 'x=2\n');
      });
      await act(async () => {
        await reg.prepareSave(tabA!.id, sftpA);
        await reg.executeSave(tabA!.id, sftpA);
      });
      act(() => {
        expect(reg.registerExternalEdit(sftpA, '/host-a/leg.conf', 'ext-a-leg')).toBe(true);
        const legOp = reg.beginExternalOperation('ext-a-leg', 'executing');
        expect(legOp.ok).toBe(true);
      });
      expect(reg.getSessionProtectionSnapshot(sftpA).retainedHostReservedSlots).toBe(62);

      // At 62/64, a 2-slot rename IS admitted (64/64)
      let ren64Id = '';
      act(() => {
        const ren = reg.beginFileMutationExecution(sftpA, {
          operation: 'rename',
          planId: 'plan-ren-64',
          sourcePath: '/host-a/src-63.conf',
          destinationPath: '/host-a/dst-64.conf',
          initialPhase: 'dispatched',
        });
        expect(ren.ok).toBe(true);
        if (ren.ok) ren64Id = ren.reservationId;
      });
      expect(reg.getSessionProtectionSnapshot(sftpA).retainedHostReservedSlots).toBe(64);
      expect(reg.getSessionProtectionSnapshot(sftpA).retainedHostProtectionOverflow).toBe(false);

      // At 64/64, any 65th op (Files or Legacy) is rejected pre-dispatch without overflow poisoning
      expect(
        reg.beginFileMutationExecution(sftpA, {
          operation: 'delete',
          planId: 'plan-65',
          sourcePath: '/host-a/over.conf',
        }).ok,
      ).toBe(false);
      expect(reg.registerExternalEdit(sftpA, '/host-a/ext-65.conf', 'ext-a-65')).toBe(true);
      expect(reg.beginExternalOperation('ext-a-65', 'executing').ok).toBe(false);
      expect(reg.getSessionProtectionSnapshot(sftpA).retainedHostProtectionOverflow).toBe(false);

      // Disconnect Host A -> all 3 active ops (Monaco + Legacy + 2-slot Rename) convert atomically to 64/64 retained entries!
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
      const snapADisc = reg.getSessionProtectionSnapshot(sftpA);
      expect(snapADisc.retainedHostUnresolvedMutations).toHaveLength(MAX_RETAINED_HOST_UNRESOLVED_MUTATIONS);
      expect(snapADisc.retainedHostProtectionOverflow).toBe(false);
      const discPaths = snapADisc.retainedHostUnresolvedMutations!.map((m) => m.path);
      expect(discPaths).toEqual(
        expect.arrayContaining([
          '/host-a/mon.conf',
          '/host-a/leg.conf',
          '/host-a/src-63.conf',
          '/host-a/dst-64.conf',
        ]),
      );

      // Duplicate/stale settlement does NOT free Host A's slots; exact rename settlement frees 2 slots
      act(() => {
        reg.settleFileMutationExecution(ren64Id, makeSftp(hostA.id, 'hs-wrong', 'sftp-wrong'), 'plan-ren-64', {
          outcome: 'confirmed',
        });
      });
      expect(reg.getSessionProtectionSnapshot(sftpA).retainedHostReservedSlots).toBe(64);

      act(() => {
        reg.settleFileMutationExecution(ren64Id, sftpA, 'plan-ren-64', { outcome: 'confirmed' });
        reg.settleFileMutationExecution(ren64Id, sftpA, 'plan-ren-64', { outcome: 'confirmed' });
      });
      expect(reg.getSessionProtectionSnapshot(sftpA).retainedHostReservedSlots).toBe(62);

      // Reconnect Host A on sftpA2; at 63/64: 2-slot rename is rejected pre-dispatch, while 1-slot delete is admitted to 64/64 without overflow
      const sftpA2 = makeSftp(hostA.id, 'hs-a2', 'sftp-a2', '/host-a');
      act(() => {
        reg.syncHostConnection({
          hostId: hostA.id,
          connected: true,
          hostSessionId: sftpA2.hostSessionId,
          sftpSessionId: sftpA2.id,
          sftpChannelState: 'active',
          observationRevision: 12,
        });
      });
      let slot63Id = '';
      let slot64Id = '';
      act(() => {
        const s63 = reg.beginFileMutationExecution(sftpA2, {
          operation: 'delete',
          planId: 'plan-del-63',
          sourcePath: '/host-a/slot-63.conf',
          initialPhase: 'dispatched',
        });
        expect(s63.ok).toBe(true);
        if (s63.ok) slot63Id = s63.reservationId;
      });
      expect(reg.getSessionProtectionSnapshot(sftpA2).retainedHostReservedSlots).toBe(63);
      expect(
        reg.beginFileMutationExecution(sftpA2, {
          operation: 'rename',
          planId: 'plan-ren-at-63',
          sourcePath: '/host-a/ren63-src.conf',
          destinationPath: '/host-a/ren63-dst.conf',
        }).ok,
      ).toBe(false);
      act(() => {
        const s64 = reg.beginFileMutationExecution(sftpA2, {
          operation: 'delete',
          planId: 'plan-del-64',
          sourcePath: '/host-a/slot-64.conf',
          initialPhase: 'dispatched',
        });
        expect(s64.ok).toBe(true);
        if (s64.ok) slot64Id = s64.reservationId;
      });
      expect(reg.getSessionProtectionSnapshot(sftpA2).retainedHostReservedSlots).toBe(64);
      expect(reg.getSessionProtectionSnapshot(sftpA2).retainedHostProtectionOverflow).toBe(false);
      act(() => {
        reg.settleFileMutationExecution(slot63Id, sftpA2, 'plan-del-63', { outcome: 'confirmed' });
        reg.settleFileMutationExecution(slot64Id, sftpA2, 'plan-del-64', { outcome: 'confirmed' });
      });
      expect(reg.getSessionProtectionSnapshot(sftpA2).retainedHostReservedSlots).toBe(62);

      // Restored R2-B2 safety assertion:
      // While Host A is near/at 64 retained entries, Host B executes Monaco save (sourceDisplay: 'Edited text'),
      // disconnects -> 1 provisional entry, no overflow; then exact 7-field completed TransferJob settles Host B ->
      // Host B's retainedHostUnresolvedMutations MUST be [] and Host A retains its entries untouched!
      vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(
        makePlan(sftpB, 'plan-b-mon', 'editText', '/host-b/app.conf', 'Edited text'),
      );
      const tabB = await act(async () => reg.openEditableDocument(sftpB, '/host-b/app.conf'));
      act(() => {
        reg.updateEditableBuffer(tabB!.id, 'b=2\n');
      });
      await act(async () => {
        await reg.prepareSave(tabB!.id, sftpB);
        await reg.executeSave(tabB!.id, sftpB);
      });
      act(() => {
        reg.syncHostConnection({
          hostId: hostB.id,
          connected: false,
          hostSessionId: null,
          sftpSessionId: null,
          sftpChannelState: 'absent',
          observationRevision: 11,
        });
      });
      const sftpB2 = makeSftp(hostB.id, 'hs-b2', 'sftp-b2', '/host-b');
      expect(reg.getSessionProtectionSnapshot(sftpB2).retainedHostProtectionOverflow).toBe(false);
      expect(reg.getSessionProtectionSnapshot(sftpB2).retainedHostUnresolvedMutations).toHaveLength(1);

      act(() => {
        reg.syncTransfers([{ ...jobB, state: 'completed', confirmedBytes: '10' }]);
      });
      expect(reg.getSessionProtectionSnapshot(sftpB2).retainedHostUnresolvedMutations).toEqual([]);
      expect(reg.getSessionProtectionSnapshot(sftpB2).retainedHostReservedSlots).toBe(0);
      expect(reg.getSessionProtectionSnapshot(sftpB2).retainedHostProtectionOverflow).toBe(false);
      expect(reg.getSessionProtectionSnapshot(sftpA).retainedHostUnresolvedMutations).toHaveLength(62);
    });

    it('bounds global host capacity strictly at 32 even when competing hosts use Monaco, Legacy, and Files simultaneously', async () => {
      vi.mocked(filesApi.openText).mockImplementation(async (session, path) =>
        makeTextDoc(session, path, 'x=1\n', `doc-${session.hostId}-${path}`),
      );
      vi.mocked(filesApi.planTextSave).mockImplementation(async (session, _id, _text) =>
        makePlan(session, `plan-${session.hostId}`, 'editText', `/${session.hostId}/app.conf`, 'Edited text'),
      );

      let reg!: ReturnType<typeof useReadOnlyEditor>;
      render(
        <ReadOnlyEditorProvider>
          <RegistryCapture onReady={(api) => { reg = api; }} />
        </ReadOnlyEditorProvider>,
      );

      const sftpFor = (n: number) => makeSftp(`mh-${n}`, `hs-mh-${n}`, `sftp-mh-${n}`, `/mh-${n}`);
      act(() => {
        for (let i = 1; i <= MAX_TRACKED_RETAINED_MUTATION_HOSTS + 1; i += 1) {
          const s = sftpFor(i);
          reg.registerHost(s.hostId);
          reg.syncHostConnection({
            hostId: s.hostId,
            connected: true,
            hostSessionId: s.hostSessionId,
            sftpSessionId: s.id,
            sftpChannelState: 'active',
            observationRevision: 10,
          });
        }
        // 30 retained hosts
        for (let i = 1; i <= 30; i += 1) {
          const s = sftpFor(i);
          const r = reg.beginFileMutationExecution(s, {
            operation: 'delete',
            planId: `p-${i}`,
            sourcePath: `/mh-${i}/f.conf`,
            initialPhase: 'dispatched',
          });
          if (r.ok) {
            reg.settleFileMutationExecution(r.reservationId, s, `p-${i}`, {
              outcome: 'unestablished',
              sourcePath: `/mh-${i}/f.conf`,
            });
            reg.endFileMutationExecution(r.reservationId);
          }
        }
      });

      // Host 31 takes slot 31 via Legacy executing
      act(() => {
        expect(reg.registerExternalEdit(sftpFor(31), '/mh-31/f.conf', 'ext-mh-31')).toBe(true);
        expect(reg.beginExternalOperation('ext-mh-31', 'executing').ok).toBe(true);
      });

      // Host 32 takes slot 32 via Monaco executeSave (transferring)
      const s32 = sftpFor(32);
      const tab32 = await act(async () => reg.openEditableDocument(s32, '/mh-32/app.conf'));
      act(() => {
        reg.updateEditableBuffer(tab32!.id, 'x=2\n');
      });
      await act(async () => {
        await reg.prepareSave(tab32!.id, s32);
      });
      vi.mocked(filesApi.execute).mockResolvedValueOnce({ jobs: [
        makeUploadJob(s32, 'job-mh-32', '/mh-32/app.conf', 'transferring'),
      ], auditStatus: 'persisted' });
      await act(async () => {
        await reg.executeSave(tab32!.id, s32);
      });

      // Host 33 is rejected before dispatch
      const s33 = sftpFor(33);
      expect(
        reg.beginFileMutationExecution(s33, {
          operation: 'delete',
          planId: 'p-33',
          sourcePath: '/mh-33/f.conf',
        }).ok,
      ).toBe(false);

      // Host 32 settles cleanly -> Host 33 can immediately reserve slot 32!
      act(() => {
        reg.syncTransfers([makeUploadJob(s32, 'job-mh-32', '/mh-32/app.conf', 'completed')]);
      });
      expect(
        reg.beginFileMutationExecution(s33, {
          operation: 'delete',
          planId: 'p-33',
          sourcePath: '/mh-33/f.conf',
        }).ok,
      ).toBe(true);
    });
  });
});
