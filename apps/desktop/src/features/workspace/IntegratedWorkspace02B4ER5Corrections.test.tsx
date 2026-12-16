import { StrictMode } from 'react';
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
  rectsByElement: new WeakMap<Element, Partial<DOMRect> & { width: number; height: number }>(),
  observers: new Set<{ callback: ResizeObserverCallback; targets: Set<Element> }>(),
  fit: vi.fn(),
  focus: vi.fn(),
}));

function installBoundingClientRectStub() {
  return vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: Element,
  ) {
    const custom = layoutMocks.rectsByElement.get(this);
    const width = custom?.width ?? 1000;
    const height = custom?.height ?? 700;
    const top = custom?.top ?? 0;
    const left = custom?.left ?? 0;
    const right = custom?.right ?? left + width;
    const bottom = custom?.bottom ?? top + height;
    return {
      x: left,
      y: top,
      top,
      left,
      right,
      bottom,
      width,
      height,
      toJSON: () => ({}),
    } as DOMRect;
  });
}

function setRect(
  el: Element,
  rect: { top?: number; left?: number; right?: number; bottom?: number; width: number; height: number },
) {
  layoutMocks.rectsByElement.set(el, rect);
}

function triggerResize(
  el: Element,
  rect: number | { top?: number; left?: number; right?: number; bottom?: number; width: number; height: number },
  maybeHeight?: number,
) {
  const full =
    typeof rect === 'number'
      ? { width: rect, height: maybeHeight ?? 600 }
      : rect;
  setRect(el, full);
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
  listen: vi.fn(async () => () => {}),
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
    saveTextDocument: vi.fn(),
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
  id: 'host-r5',
  displayName: 'R5 Verification Host',
  connection: {
    hostname: 'r5.example.test',
    port: 22,
    username: 'ops',
    authentication: 'password',
  },
};

const session: SftpSessionInfo = {
  id: 'sftp-r5-1',
  hostId: hostA.id,
  hostSessionId: 'hs-r5-1',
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
  rootPath: '/srv/r5/config',
  observationRevision: 2,
};

function makeConnectedSession(): HostSession {
  return {
    hostId: hostA.id,
    hostSessionId: 'hs-r5-1',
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

function renderStandaloneFiles({
  connected = true,
  onLegacyModalGuardChange,
  strictMode = false,
}: {
  connected?: boolean;
  onLegacyModalGuardChange?: (active: boolean) => void;
  strictMode?: boolean;
} = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });

  if (!connected) {
    vi.mocked(hostApi.session).mockResolvedValue({
      hostId: hostA.id,
      hostSessionId: null,
      state: 'disconnected',
      error: null,
      identity: null,
      capabilities: [],
      discovery: null,
      observationRevision: 3,
      sftpChannel: { state: 'absent', sftpSessionId: null },
    });
  }

  const tree = (
    <QueryClientProvider client={client}>
      <FilesWorkspace
        host={hostA}
        visible
        presentation="compact"
        editorHoisted
        onShowFull={vi.fn()}
        onShowOverview={vi.fn()}
        onLegacyModalGuardChange={onLegacyModalGuardChange}
      />
    </QueryClientProvider>
  );

  return { client, ...render(strictMode ? <StrictMode>{tree}</StrictMode> : tree) };
}

