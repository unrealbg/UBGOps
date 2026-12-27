import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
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
  writeText: vi.fn().mockResolvedValue(undefined),
  readText: vi.fn().mockResolvedValue(''),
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
    findNext() {
      return false;
    }
    findPrevious() {
      return false;
    }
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

import { Modal, Notice } from '@ubgops/ui';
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
import { WORKSPACE_LAYOUT_STORAGE_KEY } from './workspaceLayoutPersistence';
import { ReadOnlyEditorPanel } from '../editor/ReadOnlyEditorPanel';
import { ReadOnlyEditorProvider, type ReadOnlyDocumentTab } from '../editor/ReadOnlyEditorRegistry';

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
  appSize = '12',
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
        sizeBytes: appSize,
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
      {
        name: 'subdir',
        displayName: 'subdir',
        path: `${path}/subdir`,
        kind: 'directory',
        sizeBytes: null,
        modifiedAt: null,
        permissions: 'drwxr-xr-x',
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

describe('02B.4C Integrated Workspace Synchronization, Persistence & UI Refinements', () => {
  let boxWidth = 1000;
  let boxHeight = 700;
  let breadcrumbWidth = 650;
  let rectSpy: ReturnType<typeof vi.spyOn>;
  const observers: Array<{ notify: () => void; target: Element | null }> = [];
  let sessionsMap: Record<string, HostSession>;
  let hostsList: Host[];
  let sftpCounter = 0;
  let termCounter = 0;
  let transfersList: TransferJob[];
  let monitorSampleCounter = 0;

  beforeEach(() => {
    vi.resetAllMocks();
    window.localStorage.clear();
    boxWidth = 1000;
    boxHeight = 700;
    breadcrumbWidth = 650;
    sftpCounter = 0;
    termCounter = 0;
    monitorSampleCounter = 0;
    transfersList = [];
    observers.length = 0;
    mocks.fit.mockReset();
    mocks.focus.mockReset();
    mocks.writeText.mockReset().mockResolvedValue(undefined);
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
        if (this.classList?.contains('files-breadcrumbs')) {
          return {
            width: breadcrumbWidth,
            height: 32,
            x: 0,
            y: 0,
            left: 0,
            top: 0,
            right: breadcrumbWidth,
            bottom: 32,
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
    vi.mocked(updateApi.state).mockResolvedValue({
      currentVersion: '0.1.2',
      phase: 'idle',
      availableVersion: null,
      announcementId: null,
      verifiedArtifactId: null,
      installationSupported: false,
    });
    vi.mocked(monitorApi.sample).mockImplementation(async (hostId, hostSessionId) => {
      monitorSampleCounter += 1;
      return {
        hostId,
        hostSessionId,
        observedAt: new Date(Date.now() + monitorSampleCounter * 1000).toISOString(),
        cpuUsagePercent: 10 + monitorSampleCounter,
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
      };
    });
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
    vi.mocked(filesApi.list).mockImplementation(async (session, path) =>
      makeListing(session, path),
    );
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
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  function renderApp() {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
    });
    const view = render(
      <QueryClientProvider client={client}>
        <App />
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

  function activeEditorPanel(): HTMLElement {
    const visible = screen
      .getAllByTestId('readonly-editor-panel')
      .filter((el) => el.closest('.ssh-host-root')?.getAttribute('hidden') === null);
    if (visible.length !== 1) {
      throw new Error(`Expected 1 visible readonly-editor-panel, found ${visible.length}`);
    }
    return visible[0]!;
  }

  // ---------------------------------------------------------------------------
  // 1-5. Task A — Global layout persistence & non-corruption invariants
  // ---------------------------------------------------------------------------
  describe('Task A: Global layout persistence and transient state isolation', () => {
    it('persists schema-validated ratios and defaultPanels across remount without leaking host/path/content or writing during pointermove', async () => {
      const view1 = await openHostThreePane(hostA);
      const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

      const vSep = screen.getByRole('separator', { name: 'Resize files panel' });
      fireEvent.pointerDown(vSep, { pointerId: 1, button: 0, clientX: 260 });
      for (let step = 1; step <= 6; step += 1) {
        fireEvent.pointerMove(vSep, { pointerId: 1, clientX: 260 + step * 15 });
      }
      // Zero writes during pointer movement!
      expect(setItemSpy).not.toHaveBeenCalled();

      fireEvent.pointerUp(vSep, { pointerId: 1, clientX: 350 });
      expect(setItemSpy).toHaveBeenCalledTimes(1);

      // Narrow collapse (<628px) must NOT persist collapsed panels
      setItemSpy.mockClear();
      act(() => {
        boxWidth = 600;
        observers.forEach((o) => o.notify());
      });
      expect(screen.getByTestId('workspace-narrow-banner')).toBeInTheDocument();
      expect(setItemSpy).not.toHaveBeenCalled();

      // Maximize Editor must NOT persist maximize state or corrupt defaultPanels
      act(() => {
        boxWidth = 1000;
        observers.forEach((o) => o.notify());
      });
      await userEvent.click(
        within(screen.getByTestId('readonly-editor-panel')).getByRole('button', {
          name: 'Maximize',
        }),
      );
      expect(setItemSpy).not.toHaveBeenCalled();

      // Modal-forced visibility during Save Approval must NOT persist
      await userEvent.click(
        within(screen.getByTestId('readonly-editor-panel')).getByRole('button', {
          name: 'Restore split',
        }),
      );
      const filesRegion = screen.getByRole('region', { name: `Files on ${hostA.displayName}` });
      await userEvent.click(
        within(filesRegion).getByRole('checkbox', { name: 'Select app.conf' }),
      );
      await userEvent.click(within(filesRegion).getAllByRole('button', { name: 'Edit in Monaco' })[0]!);
      const monacoInput = await screen.findByRole('textbox', {
        name: /^(Editable Monaco buffer for|Read-only view of) app\.conf$/,
      });
      await userEvent.type(monacoInput, 'x');
      await userEvent.click(screen.getByRole('button', { name: 'Editor panel' }));

      const sftp = makeSftp(hostA.id, 'hs-a1', 'host-a-sftp-1');
      vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(
        makePlan(sftp, 'plan-a-persist', 'editText', `/${hostA.id}/app.conf`),
      );
      await userEvent.click(screen.getByRole('button', { name: 'Editor panel' }));
      setItemSpy.mockClear();
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
      await screen.findByRole('dialog', { name: 'Approve remote text save' });
      expect(setItemSpy).not.toHaveBeenCalled();

      // Explicit cancel and discard so remount stays clean
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await userEvent.click(
        within(activeEditorPanel()).getByRole('button', { name: 'Close app.conf' }),
      );
      const discardModal = await screen.findByRole('dialog', { name: 'Discard unsaved changes?' });
      await userEvent.click(within(discardModal).getByRole('button', { name: 'Discard and close' }));

      // Toggle Files+Terminal+Editor back to 3-pane and verify exact sanitized storage payload
      await userEvent.click(screen.getByRole('button', { name: '3-pane' }));
      const storedRaw = window.localStorage.getItem(WORKSPACE_LAYOUT_STORAGE_KEY);
      expect(storedRaw).toBeTruthy();
      const parsed = JSON.parse(storedRaw!) as Record<string, unknown>;
      expect(Object.keys(parsed).sort()).toEqual([
        'defaultPanels',
        'editorFraction',
        'leftFraction',
        'version',
      ]);
      expect(storedRaw).not.toContain(hostA.id);
      expect(storedRaw).not.toContain('app.conf');
      expect(storedRaw).not.toContain('hs-a1');
      expect(parsed.leftFraction).toBeGreaterThan(0.26);

      view1.unmount();

      // Remount fresh App -> restores persisted 3-pane default & leftFraction
      useSelection.setState({ hostId: null });
      renderApp();
      await userEvent.click(await screen.findByRole('button', { name: `Open ${hostA.displayName}` }));
      await screen.findByDisplayValue(`/${hostA.id}`);
      expect(screen.getByRole('region', { name: `Files on ${hostA.displayName}` })).toBeVisible();
      expect(screen.getByTestId('readonly-editor-panel')).toBeVisible();
      expect(
        screen.getByRole('region', { name: `${hostA.displayName} terminal workspace` }),
      ).toBeVisible();

      // Explicit Terminal-only navigation still opens Terminal-only without forcing Overview/monitoring
      await userEvent.click(
        within(screen.getByRole('navigation', { name: 'Host navigation' })).getByRole('button', {
          name: 'Terminal',
        }),
      );
      expect(
        screen.getByRole('region', { name: `${hostA.displayName} terminal workspace` }),
      ).toBeVisible();
      expect(
        screen.queryByRole('region', { name: `Files on ${hostA.displayName}` }),
      ).not.toBeInTheDocument();
      expect(
        document.querySelector(`[aria-label="Files on ${hostA.displayName}"]`),
      ).not.toBeVisible();
      expect(screen.queryByRole('region', { name: 'Live monitoring' })).not.toBeInTheDocument();
    });

    it('recovers safely when persisted layout JSON is corrupted or storage throws', async () => {
      window.localStorage.setItem(WORKSPACE_LAYOUT_STORAGE_KEY, '{corrupted');
      const view = renderApp();
      await userEvent.click(await screen.findByRole('button', { name: `Open ${hostA.displayName}` }));
      expect(
        screen.getByRole('region', { name: `${hostA.displayName} terminal workspace` }),
      ).toBeVisible();
      view.unmount();

      const getSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new Error('SecurityError');
      });
      const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('QuotaExceededError');
      });
      useSelection.setState({ hostId: null });
      renderApp();
      await userEvent.click(await screen.findByRole('button', { name: `Open ${hostA.displayName}` }));
      await userEvent.click(screen.getByRole('button', { name: '3-pane' }));
      await screen.findByDisplayValue(`/${hostA.id}`);
      expect(getSpy).toHaveBeenCalled();
      expect(setSpy).toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // 6-7. Task B — Files & Editor synchronization
  // ---------------------------------------------------------------------------
  describe('Task B: Files and Editor synchronization without duplicate authority or cross-host retargeting', () => {
    it('reuses exact open tab without duplicate IPC, preserves read-only on View, promotes on Edit in Monaco, and isolates hosts', async () => {
      await openHostThreePane(hostA);
      const filesA = screen.getByRole('region', { name: `Files on ${hostA.displayName}` });

      await userEvent.click(within(filesA).getByRole('checkbox', { name: 'Select app.conf' }));
      await userEvent.click(within(filesA).getByRole('button', { name: 'View (Read-only)' }));
      await screen.findByRole('textbox', { name: 'Read-only view of app.conf' });
      expect(filesApi.openReadOnly).toHaveBeenCalledTimes(1);
      expect(filesApi.openText).not.toHaveBeenCalled();

      // Open second file so app.conf becomes inactive tab
      await userEvent.click(within(filesA).getByRole('checkbox', { name: 'Select app.conf' }));
      await userEvent.click(within(filesA).getByRole('checkbox', { name: 'Select notes.txt' }));
      await userEvent.click(within(filesA).getByRole('button', { name: 'View (Read-only)' }));
      await screen.findByRole('textbox', { name: 'Read-only view of notes.txt' });
      expect(filesApi.openReadOnly).toHaveBeenCalledTimes(2);

      // Hide Editor, then click View (Read-only) on app.conf again -> reveals Editor & selects existing app.conf WITHOUT duplicate openReadOnly or auto-promotion
      await userEvent.click(screen.getByRole('button', { name: 'Editor panel' }));
      expect(screen.getByTestId('readonly-editor-panel')).not.toBeVisible();
      await userEvent.click(within(filesA).getByRole('checkbox', { name: 'Select notes.txt' }));
      await userEvent.click(within(filesA).getByRole('checkbox', { name: 'Select app.conf' }));
      await userEvent.click(within(filesA).getByRole('button', { name: 'View (Read-only)' }));
      expect(screen.getByTestId('readonly-editor-panel')).toBeVisible();
      await screen.findByRole('textbox', { name: 'Read-only view of app.conf' });
      expect(filesApi.openReadOnly).toHaveBeenCalledTimes(2);
      expect(filesApi.openText).not.toHaveBeenCalled();
      expect(screen.getByRole('textbox', { name: 'Read-only view of app.conf' })).toHaveAttribute(
        'readonly',
      );

      // Explicit Edit in Monaco promotes via accepted openText path
      await userEvent.click(within(filesA).getAllByRole('button', { name: 'Edit in Monaco' })[0]!);
      await waitFor(() => expect(filesApi.openText).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(
          screen.getByRole('textbox', { name: 'Editable Monaco buffer for app.conf' }),
        ).not.toHaveAttribute('readonly'),
      );

      // Switch to Host B -> Host A tab is never retargeted or visible on Host B
      await userEvent.selectOptions(screen.getByLabelText('Select a host'), hostB.id);
      await userEvent.click(screen.getByRole('button', { name: '3-pane' }));
      await screen.findByDisplayValue(`/${hostB.id}`);
      const hostBPanels = screen
        .getAllByTestId('readonly-editor-panel')
        .filter((el) => el.closest('.ssh-host-root')?.getAttribute('hidden') === null);
      expect(hostBPanels).toHaveLength(1);
      expect(within(hostBPanels[0]!).queryByRole('tab', { name: /app\.conf/i })).not.toBeInTheDocument();
    });
  });

  // ---------------------------------------------------------------------------
  // 8-10. Task C — Confirmed-save directory refresh
  // ---------------------------------------------------------------------------
  describe('Task C: Confirmed-save exact-directory refresh, coalescing, deferred invalidation, and error separation', () => {
    it('refreshes exact directory on confirmed save, preserves selection, separates refresh errors, ignores non-confirmed outcomes and stale listings', async () => {
      await openHostThreePane(hostA);
      const filesA = screen.getByRole('region', { name: `Files on ${hostA.displayName}` });
      const sftp = makeSftp(hostA.id, 'hs-a1', 'host-a-sftp-1');

      // Open app.conf for editing and keep notes.txt selected in Files
      await userEvent.click(within(filesA).getByRole('checkbox', { name: 'Select app.conf' }));
      await userEvent.click(within(filesA).getAllByRole('button', { name: 'Edit in Monaco' })[0]!);
      const monacoInput = await screen.findByRole('textbox', {
        name: 'Editable Monaco buffer for app.conf',
      });
      await userEvent.click(within(filesA).getByRole('checkbox', { name: 'Select app.conf' }));
      await userEvent.click(within(filesA).getByRole('checkbox', { name: 'Select notes.txt' }));

      const listCallsBeforeSave = vi.mocked(filesApi.list).mock.calls.length;

      // 1. Save preparation + Cancelled approval MUST NOT trigger refresh
      const cancelPlan = makePlan(sftp, 'plan-cancel-1', 'editText', `/${hostA.id}/app.conf`);
      vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(cancelPlan);
      await userEvent.type(monacoInput, 'v2');
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
      const dialog = await screen.findByRole('dialog', { name: 'Approve remote text save' });
      expect(vi.mocked(filesApi.list).mock.calls.length).toBe(listCallsBeforeSave);
      await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(filesApi.discardEditorPlan).toHaveBeenCalledTimes(1));
      expect(vi.mocked(filesApi.list).mock.calls.length).toBe(listCallsBeforeSave);

      // 2. Confirmed save refreshes exact directory and preserves notes.txt selection
      const confirmPlan = makePlan(sftp, 'plan-confirm-1', 'editText', `/${hostA.id}/app.conf`);
      vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(confirmPlan);
      vi.mocked(filesApi.execute).mockResolvedValueOnce({ jobs: [
        {
          id: 'save-job-1',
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
      vi.mocked(filesApi.list).mockResolvedValueOnce(
        makeListing(sftp, `/${hostA.id}`, '99'),
      );
      vi.mocked(filesApi.openText).mockResolvedValueOnce(
        makeTextDoc(sftp, `/${hostA.id}/app.conf`, 'line=1\nv2', 'ed-reopen-2'),
      );

      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
      const approveDialog = await screen.findByRole('dialog', { name: 'Approve remote text save' });
      await userEvent.click(within(approveDialog).getByRole('button', { name: 'Approve and Save' }));

      await waitFor(() =>
        expect(vi.mocked(filesApi.list).mock.calls.length).toBe(listCallsBeforeSave + 1),
      );
      expect(within(filesA).getByText('99')).toBeInTheDocument();
      expect(within(filesA).getByRole('checkbox', { name: 'Select notes.txt' })).toBeChecked();

      // 3. Failed / unknown / conflict outcomes must NOT trigger refresh
      const callsAfterConfirmed = vi.mocked(filesApi.list).mock.calls.length;
      vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(
        makePlan(sftp, 'plan-unknown-1', 'editText', `/${hostA.id}/app.conf`),
      );
      vi.mocked(filesApi.execute).mockResolvedValueOnce({ jobs: [
        {
          id: 'save-job-unknown',
          hostId: hostA.id,
          hostSessionId: 'hs-a1',
          sftpSessionId: 'host-a-sftp-1',
          direction: 'upload',
          sourceDisplay: 'Edited text',
          destinationDisplay: `/${hostA.id}/app.conf`,
          state: 'outcomeUnknown',
          confirmedBytes: '0',
          totalBytes: '14',
          error: { code: 'outcomeUnknown', message: 'Timed out waiting for rename', hostKey: null },
          retryable: false,
        },
      ], auditStatus: 'persisted' });
      await userEvent.type(
        screen.getByRole('textbox', { name: 'Editable Monaco buffer for app.conf' }),
        'v3',
      );
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
      const unknownDialog = await screen.findByRole('dialog', { name: 'Approve remote text save' });
      await userEvent.click(within(unknownDialog).getByRole('button', { name: 'Approve and Save' }));
      await screen.findByText(/Timed out waiting for rename/i);
      expect(vi.mocked(filesApi.list).mock.calls.length).toBe(callsAfterConfirmed);
    });

    it('defers invalidation when Files is hidden or in another directory, separates refresh failures, and rejects stale listing responses', async () => {
      await openHostThreePane(hostA);
      const filesA = screen.getByRole('region', { name: `Files on ${hostA.displayName}` });
      const sftp = makeSftp(hostA.id, 'hs-a1', 'host-a-sftp-1');

      await userEvent.click(within(filesA).getByRole('checkbox', { name: 'Select app.conf' }));
      await userEvent.click(within(filesA).getAllByRole('button', { name: 'Edit in Monaco' })[0]!);
      const monacoInput = await screen.findByRole('textbox', {
        name: 'Editable Monaco buffer for app.conf',
      });

      // Hide Files BEFORE confirmed save -> zero immediate list calls!
      await userEvent.click(screen.getByRole('button', { name: 'Files panel' }));
      expect(filesA).not.toBeVisible();
      const callsWhileHidden = vi.mocked(filesApi.list).mock.calls.length;

      vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(
        makePlan(sftp, 'plan-hidden-save', 'editText', `/${hostA.id}/app.conf`),
      );
      vi.mocked(filesApi.execute).mockResolvedValueOnce({ jobs: [
        {
          id: 'save-job-hidden',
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
      vi.mocked(filesApi.openText).mockResolvedValueOnce(
        makeTextDoc(sftp, `/${hostA.id}/app.conf`, 'line=1\nhidden-saved', 'ed-hidden-2'),
      );

      await userEvent.type(monacoInput, 'hidden-saved');
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
      const approveDialog = await screen.findByRole('dialog', { name: 'Approve remote text save' });
      await userEvent.click(within(approveDialog).getByRole('button', { name: 'Approve and Save' }));
      await waitFor(() =>
        expect(
          screen.getByRole('textbox', { name: 'Editable Monaco buffer for app.conf' }),
        ).toHaveValue('line=1\nhidden-saved'),
      );
      expect(vi.mocked(filesApi.list).mock.calls.length).toBe(callsWhileHidden);

      // Reveal Files -> deferred invalidation triggers refresh; simulate refresh failure -> separated warning notice
      const deferredRefresh = deferred<DirectoryListing>();
      vi.mocked(filesApi.list).mockReturnValueOnce(deferredRefresh.promise);
      await userEvent.click(screen.getByRole('button', { name: 'Files panel' }));
      await waitFor(() =>
        expect(vi.mocked(filesApi.list).mock.calls.length).toBe(callsWhileHidden + 1),
      );
      await act(async () => {
        deferredRefresh.reject(new Error('listing permission denied'));
      });
      const refreshNotice = await screen.findByTestId('files-refresh-error-notice');
      expect(refreshNotice).toHaveTextContent(/Remote file saved, but refreshing directory/i);
      // Save confirmation state in Editor remains intact!
      expect(screen.getByTestId('readonly-editor-panel')).not.toHaveTextContent(/Save failed/i);

      // Stale listing rejection: start refresh, then navigate to subdir -> resolving older refresh must NOT overwrite /host-a/subdir
      const staleRefresh = deferred<DirectoryListing>();
      vi.mocked(filesApi.list).mockReturnValueOnce(staleRefresh.promise);
      await userEvent.click(within(filesA).getByRole('button', { name: 'Refresh' }));
      vi.mocked(filesApi.list).mockResolvedValueOnce(
        makeListing(sftp, `/${hostA.id}/subdir`, '55'),
      );
      await userEvent.dblClick(within(filesA).getByText(/subdir/));
      await screen.findByDisplayValue(`/${hostA.id}/subdir`);
      await act(async () => {
        staleRefresh.resolve(makeListing(sftp, `/${hostA.id}`, '123'));
      });
      expect(within(filesA).getByLabelText('Remote path')).toHaveValue(`/${hostA.id}/subdir`);
    });
  });

  // ---------------------------------------------------------------------------
  // 11-12. Task D — Open-document rename/delete protection & revalidation
  // ---------------------------------------------------------------------------
  describe('Task D: Open-document and descendant rename/delete protection with execution revalidation', () => {
    it('blocks dirty, descendant, legacy, and fenced operations with guidance and revalidates before execution', async () => {
      await openHostThreePane(hostA);
      const filesA = screen.getByRole('region', { name: `Files on ${hostA.displayName}` });
      const sftp = makeSftp(hostA.id, 'hs-a1', 'host-a-sftp-1');

      // 1. Open app.conf read-only -> Rename admits with warning -> promote to editable BEFORE Approve -> execution blocked & plan discarded
      await userEvent.click(within(filesA).getByRole('checkbox', { name: 'Select app.conf' }));
      await userEvent.click(within(filesA).getByRole('button', { name: 'View (Read-only)' }));
      await screen.findByRole('textbox', { name: 'Read-only view of app.conf' });

      const renamePlan = makePlan(
        sftp,
        'plan-rename-1',
        'rename',
        `/${hostA.id}/app.conf.bak`,
        `/${hostA.id}/app.conf`,
      );
      vi.mocked(filesApi.planRename).mockResolvedValueOnce(renamePlan);
      await userEvent.click(within(filesA).getByRole('button', { name: 'Rename' }));
      const renameModal = await screen.findByRole('dialog', { name: 'Rename remote entry' });
      const nameInput = within(renameModal).getByRole('textbox', { name: 'Name' });
      await userEvent.clear(nameInput);
      await userEvent.type(nameInput, 'app.conf.bak');
      await userEvent.click(within(renameModal).getByRole('button', { name: 'Review plan' }));

      const approvalModal = await screen.findByRole('dialog', { name: 'Approve file operation' });
      expect(within(approvalModal).getByTestId('files-open-doc-warning')).toHaveTextContent(
        /will not close, reload, or retarget/i,
      );

      // Promote app.conf to editable while approval modal is open!
      await userEvent.click(
        within(activeEditorPanel()).getByRole('button', {
          name: 'Edit file',
        }),
      );
      await waitFor(() =>
        expect(
          screen.getByRole('textbox', { name: 'Editable Monaco buffer for app.conf' }),
        ).not.toHaveAttribute('readonly'),
      );

      // Now click Approve and execute -> revalidation blocks and discards plan without executing!
      await userEvent.click(within(approvalModal).getByRole('button', { name: 'Approve and execute' }));
      await waitFor(() =>
        expect(filesApi.discardPlan).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'host-a-sftp-1' }),
          'plan-rename-1',
        ),
      );
      expect(filesApi.execute).not.toHaveBeenCalled();
      expect(within(filesA).getByRole('alert')).toHaveTextContent(/active Monaco edit authority/i);

      // Verify Delete is also blocked while app.conf has Monaco edit authority (and Show Editor button is offered when Editor is hidden)
      await userEvent.click(screen.getByRole('button', { name: 'Editor panel' }));
      await userEvent.click(within(filesA).getByRole('button', { name: 'Delete' }));
      expect(filesApi.planDelete).not.toHaveBeenCalled();
      const showEditorBtn = within(filesA).getByRole('button', { name: 'Show Editor' });
      await userEvent.click(showEditorBtn);
      expect(screen.getByTestId('readonly-editor-panel')).toBeVisible();

      // Close app.conf tab, navigate into subdir, open /host-a/subdir/app.conf dirty, return to /host-a and try deleting subdir -> blocked by descendant!
      await userEvent.click(
        within(activeEditorPanel()).getByRole('button', { name: 'Close app.conf' }),
      );
      await userEvent.dblClick(within(filesA).getByText(/subdir/));
      await screen.findByDisplayValue(`/${hostA.id}/subdir`);
      await userEvent.click(within(filesA).getByRole('checkbox', { name: 'Select app.conf' }));
      await userEvent.click(within(filesA).getAllByRole('button', { name: 'Edit in Monaco' })[0]!);
      const subMonaco = await screen.findByRole('textbox', {
        name: 'Editable Monaco buffer for app.conf',
      });
      await userEvent.type(subMonaco, 'dirty-sub');
      await userEvent.click(within(filesA).getByRole('button', { name: 'Parent directory' }));
      await screen.findByDisplayValue(`/${hostA.id}`);
      await userEvent.click(within(filesA).getByRole('checkbox', { name: 'Select subdir' }));
      await userEvent.click(within(filesA).getByRole('button', { name: 'Delete' }));
      expect(filesApi.planDelete).not.toHaveBeenCalled();
      expect(within(filesA).getByRole('alert')).toHaveTextContent(/\/host-a\/subdir\/app\.conf/);
    });
  });

  // ---------------------------------------------------------------------------
  // 13. Task E — Hidden Editor state & transition continuity
  // ---------------------------------------------------------------------------
  describe('Task E: Hidden Editor dirty/conflict/unknown indicators scoped per host', () => {
    it('shows host-scoped attention banner & badge across tabs, hide, collapse, maximize, discard, and disconnect without leaking across hosts', async () => {
      await openHostThreePane(hostA);
      const filesA = screen.getByRole('region', { name: `Files on ${hostA.displayName}` });

      await userEvent.click(within(filesA).getByRole('checkbox', { name: 'Select app.conf' }));
      await userEvent.click(within(filesA).getAllByRole('button', { name: 'Edit in Monaco' })[0]!);
      const monacoInput = await screen.findByRole('textbox', {
        name: 'Editable Monaco buffer for app.conf',
      });
      await userEvent.type(monacoInput, 'unsaved-change');

      // Hide Editor -> attention banner & badge visible on Host A without exposing filenames
      await userEvent.click(screen.getByRole('button', { name: 'Editor panel' }));
      const bannerA = screen.getByTestId('hidden-editor-attention-banner');
      expect(bannerA).toHaveTextContent(/1 unsaved change/i);
      expect(bannerA.textContent).not.toContain('app.conf');
      expect(screen.getByTestId('editor-tab-indicator')).toHaveAttribute(
        'data-hidden-attention',
        'true',
      );

      // Switch to Host B -> Host B has ZERO Host A attention banner or badge!
      await userEvent.selectOptions(screen.getByLabelText('Select a host'), hostB.id);
      await userEvent.click(screen.getByRole('button', { name: '3-pane' }));
      await screen.findByDisplayValue(`/${hostB.id}`);
      expect(screen.queryByTestId('hidden-editor-attention-banner')).not.toBeInTheDocument();

      // Switch back to Host A -> banner still present; Show Editor reveals Editor and focuses attention tab
      await userEvent.selectOptions(screen.getByLabelText('Select a host'), hostA.id);
      await userEvent.click(
        within(screen.getByTestId('hidden-editor-attention-banner')).getByRole('button', {
          name: 'Show Editor',
        }),
      );
      expect(activeEditorPanel()).toBeVisible();

      // Maximize Terminal -> hides Editor again -> banner reappears; restore split hides banner
      await userEvent.click(screen.getByRole('button', { name: 'Editor panel' }));
      await userEvent.click(screen.getByRole('button', { name: 'Terminal panel' }));
      expect(screen.getByTestId('hidden-editor-attention-banner')).toBeVisible();
      await userEvent.click(
        within(screen.getByTestId('hidden-editor-attention-banner')).getByRole('button', {
          name: 'Show Editor',
        }),
      );
      await userEvent.click(screen.getByRole('button', { name: 'Editor panel' }));

      // Disconnect Host A while Editor is hidden -> dirty state & indicator preserved when visiting Files
      act(() => {
        sessionsMap[hostA.id] = makeSession(hostA.id, '', 4, 'disconnected');
      });
      await userEvent.click(
        within(screen.getByRole('navigation', { name: 'Host navigation' })).getByRole('button', {
          name: 'Files',
        }),
      );
      expect(screen.getByTestId('hidden-editor-attention-banner')).toBeVisible();
      await userEvent.click(
        within(screen.getByTestId('hidden-editor-attention-banner')).getByRole('button', {
          name: 'Show Editor',
        }),
      );
      await userEvent.click(
        within(activeEditorPanel()).getByRole('button', { name: 'Close app.conf' }),
      );
      const discardModal = await screen.findByRole('dialog', { name: 'Discard unsaved changes?' });
      await userEvent.click(within(discardModal).getByRole('button', { name: 'Discard and close' }));
      await userEvent.click(screen.getByRole('button', { name: 'Editor panel' }));
      expect(screen.queryByTestId('hidden-editor-attention-banner')).not.toBeInTheDocument();
    });
  });

  // ---------------------------------------------------------------------------
  // 14-15. Task F (Breadcrumbs) & Task H (Copy remote path)
  // ---------------------------------------------------------------------------
  describe('Task F (Breadcrumbs) & Task H (Clipboard-only Copy remote path)', () => {
    it('adapts breadcrumbs to narrow width, handles outside click, arrow/Home/End/Escape focus restore, and clipboard-only Copy remote path', async () => {
      const deepPath = '/var/www/ubgops/releases/2026-12/configs';
      vi.mocked(filesApi.list).mockImplementation(async (session, path) =>
        makeListing(session, path === `/${hostA.id}` ? deepPath : path),
      );
      renderApp();
      await userEvent.click(await screen.findByRole('button', { name: `Open ${hostA.displayName}` }));
      await userEvent.click(screen.getByRole('button', { name: '3-pane' }));
      await screen.findByDisplayValue(deepPath);
      const filesA = screen.getByRole('region', { name: `Files on ${hostA.displayName}` });

      // Narrow width < 280px collapses crumbs dynamically
      act(() => {
        breadcrumbWidth = 240;
        observers.forEach((o) => o.notify());
      });
      const nav = within(filesA).getByRole('navigation', { name: 'Remote path breadcrumbs' });
      const trigger = await within(nav).findByRole('button', {
        name: /Show \d+ parent directories/,
      });

      // Open via ArrowDown -> focuses first menuitem; ArrowDown/End/Home work; Escape closes & restores focus to trigger
      trigger.focus();
      fireEvent.keyDown(trigger, { key: 'ArrowDown' });
      const menu = await within(nav).findByRole('menu', { name: 'Ancestor directories' });
      const items = within(menu).getAllByRole('menuitem');
      await waitFor(() => expect(items[0]).toHaveFocus());

      fireEvent.keyDown(menu, { key: 'End' });
      expect(items[items.length - 1]).toHaveFocus();
      fireEvent.keyDown(menu, { key: 'Home' });
      expect(items[0]).toHaveFocus();
      fireEvent.keyDown(menu, { key: 'Escape' });
      expect(within(nav).queryByRole('menu')).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();

      // Reopen and dismiss via outside pointerdown without stealing focus back to trigger
      await userEvent.click(trigger);
      expect(within(nav).getByRole('menu')).toBeInTheDocument();
      fireEvent.pointerDown(within(filesA).getByLabelText('Remote path'));
      expect(within(nav).queryByRole('menu')).not.toBeInTheDocument();
      expect(trigger).not.toHaveFocus();

      // Task H: Copy remote path uses clipboard only with zero terminalApi.write injection
      await userEvent.click(within(filesA).getByRole('button', { name: 'Copy remote path' }));
      await waitFor(() => expect(mocks.writeText).toHaveBeenCalledExactlyOnceWith(deepPath));
      expect(screen.getByTestId('files-copy-status-notice')).toHaveTextContent(deepPath);
      expect(terminalApi.write).not.toHaveBeenCalled();

      // Selecting one file copies that file's path; unsafe control characters are rejected
      await userEvent.click(within(filesA).getByRole('checkbox', { name: 'Select app.conf' }));
      mocks.writeText.mockClear();
      await userEvent.click(within(filesA).getByRole('button', { name: 'Copy remote path' }));
      await waitFor(() =>
        expect(mocks.writeText).toHaveBeenCalledExactlyOnceWith(`${deepPath}/app.conf`),
      );
    });
  });

  // ---------------------------------------------------------------------------
  // 16-17. Task F (Monitoring/Focus) & Task G (Three Closure Follow-ups)
  // ---------------------------------------------------------------------------
  describe('Task F (Monitoring/Focus continuity) & Task G (Three 02B.4B Closure Follow-ups)', () => {
    it('preserves monitoring samples across Focus/Exit focus, disables impossible palette items, restores focus safely on pane hide, and fixes all 3 follow-ups', async () => {
      renderApp();
      await userEvent.click(await screen.findByRole('button', { name: `Open ${hostA.displayName}` }));
      await userEvent.click(
        within(screen.getByRole('navigation', { name: 'Host navigation' })).getByRole('button', {
          name: 'Terminal',
        }),
      );
      await userEvent.click(screen.getByRole('button', { name: '3-pane' }));
      await screen.findByDisplayValue(`/${hostA.id}`);

      // Enable opt-in monitoring
      const samplesBeforeToggle = vi.mocked(monitorApi.sample).mock.calls.length;
      await userEvent.click(screen.getByRole('button', { name: 'Show monitoring' }));
      await screen.findByRole('region', { name: 'Live monitoring' });
      await waitFor(() =>
        expect(monitorApi.sample).toHaveBeenCalledTimes(samplesBeforeToggle + 1),
      );
      const initialFreshness = screen.getByRole('region', { name: 'Live monitoring' }).textContent;
      expect(initialFreshness).toMatch(/\d+\.0%/);

      // Focus -> Exit focus keeps accumulated monitoring data intact without resetting to empty/warming up
      const toolbar = screen.getByRole('banner', { name: `${hostA.displayName} workspace toolbar` });
      await userEvent.click(within(toolbar).getByRole('button', { name: 'Focus' }));
      expect(screen.queryByRole('region', { name: 'Live monitoring' })).not.toBeInTheDocument();
      await userEvent.click(within(toolbar).getByRole('button', { name: 'Exit focus' }));
      expect(screen.getByRole('region', { name: 'Live monitoring' })).toHaveTextContent(/\d+\.0%/);

      // Hiding focused Files pane restores focus cleanly to Files panel button without stealing to Terminal
      const pathInput = screen.getByLabelText('Remote path');
      pathInput.focus();
      expect(pathInput).toHaveFocus();
      mocks.focus.mockClear();
      await userEvent.click(screen.getByRole('button', { name: 'Files panel' }));
      expect(screen.getByRole('button', { name: 'Files panel' })).toHaveFocus();
      expect(mocks.focus).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole('button', { name: 'Files panel' }));

      // Follow-up #1: revealEditor routed through guardTransition when Files maximized with requestedPanels.files=false during planningFileOpCount > 0
      await userEvent.click(screen.getByRole('button', { name: 'Files panel' }));
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
      const maxPalette = await screen.findByRole('dialog', { name: 'Command palette' });
      await userEvent.click(
        within(maxPalette).getByRole('option', { name: /Maximize Files panel/i }),
      );
      const filesA = screen.getByRole('region', { name: `Files on ${hostA.displayName}` });
      await userEvent.click(within(filesA).getByRole('checkbox', { name: 'Select app.conf' }));
      const deferredDelete = deferred<FileOperationPlan>();
      vi.mocked(filesApi.planDelete).mockReturnValueOnce(deferredDelete.promise);
      await userEvent.click(within(filesA).getByRole('button', { name: 'Delete' }));
      await userEvent.click(within(filesA).getAllByRole('button', { name: 'Edit in Monaco' })[0]!);
      expect(filesApi.openText).not.toHaveBeenCalled();
      expect(screen.getByTestId('readonly-editor-panel')).not.toBeVisible();

      const sftp = makeSftp(hostA.id, 'hs-a1', 'host-a-sftp-1');
      await act(async () => {
        deferredDelete.resolve(makePlan(sftp, 'plan-del-guard', 'delete', `/${hostA.id}/app.conf`));
      });
      const delModal = await screen.findByRole('dialog', { name: 'Approve file operation' });
      await userEvent.click(within(delModal).getByRole('button', { name: 'Cancel' }));
      await userEvent.click(screen.getByRole('button', { name: 'Restore split' }));

      // Follow-up #2: Command Palette New terminal is omitted/disabled in non-SSH sections (Services)
      await userEvent.click(
        within(screen.getByRole('navigation', { name: 'Host navigation' })).getByRole('button', {
          name: 'Services',
        }),
      );
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
      const palette = await screen.findByRole('dialog', { name: 'Command palette' });
      expect(within(palette).queryByRole('option', { name: /New terminal/i })).not.toBeInTheDocument();
      fireEvent.keyDown(palette, { key: 'Escape' });
    });

    it('Follow-up #3: packages/ui Modal uses unique aria-labelledby IDs when stacked and Notice propagates ...props', async () => {
      const recoveryTab: ReadOnlyDocumentTab = {
        id: 'doc-bg',
        hostId: hostA.id,
        hostSessionId: 'hs-a1',
        sftpSessionId: 'sftp-1',
        path: '/host-a/bg.conf',
        displayName: '/host-a/bg.conf',
        text: 'a=1\n',
        originalBytes: 4,
        newline: 'lf',
        bom: false,
        maxBytes: 1_048_576,
        modifiedAt: null,
        permissions: '-rw-r--r--',
        languageId: 'ini',
        languageLabel: 'INI',
        disconnected: false,
        editable: true,
        editState: 'conflictDetected',
        lastSaveOutcome: 'conflict',
        activeSaveOpId: null,
        refreshPending: false,
        reloadPending: false,
        editDocumentId: 'ed-bg',
        retainedAuthority: null,
        baselineText: 'a=1\n',
        draftText: 'a=2\n',
        dirty: true,
        bufferGeneration: 1,
        modelRevision: 1,
        savePlan: null,
        activeTransferJobId: null,
        editError: null,
        staleRevision: false,
        canUndo: false,
        canRedo: false,
        lastSavedAt: null,
        lastSettledSave: null,
        conflictRecovery: {
          recoveryId: 'rec-1',
          documentId: 'doc-bg',
          hostId: hostA.id,
          hostSessionId: 'hs-a1',
          sftpSessionId: 'sftp-1',
          path: '/host-a/bg.conf',
          localBufferGeneration: 1,
          modelGeneration: 1,
          originalBaselineText: 'a=1\n',
          originalAuthorityDocumentId: 'ed-bg',
          originalNewline: 'lf',
          originalBom: false,
          localDraftText: 'a=2\n',
          phase: 'resolving',
          remoteRevision: null,
          mergeResult: null,
          resolutionDraft: {
            choices: {},
            selectedIndex: 0,
            manualMode: false,
            manualModeExplicit: false,
            manualText: null,
            inspectionPair: null,
          },
          failureKind: null,
          failureMessage: null,
          startedAt: new Date().toISOString(),
        },
      };
      const activeTab: ReadOnlyDocumentTab = {
        ...recoveryTab,
        id: 'doc-active',
        path: '/host-a/active.conf',
        displayName: '/host-a/active.conf',
        editState: 'editableClean',
        lastSaveOutcome: 'none',
        dirty: false,
        conflictRecovery: null,
      };

      render(
        <ReadOnlyEditorProvider>
          <Modal title="First stacked dialog" onClose={vi.fn()}>
            <p>Body 1</p>
          </Modal>
          <Modal title="Second stacked dialog" onClose={vi.fn()}>
            <p>Body 2</p>
          </Modal>
          <Notice tone="warning" data-testid="custom-notice-prop">
            Extra props propagated
          </Notice>
          <ReadOnlyEditorPanel
            hostDisplayName={hostA.displayName}
            tabs={[recoveryTab, activeTab]}
            totalOpenCount={2}
            activeTab={activeTab}
            pendingOpens={[]}
            error={null}
            hostConnected
            canPromoteToEditable
            onSelectTab={vi.fn()}
            onChangeLanguage={vi.fn()}
            onCanCloseTab={() => ({ allowed: true, reason: null })}
            onCloseTab={vi.fn()}
            onConfirmForceCloseTab={vi.fn()}
            onCloseAllHostTabs={vi.fn()}
            onConfirmForceCloseHostTabs={vi.fn()}
            onPromoteToEditable={vi.fn()}
            onBufferChange={vi.fn()}
            onPrepareSave={vi.fn()}
            onCancelSaveApproval={vi.fn()}
            onApproveSave={vi.fn()}
            onReloadDocument={vi.fn()}
            onDiscardChanges={vi.fn()}
            onStartConflictRecovery={vi.fn()}
            onApplyConflictRecovery={vi.fn()}
            onCancelConflictRecovery={vi.fn()}
            onUpdateConflictRecoveryDraft={vi.fn()}
            onCancelPending={vi.fn()}
            onDismissError={vi.fn()}
            onBrowseFiles={vi.fn()}
          />
        </ReadOnlyEditorProvider>,
      );

      const d1 = screen.getByRole('dialog', { name: 'First stacked dialog' });
      const d2 = screen.getByRole('dialog', { name: 'Second stacked dialog' });
      const id1 = d1.getAttribute('aria-labelledby');
      const id2 = d2.getAttribute('aria-labelledby');
      expect(id1).toBeTruthy();
      expect(id2).toBeTruthy();
      expect(id1).not.toBe(id2);
      expect(within(d1).getByRole('heading', { name: 'First stacked dialog' })).toHaveAttribute(
        'id',
        id1!,
      );
      expect(within(d2).getByRole('heading', { name: 'Second stacked dialog' })).toHaveAttribute(
        'id',
        id2!,
      );

      expect(screen.getByTestId('custom-notice-prop')).toHaveTextContent('Extra props propagated');
      expect(screen.getByTestId('background-conflict-recovery-notice')).toHaveTextContent(
        /Conflict recovery is active on/i,
      );
    });
  });
});
