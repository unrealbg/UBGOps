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

const xtermMocks = vi.hoisted(() => ({
  fit: vi.fn(),
  focus: vi.fn(),
  paste: vi.fn(),
  selectAll: vi.fn(),
  clear: vi.fn(),
  searchNext: vi.fn(),
  searchPrevious: vi.fn(),
  disposals: 0,
  textareaById: new Map<string, HTMLTextAreaElement>(),
  monacoLayoutCalls: 0,
  monacoFocusCalls: 0,
  closeListeners: [] as Array<(event: { payload: unknown }) => void | Promise<void>>,
}));

vi.mock('@tauri-apps/api/core', async (original) => ({
  ...(await original<typeof import('@tauri-apps/api/core')>()),
  isTauri: () => true,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (eventName: string, handler: (event: { payload: unknown }) => void) => {
    if (eventName === 'ubgops://window-close-requested') {
      xtermMocks.closeListeners.push(handler);
    }
    return () => {
      xtermMocks.closeListeners = xtermMocks.closeListeners.filter((h) => h !== handler);
    };
  }),
}));

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  readText: vi.fn().mockResolvedValue(''),
  writeText: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = xtermMocks.fit;
    dispose() {}
  },
}));

vi.mock('@xterm/addon-search', () => ({
  SearchAddon: class {
    findNext = xtermMocks.searchNext;
    findPrevious = xtermMocks.searchPrevious;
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
      xtermMocks.textareaById.set(tid, textarea);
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
      xtermMocks.focus();
      this.textarea?.focus();
    }
    clear() {
      xtermMocks.clear();
    }
    dispose() {
      xtermMocks.disposals += 1;
    }
    hasSelection() {
      return false;
    }
    getSelection() {
      return '';
    }
    paste(text: string) {
      xtermMocks.paste(text);
    }
    selectAll() {
      xtermMocks.selectAll();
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
  }) => {
    if (visible) {
      xtermMocks.monacoLayoutCalls += 1;
    }
    return (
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
    );
  },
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
import {
  DEFAULT_EDITOR_FRACTION,
  DEFAULT_LEFT_FRACTION,
} from './WorkspaceSplitLayout';
import { ReadOnlyEditorProvider } from '../editor/ReadOnlyEditorRegistry';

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

const hostC: Host = {
  id: 'host-c',
  displayName: 'Gamma Unvisited',
  connection: {
    hostname: 'gamma.example.test',
    port: 22,
    username: 'ops',
    authentication: 'password',
  },
};

function makeSession(hostId: string, hostSessionId: string, rev = 2, state: HostSession['state'] = 'connected'): HostSession {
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('02B.4B Integrated Workspace Core', () => {
  let boxWidth = 1000;
  let boxHeight = 700;
  let rectSpy: ReturnType<typeof vi.spyOn>;
  const observers: Array<{ notify: () => void; target: Element | null }> = [];
  let sessionsMap: Record<string, HostSession>;
  let sftpCounter = 0;

  beforeEach(() => {
    boxWidth = 1000;
    boxHeight = 700;
    sftpCounter = 0;
    observers.length = 0;
    xtermMocks.fit.mockReset();
    xtermMocks.focus.mockReset();
    xtermMocks.disposals = 0;
    xtermMocks.textareaById.clear();
    xtermMocks.monacoLayoutCalls = 0;
    xtermMocks.monacoFocusCalls = 0;
    xtermMocks.closeListeners.length = 0;

    rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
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
    sessionsMap = {
      [hostA.id]: makeSession(hostA.id, 'hs-a1', 2),
      [hostB.id]: makeSession(hostB.id, 'hs-b1', 2),
      [hostC.id]: makeSession(hostC.id, 'hs-c1', 2),
    };

    vi.mocked(hostApi.list).mockResolvedValue([hostA, hostB, hostC]);
    vi.mocked(hostApi.session).mockImplementation(async (id) => sessionsMap[id] ?? makeSession(id, '', 1, 'disconnected'));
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
      cpuUsagePercent: 12,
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
      id: `${id}-pty-1`,
      hostId: id,
      hostSessionId: sessionsMap[id]?.hostSessionId ?? 'hs',
      label: 'Shell',
      size,
      state: 'open',
      error: null,
    }));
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
    vi.mocked(filesApi.transfers).mockResolvedValue([]);
    vi.mocked(filesApi.openText).mockImplementation(async (session, path) => makeTextDoc(session, path));
    vi.mocked(filesApi.openReadOnly).mockImplementation(async (session, _reqId, path) => makeRoDoc(session, path));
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

  async function openHostTerminalAndFiles(host: Host) {
    const view = renderApp();
    await userEvent.click(await screen.findByRole('button', { name: `Open ${host.displayName}` }));
    await userEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Open terminal' }));
    await waitFor(() => expect(xtermMocks.textareaById.has(`${host.id}-pty-1`)).toBe(true));
    await userEvent.click(screen.getByRole('button', { name: '3-pane' }));
    await screen.findByDisplayValue(`/${host.id}`);
    return view;
  }

  it('1 & 2. supports all 7 non-empty panel combinations, blocks hiding the last panel, and preserves state across maximize/restore', async () => {
    await openHostTerminalAndFiles(hostA);
    const filesBtn = screen.getByRole('button', { name: 'Files panel' });
    const editorBtn = screen.getByRole('button', { name: 'Editor panel' });
    const terminalBtn = screen.getByRole('button', { name: 'Terminal panel' });
    const filesRegion = screen.getByRole('region', { name: `Files on ${hostA.displayName}` });
    const editorRegion = screen.getByTestId('readonly-editor-panel');
    const terminalRegion = screen.getByRole('region', { name: `${hostA.displayName} terminal workspace` });

    // Start in F+E+T
    expect(filesRegion).toBeVisible();
    expect(editorRegion).toBeVisible();
    expect(terminalRegion).toBeVisible();
    expect(screen.getAllByRole('separator')).toHaveLength(2);

    // Open an editable file and select a row in Files before toggling combinations
    const row = (await screen.findByText(/app\.conf/)).closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: 'Edit in Monaco' }));
    const monacoInput = await screen.findByRole('textbox', { name: /Editable Monaco buffer for app\.conf/ });
    await userEvent.type(monacoInput, 'edited=1');
    const checkbox = screen.getByRole('checkbox', { name: 'Select notes.txt' });
    await userEvent.click(checkbox);

    // F+E (hide Terminal)
    await userEvent.click(terminalBtn);
    expect(filesRegion).toBeVisible();
    expect(editorRegion).toBeVisible();
    expect(terminalRegion).not.toBeVisible();
    expect(screen.getAllByRole('separator')).toHaveLength(1);
    expect(screen.getByRole('separator')).toHaveAttribute('aria-orientation', 'vertical');

    // E only (hide Files) -> Editor is last visible, toggle disabled
    await userEvent.click(filesBtn);
    expect(filesRegion).not.toBeVisible();
    expect(editorRegion).toBeVisible();
    expect(terminalRegion).not.toBeVisible();
    expect(editorBtn).toBeDisabled();
    expect(screen.queryByRole('separator')).not.toBeInTheDocument();

    // E+T (show Terminal)
    await userEvent.click(terminalBtn);
    expect(filesRegion).not.toBeVisible();
    expect(editorRegion).toBeVisible();
    expect(terminalRegion).toBeVisible();
    expect(screen.getAllByRole('separator')).toHaveLength(1);
    expect(screen.getByRole('separator')).toHaveAttribute('aria-orientation', 'horizontal');

    // T only (hide Editor) -> Terminal is last visible, toggle disabled; Editor badge shows dirty count
    await userEvent.click(editorBtn);
    expect(filesRegion).not.toBeVisible();
    expect(editorRegion).not.toBeVisible();
    expect(terminalRegion).toBeVisible();
    expect(terminalBtn).toBeDisabled();
    const indicator = screen.getByTestId('editor-tab-indicator');
    expect(indicator).toHaveTextContent('1');
    expect(indicator).toHaveAttribute('data-dirty', 'true');

    // F+T (show Files)
    await userEvent.click(filesBtn);
    expect(filesRegion).toBeVisible();
    expect(editorRegion).not.toBeVisible();
    expect(terminalRegion).toBeVisible();
    expect(screen.getAllByRole('separator')).toHaveLength(1);
    expect(screen.getByRole('separator')).toHaveAttribute('aria-orientation', 'vertical');

    // F only (hide Terminal) -> Files is last visible, toggle disabled
    await userEvent.click(terminalBtn);
    expect(filesRegion).toBeVisible();
    expect(editorRegion).not.toBeVisible();
    expect(terminalRegion).not.toBeVisible();
    expect(filesBtn).toBeDisabled();

    // Back to 3-pane -> maximize Editor -> restore split -> all dirty/selection/terminal state intact
    await userEvent.click(screen.getByRole('button', { name: '3-pane' }));
    expect(filesRegion).toBeVisible();
    expect(editorRegion).toBeVisible();
    expect(terminalRegion).toBeVisible();

    await userEvent.click(within(editorRegion).getByRole('button', { name: 'Maximize' }));
    expect(filesRegion).not.toBeVisible();
    expect(editorRegion).toBeVisible();
    expect(terminalRegion).not.toBeVisible();
    await userEvent.click(within(editorRegion).getByRole('button', { name: 'Restore split' }));
    expect(filesRegion).toBeVisible();
    expect(editorRegion).toBeVisible();
    expect(terminalRegion).toBeVisible();
    expect(checkbox).toBeChecked();
    expect(monacoInput).toHaveValue('line=1\nedited=1');
    expect(xtermMocks.disposals).toBe(0);
  });

  it('3. clamps vertical & horizontal splitter defaults, keyboard steps, and pointer capture', async () => {
    await openHostTerminalAndFiles(hostA);
    const vSep = screen.getByRole('separator', { name: 'Resize files panel' });
    const hSep = screen.getByRole('separator', { name: 'Resize editor and terminal panels' });

    expect(Number(vSep.getAttribute('aria-valuenow'))).toBeCloseTo((1000 - 8) * DEFAULT_LEFT_FRACTION, 0);
    expect(Number(hSep.getAttribute('aria-valuenow'))).toBeCloseTo((700 - 8) * DEFAULT_EDITOR_FRACTION, 0);

    fireEvent.keyDown(vSep, { key: 'Home' });
    expect(vSep).toHaveAttribute('aria-valuenow', '240');
    fireEvent.keyDown(vSep, { key: 'ArrowRight' });
    expect(vSep).toHaveAttribute('aria-valuenow', '256');
    fireEvent.keyDown(vSep, { key: 'End' });
    expect(vSep).toHaveAttribute('aria-valuenow', '612');

    fireEvent.keyDown(hSep, { key: 'Home' });
    expect(hSep).toHaveAttribute('aria-valuenow', '200');
    fireEvent.keyDown(hSep, { key: 'ArrowDown' });
    expect(hSep).toHaveAttribute('aria-valuenow', '216');
    fireEvent.keyDown(hSep, { key: 'End' });
    expect(hSep).toHaveAttribute('aria-valuenow', '532');

    let captured = false;
    hSep.setPointerCapture = vi.fn(() => { captured = true; });
    hSep.hasPointerCapture = vi.fn(() => captured);
    hSep.releasePointerCapture = vi.fn(() => { captured = false; });
    fireEvent.pointerDown(hSep, { pointerId: 11, button: 0, clientY: 500 });
    expect(hSep.setPointerCapture).toHaveBeenCalledWith(11);
    fireEvent.pointerMove(hSep, { pointerId: 11, clientY: 10 });
    expect(hSep).toHaveAttribute('aria-valuenow', '200');
    fireEvent.pointerUp(hSep, { pointerId: 11 });
    expect(hSep.releasePointerCapture).toHaveBeenCalledWith(11);
  });

  it('4 & 5. handles 960x640 narrow collapse/recovery without overwriting requested layout and excludes hidden slots from focus', async () => {
    await openHostTerminalAndFiles(hostA);
    const row = (await screen.findByText(/app\.conf/)).closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: 'Edit in Monaco' }));
    const monacoInput = await screen.findByRole('textbox', { name: /Editable Monaco buffer for app\.conf/ });
    await userEvent.type(monacoInput, 'dirty');

    // Minimum app window 960x640 with expanded sidebar leaves ~676x480 -> 3-pane stays intact
    act(() => {
      boxWidth = 676;
      boxHeight = 480;
      observers.forEach((o) => o.notify());
    });
    const filesRegion = screen.getByRole('region', { name: `Files on ${hostA.displayName}` });
    const editorRegion = screen.getByTestId('readonly-editor-panel');
    const terminalRegion = screen.getByRole('region', { name: `${hostA.displayName} terminal workspace` });
    expect(filesRegion).toBeVisible();
    expect(editorRegion).toBeVisible();
    expect(terminalRegion).toBeVisible();

    // Focus an input inside Files, then trigger narrow horizontal collapse (<628px) -> focus blurred & slot inert
    const pathInput = screen.getByLabelText('Remote path');
    pathInput.focus();
    expect(pathInput).toHaveFocus();

    act(() => {
      boxWidth = 608;
      observers.forEach((o) => o.notify());
    });
    expect(filesRegion).not.toBeVisible();
    expect(pathInput).not.toHaveFocus();
    expect(filesRegion.closest('.workspace-slot')).toHaveAttribute('inert');
    expect(screen.getByTestId('workspace-narrow-banner')).toHaveTextContent(/Files panel auto-collapsed/);
    expect(monacoInput).toHaveValue('line=1\ndirty');

    // Vertical collapse (<368px) -> Terminal auto-collapses while dirty Editor remains accessible
    act(() => {
      boxWidth = 760;
      boxHeight = 340;
      observers.forEach((o) => o.notify());
    });
    expect(filesRegion).toBeVisible();
    expect(editorRegion).toBeVisible();
    expect(terminalRegion).not.toBeVisible();
    expect(screen.getByTestId('workspace-narrow-banner')).toHaveTextContent(/Terminal panel auto-collapsed/);

    // Widening back restores user's exact 3-pane layout cleanly
    act(() => {
      boxWidth = 1000;
      boxHeight = 700;
      observers.forEach((o) => o.notify());
    });
    expect(filesRegion).toBeVisible();
    expect(editorRegion).toBeVisible();
    expect(terminalRegion).toBeVisible();
    expect(screen.queryByTestId('workspace-narrow-banner')).not.toBeInTheDocument();
  });

  it('6 & 7. TerminalPane resizes and reveals without stealing focus from Monaco or Files, preserves explicit focus, and skips hidden/zero PTY resizes', async () => {
    await openHostTerminalAndFiles(hostA);
    const row = (await screen.findByText(/app\.conf/)).closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: 'Edit in Monaco' }));
    const monacoInput = await screen.findByRole('textbox', { name: /Editable Monaco buffer for app\.conf/ });
    const termTextarea = xtermMocks.textareaById.get(`${hostA.id}-pty-1`)!;
    const termCanvas = termTextarea.closest('.terminal-canvas') as HTMLElement;
    Object.defineProperty(termCanvas, 'clientWidth', { configurable: true, value: 600 });
    Object.defineProperty(termCanvas, 'clientHeight', { configurable: true, value: 300 });

    // A. Monaco focused while resizing splitter & window -> zero terminal focus stealing
    monacoInput.focus();
    expect(monacoInput).toHaveFocus();
    xtermMocks.focus.mockClear();
    const hSep = screen.getByRole('separator', { name: 'Resize editor and terminal panels' });
    fireEvent.keyDown(hSep, { key: 'ArrowUp' });
    act(() => {
      observers.forEach((o) => o.notify());
    });
    await new Promise((r) => setTimeout(r, 120));
    expect(xtermMocks.focus).not.toHaveBeenCalled();
    expect(hSep.contains(document.activeElement) || monacoInput === document.activeElement).toBe(true);

    monacoInput.focus();
    act(() => {
      boxWidth = 920;
      observers.forEach((o) => o.notify());
    });
    await new Promise((r) => setTimeout(r, 120));
    expect(xtermMocks.focus).not.toHaveBeenCalled();
    expect(monacoInput).toHaveFocus();

    // B. Files focused while resizing -> zero terminal focus stealing
    const filterInput = screen.getByLabelText('Filter loaded entries');
    filterInput.focus();
    expect(filterInput).toHaveFocus();
    act(() => {
      boxWidth = 980;
      observers.forEach((o) => o.notify());
    });
    await new Promise((r) => setTimeout(r, 120));
    expect(xtermMocks.focus).not.toHaveBeenCalled();
    expect(filterInput).toHaveFocus();

    // C. Hide and reveal Terminal while Monaco is focused -> fit/PTY resize runs, focus NOT stolen
    monacoInput.focus();
    await userEvent.click(screen.getByRole('button', { name: 'Terminal panel' }));
    Object.defineProperty(termCanvas, 'clientWidth', { configurable: true, value: 0 });
    Object.defineProperty(termCanvas, 'clientHeight', { configurable: true, value: 0 });
    const resizesBeforeReveal = vi.mocked(terminalApi.resize).mock.calls.length;
    act(() => {
      observers.forEach((o) => o.notify());
    });
    await new Promise((r) => setTimeout(r, 120));
    expect(vi.mocked(terminalApi.resize).mock.calls.length).toBe(resizesBeforeReveal);

    Object.defineProperty(termCanvas, 'clientWidth', { configurable: true, value: 640 });
    Object.defineProperty(termCanvas, 'clientHeight', { configurable: true, value: 320 });
    monacoInput.focus();
    fireEvent.click(screen.getByRole('button', { name: 'Terminal panel' }));
    await waitFor(() => expect(vi.mocked(terminalApi.resize).mock.calls.length).toBeGreaterThan(resizesBeforeReveal));
    expect(xtermMocks.focus).not.toHaveBeenCalled();
    expect(monacoInput).toHaveFocus();

    // D. Maximize & restore Editor -> zero focus stealing
    monacoInput.focus();
    await userEvent.click(within(screen.getByTestId('readonly-editor-panel')).getByRole('button', { name: 'Maximize' }));
    await userEvent.click(within(screen.getByTestId('readonly-editor-panel')).getByRole('button', { name: 'Restore split' }));
    expect(xtermMocks.focus).not.toHaveBeenCalled();

    // E. Explicit click on terminal canvas DOES focus xterm, and Terminal focused while resizing stays focused
    fireEvent.pointerDown(termCanvas, { button: 0 });
    expect(xtermMocks.focus).toHaveBeenCalledTimes(1);
    expect(termTextarea).toHaveFocus();
    act(() => {
      boxWidth = 1020;
      observers.forEach((o) => o.notify());
    });
    expect(termTextarea).toHaveFocus();

    // F. Host switching preserves terminal session without disposals or focus steals
    xtermMocks.focus.mockClear();
    await userEvent.selectOptions(screen.getByLabelText('Select a host'), hostB.id);
    await userEvent.selectOptions(screen.getByLabelText('Select a host'), hostA.id);
    expect(xtermMocks.focus).not.toHaveBeenCalled();
    expect(xtermMocks.disposals).toBe(0);
    expect(terminalApi.open).toHaveBeenCalledTimes(1);
  });

  it('8, 9, 10, 11 & 12. deduplicates SFTP, skips Terminal-only & unvisited hosts, rejects stale generations, and reacquires on reconnect with Files hidden', async () => {
    const view = renderApp('terminal');
    await userEvent.click(await screen.findByRole('button', { name: `Open ${hostA.displayName}` }));
    await userEvent.click(await screen.findByRole('button', { name: 'Open terminal' }));

    // 10. Terminal-only usage and unvisited hosts NEVER open SFTP
    expect(filesApi.open).not.toHaveBeenCalled();

    // 9. Opening Files + Editor opens ONE shared SFTP session
    await userEvent.click(screen.getByRole('button', { name: 'Files panel' }));
    await screen.findByDisplayValue(`/${hostA.id}`);
    expect(filesApi.open).toHaveBeenCalledTimes(1);
    expect(filesApi.open).toHaveBeenCalledWith(hostA.id);

    // Open file in Monaco, then hide Files -> SFTP stays valid, no duplicate open
    const row = (await screen.findByText(/app\.conf/)).closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: 'Edit in Monaco' }));
    await screen.findByRole('textbox', { name: /Editable Monaco buffer for app\.conf/ });
    await userEvent.click(screen.getByRole('button', { name: 'Files panel' }));
    expect(filesApi.open).toHaveBeenCalledTimes(1);

    // 12. Disconnect and reconnect while Files is hidden -> SFTP retires and reacquires for Editor
    sessionsMap[hostA.id] = makeSession(hostA.id, '', 4, 'disconnected');
    await act(async () => {
      await view.client.invalidateQueries({ queryKey: ['sessions', hostA.id] });
    });
    expect(await screen.findByText(/Disconnected session/)).toBeInTheDocument();

    sessionsMap[hostA.id] = makeSession(hostA.id, 'hs-a2', 5, 'connected');
    await act(async () => {
      await view.client.invalidateQueries({ queryKey: ['sessions', hostA.id] });
    });
    await waitFor(() => expect(filesApi.open).toHaveBeenCalledTimes(2));

    // 11. Stale host-generation rejection in useHostSftpSession
    const staleOpen = deferred<SftpSessionInfo>();
    const freshOpen = deferred<SftpSessionInfo>();
    vi.mocked(filesApi.open)
      .mockReturnValueOnce(staleOpen.promise)
      .mockReturnValueOnce(freshOpen.promise);

    function SftpProbe({
      session,
    }: {
      session: HostSession;
    }) {
      const state = useHostSftpSession({
        hostId: 'probe-host',
        connection: session,
        connectionIsError: false,
        shouldEnsureOpen: true,
      });
      return <div data-testid="probe-sftp-id">{state.sftp?.id ?? 'none'}</div>;
    }

    const probe = render(
      <StrictMode>
        <ReadOnlyEditorProvider>
          <SftpProbe session={makeSession('probe-host', 'gen-1', 1)} />
        </ReadOnlyEditorProvider>
      </StrictMode>,
    );
    await waitFor(() => expect(filesApi.open).toHaveBeenCalledTimes(3));
    probe.rerender(
      <StrictMode>
        <ReadOnlyEditorProvider>
          <SftpProbe session={makeSession('probe-host', 'gen-2', 2)} />
        </ReadOnlyEditorProvider>
      </StrictMode>,
    );
    await waitFor(() => expect(filesApi.open).toHaveBeenCalledTimes(4));
    await act(async () => {
      staleOpen.resolve(makeSftp('probe-host', 'gen-1', 'stale-sftp', 1));
    });
    expect(screen.getByTestId('probe-sftp-id')).toHaveTextContent('none');
    await act(async () => {
      freshOpen.resolve(makeSftp('probe-host', 'gen-2', 'fresh-sftp', 2));
    });
    await waitFor(() => expect(screen.getByTestId('probe-sftp-id')).toHaveTextContent('fresh-sftp'));
  });

  it('13 & 14. blocks transitions during Save Approval, Discard Confirmation, and Conflict Recovery; preserves WindowCloseGuard when Editor is hidden', async () => {
    const plan: FileOperationPlan = {
      id: 'save-plan-1',
      hostId: hostA.id,
      hostSessionId: 'hs-a1',
      sftpSessionId: `${hostA.id}-sftp-1`,
      kind: 'editText',
      risk: 'moderate',
      conflictPolicy: null,
      items: [{ sourceDisplay: 'local', destinationDisplay: `/${hostA.id}/app.conf`, sizeBytes: '14' }],
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    };
    const saveJob: TransferJob = {
      id: 'job-save-1',
      hostId: hostA.id,
      hostSessionId: 'hs-a1',
      sftpSessionId: `${hostA.id}-sftp-1`,
      direction: 'upload',
      sourceDisplay: 'local',
      destinationDisplay: `/${hostA.id}/app.conf`,
      state: 'completed',
      confirmedBytes: '14',
      totalBytes: '14',
      error: null,
      retryable: false,
    };
    vi.mocked(filesApi.planTextSave).mockResolvedValue(plan);
    vi.mocked(filesApi.execute).mockResolvedValue({ jobs: [saveJob], auditStatus: 'persisted' });

    await openHostTerminalAndFiles(hostA);
    const row = (await screen.findByText(/app\.conf/)).closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: 'Edit in Monaco' }));
    const monacoInput = await screen.findByRole('textbox', { name: /Editable Monaco buffer for app\.conf/ });
    await userEvent.type(monacoInput, 'change1');

    // A. Discard confirmation blocks host switch & hides disabled
    await userEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(await screen.findByRole('dialog', { name: 'Discard local edits?' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Editor panel' })).toBeDisabled();
    await userEvent.selectOptions(screen.getByLabelText('Select a host'), hostB.id);
    expect(useSelection.getState().hostId).toBe(hostA.id);
    await userEvent.click(screen.getByRole('button', { name: 'Keep editing' }));

    // B. Active Save Approval blocks hiding Editor, section nav, and host switch; never orphans save plan
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('dialog', { name: 'Approve remote text save' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Editor panel' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    expect(screen.getByRole('dialog', { name: 'Approve remote text save' })).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Select a host'), hostB.id);
    expect(useSelection.getState().hostId).toBe(hostA.id);
    expect(filesApi.discardEditorPlan).not.toHaveBeenCalled();
    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeTextDoc(
        makeSftp(hostA.id, 'hs-a1', `${hostA.id}-sftp-1`),
        `/${hostA.id}/app.conf`,
        'line=1\nchange1',
        'ed-refreshed-2',
      ),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Approve and Save' }));
    await waitFor(() => expect(filesApi.execute).toHaveBeenCalledWith(expect.objectContaining({ id: `${hostA.id}-sftp-1` }), 'save-plan-1'));
    await waitFor(() => expect(screen.getByTestId('editor-status-badge')).toHaveTextContent('Save confirmed'));

    // C. Conflict Recovery blocks transitions
    await userEvent.type(monacoInput, 'conflict-edit');
    vi.mocked(filesApi.planTextSave).mockRejectedValueOnce({
      code: 'conflict',
      message: 'Remote revision changed on server.',
      hostKey: null,
    });
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const resolveBtn = await screen.findByTestId('resolve-conflict-button');
    vi.mocked(filesApi.openText).mockResolvedValueOnce(
      makeTextDoc(makeSftp(hostA.id, 'hs-a1', `${hostA.id}-sftp-1`), `/${hostA.id}/app.conf`, 'remote=2\n', 'ed-conflict-2'),
    );
    await userEvent.click(resolveBtn);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Editor panel' })).toBeDisabled());
    await userEvent.selectOptions(screen.getByLabelText('Select a host'), hostB.id);
    expect(useSelection.getState().hostId).toBe(hostA.id);
    await userEvent.click(screen.getByTestId('conflict-cancel-button'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Editor panel' })).toBeEnabled());

    // D. Hidden Editor dirty document still enforces WindowCloseGuard
    await userEvent.click(screen.getByRole('button', { name: 'Editor panel' }));
    expect(screen.getByTestId('readonly-editor-panel')).not.toBeVisible();
    await waitFor(() =>
      expect(windowCloseApi.setGuard).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.any(Number),
        true,
        false,
        true,
      ),
    );
    expect(xtermMocks.closeListeners.length).toBeGreaterThan(0);
    await act(async () => {
      await xtermMocks.closeListeners[0]!({
        payload: { requestId: 9, rendererGeneration: 1, protectedWorkRevision: 1 },
      });
    });
    expect(await screen.findByRole('dialog', { name: 'Confirm closing UBGOps' })).toBeInTheDocument();
  });

  it('15 & 16. isolates hosts A and B cleanly and keeps legacy RemoteTextEditor isolated in Files overlay without hiding unrelated Monaco tabs', async () => {
    await openHostTerminalAndFiles(hostA);
    const rowApp = (await screen.findByText(/app\.conf/)).closest('tr')!;
    await userEvent.click(within(rowApp).getByRole('button', { name: 'Edit in Monaco' }));
    const monacoApp = await screen.findByRole('textbox', { name: /Editable Monaco buffer for app\.conf/ });
    await userEvent.type(monacoApp, 'hostA-only');

    // Open legacy Edit on a DIFFERENT file (notes.txt) -> Slot 2 Monaco tab stays visible and interactive!
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select notes.txt' }));
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const legacyTextarea = await screen.findByRole('textbox', { name: 'Remote text' });
    expect(legacyTextarea).toBeVisible();
    expect(screen.getByTestId('readonly-editor-panel')).toBeVisible();
    expect(monacoApp).toBeVisible();

    // Trying to legacy Edit app.conf (already open in Monaco) is blocked by single-write authority
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Remote text' })).not.toBeInTheDocument());
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select notes.txt' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select app.conf' }));
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(await screen.findByText(/active editable Monaco session/i)).toBeInTheDocument();

    // Legacy dirty confirmation blocks hiding Files or switching hosts
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select app.conf' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select notes.txt' }));
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const legacyInput = await screen.findByRole('textbox', { name: 'Remote text' });
    await userEvent.type(legacyInput, 'legacy-dirty');
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    const discardLegacyDialog = await screen.findByRole('dialog', { name: 'Discard unsaved changes?' });
    expect(screen.getByRole('button', { name: 'Files panel' })).toBeDisabled();
    await userEvent.selectOptions(screen.getByLabelText('Select a host'), hostB.id);
    expect(useSelection.getState().hostId).toBe(hostA.id);
    await userEvent.click(within(discardLegacyDialog).getByRole('button', { name: 'Discard changes' }));

    // 15. Switch to Host B -> completely isolated files, editor, and layout
    await userEvent.selectOptions(screen.getByLabelText('Select a host'), hostB.id);
    await userEvent.click(screen.getByRole('button', { name: '3-pane' }));
    await screen.findByDisplayValue(`/${hostB.id}`);
    expect(screen.getByTestId('readonly-editor-empty')).toBeVisible();
    expect(monacoApp).not.toBeVisible();

    // Switch back to Host A -> exact Host A state restored
    await userEvent.selectOptions(screen.getByLabelText('Select a host'), hostA.id);
    expect(monacoApp).toBeVisible();
    expect(monacoApp).toHaveValue('line=1\nhostA-only');
  });

  it('17. hides monitoring on Terminal-only selection and keeps a single monitoring poller when opted in', async () => {
    renderApp();
    await userEvent.click(await screen.findByRole('button', { name: `Open ${hostA.displayName}` }));
    expect(await screen.findByRole('region', { name: 'SSH workspace monitoring' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Live monitoring' })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    expect(screen.queryByRole('region', { name: 'Live monitoring' })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Show monitoring' }));
    expect(screen.getAllByRole('region', { name: 'Live monitoring' })).toHaveLength(1);

    await userEvent.click(screen.getByRole('button', { name: '3-pane' }));
    await screen.findByDisplayValue(`/${hostA.id}`);
    expect(screen.getAllByRole('region', { name: 'Live monitoring' })).toHaveLength(1);
    expect(monitorApi.sample).toHaveBeenCalledTimes(2); // Once in Overview, once on Terminal opt-in
  });
});
