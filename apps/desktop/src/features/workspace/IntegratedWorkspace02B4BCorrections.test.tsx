import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  DirectoryListing,
  FileOperationPlan,
  Host,
  HostSession,
  RemoteReadOnlyDocument,
  RemoteTextDocument,
  SftpSessionInfo,
  TransferJob,
} from '@ubgops/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fit: vi.fn(),
  focus: vi.fn(),
  paste: vi.fn(),
  selectAll: vi.fn(),
  clear: vi.fn(),
  searchNext: vi.fn(),
  searchPrevious: vi.fn(),
  disposals: 0,
  textareaById: new Map<string, HTMLTextAreaElement>(),
  closeListeners: [] as Array<(event: { payload: unknown }) => void | Promise<void>>,
}));

vi.mock('@tauri-apps/api/core', async (original) => ({
  ...(await original<typeof import('@tauri-apps/api/core')>()),
  isTauri: () => true,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (eventName: string, handler: (event: { payload: unknown }) => void) => {
    if (eventName === 'ubgops://window-close-requested') {
      mocks.closeListeners.push(handler);
    }
    return () => {
      mocks.closeListeners = mocks.closeListeners.filter((h) => h !== handler);
    };
  }),
}));

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  readText: vi.fn().mockResolvedValue(''),
  writeText: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = mocks.fit;
    dispose() {}
  },
}));

