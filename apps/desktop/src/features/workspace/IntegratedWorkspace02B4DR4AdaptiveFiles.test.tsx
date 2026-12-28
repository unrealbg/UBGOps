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
} from '@ubgops/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const layoutMocks = vi.hoisted(() => ({
  rectsByElement: new WeakMap<Element, { width: number; height: number }>(),
  observers: new Set<{ callback: ResizeObserverCallback; targets: Set<Element> }>(),
  fit: vi.fn(),
  focus: vi.fn(),
  closeListeners: [] as Array<(event: { payload: unknown }) => void | Promise<void>>,
}));

function installBoundingClientRectStub() {
  return vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: Element,
  ) {
    const rect = layoutMocks.rectsByElement.get(this) ?? { width: 1000, height: 700 };
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: rect.width,
      bottom: rect.height,
      width: rect.width,
      height: rect.height,
      toJSON: () => ({}),
    } as DOMRect;
  });
}

function triggerResize(el: Element, width: number, height: number) {
  layoutMocks.rectsByElement.set(el, { width, height });
  for (const obs of layoutMocks.observers) {
    if (obs.targets.has(el)) {
      obs.callback([], obs as unknown as ResizeObserver);
    }
  }
}

vi.mock('@tauri-apps/api/core', async (original) => ({
  ...(await original<typeof import('@tauri-apps/api/core')>()),
  isTauri: () => true,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (eventName: string, handler: (event: { payload: unknown }) => void) => {
    if (eventName === 'ubgops://window-close-requested') {
      layoutMocks.closeListeners.push(handler);
    }
    return () => {
      layoutMocks.closeListeners = layoutMocks.closeListeners.filter((h) => h !== handler);
    };
  }),
}));

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  readText: vi.fn().mockResolvedValue(''),
  writeText: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = layoutMocks.fit;
    dispose() {}
  },
}));