describe('02B.4E-R5 defect regressions (DEF-02B4E-01, DEF-02B4E-02, DEF-02B4E-03)', () => {
  const originalInnerWidth = window.innerWidth;
  const originalInnerHeight = window.innerHeight;

  beforeEach(() => {
    vi.clearAllMocks();
    layoutMocks.observers.clear();
    globalThis.ResizeObserver = ControlledResizeObserver as unknown as typeof ResizeObserver;
    rectSpy = installBoundingClientRectStub();
    window.localStorage.clear();
    useSelection.setState({ hostId: null });

    Object.defineProperty(window, 'innerWidth', { value: 960, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 640, configurable: true });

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
      observedAt: '2026-12-16T09:00:00Z',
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
      id: 'term-r5-1',
      hostId: hostA.id,
      hostSessionId: 'hs-r5-1',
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
    vi.mocked(filesApi.properties).mockResolvedValue({
      name: 'app.conf',
      displayName: 'app.conf',
      path: `${session.rootPath}/app.conf`,
      kind: 'file',
      sizeBytes: '128',
      modifiedAt: null,
      permissions: '100644',
      uid: 1000,
      gid: 1000,
    });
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
    Object.defineProperty(window, 'innerWidth', { value: originalInnerWidth, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: originalInnerHeight, configurable: true });
    rectSpy?.mockRestore();
    rectSpy = null;
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it('DEF-02B4E-01: flips More overflow menu above and bounds maxHeight when space below trigger is constrained at 960x640, then recalculates on resize', async () => {
    renderStandaloneFiles({ connected: true });
    await screen.findByRole('checkbox', { name: 'Select app.conf' });

    const section = screen.getByRole('region', { name: `Files on ${hostA.displayName}` });
    await act(async () => {
      triggerResize(section, { top: 197, bottom: 611, left: 262, right: 502, width: 240, height: 414 });
    });

    const moreBtn = await screen.findByRole('button', { name: 'More file actions' });

    // Replicate observed 960x640 expanded-sidebar geometry with active notices pushing trigger down:
    // workspaceTop=197, workspaceBottom=611 (height 414), triggerTop=432, triggerBottom=458, viewportHeight=640
    setRect(moreBtn, { top: 432, bottom: 458, left: 440, right: 493, width: 53, height: 26 });
    await act(async () => {
      triggerResize(section, { top: 197, bottom: 611, left: 262, right: 502, width: 240, height: 414 });
      window.dispatchEvent(new Event('resize'));
    });

    await userEvent.click(moreBtn);
    const menu = await screen.findByRole('menu', { name: 'More file actions' });

    // Must flip above because spaceBelow (145px) < preferred menu height and spaceAbove (227px) > spaceBelow
    expect(menu).toHaveAttribute('data-placement', 'above');
    expect(menu).toHaveClass('files-actions-menu--above');
    expect(Number.parseInt(menu.style.maxHeight, 10)).toBeLessThanOrEqual(227);
    expect(Number.parseInt(menu.style.maxHeight, 10)).toBeGreaterThan(0);

    // Every menu operation + Conflict select remain reachable inside the menu
    expect(within(menu).getByRole('menuitem', { name: 'Properties' })).toBeInTheDocument();
    expect(within(menu).getByLabelText('Conflict')).toBeInTheDocument();

    // Resizing back to 1320x860 headroom (triggerTop=300, workspaceBottom=830 -> spaceBelow > 280) flips cleanly back to below
    Object.defineProperty(window, 'innerWidth', { value: 1320, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 860, configurable: true });
    setRect(moreBtn, { top: 274, bottom: 300, left: 495, right: 548, width: 53, height: 26 });
    await act(async () => {
      triggerResize(section, { top: 166, bottom: 830, left: 298, right: 558, width: 260, height: 664 });
      window.dispatchEvent(new Event('resize'));
    });

    expect(menu).toHaveAttribute('data-placement', 'below');
    expect(menu).not.toHaveClass('files-actions-menu--above');
    expect(Number.parseInt(menu.style.maxHeight, 10)).toBeLessThanOrEqual(280);
  });

  it('DEF-02B4E-02: Escape dismisses More menu cleanly when all commands are disabled and focus remains on trigger', async () => {
    renderStandaloneFiles({ connected: false });

    const section = screen.getByRole('region', { name: `Files on ${hostA.displayName}` });
    await act(async () => {
      triggerResize(section, { top: 197, bottom: 611, left: 262, right: 502, width: 240, height: 414 });
    });

    const moreBtn = await screen.findByRole('button', { name: 'More file actions' });
    await userEvent.click(moreBtn);

    const menu = await screen.findByRole('menu', { name: 'More file actions' });
    const menuItems = within(menu).getAllByRole('menuitem');
    expect(menuItems).toHaveLength(6);
    for (const item of menuItems) {
      expect(item).toBeDisabled();
    }
    expect(document.activeElement).toBe(moreBtn);

    // Pressing Escape while focus sits on trigger must close the menu, preserve focus on trigger, and dispatch 0 IPCs
    fireEvent.keyDown(moreBtn, { key: 'Escape' });
    expect(screen.queryByRole('menu', { name: 'More file actions' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(moreBtn);
    expect(moreBtn).toHaveAttribute('aria-expanded', 'false');
    expect(filesApi.planDelete).not.toHaveBeenCalled();
    expect(filesApi.planRename).not.toHaveBeenCalled();

    // Reopening + Tab to Conflict select + Shift+Tab + Escape still works with zero trap
    await userEvent.click(moreBtn);
    const reopened = await screen.findByRole('menu', { name: 'More file actions' });
    const conflictSel = within(reopened).getByLabelText('Conflict');
    conflictSel.focus();
    expect(document.activeElement).toBe(conflictSel);
    fireEvent.keyDown(conflictSel, { key: 'Escape' });
    expect(screen.queryByRole('menu', { name: 'More file actions' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(moreBtn);
  });

  it('DEF-02B4E-03: synchronous blocked Delete of dirty Monaco file does NOT wedge filesGuardActive or block Overview navigation', async () => {
    const roDoc: RemoteReadOnlyDocument = {
      id: 'ro-r5-1',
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
      id: 'ed-r5-1',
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
      triggerResize(grid, { width: 980, height: 680 });
      triggerResize(filesRegion, { width: 259.5, height: 664 });
    });

    // Open app.conf in Monaco and dirty it
    const filesActions = filesRegion.querySelector<HTMLElement>('.files-actions')!;
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select app.conf' }));
    await userEvent.click(within(filesActions).getByRole('button', { name: 'Edit in Monaco' }));
    const monacoInput = await screen.findByRole('textbox', {
      name: /Editable Monaco buffer for app\.conf/,
    });
    fireEvent.change(monacoInput, { target: { value: 'port=9999\n' } });

    // Repeated blocked Delete on dirty app.conf -> synchronous protection.blocked return every time
    await userEvent.click(within(filesActions).getByRole('button', { name: 'Delete' }));
    expect(filesApi.planDelete).not.toHaveBeenCalled();
    expect(await screen.findByRole('alert')).toHaveTextContent(/unsaved changes/i);

    await userEvent.click(within(filesActions).getByRole('button', { name: 'Delete' }));
    expect(filesApi.planDelete).not.toHaveBeenCalled();

    // Synchronously blocked Rename via More menu -> dialog closes & guard releases cleanly
    await userEvent.click(within(filesActions).getByRole('button', { name: 'More file actions' }));
    const moreMenu = await screen.findByRole('menu', { name: 'More file actions' });
    await userEvent.click(within(moreMenu).getByRole('menuitem', { name: 'Rename' }));
    const renameDialog = await screen.findByRole('dialog', { name: 'Rename remote entry' });
    const renameInput = within(renameDialog).getByRole('textbox');
    await userEvent.clear(renameInput);
    await userEvent.type(renameInput, 'renamed-app.conf');
    await userEvent.click(within(renameDialog).getByRole('button', { name: 'Review plan' }));
    expect(filesApi.planRename).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Rename remote entry' })).not.toBeInTheDocument());

    // CRITICAL: Files toggle MUST remain enabled and Overview navigation MUST succeed immediately!
    const filesToggle = screen.getByRole('button', { name: 'Files panel' });
    expect(filesToggle).toBeEnabled();

    const hostNav = screen.getByRole('navigation', { name: 'Host navigation' });
    await userEvent.click(within(hostNav).getByRole('button', { name: 'Overview' }));
    expect(screen.queryByText(/Complete or cancel the active file operation dialog/i)).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Disconnect' })).toBeInTheDocument();
  });

  it('DEF-02B4E-03 lifecycle: covers rejected async planning, cancelled/executed/failed approvals, overlapping legacy editor guard, repeated blocked ops, and StrictMode', async () => {
    const guardEvents: boolean[] = [];
    const roDoc: RemoteTextDocument = {
      id: 'txt-r5-1',
      hostId: hostA.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      path: `${session.rootPath}/app.conf`,
      text: 'port=8080\n',
      originalBytes: 10,
      newline: 'lf',
      bom: false,
      maxBytes: 1048576,
    };
    vi.mocked(filesApi.openText).mockResolvedValue(roDoc);

    const view = renderStandaloneFiles({
      connected: true,
      strictMode: true,
      onLegacyModalGuardChange: (active) => guardEvents.push(active),
    });

    await screen.findByRole('checkbox', { name: 'Select app.conf' });
    guardEvents.length = 0;

    // 1) Async planDelete rejection releases guard cleanly
    vi.mocked(filesApi.planDelete).mockRejectedValueOnce(new Error('permission denied'));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select app.conf' }));
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(guardEvents.at(-1)).toBe(false));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // 2) Successful async plan -> Cancel approval releases guard
    const deletePlan: FileOperationPlan = {
      id: 'plan-r5-del',
      hostId: hostA.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      kind: 'delete',
      risk: 'destructive',
      conflictPolicy: null,
      expiresAt: '2026-12-16T10:00:00Z',
      items: [
        {
          sourceDisplay: `${session.rootPath}/app.conf`,
          destinationDisplay: `${session.rootPath}/app.conf`,
          sizeBytes: '128',
        },
      ],
    };
    vi.mocked(filesApi.planDelete).mockResolvedValueOnce(deletePlan);
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const approveDlg = await screen.findByRole('dialog', { name: 'Approve file operation' });
    expect(guardEvents.at(-1)).toBe(true);
    await userEvent.click(within(approveDlg).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(guardEvents.at(-1)).toBe(false));

    // 3) Rename dialog cancelled releases guard cleanly
    await userEvent.click(screen.getByRole('button', { name: 'Rename' }));
    const renameDlg = await screen.findByRole('dialog', { name: 'Rename remote entry' });
    expect(guardEvents.at(-1)).toBe(true);
    await userEvent.click(within(renameDlg).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(guardEvents.at(-1)).toBe(false));

    // 4) Approval accepted & executed cleanly -> releases guard
    vi.mocked(filesApi.planDelete).mockResolvedValueOnce(deletePlan);
    vi.mocked(filesApi.execute).mockResolvedValueOnce(undefined as never);
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const approveExecDlg = await screen.findByRole('dialog', { name: 'Approve file operation' });
    await userEvent.click(within(approveExecDlg).getByRole('button', { name: 'Approve and execute' }));
    await waitFor(() => expect(filesApi.execute).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(guardEvents.at(-1)).toBe(false));

    // 5) Overlapping guard owner: Legacy RemoteTextEditor confirm keeps guard active across blocked Delete AND async planning rejection on subdir
    const checkboxBeforeLegacy = await screen.findByRole<HTMLInputElement>('checkbox', { name: 'Select app.conf' });
    if (!checkboxBeforeLegacy.checked) {
      await userEvent.click(checkboxBeforeLegacy);
    }
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const legacyDlg = await screen.findByRole('dialog', { name: /Legacy text editor/i });
    const legacyInput = within(legacyDlg).getByRole('textbox');
    await userEvent.type(legacyInput, '# dirty');
    await userEvent.click(within(legacyDlg).getByRole('button', { name: 'Close' }));
    const discardConfirm = await within(legacyDlg).findByRole('button', { name: /Discard changes/i });
    await waitFor(() => expect(guardEvents.at(-1)).toBe(true));

    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/unsaved quick-editor changes/i);
    expect(guardEvents.at(-1)).toBe(true);

    // Also verify async planDelete rejection on an unprotected target (subdir) keeps guard active while legacyEditorGuardActive is true
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select app.conf' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select subdir' }));
    vi.mocked(filesApi.planDelete).mockRejectedValueOnce(new Error('concurrent plan error'));
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(filesApi.planDelete).toHaveBeenCalledTimes(4));
    expect(guardEvents.at(-1)).toBe(true);

    await userEvent.click(discardConfirm);
    await waitFor(() => expect(guardEvents.at(-1)).toBe(false));

    // 6) Approval execution failure/exception path releases guard cleanly (and retains unknown protection)
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select subdir' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select app.conf' }));
    vi.mocked(filesApi.planDelete).mockResolvedValueOnce(deletePlan);
    vi.mocked(filesApi.execute).mockRejectedValueOnce(new Error('remote I/O failure'));
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const approveFailDlg = await screen.findByRole('dialog', { name: 'Approve file operation' });
    await userEvent.click(within(approveFailDlg).getByRole('button', { name: 'Approve and execute' }));
    await waitFor(() => expect(filesApi.execute).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(guardEvents.at(-1)).toBe(false));

    view.unmount();
    expect(guardEvents.at(-1)).toBe(false);
  });

  it('DEF-02B4E-03 disconnect & unmount: host disconnect while approval is active releases filesGuardActive cleanly', async () => {
    const guardEvents: boolean[] = [];
    const view = renderStandaloneFiles({
      connected: true,
      strictMode: true,
      onLegacyModalGuardChange: (active) => guardEvents.push(active),
    });

    await userEvent.click(await screen.findByRole('checkbox', { name: 'Select app.conf' }));
    guardEvents.length = 0;

    const deletePlan: FileOperationPlan = {
      id: 'plan-r5-disconnect',
      hostId: hostA.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      kind: 'delete',
      risk: 'destructive',
      conflictPolicy: null,
      expiresAt: '2026-12-16T10:00:00Z',
      items: [
        {
          sourceDisplay: `${session.rootPath}/app.conf`,
          destinationDisplay: `${session.rootPath}/app.conf`,
          sizeBytes: '128',
        },
      ],
    };
    vi.mocked(filesApi.planDelete).mockResolvedValueOnce(deletePlan);
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await screen.findByRole('dialog', { name: 'Approve file operation' });
    expect(guardEvents.at(-1)).toBe(true);

    vi.mocked(hostApi.session).mockResolvedValue({
      hostId: hostA.id,
      hostSessionId: null,
      state: 'disconnected',
      error: null,
      identity: null,
      capabilities: [],
      discovery: null,
      observationRevision: 4,
      sftpChannel: { state: 'absent', sftpSessionId: null },
    });
    await act(async () => {
      await view.client.invalidateQueries();
    });
    await waitFor(() => expect(guardEvents.at(-1)).toBe(false));

    view.unmount();
    expect(guardEvents.at(-1)).toBe(false);
  });
});