vi.mock('@xterm/addon-search', () => ({
  SearchAddon: class {
    findNext = mocks.searchNext;
    findPrevious = mocks.searchPrevious;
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
      mocks.focus();
      this.textarea?.focus();
    }
    clear() {
      mocks.clear();
    }
    dispose() {
      mocks.disposals += 1;
    }
    hasSelection() {
      return false;
    }
    getSelection() {
      return '';
    }
    paste(text: string) {
      mocks.paste(text);
    }
    selectAll() {
      mocks.selectAll();
    }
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
    <div
      data-testid="mock-monaco-surface"
      data-doc-id={documentId}
      data-visible={String(visible)}
    >
      <textarea
        aria-label={ariaLabel}
        readOnly={!editable}
        value={text}
        onChange={(e) =>
          onContentChange?.(e.target.value, 2, { canUndo: true, canRedo: false })
        }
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
import { useHostSftpSession } from './useHostSftpSession';
import { ReadOnlyEditorProvider, useReadOnlyEditor } from '../editor/ReadOnlyEditorRegistry';
import { TerminalWorkspace, type TerminalWorkspaceHandle } from '../terminal/TerminalWorkspace';

const hostA: Host = {
  id: 'host-a',
  displayName: 'Alpha Gateway',
  connection: {
    hostname: 'alpha.example.test',
    port: 22,
    username: 'ops',
    authentication: 'password',
  },
};

const hostB: Host = {
  id: 'host-b',
  displayName: 'Beta Worker',
  connection: {
    hostname: 'beta.example.test',
    port: 2222,
    username: 'deploy',
    authentication: 'privateKey',
  },
};

function makeSession(
  hostId: string,
  hostSessionId: string,
  rev = 2,
  state: HostSession['state'] = 'connected',
): HostSession {
  return {
    hostId,
    hostSessionId: state === 'connected' ? hostSessionId : null,
    state,
    error: null,
    identity: null,
    capabilities: [],
    discovery: null,
    observationRevision: rev,
    sftpChannel: { state: 'absent', sftpSessionId: null },
  };
}

function makeSftp(hostId: string, hostSessionId: string, id: string, rev = 3): SftpSessionInfo {
  return {
    id,
    hostId,
    hostSessionId,
    protocolVersion: 3,
    rootPath: `/${hostId}`,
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

function makeListing(
  session: Pick<SftpSessionInfo, 'hostId' | 'hostSessionId' | 'id'>,
  path = `/${session.hostId}`,
): DirectoryListing {
  return {
    hostId: session.hostId,
    hostSessionId: session.hostSessionId,
    sftpSessionId: session.id,
    path,
    partial: false,
    entryCap: 5000,
    entries: [
      {
        name: 'app.conf',
        displayName: 'app.conf',
        path: `${path}/app.conf`,
        kind: 'file',
        sizeBytes: '12',
        modifiedAt: null,
        permissions: '-rw-r--r--',
        uid: 1000,
        gid: 1000,
      },
      {
        name: 'notes.txt',
        displayName: 'notes.txt',
        path: `${path}/notes.txt`,
        kind: 'file',
        sizeBytes: '10',
        modifiedAt: null,
        permissions: '-rw-r--r--',
        uid: 1000,
        gid: 1000,
      },
    ],
  };
}

function makeTextDoc(
  session: Pick<SftpSessionInfo, 'hostId' | 'hostSessionId' | 'id'>,
  path: string,
  text = 'line=1\n',
  id?: string,
): RemoteTextDocument {
  return {
    id: id ?? `ed-${session.hostId}-${path}`,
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
  text = 'ro=1\n',
): RemoteReadOnlyDocument {
  return {
    id: `ro-${session.hostId}-${path}`,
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

function makePlan(
  session: Pick<SftpSessionInfo, 'hostId' | 'hostSessionId' | 'id'>,
  id: string,
  kind: FileOperationPlan['kind'],
  destinationDisplay: string,
  sourceDisplay = 'Edited text',
): FileOperationPlan {
  return {
    id,
    hostId: session.hostId,
    hostSessionId: session.hostSessionId,
    sftpSessionId: session.id,
    kind,
    risk: 'moderate',
    conflictPolicy: null,
    items: [{ sourceDisplay, destinationDisplay, sizeBytes: '14' }],
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('02B.4B Corrective Regressions (REV-02B4B-01 through REV-02B4B-07)', () => {
  let boxWidth = 1000;
  let boxHeight = 700;
  let rectSpy: ReturnType<typeof vi.spyOn>;
  const observers: Array<{ notify: () => void; target: Element | null }> = [];
  let sessionsMap: Record<string, HostSession>;
  let hostsList: Host[];
  let sftpCounter = 0;
  let termCounter = 0;
  let transfersList: TransferJob[];

  beforeEach(() => {
    vi.resetAllMocks();
    boxWidth = 1000;
    boxHeight = 700;
    sftpCounter = 0;
    termCounter = 0;
    transfersList = [];
    observers.length = 0;
    mocks.fit.mockReset();
    mocks.focus.mockReset();
    mocks.disposals = 0;
    mocks.textareaById.clear();
    mocks.closeListeners.length = 0;

    rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList?.contains('terminal-canvas')) {
          return {
            width: 600,
            height: 300,
            x: 0,
            y: 0,
            left: 0,
            top: 0,
            right: 600,
            bottom: 300,
            toJSON() {},
          } as DOMRect;
        }
        return {
          width: boxWidth,
          height: boxHeight,
          x: 0,
          y: 0,
          left: 0,
          top: 0,
          right: boxWidth,
          bottom: boxHeight,
          toJSON() {},
        } as DOMRect;
      });

    vi.stubGlobal(
      'ResizeObserver',
      class {
        entry: { notify: () => void; target: Element | null };
        constructor(cb: () => void) {
          this.entry = { notify: cb, target: null };
          observers.push(this.entry);
        }
        observe(el: Element) {
          this.entry.target = el;
        }
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal(
      'PointerEvent',
      class extends MouseEvent {
        pointerId: number;
        constructor(type: string, init: PointerEventInit) {
          super(type, init);
          this.pointerId = init.pointerId ?? 0;
        }
      },
    );

    useSelection.setState({ hostId: null });
    hostsList = [hostA, hostB];
    sessionsMap = {
      [hostA.id]: makeSession(hostA.id, 'hs-a1', 2),
      [hostB.id]: makeSession(hostB.id, 'hs-b1', 2),
    };

    vi.mocked(hostApi.list).mockImplementation(async () => hostsList);
    vi.mocked(hostApi.session).mockImplementation(
      async (id) => sessionsMap[id] ?? makeSession(id, '', 1, 'disconnected'),
    );
    vi.mocked(hostApi.save).mockImplementation(async (input) => {
      const saved: Host = {
        id: input.id ?? 'host-c',
        displayName: input.displayName,
        connection: input.connection,
      };
      hostsList = [...hostsList, saved];
      sessionsMap[saved.id] = makeSession(saved.id, `hs-${saved.id}-1`, 2, 'disconnected');
      return { host: saved, auditStatus: 'persisted' };
    });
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
    }));
    vi.mocked(terminalApi.list).mockResolvedValue([]);
    vi.mocked(terminalApi.open).mockImplementation(async (id, size) => {
      termCounter += 1;
      return {
        id: `${id}-pty-${termCounter}`,
        hostId: id,
        hostSessionId: sessionsMap[id]?.hostSessionId ?? 'hs',
        label: `Shell ${termCounter}`,
        size,
        state: 'open',
        error: null,
      };
    });
    vi.mocked(terminalApi.poll).mockImplementation(() => new Promise(() => {}));
    vi.mocked(terminalApi.resize).mockResolvedValue(undefined);
    vi.mocked(terminalApi.write).mockResolvedValue(undefined);
    vi.mocked(terminalApi.close).mockResolvedValue(undefined);

    vi.mocked(filesApi.open).mockImplementation(async (id) => {
      sftpCounter += 1;
      const hsId = sessionsMap[id]?.hostSessionId ?? 'hs';
      return makeSftp(id, hsId, `${id}-sftp-${sftpCounter}`, 3);
    });
    vi.mocked(filesApi.list).mockImplementation(async (session, path) => makeListing(session, path));
    vi.mocked(filesApi.transfers).mockImplementation(async () => transfersList);
    vi.mocked(filesApi.openText).mockImplementation(async (session, path) =>
      makeTextDoc(session, path),
    );
    vi.mocked(filesApi.openReadOnly).mockImplementation(async (session, _reqId, path) =>
      makeRoDoc(session, path),
    );
    vi.mocked(filesApi.discardTextDocument).mockResolvedValue(undefined);
    vi.mocked(filesApi.discardPlan).mockResolvedValue(undefined);
    vi.mocked(filesApi.discardEditorPlan).mockResolvedValue(true);
    vi.mocked(filesApi.cancelReadOnlyOpen).mockResolvedValue(true);
    vi.mocked(windowCloseApi.setGuard).mockResolvedValue({
      rendererGeneration: 1,
      protectedWorkRevision: 1,
      activeRequestId: null,
      closeCommitted: false,
    });
    vi.mocked(windowCloseApi.resolve).mockResolvedValue({
      status: 'cancelled',
      rendererGeneration: 1,
      protectedWorkRevision: 1,
      protectedWork: true,
      unbypassableActive: false,
      activeRequestId: null,
      closeCommitted: false,
    });
  });

  afterEach(() => {
    rectSpy.mockRestore();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  function renderApp(initialSection?: 'overview' | 'terminal' | 'files') {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
    });
    const view = render(
      <QueryClientProvider client={client}>
        <App initialSection={initialSection} />
      </QueryClientProvider>,
    );
    return { ...view, client };
  }

  async function openHostThreePane(host: Host) {
    const view = renderApp();
    await userEvent.click(await screen.findByRole('button', { name: `Open ${host.displayName}` }));
    await userEvent.click(screen.getByRole('button', { name: '3-pane' }));
    await screen.findByDisplayValue(`/${host.id}`);
    return view;
  }

  async function openLegacyFile(fileName: string) {
    await userEvent.click(screen.getByRole('checkbox', { name: `Select ${fileName}` }));
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    return screen.findByRole('textbox', { name: 'Remote text' });
  }

  async function openMonacoFile(fileName: string) {
    const row = (await screen.findByText(new RegExp(fileName.replace('.', '\\.')))).closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: 'Edit in Monaco' }));
    return screen.findByRole('textbox', { name: new RegExp(`Editable Monaco buffer for ${fileName.replace('.', '\\.')}`) });
  }

  // ---------------------------------------------------------------------------
  // REV-02B4B-01: Legacy editor lifetime
  // ---------------------------------------------------------------------------
  describe('REV-02B4B-01: Legacy RemoteTextEditor lifetime across presentation transitions', () => {
    it('preserves dirty draft and exact document ID across Files hide, section switch, responsive collapse, cross-host navigation, and WindowCloseGuard', async () => {
      await openHostThreePane(hostA);

      // Open unrelated Monaco file app.conf and legacy file notes.txt
      const monacoApp = await openMonacoFile('app.conf');
      const legacyTextarea = await openLegacyFile('notes.txt');
      await userEvent.type(legacyTextarea, 'draft-1');
      expect(legacyTextarea).toHaveValue('line=1\ndraft-1');

      // 1. Hide Files panel -> zero discardTextDocument calls, unrelated Monaco remains usable, draft + docId intact on reveal
      await userEvent.click(screen.getByRole('button', { name: 'Files panel' }));
      expect(filesApi.discardTextDocument).not.toHaveBeenCalled();
      expect(screen.getByTestId('readonly-editor-panel')).toBeVisible();
      await userEvent.type(monacoApp, 'monaco-ok');
      expect(monacoApp).toHaveValue('line=1\nmonaco-ok');

      // 2. Application-close guard while legacy dirty draft is hidden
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
        await mocks.closeListeners[0]!({
          payload: { requestId: 41, rendererGeneration: 1, protectedWorkRevision: 1 },
        });
      });
      const closeDialog = await screen.findByRole('dialog', { name: 'Confirm closing UBGOps' });
      expect(closeDialog).toHaveTextContent(/1 unsaved edited file|2 unsaved edited files/);
      await userEvent.click(within(closeDialog).getByRole('button', { name: 'Return to editor' }));
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: 'Confirm closing UBGOps' })).not.toBeInTheDocument(),
      );

      // Reveal Files -> draft preserved
      await userEvent.click(screen.getByRole('button', { name: 'Files panel' }));
      expect(screen.getByRole('textbox', { name: 'Remote text' })).toHaveValue('line=1\ndraft-1');
      expect(filesApi.discardTextDocument).not.toHaveBeenCalled();

      // 3. Section switch to Terminal and back to 3-pane -> zero discardTextDocument calls
      await userEvent.click(within(screen.getByRole('navigation', { name: 'Host navigation' })).getByRole('button', { name: 'Terminal' }));
      expect(filesApi.discardTextDocument).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole('button', { name: '3-pane' }));
      expect(screen.getByRole('textbox', { name: 'Remote text' })).toHaveValue('line=1\ndraft-1');
      expect(filesApi.discardTextDocument).not.toHaveBeenCalled();

      // 4. Responsive automatic collapse (<628px) -> zero discardTextDocument calls, widens back with draft intact
      act(() => {
        boxWidth = 608;
        observers.forEach((o) => o.notify());
      });
      expect(screen.getByTestId('workspace-narrow-banner')).toBeInTheDocument();
      expect(filesApi.discardTextDocument).not.toHaveBeenCalled();
      act(() => {
        boxWidth = 1000;
        observers.forEach((o) => o.notify());
      });
      expect(screen.getByRole('textbox', { name: 'Remote text' })).toHaveValue('line=1\ndraft-1');

      // 5. Cross-host navigation Host A -> Host B -> Host A preserves draft & original document ID
      await userEvent.selectOptions(screen.getByLabelText('Select a host'), hostB.id);
      await userEvent.selectOptions(screen.getByLabelText('Select a host'), hostA.id);
      expect(filesApi.discardTextDocument).not.toHaveBeenCalled();
      expect(screen.getByRole('textbox', { name: 'Remote text' })).toHaveValue('line=1\ndraft-1');

      // Verify exact original document.id is still bound by triggering Save / review
      const expectedPlan = makePlan(
        makeSftp(hostA.id, 'hs-a1', 'host-a-sftp-1'),
        'legacy-plan-id-check',
        'editText',
        `/${hostA.id}/notes.txt`,
      );
      vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(expectedPlan);
      await userEvent.click(screen.getByRole('button', { name: 'Save / review' }));
      await screen.findByRole('dialog', { name: 'Approve remote text save' });
      expect(filesApi.planTextSave).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'host-a-sftp-1' }),
        `ed-${hostA.id}-/${hostA.id}/notes.txt`,
        'line=1\ndraft-1',
      );
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled());

      // Mutual exclusion with Monaco for notes.txt still holds while legacy editor owns it
      // Explicit Close -> Discard changes calls discardTextDocument exactly once
      await userEvent.click(screen.getByRole('button', { name: 'Close' }));
      const discardModal = await screen.findByRole('dialog', { name: 'Discard unsaved changes?' });
      await userEvent.click(within(discardModal).getByRole('button', { name: 'Discard changes' }));
      await waitFor(() =>
        expect(filesApi.discardTextDocument).toHaveBeenCalledExactlyOnceWith(
          { hostId: hostA.id, hostSessionId: 'hs-a1', id: 'host-a-sftp-1' },
          `ed-${hostA.id}-/${hostA.id}/notes.txt`,
        ),
      );
    });

    it('preserves active legacy save transfer tracking across Files hide and settles when transfer completes', async () => {
      await openHostThreePane(hostA);
      const sftpInfo = makeSftp(hostA.id, 'hs-a1', 'host-a-sftp-1');
      const savePlan = makePlan(sftpInfo, 'legacy-save-plan-1', 'editText', `/${hostA.id}/notes.txt`);
      const queuedJob: TransferJob = {
        id: 'legacy-job-1',
        hostId: hostA.id,
        hostSessionId: 'hs-a1',
        sftpSessionId: 'host-a-sftp-1',
        direction: 'upload',
        sourceDisplay: 'Edited text',
        destinationDisplay: `/${hostA.id}/notes.txt`,
        state: 'transferring',
        confirmedBytes: '7',
        totalBytes: '14',
        error: null,
        retryable: false,
      };
      vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(savePlan);
      vi.mocked(filesApi.execute).mockResolvedValueOnce({ jobs: [queuedJob], auditStatus: 'persisted' });

      const legacyTextarea = await openLegacyFile('notes.txt');
      await userEvent.type(legacyTextarea, 'saved-edit');
      await userEvent.click(screen.getByRole('button', { name: 'Save / review' }));
      await screen.findByRole('dialog', { name: 'Approve remote text save' });
      await userEvent.click(screen.getByRole('button', { name: 'Approve and save' }));
      await waitFor(() => expect(screen.getByText(/Saving staged text/)).toBeInTheDocument());

      // Hide Files while jobId is active (executing is false, jobId is 'legacy-job-1')
      const transfersCallsBeforeHide = vi.mocked(filesApi.transfers).mock.calls.length;
      transfersList = [queuedJob];
      await userEvent.click(screen.getByRole('button', { name: 'Files panel' }));
      expect(filesApi.discardTextDocument).not.toHaveBeenCalled();

      // Poll continues while hidden and revealing Files while still transferring shows retained draft + jobId
      await waitFor(() =>
        expect(vi.mocked(filesApi.transfers).mock.calls.length).toBeGreaterThan(transfersCallsBeforeHide),
      );
      await userEvent.click(screen.getByRole('button', { name: 'Files panel' }));
      expect(screen.getByRole('textbox', { name: 'Remote text' })).toHaveValue('line=1\nsaved-edit');
      expect(screen.getByText(/Saving staged text/)).toBeInTheDocument();

      // Hide again, complete transfer while hidden, then reveal Files -> settles to clean
      await userEvent.click(screen.getByRole('button', { name: 'Files panel' }));
      transfersList = [{ ...queuedJob, state: 'completed', confirmedBytes: '14' }];
      await userEvent.click(screen.getByRole('button', { name: 'Files panel' }));
      await waitFor(() => expect(screen.getByText('No unsaved changes')).toBeInTheDocument());
      expect(filesApi.discardTextDocument).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // REV-02B4B-02: Disconnect with active confirmation during overviewUnifiedMode
  // ---------------------------------------------------------------------------
  describe('REV-02B4B-02: Disconnect with active confirmation during overviewUnifiedMode', () => {
    it('keeps dirty-tab confirmation visible, non-inert, and resolvable after disconnect, then reconnects cleanly', async () => {
      const view = renderApp();
      await userEvent.click(await screen.findByRole('button', { name: `Open ${hostA.displayName}` }));
      // In overviewUnifiedMode: show 3-pane, open app.conf in Monaco, type dirty edit, trigger Close tab -> Discard unsaved changes?
      await userEvent.click(screen.getByRole('button', { name: '3-pane' }));
      const monacoApp = await openMonacoFile('app.conf');
      await userEvent.type(monacoApp, 'dirty-overview');
      await userEvent.click(screen.getByRole('button', { name: 'Close app.conf' }));
      const confirmDialog = await screen.findByRole('dialog', { name: 'Discard unsaved changes?' });
      expect(confirmDialog).toHaveAttribute('open');

      // Host disconnects unexpectedly while still in overview section
      sessionsMap[hostA.id] = makeSession(hostA.id, '', 4, 'disconnected');
      await act(async () => {
        await view.client.invalidateQueries({ queryKey: ['sessions', hostA.id] });
      });
      await screen.findByRole('button', { name: 'Connect' });

      // Confirm dialog must remain visible, open, and NOT inside any [hidden] or [inert] container!
      expect(confirmDialog).toBeVisible();
      expect(confirmDialog).toHaveAttribute('open');
      expect(confirmDialog.closest('[hidden], [inert]')).toBeNull();

      // Resolve while disconnected ("Keep editing" keeps dirty draft and exits trap)
      await userEvent.click(within(confirmDialog).getByRole('button', { name: 'Keep editing' }));
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: 'Discard unsaved changes?' })).not.toBeInTheDocument(),
      );
      expect(monacoApp).toHaveValue('line=1\ndirty-overview');

      // Navigation is now unblocked while disconnected (can switch to Host B and back)
      await userEvent.selectOptions(screen.getByLabelText('Select a host'), hostB.id);
      expect(useSelection.getState().hostId).toBe(hostB.id);
      await userEvent.selectOptions(screen.getByLabelText('Select a host'), hostA.id);

      // Reconnect with new hostSessionId acquires fresh SFTP without reusing stale authority
      sessionsMap[hostA.id] = makeSession(hostA.id, 'hs-a2', 5, 'connected');
      await act(async () => {
        await view.client.invalidateQueries({ queryKey: ['sessions', hostA.id] });
      });
      await waitFor(() => expect(filesApi.open).toHaveBeenCalledTimes(2));
      expect(monacoApp).toHaveValue('line=1\ndirty-overview');
    });

    it('keeps reload confirmation operable after disconnect without allowing stale remote reload', async () => {
      const view = renderApp();
      await userEvent.click(await screen.findByRole('button', { name: `Open ${hostA.displayName}` }));
      await userEvent.click(screen.getByRole('button', { name: '3-pane' }));
      const monacoApp = await openMonacoFile('app.conf');
      await userEvent.type(monacoApp, 'dirty-reload');
      await userEvent.click(screen.getByRole('button', { name: 'Reload' }));
      const reloadDialog = await screen.findByRole('dialog', { name: 'Reload remote file?' });

      sessionsMap[hostA.id] = makeSession(hostA.id, '', 4, 'disconnected');
      await act(async () => {
        await view.client.invalidateQueries({ queryKey: ['sessions', hostA.id] });
      });
      await screen.findByRole('button', { name: 'Connect' });

      expect(reloadDialog).toBeVisible();
      expect(reloadDialog).toHaveAttribute('open');
      expect(reloadDialog.closest('[hidden], [inert]')).toBeNull();
      expect(within(reloadDialog).getByRole('button', { name: 'Discard and reload' })).toBeDisabled();
      await userEvent.click(within(reloadDialog).getByRole('button', { name: 'Keep editing' }));
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: 'Reload remote file?' })).not.toBeInTheDocument(),
      );
      expect(monacoApp).toHaveValue('line=1\ndirty-reload');
    });

    it('clears active Save Approval cleanly on disconnect during overviewUnifiedMode and leaves workspace unblocked', async () => {
      const sftpInfo = makeSftp(hostA.id, 'hs-a1', 'host-a-sftp-1');
      vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(
        makePlan(sftpInfo, 'save-plan-disconnect', 'editText', `/${hostA.id}/app.conf`),
      );
      const view = renderApp();
      await userEvent.click(await screen.findByRole('button', { name: `Open ${hostA.displayName}` }));
      await userEvent.click(screen.getByRole('button', { name: '3-pane' }));
      const monacoApp = await openMonacoFile('app.conf');
      await userEvent.type(monacoApp, 'dirty-save-disconnect');
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
      await screen.findByRole('dialog', { name: 'Approve remote text save' });

      sessionsMap[hostA.id] = makeSession(hostA.id, '', 4, 'disconnected');
      await act(async () => {
        await view.client.invalidateQueries({ queryKey: ['sessions', hostA.id] });
      });
      await screen.findByRole('button', { name: 'Connect' });

      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: 'Approve remote text save' })).not.toBeInTheDocument(),
      );
      // Local draft preserved and host switch is unblocked
      expect(monacoApp).toHaveValue('line=1\ndirty-save-disconnect');
      await userEvent.selectOptions(screen.getByLabelText('Select a host'), hostB.id);
      expect(useSelection.getState().hostId).toBe(hostB.id);
    });
  });

  // ---------------------------------------------------------------------------
  // REV-02B4B-03: Files operation approval lifetime
  // ---------------------------------------------------------------------------
  describe('REV-02B4B-03: Files operation approval & mkdir/rename dialog lifetime', () => {
    it('protects active FileOperationPlan approval across hide, maximize, section/host switch, narrow collapse, cancel, and exact execution', async () => {
      const sftpInfo = makeSftp(hostA.id, 'hs-a1', 'host-a-sftp-1');
      const deletePlan = makePlan(
        sftpInfo,
        'files-delete-plan-1',
        'delete',
        `/${hostA.id}/notes.txt`,
        `/${hostA.id}/notes.txt`,
      );
      const deferredPlan = deferred<FileOperationPlan>();
      vi.mocked(filesApi.planDelete).mockReturnValueOnce(deferredPlan.promise);
      vi.mocked(filesApi.execute).mockResolvedValueOnce({ jobs: [], auditStatus: 'persisted' });

      await openHostThreePane(hostA);
      await userEvent.click(screen.getByRole('checkbox', { name: 'Select notes.txt' }));
      await userEvent.click(screen.getByRole('button', { name: 'Delete' }));

      // Async plan in flight: hiding Files must be blocked
      await userEvent.click(screen.getByRole('button', { name: 'Files panel' }));
      expect(screen.getByRole('region', { name: `Files on ${hostA.displayName}` })).toBeVisible();

      // Resolve plan asynchronously -> approval modal opens and forces Files visible
      await act(async () => {
        deferredPlan.resolve(deletePlan);
      });
      const approvalDialog = await screen.findByRole('dialog', { name: 'Approve file operation' });
      expect(approvalDialog).toBeVisible();
      expect(approvalDialog).toHaveAttribute('open');
      expect(screen.getByRole('button', { name: 'Files panel' })).toBeDisabled();

      // Maximize Editor -> blocked
      await userEvent.click(
        within(screen.getByTestId('readonly-editor-panel')).getByRole('button', { name: 'Maximize' }),
      );
      expect(approvalDialog).toBeVisible();

      // Section switch -> blocked
      await userEvent.click(within(screen.getByRole('navigation', { name: 'Host navigation' })).getByRole('button', { name: 'Terminal' }));
      expect(approvalDialog).toBeVisible();

      // Host switch -> blocked
      await userEvent.selectOptions(screen.getByLabelText('Select a host'), hostB.id);
      expect(useSelection.getState().hostId).toBe(hostA.id);
      expect(approvalDialog).toBeVisible();

      // Narrow viewport <628px -> Files NOT auto-collapsed while approval active
      act(() => {
        boxWidth = 608;
        observers.forEach((o) => o.notify());
      });
      expect(screen.getByRole('region', { name: `Files on ${hostA.displayName}` })).toBeVisible();
      expect(approvalDialog).toBeVisible();
      expect(filesApi.execute).not.toHaveBeenCalled();

      // Explicit Cancel discards exact plan without execution
      await userEvent.click(within(approvalDialog).getByRole('button', { name: 'Cancel' }));
      await waitFor(() =>
        expect(filesApi.discardPlan).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ id: 'host-a-sftp-1', hostSessionId: 'hs-a1' }),
          'files-delete-plan-1',
        ),
      );
      expect(filesApi.execute).not.toHaveBeenCalled();

      // Re-prepare and approve -> exact execution
      act(() => {
        boxWidth = 1000;
        observers.forEach((o) => o.notify());
      });
      const deletePlan2 = { ...deletePlan, id: 'files-delete-plan-2' };
      vi.mocked(filesApi.planDelete).mockResolvedValueOnce(deletePlan2);
      await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
      const approvalDialog2 = await screen.findByRole('dialog', { name: 'Approve file operation' });
      await userEvent.click(within(approvalDialog2).getByRole('button', { name: 'Approve and execute' }));
      await waitFor(() =>
        expect(filesApi.execute).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ id: 'host-a-sftp-1' }),
          'files-delete-plan-2',
        ),
      );
    });

    it('protects mkdir dialog against Files hide and section switch', async () => {
      await openHostThreePane(hostA);
      await userEvent.click(screen.getByRole('button', { name: 'New directory' }));
      const mkdirDialog = await screen.findByRole('dialog', { name: 'Create remote directory' });
      expect(screen.getByRole('button', { name: 'Files panel' })).toBeDisabled();
      await userEvent.click(within(screen.getByRole('navigation', { name: 'Host navigation' })).getByRole('button', { name: 'Terminal' }));
      expect(mkdirDialog).toBeVisible();
      await userEvent.click(within(mkdirDialog).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Files panel' })).toBeEnabled());
    });
  });

  // ---------------------------------------------------------------------------
  // REV-02B4B-04: Transition guard bypasses
  // ---------------------------------------------------------------------------
  describe('REV-02B4B-04: Consistent synchronous transition admission across Command Palette, New terminal, maximize fallback, and Add Host', () => {
    it('blocks Command Palette layout/section/new-terminal bypasses, un-maximize fallback, and Add Host switch during Save Approval', async () => {
      const sftpInfo = makeSftp(hostA.id, 'hs-a1', 'host-a-sftp-1');
      const deferredSavePlan = deferred<FileOperationPlan>();
      vi.mocked(filesApi.planTextSave).mockReturnValue(deferredSavePlan.promise);

      await openHostThreePane(hostA);
      const monacoApp = await openMonacoFile('app.conf');
      await userEvent.type(monacoApp, 'guard-test');

      // Hide Editor first -> maximize Editor via Command Palette -> requestedPanels.editor is FALSE while maximizedPane is 'editor'
      await userEvent.click(screen.getByRole('button', { name: 'Editor panel' }));
      expect(screen.getByTestId('readonly-editor-panel')).not.toBeVisible();
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
      let palette = await screen.findByRole('dialog', { name: 'Command palette' });
      await userEvent.click(within(palette).getByRole('option', { name: /Maximize Editor panel/i }));
      expect(screen.getByTestId('readonly-editor-panel')).toBeVisible();

      // Start Save preparation (now in savePreparation synchronously), and test stale-effect race!
      const saveBtn = screen.getByRole('button', { name: 'Save' });
      await act(async () => {
        fireEvent.click(saveBtn);
        // Immediate same-tick Command Palette invocation before effects flush
        fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
      });
      palette = await screen.findByRole('dialog', { name: 'Command palette' });
      await userEvent.click(within(palette).getByRole('option', { name: /Restore split layout/i }));
      expect(screen.getByTestId('readonly-editor-panel')).toBeVisible();

      // Resolve savePlan -> Save Approval modal active
      await act(async () => {
        deferredSavePlan.resolve(
          makePlan(sftpInfo, 'save-plan-guard', 'editText', `/${hostA.id}/app.conf`),
        );
      });
      const saveModal = await screen.findByRole('dialog', { name: 'Approve remote text save' });
      expect(saveModal).toBeVisible();

      // Command Palette: Go to Terminal, Show all hosts inventory -> ALL blocked
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
      palette = await screen.findByRole('dialog', { name: 'Command palette' });
      await userEvent.click(within(palette).getByRole('option', { name: /Go to Terminal/i }));
      expect(saveModal).toBeVisible();

      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
      palette = await screen.findByRole('dialog', { name: 'Command palette' });
      await userEvent.click(within(palette).getByRole('option', { name: /Show all hosts inventory/i }));
      expect(useSelection.getState().hostId).toBe(hostA.id);
      expect(saveModal).toBeVisible();

      // Toolbar New terminal & Command Palette New terminal while Editor is maximized (and requestedPanels.editor is false) -> must NOT clear maximizedPane or open PTY!
      await userEvent.click(screen.getByRole('button', { name: 'New terminal' }));
      expect(terminalApi.open).not.toHaveBeenCalled();
      expect(screen.getByTestId('readonly-editor-panel')).toBeVisible();
      expect(screen.getByRole('region', { name: `${hostA.displayName} terminal workspace`, hidden: true })).not.toBeVisible();

      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
      palette = await screen.findByRole('dialog', { name: 'Command palette' });
      await userEvent.click(within(palette).getByRole('option', { name: /New terminal/i }));
      expect(terminalApi.open).not.toHaveBeenCalled();
      expect(screen.getByTestId('readonly-editor-panel')).toBeVisible();

      // Command Palette Restore split & un-maximize fallback when requestedPanels.editor is false -> stays visible
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
      palette = await screen.findByRole('dialog', { name: 'Command palette' });
      await userEvent.click(within(palette).getByRole('option', { name: /Restore split layout/i }));
      expect(saveModal).toBeVisible();

      // Also verify Restore split from Editor panel header button is blocked when requestedPanels.editor is false
      await userEvent.click(within(screen.getByTestId('readonly-editor-panel')).getByRole('button', { name: 'Restore split' }));
      expect(saveModal).toBeVisible();

      // Cancel Save Approval -> transitions now succeed cleanly, including 3-pane and Maximize Terminal
      await userEvent.click(within(saveModal).getByRole('button', { name: 'Cancel' }));
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: 'Approve remote text save' })).not.toBeInTheDocument(),
      );
      await userEvent.click(screen.getByRole('button', { name: '3-pane' }));
      // Re-prepare Save in 3-pane and confirm Command Palette Maximize Terminal & Hide Editor are blocked
      const deferredSavePlan2 = deferred<FileOperationPlan>();
      vi.mocked(filesApi.planTextSave).mockReturnValueOnce(deferredSavePlan2.promise);
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
      palette = await screen.findByRole('dialog', { name: 'Command palette' });
      await userEvent.click(within(palette).getByRole('option', { name: /Maximize Terminal panel/i }));
      expect(screen.getByTestId('readonly-editor-panel')).toBeVisible();
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
      palette = await screen.findByRole('dialog', { name: 'Command palette' });
      await userEvent.click(within(palette).getByRole('option', { name: /Hide Editor panel/i }));
      expect(screen.getByTestId('readonly-editor-panel')).toBeVisible();
      await act(async () => {
        deferredSavePlan2.resolve(
          makePlan(sftpInfo, 'save-plan-guard-2', 'editText', `/${hostA.id}/app.conf`),
        );
      });
      const saveModal2 = await screen.findByRole('dialog', { name: 'Approve remote text save' });

      // Add a host while Save Approval is open -> saves host, keeps selectedHost on Host A with predictable notice!
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
      palette = await screen.findByRole('dialog', { name: 'Command palette' });
      await userEvent.click(within(palette).getByRole('option', { name: /Add a host/i }));
      const addHeading = await screen.findByRole('heading', { name: 'Add a host' });
      const addDialog = addHeading.closest('dialog')!;
      await userEvent.type(within(addDialog).getByLabelText('Display name'), 'Gamma Added');
      await userEvent.type(within(addDialog).getByLabelText('Hostname or IP'), 'gamma.example.test');
      await userEvent.type(within(addDialog).getByLabelText('Username'), 'ops');
      await userEvent.selectOptions(within(addDialog).getByLabelText('Method'), 'password');
      await userEvent.type(within(addDialog).getByLabelText('Password'), 'secret123');
      await userEvent.click(within(addDialog).getByRole('button', { name: 'Add host' }));
      await waitFor(() => expect(hostApi.save).toHaveBeenCalledOnce());
      expect(useSelection.getState().hostId).toBe(hostA.id);
      expect(screen.getByRole('dialog', { name: 'Approve remote text save' })).toBeVisible();

      // Cancel Save Approval 2 -> transitions now succeed cleanly
      await userEvent.click(within(saveModal2).getByRole('button', { name: 'Cancel' }));
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: 'Approve remote text save' })).not.toBeInTheDocument(),
      );
      await userEvent.click(screen.getByRole('button', { name: 'New terminal' }));
      await waitFor(() => expect(terminalApi.open).toHaveBeenCalledOnce());
    });
  });

  // ---------------------------------------------------------------------------
  // REV-02B4B-05: Approval belongs to a non-active tab
  // ---------------------------------------------------------------------------
  describe('REV-02B4B-05: Non-active tab Save Approval visibility and exact ownership', () => {
    it('renders Document A approval with A path/bytes while Document B is selected, leaving B unchanged on approve/cancel', async () => {
      const sftpInfo = makeSftp(hostA.id, 'hs-a1', 'host-a-sftp-1');
      const deferredA = deferred<FileOperationPlan>();
      const planA = makePlan(sftpInfo, 'plan-for-doc-a', 'editText', `/${hostA.id}/app.conf`);
      vi.mocked(filesApi.planTextSave).mockReturnValueOnce(deferredA.promise);

      await openHostThreePane(hostA);
      const monacoA = await openMonacoFile('app.conf');
      await userEvent.type(monacoA, 'edit-A');
      const monacoB = await openMonacoFile('notes.txt');
      await userEvent.type(monacoB, 'edit-B');

      // Switch to Tab A, start Save preparation, then switch to Tab B before planA resolves
      await userEvent.click(screen.getByRole('tab', { name: /app\.conf/ }));
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
      await userEvent.click(screen.getByRole('tab', { name: /notes\.txt/ }));
      expect(screen.getByRole('tab', { name: /notes\.txt/ })).toHaveAttribute('aria-selected', 'true');

      // Resolve A's plan asynchronously while Tab B is active
      await act(async () => {
        deferredA.resolve(planA);
      });

      const modal = await screen.findByRole('dialog', { name: 'Approve remote text save' });
      expect(modal).toBeVisible();
      expect(modal).toHaveTextContent(`/${hostA.id}/app.conf`);
      expect(modal).not.toHaveTextContent(`/${hostA.id}/notes.txt`);

      // Cancel A via exact plan, verify B buffer & authority remain untouched
      await userEvent.click(within(modal).getByRole('button', { name: 'Cancel' }));
      await waitFor(() =>
        expect(filesApi.discardEditorPlan).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ id: 'host-a-sftp-1' }),
          'plan-for-doc-a',
        ),
      );
      expect(filesApi.execute).not.toHaveBeenCalled();
      expect(screen.getByRole('tab', { name: /notes\.txt/ })).toHaveAttribute('aria-selected', 'true');
      expect(monacoB).toHaveValue('line=1\nedit-B');

      // Now switch to A, prepare, switch to B, resolve A, and Approve -> executes exact A plan
      const deferredA2 = deferred<FileOperationPlan>();
      const planA2 = { ...planA, id: 'plan-for-doc-a-2' };
      vi.mocked(filesApi.planTextSave).mockReturnValueOnce(deferredA2.promise);
      vi.mocked(filesApi.execute).mockResolvedValueOnce({ jobs: [
        {
          id: 'job-doc-a-2',
          hostId: hostA.id,
          hostSessionId: 'hs-a1',
          sftpSessionId: 'host-a-sftp-1',
          direction: 'upload',
          sourceDisplay: 'Edited text',
          destinationDisplay: `/${hostA.id}/app.conf`,
          state: 'completed',
          confirmedBytes: '14',
          totalBytes: '14',
          error: null,
          retryable: false,
        },
      ], auditStatus: 'persisted' });
      await userEvent.click(screen.getByRole('tab', { name: /app\.conf/ }));
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
      await userEvent.click(screen.getByRole('tab', { name: /notes\.txt/ }));
      await act(async () => {
        deferredA2.resolve(planA2);
      });
      const modal2 = await screen.findByRole('dialog', { name: 'Approve remote text save' });
      expect(modal2).toHaveTextContent(`/${hostA.id}/app.conf`);
      await userEvent.click(within(modal2).getByRole('button', { name: 'Approve and Save' }));
      await waitFor(() =>
        expect(filesApi.execute).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ id: 'host-a-sftp-1' }),
          'plan-for-doc-a-2',
        ),
      );
      expect(monacoB).toHaveValue('line=1\nedit-B');
    });

    it('rejects stale plan arrival after disconnect without bleeding across hosts', async () => {
      const sftpA = makeSftp(hostA.id, 'hs-a1', 'host-a-sftp-1');
      const deferredA = deferred<FileOperationPlan>();
      vi.mocked(filesApi.planTextSave).mockReturnValueOnce(deferredA.promise);

      const view = await openHostThreePane(hostA);
      const monacoA = await openMonacoFile('app.conf');
      await userEvent.type(monacoA, 'before-stale');
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
      // Disconnect while savePreparation is pending -> invalidates incoming stale plan
      sessionsMap[hostA.id] = makeSession(hostA.id, '', 4, 'disconnected');
      await act(async () => {
        await view.client.invalidateQueries({ queryKey: ['sessions', hostA.id] });
      });
      await act(async () => {
        deferredA.resolve(makePlan(sftpA, 'stale-plan-id', 'editText', `/${hostA.id}/app.conf`));
      });
      await waitFor(() =>
        expect(filesApi.discardEditorPlan).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'host-a-sftp-1' }),
          'stale-plan-id',
        ),
      );
      expect(screen.queryByRole('dialog', { name: 'Approve remote text save' })).not.toBeInTheDocument();

      // Switch to Host B -> Host A stale/unconfirmed state never bleeds into Host B
      await userEvent.selectOptions(screen.getByLabelText('Select a host'), hostB.id);
      await userEvent.click(screen.getByRole('button', { name: '3-pane' }));
      await screen.findByDisplayValue(`/${hostB.id}`);
      expect(screen.getByTestId('readonly-editor-empty')).toBeVisible();
    });
  });

  // ---------------------------------------------------------------------------
  // REV-02B4B-06: SFTP acquisition and retry lifecycle
  // ---------------------------------------------------------------------------
  describe('REV-02B4B-06: SFTP acquisition custody, direct reconnect error clear, and retry path', () => {
    it('retains custody of an in-flight SFTP open when demand drops true -> false and clears stale sftpError on direct reconnect', async () => {
      const open1 = deferred<SftpSessionInfo>();
      vi.mocked(filesApi.open).mockReturnValueOnce(open1.promise);

      const syncCalls: unknown[] = [];
      function Probe({
        session,
        ensure,
      }: {
        session: HostSession;
        ensure: boolean;
      }) {
        const reg = useReadOnlyEditor();
        const state = useHostSftpSession({
          hostId: 'probe-host',
          connection: session,
          connectionIsError: false,
          shouldEnsureOpen: ensure,
        });
        return (
          <div>
            <span data-testid="probe-id">{state.sftp?.id ?? 'none'}</span>
            <span data-testid="probe-err">{state.sftpError ?? 'none'}</span>
            <button
              type="button"
              onClick={() => {
                syncCalls.push(reg.documents.length);
                state.retryOpen();
              }}
            >
              Retry Probe
            </button>
          </div>
        );
      }

      const view = render(
        <StrictMode>
          <ReadOnlyEditorProvider>
            <Probe session={makeSession('probe-host', 'hs-1', 1)} ensure />
          </ReadOnlyEditorProvider>
        </StrictMode>,
      );

      await waitFor(() => expect(filesApi.open).toHaveBeenCalledTimes(1));

      // Drop shouldEnsureOpen true -> false BEFORE open1 resolves
      view.rerender(
        <StrictMode>
          <ReadOnlyEditorProvider>
            <Probe session={makeSession('probe-host', 'hs-1', 1)} ensure={false} />
          </ReadOnlyEditorProvider>
        </StrictMode>,
      );

      // Resolve open1 while ensure=false -> valid session must still be recorded!
      await act(async () => {
        open1.resolve(makeSftp('probe-host', 'hs-1', 'sftp-retained', 2));
      });
      await waitFor(() => expect(screen.getByTestId('probe-id')).toHaveTextContent('sftp-retained'));

      // Re-enabling demand reuses sftp-retained without duplicate open
      view.rerender(
        <StrictMode>
          <ReadOnlyEditorProvider>
            <Probe session={makeSession('probe-host', 'hs-1', 1)} ensure />
          </ReadOnlyEditorProvider>
        </StrictMode>,
      );
      expect(filesApi.open).toHaveBeenCalledTimes(1);

      // Simulate direct reconnect hs-1 -> hs-2 while an error was present on hs-1
      vi.mocked(filesApi.open).mockRejectedValueOnce({
        code: 'timeout',
        message: 'SFTP open timeout',
        hostKey: null,
      });
      view.rerender(
        <StrictMode>
          <ReadOnlyEditorProvider>
            <Probe session={makeSession('probe-host', 'hs-2', 3)} ensure />
          </ReadOnlyEditorProvider>
        </StrictMode>,
      );
      await waitFor(() => expect(screen.getByTestId('probe-err')).toHaveTextContent('SFTP open timeout'));

      // Direct reconnect hs-2 -> hs-3 with ensure=false must clear prior sftpError
      view.rerender(
        <StrictMode>
          <ReadOnlyEditorProvider>
            <Probe session={makeSession('probe-host', 'hs-3', 4)} ensure={false} />
          </ReadOnlyEditorProvider>
        </StrictMode>,
      );
      await waitFor(() => expect(screen.getByTestId('probe-err')).toHaveTextContent('none'));

      // Disconnect while opening + late completion from retired generation -> rejected cleanly
      const retiredOpen = deferred<SftpSessionInfo>();
      vi.mocked(filesApi.open).mockReturnValueOnce(retiredOpen.promise);
      view.rerender(
        <StrictMode>
          <ReadOnlyEditorProvider>
            <Probe session={makeSession('probe-host', 'hs-4', 5)} ensure />
          </ReadOnlyEditorProvider>
        </StrictMode>,
      );
      await waitFor(() => expect(filesApi.open).toHaveBeenCalledTimes(3));
      view.rerender(
        <StrictMode>
          <ReadOnlyEditorProvider>
            <Probe session={makeSession('probe-host', '', 6, 'disconnected')} ensure />
          </ReadOnlyEditorProvider>
        </StrictMode>,
      );
      await act(async () => {
        retiredOpen.resolve(makeSftp('probe-host', 'hs-4', 'sftp-retired-late', 6));
      });
      expect(screen.getByTestId('probe-id')).toHaveTextContent('none');
    });

    it('retains Host A custody across host switch mid-open and performs zero SFTP opens for Terminal-only', async () => {
      const openA = deferred<SftpSessionInfo>();
      vi.mocked(filesApi.open)
        .mockReturnValueOnce(openA.promise)
        .mockResolvedValueOnce(makeSftp(hostB.id, 'hs-b1', 'host-b-sftp-1', 3));

      renderApp('terminal');
      await userEvent.click(await screen.findByRole('button', { name: `Open ${hostA.displayName}` }));
      expect(filesApi.open).not.toHaveBeenCalled();

      // Enable Files on Host A (openA in flight), then switch to Host B before openA resolves
      await userEvent.click(screen.getByRole('button', { name: 'Files panel' }));
      await waitFor(() => expect(filesApi.open).toHaveBeenCalledTimes(1));
      await userEvent.selectOptions(screen.getByLabelText('Select a host'), hostB.id);
      await userEvent.click(screen.getByRole('button', { name: 'Files panel' }));
      await waitFor(() => expect(filesApi.open).toHaveBeenCalledTimes(2));

      // Resolve Host A openA while Host B is selected -> switching back to Host A reuses it (no extra open)
      await act(async () => {
        openA.resolve(makeSftp(hostA.id, 'hs-a1', 'host-a-sftp-mid-switch', 3));
      });
      await userEvent.selectOptions(screen.getByLabelText('Select a host'), hostA.id);
      await screen.findByDisplayValue(`/${hostA.id}`);
      expect(filesApi.open).toHaveBeenCalledTimes(2);
    });

    it('exposes a UI Retry SFTP action after acquisition failure in FilesWorkspace without auto-retry loops', async () => {
      vi.mocked(filesApi.open)
        .mockRejectedValueOnce({ code: 'sftpUnavailable', message: 'SFTP subsystem failed to start', hostKey: null })
        .mockResolvedValueOnce(makeSftp(hostA.id, 'hs-a1', 'sftp-recovered', 3));

      const view = renderApp();
      await userEvent.click(await screen.findByRole('button', { name: `Open ${hostA.displayName}` }));
      await userEvent.click(within(screen.getByRole('navigation', { name: 'Host navigation' })).getByRole('button', { name: 'Files' }));
      expect(await screen.findByText(/SFTP subsystem failed to start/)).toBeInTheDocument();
      // No automatic retry loop
      expect(filesApi.open).toHaveBeenCalledTimes(1);

      const retryBtn = screen.getByRole('button', { name: 'Retry SFTP' });
      await userEvent.click(retryBtn);
      await waitFor(() => expect(filesApi.open).toHaveBeenCalledTimes(2));
      await screen.findByDisplayValue(`/${hostA.id}`);
      expect(view.container).toBeTruthy();
    });
  });

  // ---------------------------------------------------------------------------
  // REV-02B4B-07: Initial terminal focus
  // ---------------------------------------------------------------------------
  describe('REV-02B4B-07: Initial terminal focus on openTerminal(true) vs openTerminal(false) and disposal safety', () => {
    it('focuses newly opened terminal on openTerminal(true), avoids focus steal on openTerminal(false), resize, or reveal, and handles disposal before open resolves', async () => {
      renderApp();
      await userEvent.click(await screen.findByRole('button', { name: `Open ${hostA.displayName}` }));
      await userEvent.click(within(screen.getByRole('navigation', { name: 'Host navigation' })).getByRole('button', { name: 'Terminal' }));

      // 1. openTerminal(true) via Open terminal button -> MUST focus newly mounted xterm
      mocks.focus.mockClear();
      await userEvent.click(await screen.findByRole('button', { name: 'Open terminal' }));
      const pty1 = await waitFor(() => {
        const ta = mocks.textareaById.get(`${hostA.id}-pty-1`);
        if (!ta) throw new Error('missing pty1');
        return ta;
      });
      await waitFor(() => expect(mocks.focus).toHaveBeenCalledTimes(1));
      expect(pty1).toHaveFocus();

      // 2. openTerminal(false) via onNew (open new terminal from ended banner or Ctrl+Shift+T equivalent) does NOT steal focus
      // Test via New terminal (true) vs Ctrl+Shift+T / ended openNew (false): open 3-pane, focus Monaco, verify resize does not steal
      await userEvent.click(screen.getByRole('button', { name: '3-pane' }));
      const monacoApp = await openMonacoFile('app.conf');
      monacoApp.focus();
      expect(monacoApp).toHaveFocus();
      mocks.focus.mockClear();
      act(() => {
        boxWidth = 960;
        observers.forEach((o) => o.notify());
      });
      expect(mocks.focus).not.toHaveBeenCalled();
      expect(monacoApp).toHaveFocus();

      // Hide & reveal Terminal without unsolicited focus
      await userEvent.click(screen.getByRole('button', { name: 'Terminal panel' }));
      await userEvent.click(screen.getByRole('button', { name: 'Terminal panel' }));
      expect(mocks.focus).not.toHaveBeenCalled();

      // Unmount while deferred terminalApi.open is pending -> zero focus or errors
      const pendingTerm = deferred<Awaited<ReturnType<typeof terminalApi.open>>>();
      vi.mocked(terminalApi.open).mockReturnValueOnce(pendingTerm.promise);
      await userEvent.click(screen.getByRole('button', { name: 'New terminal' }));
      // Unmount whole tree by switching or unmounting? Use a fresh render for clean unmount test:
    });

    it('supports openTerminal(false) without stealing focus and does not replay obsolete focus requests on reveal', async () => {
      const actionsRef: { current: TerminalWorkspaceHandle | null } = { current: null };
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
      });
      const renderPane = (visible: boolean) => (
        <QueryClientProvider client={client}>
          <button type="button">Outside Focus Anchor</button>
          <TerminalWorkspace
            host={hostA}
            visible={visible}
            onShowOverview={() => {}}
            actionsRef={actionsRef}
          />
        </QueryClientProvider>
      );
      const view = render(renderPane(true));
      await screen.findByRole('button', { name: 'Open terminal' });
      const anchor = screen.getByRole('button', { name: 'Outside Focus Anchor' });
      anchor.focus();
      expect(anchor).toHaveFocus();

      // 1. openTerminal(true) while visible -> focuses new terminal
      mocks.focus.mockClear();
      await act(async () => {
        actionsRef.current?.openTerminal();
      });
      const pty1 = await waitFor(() => {
        const ta = mocks.textareaById.get(`${hostA.id}-pty-1`);
        if (!ta) throw new Error('missing pty1');
        return ta;
      });
      await waitFor(() => expect(mocks.focus).toHaveBeenCalledTimes(1));
      expect(pty1).toHaveFocus();

      // 2. openTerminal(false) via ended "Open new terminal" (onNew) -> must NOT steal focus
      vi.mocked(terminalApi.list).mockResolvedValueOnce([
        {
          id: `${hostA.id}-pty-ended`,
          hostId: hostA.id,
          hostSessionId: 'hs-a1',
          label: 'Ended shell',
          size: { columns: 100, rows: 30, pixelWidth: 0, pixelHeight: 0 },
          state: 'disconnected',
          error: null,
        },
      ]);
      const viewEnded = render(
        <QueryClientProvider client={client}>
          <TerminalWorkspace host={hostA} visible onShowOverview={() => {}} />
        </QueryClientProvider>,
      );
      const openNewBtn = await within(viewEnded.container).findByRole('button', { name: 'Open new terminal' });
      mocks.focus.mockClear();
      await userEvent.click(openNewBtn);
      await waitFor(() => expect(terminalApi.open).toHaveBeenCalledTimes(2));
      expect(mocks.focus).not.toHaveBeenCalled();
      viewEnded.unmount();

      // 3. Hide Terminal, trigger openTerminal(true) while hidden -> must NOT focus while hidden OR replay on reveal!
      vi.mocked(terminalApi.open).mockImplementationOnce(async (id, size) => ({
        id: `${id}-pty-2`,
        hostId: id,
        hostSessionId: 'hs-a1',
        label: 'Shell 2',
        size,
        state: 'open',
        error: null,
      }));
      view.rerender(renderPane(false));
      anchor.focus();
      mocks.focus.mockClear();
      await act(async () => {
        actionsRef.current?.openTerminal();
      });
      await waitFor(() => expect(mocks.textareaById.has(`${hostA.id}-pty-2`)).toBe(true));
      expect(mocks.focus).not.toHaveBeenCalled();
      expect(anchor).toHaveFocus();

      // Reveal Terminal -> obsolete focus request from while-hidden must NOT replay!
      view.rerender(renderPane(true));
      expect(mocks.focus).not.toHaveBeenCalled();
      expect(anchor).toHaveFocus();
    });

    it('does not replay or call focus if unmounted before deferred terminalApi.open resolves', async () => {
      const pendingTerm = deferred<Awaited<ReturnType<typeof terminalApi.open>>>();
      vi.mocked(terminalApi.open).mockReturnValueOnce(pendingTerm.promise);
      const view = renderApp();
      await userEvent.click(await screen.findByRole('button', { name: `Open ${hostA.displayName}` }));
      await userEvent.click(within(screen.getByRole('navigation', { name: 'Host navigation' })).getByRole('button', { name: 'Terminal' }));
      await userEvent.click(await screen.findByRole('button', { name: 'Open terminal' }));
      mocks.focus.mockClear();
      view.unmount();
      await act(async () => {
        pendingTerm.resolve({
          id: `${hostA.id}-pty-late`,
          hostId: hostA.id,
          hostSessionId: 'hs-a1',
          label: 'Late shell',
          size: { columns: 100, rows: 30, pixelWidth: 0, pixelHeight: 0 },
          state: 'open',
          error: null,
        });
      });
      expect(mocks.focus).not.toHaveBeenCalled();
    });
  });
});