vi.mock('@xterm/addon-search', () => ({
  SearchAddon: class {
    findNext = vi.fn();
    findPrevious = vi.fn();
    clearDecorations() {}
    dispose() {}
  },
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    textarea: HTMLTextAreaElement | null = null;
    loadAddon() {}
    open(element: HTMLElement) {
      const wrap = document.createElement('div');
      wrap.className = 'xterm';
      const textarea = document.createElement('textarea');
      const tid = element.getAttribute('data-terminal-id') ?? 'term';
      textarea.setAttribute('aria-label', `Xterm input ${tid}`);
      this.textarea = textarea;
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
      layoutMocks.focus();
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
        onChange={(e) =>
          onContentChange?.(e.target.value, 2, { canUndo: true, canRedo: false })
        }
      />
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

const hostA: Host = {
  id: 'host-a',
  displayName: 'Alpha Gateway With Very Long Host Display Name For Ellipsis Test',
  connection: {
    hostname: 'alpha.example.test',
    port: 22,
    username: 'ops',
    authentication: 'password',
  },
};

const session: SftpSessionInfo = {
  id: 'sftp-r4-1',
  hostId: hostA.id,
  hostSessionId: 'hs-r4-1',
  protocolVersion: 3,
  extensions: [{ name: 'posix-rename@openssh.com', version: '1' }],
  limits: {
    maxPacketBytes: '262144',
    maxReadBytes: '65536',
    maxWriteBytes: '65536',
    maxOpenHandles: '64',
    clientChunkBytes: '65536',
    listingEntryCap: 5000,
  },
  rootPath: '/srv/deep/release/2026-12/prod/config',
  observationRevision: 2,
};

function makeConnectedSession(): HostSession {
  return {
    hostId: hostA.id,
    hostSessionId: 'hs-r4-1',
    state: 'connected',
    error: null,
    identity: null,
    capabilities: [],
    discovery: null,
    observationRevision: 2,
    sftpChannel: { state: 'absent', sftpSessionId: null },
  };
}

function makeListing(path = session.rootPath): DirectoryListing {
  return {
    hostId: hostA.id,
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
        sizeBytes: '128',
        modifiedAt: null,
        permissions: '100644',
        uid: 1000,
        gid: 1000,
      },
      {
        name: 'very-long-configuration-filename-that-must-truncate-cleanly.json',
        displayName: 'very-long-configuration-filename-that-must-truncate-cleanly.json',
        path: `${path}/very-long-configuration-filename-that-must-truncate-cleanly.json`,
        kind: 'file',
        sizeBytes: '256',
        modifiedAt: null,
        permissions: '100644',
        uid: 1000,
        gid: 1000,
      },
      {
        name: 'subdir',
        displayName: 'subdir',
        path: `${path}/subdir`,
        kind: 'directory',
        sizeBytes: '4096',
        modifiedAt: null,
        permissions: '040755',
        uid: 1000,
        gid: 1000,
      },
    ],
  };
}

class ControlledResizeObserver {
  callback: ResizeObserverCallback;
  targets = new Set<Element>();
  record: { callback: ResizeObserverCallback; targets: Set<Element> };
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    this.record = { callback, targets: this.targets };
    layoutMocks.observers.add(this.record);
  }
  observe(target: Element) {
    this.targets.add(target);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
    layoutMocks.observers.delete(this.record);
  }
}

const originalResizeObserver = globalThis.ResizeObserver;

let rectSpy: ReturnType<typeof installBoundingClientRectStub> | null = null;

describe('DEF-02B4D-01 R4 adaptive Files workspace regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    layoutMocks.observers.clear();
    globalThis.ResizeObserver = ControlledResizeObserver as unknown as typeof ResizeObserver;
    rectSpy = installBoundingClientRectStub();
    window.localStorage.clear();
    useSelection.setState({ hostId: null });

    vi.mocked(hostApi.list).mockResolvedValue([hostA]);
    vi.mocked(hostApi.session).mockResolvedValue(makeConnectedSession());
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
      observedAt: '2026-12-15T20:00:00Z',
      cpuUsagePercent: 4,
      memoryUsedBytes: 1000,
      memoryTotalBytes: 4000,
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
    vi.mocked(terminalApi.open).mockResolvedValue({
      id: 'term-r4-1',
      hostId: hostA.id,
      hostSessionId: 'hs-r4-1',
      label: 'Shell',
      size: { columns: 80, rows: 24, pixelWidth: 640, pixelHeight: 384 },
      state: 'open',
      error: null,
    });
    vi.mocked(terminalApi.poll).mockImplementation(() => new Promise(() => {}));
    vi.mocked(terminalApi.resize).mockResolvedValue(undefined);
    vi.mocked(terminalApi.write).mockResolvedValue(undefined);
    vi.mocked(terminalApi.close).mockResolvedValue(undefined);
    vi.mocked(filesApi.open).mockResolvedValue(session);
    vi.mocked(filesApi.list).mockImplementation(async () => makeListing());
    vi.mocked(filesApi.transfers).mockResolvedValue([]);
    vi.mocked(filesApi.discardTextDocument).mockResolvedValue();
    vi.mocked(filesApi.discardPlan).mockResolvedValue();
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
    rectSpy?.mockRestore();
    rectSpy = null;
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it('adapts strictly to panel dimensions (not window width), enforces keyboard-accessible overflow menu & safety parity, and bounds notices', async () => {
    const originalInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { value: 1920, configurable: true });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const legacyDoc: RemoteTextDocument = {
      id: 'legacy-r4-1',
      hostId: hostA.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      path: `${session.rootPath}/app.conf`,
      text: 'legacy=1\n',
      originalBytes: 9,
      newline: 'lf',
      bom: false,
      maxBytes: 1048576,
    };
    const mkdirPlan: FileOperationPlan = {
      id: 'plan-mkdir-r4',
      hostId: hostA.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      kind: 'createDirectory',
      risk: 'low',
      conflictPolicy: null,
      items: [
        {
          sourceDisplay: `${session.rootPath}/releases`,
          destinationDisplay: `${session.rootPath}/releases`,
          sizeBytes: null,
        },
      ],
      expiresAt: '2026-12-15T23:59:00Z',
    };

    vi.mocked(filesApi.properties).mockResolvedValue({
      name: 'app.conf',
      displayName: 'app.conf',
      path: `${session.rootPath}/app.conf`,
      kind: 'file',
      sizeBytes: '128',
      modifiedAt: '2026-12-15T12:00:00Z',
      permissions: '100644',
      uid: 1000,
      gid: 1000,
    });
    vi.mocked(filesApi.planCreateDirectory).mockResolvedValue(mkdirPlan);
    vi.mocked(filesApi.openText).mockResolvedValue(legacyDoc);

    const view = render(
      <QueryClientProvider client={client}>
        <FilesWorkspace
          host={hostA}
          visible
          presentation="compact"
          editorHoisted
          onShowFull={vi.fn()}
          onShowOverview={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const section = await screen.findByRole('region', { name: `Files on ${hostA.displayName}` });
    await screen.findByRole('checkbox', { name: 'Select app.conf' });

    // Drive the panel directly to the previously failing 1320x860 slot size (259.5x664)
    // while window.innerWidth remains 1920 — proves panel-driven adaptation!
    await act(async () => {
      triggerResize(section, 259.5, 664);
    });

    expect(section).toHaveClass('files-workspace--consolidated');
    expect(section).toHaveClass('files-workspace--narrow');
    expect(section).toHaveClass('files-workspace--very-narrow');
    expect(section).toHaveClass('files-workspace--condensed-cols');
    expect(screen.queryByText('SFTP WORKSPACE')).not.toBeInTheDocument();

    // Primary inline actions remain immediate and compact
    const actionsBar = section.querySelector<HTMLElement>('.files-actions')!;
    const monacoBtn = within(actionsBar).getByRole('button', { name: 'Edit in Monaco' });
    const viewBtn = within(actionsBar).getByRole('button', { name: 'View (Read-only)' });
    const deleteBtn = within(actionsBar).getByRole('button', { name: 'Delete' });
    const moreBtn = within(actionsBar).getByRole('button', { name: 'More file actions' });
    expect(monacoBtn).toBeDisabled();
    expect(viewBtn).toBeDisabled();
    expect(deleteBtn).toBeDisabled();
    expect(moreBtn).toHaveAttribute('aria-haspopup', 'menu');
    expect(moreBtn).toHaveAttribute('aria-expanded', 'false');

    // Keyboard open with ArrowDown focuses the first enabled menuitem ("New directory")
    moreBtn.focus();
    fireEvent.keyDown(moreBtn, { key: 'ArrowDown' });
    const menu = await screen.findByRole('menu', { name: 'More file actions' });
    expect(moreBtn).toHaveAttribute('aria-expanded', 'true');

    // Disabled items keep exact selection parity before a file is selected
    const editLegacyItem = within(menu).getByRole('menuitem', { name: 'Edit' });
    const renameItem = within(menu).getByRole('menuitem', { name: 'Rename' });
    const downloadItem = within(menu).getByRole('menuitem', { name: 'Download selected…' });
    const propsItem = within(menu).getByRole('menuitem', { name: 'Properties' });
    const mkdirItem = within(menu).getByRole('menuitem', { name: 'New directory' });
    const uploadItem = within(menu).getByRole('menuitem', { name: 'Upload files…' });
    const uploadFolderItem = within(menu).getByRole('menuitem', { name: 'Upload folder…' });
    expect(editLegacyItem).toBeDisabled();
    expect(renameItem).toBeDisabled();
    expect(downloadItem).toBeDisabled();
    expect(propsItem).toBeDisabled();
    expect(mkdirItem).toBeEnabled();
    expect(uploadItem).toBeEnabled();
    expect(uploadFolderItem).toBeEnabled();

    await waitFor(() => expect(document.activeElement).toBe(mkdirItem));
    fireEvent.keyDown(mkdirItem, { key: 'End' });
    expect(document.activeElement).toBe(uploadFolderItem);
    fireEvent.keyDown(uploadFolderItem, { key: 'Home' });
    expect(document.activeElement).toBe(mkdirItem);

    // Changing Conflict select via keyboard/change inside menu must stay operable
    const conflictSelect = within(menu).getByLabelText('Conflict');
    await userEvent.selectOptions(conflictSelect, 'replace');
    expect(conflictSelect).toHaveValue('replace');

    // Escape closes overflow menu and returns focus to More trigger
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByRole('menu', { name: 'More file actions' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(moreBtn);

    // Trigger New directory from the overflow menu
    await userEvent.click(moreBtn);
    await userEvent.click(within(screen.getByRole('menu', { name: 'More file actions' })).getByRole('menuitem', { name: 'New directory' }));
    const mkdirDialog = await screen.findByRole('dialog', { name: 'Create remote directory' });
    await userEvent.type(within(mkdirDialog).getByLabelText('Name'), 'releases');
    await userEvent.click(within(mkdirDialog).getByRole('button', { name: 'Review plan' }));
    const approval = await screen.findByRole('dialog', { name: 'Approve file operation' });
    await userEvent.click(within(approval).getByRole('button', { name: 'Cancel' }));

    // Select a file and verify secondary operations (Properties, Edit legacy) + Copy path bound notice
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select app.conf' }));
    await userEvent.click(screen.getByRole('button', { name: 'Copy remote path' }));
    const noticesWrap = await screen.findByTestId('files-notices');
    expect(noticesWrap.style.maxHeight).toBe('116px');

    await userEvent.click(screen.getByRole('button', { name: 'More file actions' }));
    const openedMenu = await screen.findByRole('menu', { name: 'More file actions' });
    expect(within(openedMenu).getByRole('menuitem', { name: 'Rename' })).toBeEnabled();
    expect(within(openedMenu).getByRole('menuitem', { name: 'Edit' })).toBeEnabled();
    expect(within(openedMenu).getByRole('menuitem', { name: 'Download selected…' })).toBeEnabled();
    await userEvent.click(within(openedMenu).getByRole('menuitem', { name: 'Properties' }));
    expect(await screen.findByRole('dialog', { name: 'Remote properties' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));

    // Simulate 960x640 compact slot height (240x421) -> notice maxHeight bounds tightly to 101px
    await act(async () => {
      triggerResize(section, 240, 421);
    });
    expect(section).toHaveClass('files-workspace--very-short');
    expect(screen.getByTestId('files-notices').style.maxHeight).toBe('101px');

    // Expand panel width above consolidation threshold (640x620) even with small window width (960)
    Object.defineProperty(window, 'innerWidth', { value: 960, configurable: true });
    await act(async () => {
      triggerResize(section, 640, 620);
    });
    expect(section).not.toHaveClass('files-workspace--consolidated');
    expect(section).not.toHaveClass('files-workspace--condensed-cols');
    expect(screen.queryByRole('button', { name: 'More file actions' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Rename' })).toBeEnabled();
    expect(screen.getByLabelText('Conflict')).toHaveValue('replace');

    // Also verify Legacy Edit via overflow menu after shrinking panel back
    await act(async () => {
      triggerResize(section, 259.5, 664);
    });
    await userEvent.click(screen.getByRole('button', { name: 'More file actions' }));
    await userEvent.click(within(screen.getByRole('menu', { name: 'More file actions' })).getByRole('menuitem', { name: 'Edit' }));
    expect(await screen.findByRole('dialog', { name: /Legacy text editor/i })).toBeInTheDocument();

    Object.defineProperty(window, 'innerWidth', { value: originalInnerWidth, configurable: true });
    view.unmount();
  });

  it('preserves dirty-editor rename protection in overflow menu and keeps Monaco + Terminal state across narrow resize/collapse transitions', async () => {
    const roDoc: RemoteReadOnlyDocument = {
      id: 'ro-r4-1',
      hostId: hostA.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      path: `${session.rootPath}/app.conf`,
      displayName: `${session.rootPath}/app.conf`,
      text: 'port=8080\n',
      originalBytes: 10,
      newline: 'lf',
      bom: false,
      maxBytes: 1048576,
      modifiedAt: null,
      permissions: '100644',
    };
    vi.mocked(filesApi.openReadOnly).mockResolvedValue(roDoc);
    vi.mocked(filesApi.openText).mockResolvedValue({
      id: 'ed-r4-1',
      hostId: hostA.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      path: `${session.rootPath}/app.conf`,
      text: 'port=8080\n',
      originalBytes: 10,
      newline: 'lf',
      bom: false,
      maxBytes: 1048576,
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    render(
      <QueryClientProvider client={client}>
        <App />
      </QueryClientProvider>,
    );

    await userEvent.click(await screen.findByRole('button', { name: `Open ${hostA.displayName}` }));
    await userEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Open terminal' }));
    await userEvent.click(screen.getByRole('button', { name: '3-pane' }));

    const filesRegion = await screen.findByRole('region', { name: `Files on ${hostA.displayName}` });
    await screen.findByRole('checkbox', { name: 'Select app.conf' });

    const grid = screen.getByTestId('workspace-split-grid');
    await act(async () => {
      triggerResize(grid, 980, 680);
      triggerResize(filesRegion, 259.5, 664);
    });
    expect(filesRegion).toHaveClass('files-workspace--consolidated');

    // Open app.conf in Monaco and make a dirty edit
    const filesActions = filesRegion.querySelector<HTMLElement>('.files-actions')!;
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select app.conf' }));
    await userEvent.click(within(filesActions).getByRole('button', { name: 'Edit in Monaco' }));
    const monacoInput = await screen.findByRole('textbox', {
      name: /Editable Monaco buffer for app\.conf/,
    });
    fireEvent.change(monacoInput, { target: { value: 'port=9090\n' } });
    expect(monacoInput).toHaveValue('port=9090\n');

    // Attempt Rename via More ▾ overflow menu -> MUST be blocked before backend planRename
    await userEvent.click(within(filesActions).getByRole('button', { name: 'More file actions' }));
    await userEvent.click(within(screen.getByRole('menu', { name: 'More file actions' })).getByRole('menuitem', { name: 'Rename' }));
    const renameDlg = await screen.findByRole('dialog', { name: 'Rename remote entry' });
    await userEvent.clear(within(renameDlg).getByLabelText('Name'));
    await userEvent.type(within(renameDlg).getByLabelText('Name'), 'app-renamed.conf');
    await userEvent.click(within(renameDlg).getByRole('button', { name: 'Review plan' }));
    expect(filesApi.planRename).not.toHaveBeenCalled();
    expect(screen.getByTestId('files-notices')).toHaveTextContent(/unsaved changes/i);

    // Trigger responsive auto-collapse on narrow width (< 628px) then restore (980x680)
    await act(async () => {
      triggerResize(grid, 580, 680);
    });
    expect(screen.getByTestId('workspace-narrow-banner')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /Editable Monaco buffer for app\.conf/ })).toHaveValue(
      'port=9090\n',
    );
    expect(terminalApi.open).toHaveBeenCalledTimes(1);

    await act(async () => {
      triggerResize(grid, 980, 680);
      triggerResize(filesRegion, 259.5, 664);
    });
    expect(screen.queryByTestId('workspace-narrow-banner')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /Editable Monaco buffer for app\.conf/ })).toHaveValue(
      'port=9090\n',
    );
    expect(terminalApi.open).toHaveBeenCalledTimes(1);
    expect(filesApi.open).toHaveBeenCalledTimes(1);
  });

  it('keeps narrow compact Files controls accessible including filter toggle and overflow trigger', async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    render(
      <QueryClientProvider client={client}>
        <App />
      </QueryClientProvider>,
    );

    await userEvent.click(await screen.findByRole('button', { name: `Open ${hostA.displayName}` }));
    await userEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Open terminal' }));
    await userEvent.click(screen.getByRole('button', { name: '3-pane' }));

    const filesRegion = await screen.findByRole('region', { name: `Files on ${hostA.displayName}` });
    await screen.findByRole('checkbox', { name: 'Select app.conf' });

    const grid = screen.getByTestId('workspace-split-grid');
    await act(async () => {
      triggerResize(grid, 960, 640);
      triggerResize(filesRegion, 250, 560);
    });
    expect(filesRegion).toHaveClass('files-workspace--consolidated');
    expect(filesRegion).toHaveClass('files-workspace--very-narrow');

    const filesActions = filesRegion.querySelector<HTMLElement>('.files-actions')!;
    expect(within(filesActions).getByRole('button', { name: 'Upload files' })).toBeInTheDocument();
    expect(within(filesActions).getByRole('button', { name: 'Edit in Monaco' })).toBeInTheDocument();
    expect(within(filesActions).getByRole('button', { name: 'More file actions' })).toBeInTheDocument();
    expect(within(filesActions).getByRole('button', { name: 'Follow terminal folder' })).toBeInTheDocument();

    const filterBtn = within(filesActions).getByRole('button', { name: 'Toggle filter' });
    expect(within(filesRegion).getByRole('textbox', { name: 'Filter loaded entries' })).toBeInTheDocument();
    await userEvent.click(filterBtn);
    expect(within(filesRegion).queryByRole('textbox', { name: 'Filter loaded entries' })).not.toBeInTheDocument();
    await userEvent.click(filterBtn);
    expect(within(filesRegion).getByRole('textbox', { name: 'Filter loaded entries' })).toBeInTheDocument();
    expect(within(filesRegion).getByRole('checkbox', { name: 'Show hidden' })).toBeInTheDocument();
  });
});
