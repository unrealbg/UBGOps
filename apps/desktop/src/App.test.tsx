import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Host, TerminalSession, UpdateOperationSnapshot } from '@ubgops/protocol';
import App from './App';
import { containersApi, hostApi, securityApi, logsApi, updateApi, terminalApi, filesApi, monitorApi } from './api/client';
import { useSelection } from './state/selection';
import { connected, disconnected, host } from './test/fixtures';

// Real workspace orchestration with an inert xterm boundary. TerminalWorkspace's
// own tests exercise the real TerminalPane against the established xterm mocks.
vi.mock('./features/terminal/TerminalPane', () => ({
  TerminalPane: ({ session, active, visible }: { session: TerminalSession; active: boolean; visible: boolean }) =>
    <div hidden={!active} data-testid={session.id} data-visible={visible}>
      <textarea aria-label={`Synthetic ${session.label}`} defaultValue="Synthetic local scrollback" />
    </div>,
}));

vi.mock('./features/editor/MonacoViewerSurface', () => ({
  default: ({ documentId, text, ariaLabel }: { documentId: string; text: string; ariaLabel: string }) => (
    <div data-testid="mock-monaco-surface" data-doc-id={documentId}>
      <textarea readOnly aria-label={ariaLabel} value={text} />
    </div>
  ),
}));

vi.mock('./api/client', async (original) => ({
  ...(await original<typeof import('./api/client')>()),
  securityApi: { get: vi.fn() },
  logsApi: { list: vi.fn() },
  containersApi: { list: vi.fn() },
  updateApi: { state: vi.fn(), check: vi.fn(), download: vi.fn(), install: vi.fn() },
  terminalApi: { list: vi.fn(), open: vi.fn(), close: vi.fn(), rename: vi.fn() },
  filesApi: { open: vi.fn(), list: vi.fn(), transfers: vi.fn(), openReadOnly: vi.fn(), cancelReadOnlyOpen: vi.fn() },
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
}));

function renderApp() {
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
  useSelection.setState({ hostId: null });
  vi.mocked(hostApi.list).mockResolvedValue([]);
  vi.mocked(hostApi.session).mockResolvedValue(disconnected);
  vi.mocked(terminalApi.list).mockReset().mockResolvedValue([]);
  vi.mocked(terminalApi.open).mockReset();
  vi.mocked(filesApi.open).mockReset();
  vi.mocked(filesApi.list).mockReset();
  vi.mocked(filesApi.openReadOnly).mockReset();
  vi.mocked(filesApi.cancelReadOnlyOpen).mockReset().mockResolvedValue(true);
  vi.mocked(filesApi.transfers).mockReset().mockResolvedValue([]);
  vi.mocked(monitorApi.sample).mockReset().mockImplementation(async (hostId, hostSessionId) => ({
    hostId, hostSessionId, observedAt: new Date().toISOString(), cpuUsagePercent: null,
    memoryUsedBytes: null, memoryTotalBytes: null, rootUsedBytes: null, rootTotalBytes: null,
    swapUsedBytes: null, swapTotalBytes: null, networkRxBytesPerSecond: null, networkTxBytesPerSecond: null, diskIo: null, warnings: [],
  }));
  vi.mocked(securityApi.get).mockResolvedValue({
    hostId: host.id,
    hostname: host.connection.hostname,
    port: host.connection.port,
    authentication: host.connection.authentication,
    endpointPin: null,
  });
  vi.mocked(containersApi.list).mockReset();
  vi.mocked(updateApi.state).mockReset();
  vi.mocked(updateApi.check).mockReset();
  vi.mocked(updateApi.download).mockReset();
  vi.mocked(updateApi.install).mockReset();
  vi.mocked(updateApi.state).mockResolvedValue({
    currentVersion: '0.1.0',
    phase: 'idle',
    availableVersion: null,
    announcementId: null,
    verifiedArtifactId: null,
    installationSupported: false,
  });
});

describe('unified SSH workspace', () => {
  let width = 1_000;
  let measure: ReturnType<typeof vi.spyOn>;
  const observers: Array<{ notify: () => void; disconnect: ReturnType<typeof vi.fn> }> = [];
  beforeEach(() => {
    width = 1_000;
    observers.length = 0;
    measure = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({
      width, height: 600, x: 0, y: 0, left: 0, top: 0, right: width, bottom: 600, toJSON() {},
    }));
    vi.stubGlobal('ResizeObserver', class {
      disconnect = vi.fn();
      constructor(notify: () => void) { observers.push({ notify, disconnect: this.disconnect }); }
      observe() {}
    });
    vi.stubGlobal('PointerEvent', class extends MouseEvent {
      pointerId: number;
      constructor(type: string, init: PointerEventInit) { super(type, init); this.pointerId = init.pointerId ?? 0; }
    });
    vi.mocked(hostApi.list).mockResolvedValue([host]);
    vi.mocked(hostApi.session).mockResolvedValue(connected);
    vi.mocked(terminalApi.open).mockImplementation(async (id, size) => ({ id: `${id}-pty`, hostId: id,
      hostSessionId: connected.hostSessionId!, label: 'Shell', size, state: 'open', error: null }));
    vi.mocked(filesApi.open).mockImplementation(async (id) => ({ id: `${id}-sftp`, hostId: id,
      hostSessionId: connected.hostSessionId!, protocolVersion: 3, rootPath: '/synthetic', extensions: [],
      limits: { maxPacketBytes: '262144', maxReadBytes: '65536', maxWriteBytes: '65536', maxOpenHandles: '64', clientChunkBytes: '65536', listingEntryCap: 5000 },
      observationRevision: 3 }));
    vi.mocked(filesApi.list).mockImplementation(async (session, path) => ({ hostId: session.hostId,
      hostSessionId: session.hostSessionId, sftpSessionId: session.id, path, partial: false, entryCap: 5000,
      entries: [{ name: 'synthetic-file', displayName: 'synthetic-file', path: `${path}/synthetic-file`,
        kind: 'file', sizeBytes: '1', modifiedAt: null, permissions: null, uid: null, gid: null }] }));
  });
  afterEach(() => { measure.mockRestore(); vi.unstubAllGlobals(); });
  async function openTerminal() {
    const client = renderApp();
    await userEvent.click(await screen.findByRole('button', { name: `Open ${host.displayName}` }));
    await userEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Open terminal' }));
    await screen.findByRole('textbox', { name: 'Synthetic Shell' });
    return client;
  }
  async function combine() {
    await userEvent.click(screen.getByRole('button', { name: 'Files panel' }));
    await screen.findByDisplayValue('/synthetic');
  }

  it('switches all three modes with stable PTY, SFTP, selection and private component state', async () => {
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    try {
      const client = await openTerminal();
      const terminal = screen.getByTestId(`${host.id}-pty`);
      const text = screen.getByRole('textbox', { name: 'Synthetic Shell' });
      await userEvent.type(text, ' retained');
      await combine();
      const files = screen.getByRole('region', { name: `Files on ${host.displayName}` });
      const selected = screen.getByRole('checkbox', { name: 'Select synthetic-file' });
      await userEvent.click(selected);
      await userEvent.click(screen.getByRole('button', { name: 'Maximize Files' }));
      expect(terminal).not.toBeVisible();
      expect(selected).toBeChecked();
      await userEvent.click(screen.getByRole('button', { name: 'Terminal' }));
      expect(screen.getByTestId(`${host.id}-pty`)).toBe(terminal);
      expect(text).toHaveValue('Synthetic local scrollback retained');
      expect(files).not.toBeVisible();
      await combine();
      expect(files).toBeVisible();
      await userEvent.click(screen.getByRole('button', { name: 'Files panel' }));
      expect(files).not.toBeVisible();
      await combine();
      expect(selected).toBeChecked();
      expect(terminalApi.open).toHaveBeenCalledOnce();
      expect(terminalApi.list).toHaveBeenCalledOnce();
      expect(filesApi.open).toHaveBeenCalledOnce();
      expect(filesApi.list).toHaveBeenCalledOnce();
      expect(JSON.stringify(client.getQueryCache().getAll().map((query) => query.state))).not.toContain('synthetic-file');
      expect(JSON.stringify(useSelection.getState())).not.toContain('synthetic-file');
      expect(storage).toHaveBeenCalled();
      for (const [key, value] of storage.mock.calls) {
        expect(key).toBe('ubgops.workspace.layout.v2');
        expect(value).not.toContain('synthetic-file');
        expect(value).not.toContain(host.id);
        expect(value).not.toContain('/synthetic');
      }
    } finally { storage.mockRestore(); }
  });

  it('clamps keyboard and captured pointer resizing to the container and releases drag on hide', async () => {
    await openTerminal();
    await combine();
    const separator = screen.getByRole('separator', { name: 'Resize files panel' });
    expect(separator).toHaveAttribute('aria-orientation', 'vertical');
    expect(Number(separator.getAttribute('aria-valuenow'))).toBeCloseTo(258, 0);
    fireEvent.keyDown(separator, { key: 'End' });
    expect(separator).toHaveAttribute('aria-valuenow', '612');
    fireEvent.keyDown(separator, { key: 'ArrowRight' });
    expect(separator).toHaveAttribute('aria-valuenow', '612');
    fireEvent.keyDown(separator, { key: 'Home' });
    fireEvent.keyDown(separator, { key: 'ArrowLeft' });
    expect(separator).toHaveAttribute('aria-valuenow', '240');
    fireEvent.keyDown(separator, { key: 'ArrowRight' });
    expect(separator).toHaveAttribute('aria-valuenow', '256');
    let captured = false;
    separator.setPointerCapture = vi.fn(() => { captured = true; });
    separator.hasPointerCapture = vi.fn(() => captured);
    separator.releasePointerCapture = vi.fn(() => { captured = false; });
    fireEvent.pointerDown(separator, { pointerId: 4, button: 0, clientX: 300 });
    expect(separator.setPointerCapture).toHaveBeenCalledWith(4);
    fireEvent.pointerMove(separator, { pointerId: 4, clientX: 5_000 });
    expect(separator).toHaveAttribute('aria-valuenow', '612');
    await userEvent.click(screen.getByRole('button', { name: 'Files panel' }));
    expect(separator.releasePointerCapture).toHaveBeenCalledWith(4);
    const prior = separator.getAttribute('aria-valuenow');
    fireEvent.pointerMove(separator, { pointerId: 4, clientX: 0 });
    expect(separator).toHaveAttribute('aria-valuenow', prior);
  });

  it('preserves a Files-first workspace when host connects and Terminal opens later', async () => {
    vi.mocked(hostApi.session).mockResolvedValue(disconnected);
    const client = renderApp();
    await userEvent.click(await screen.findByRole('button', { name: `Open ${host.displayName}` }));
    expect(terminalApi.list).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Files' }));
    expect(terminalApi.list).not.toHaveBeenCalled();

    vi.mocked(hostApi.session).mockResolvedValue(connected);
    await client.invalidateQueries({ queryKey: ['sessions', host.id] });
    await screen.findByDisplayValue('/synthetic');
    const files = screen.getByRole('region', { name: `Files on ${host.displayName}` });
    const selection = screen.getByRole('checkbox', { name: 'Select synthetic-file' });
    await userEvent.click(selection);
    expect(terminalApi.list).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    await screen.findByRole('button', { name: 'Open terminal' });
    await combine();
    expect(screen.getByRole('region', { name: `Files on ${host.displayName}` })).toBe(files);
    expect(selection).toBeChecked();
    expect(filesApi.open).toHaveBeenCalledOnce();
    expect(filesApi.list).toHaveBeenCalledOnce();
  });

  it('releases pointer capture on cancellation and unmount and disconnects the layout observer', async () => {
    const client = await openTerminal();
    await combine();
    const separator = screen.getByRole('separator');
    let captured = false;
    separator.setPointerCapture = vi.fn(() => { captured = true; });
    separator.hasPointerCapture = vi.fn(() => captured);
    separator.releasePointerCapture = vi.fn(() => { captured = false; });
    fireEvent.pointerDown(separator, { pointerId: 8, button: 0, clientX: 300 });
    fireEvent.pointerCancel(separator, { pointerId: 8 });
    expect(separator.releasePointerCapture).toHaveBeenCalledTimes(1);
    fireEvent.pointerDown(separator, { pointerId: 9, button: 0, clientX: 300 });
    await act(async () => { client.setQueryData(['hosts'], []); });
    await waitFor(() => expect(separator).not.toBeInTheDocument());
    expect(separator.releasePointerCapture).toHaveBeenCalledTimes(2);
    expect(observers.at(-1)!.disconnect).toHaveBeenCalledOnce();
  });

  it('collapses at narrow container widths and opens full Files without moving the terminal', async () => {
    await openTerminal();
    await combine();
    const terminal = screen.getByTestId(`${host.id}-pty`);
    const files = screen.getByRole('region', { name: `Files on ${host.displayName}` });
    act(() => { width = 600; observers.forEach((observer) => observer.notify()); });
    expect(files).not.toBeVisible();
    expect(screen.queryByRole('separator')).not.toBeInTheDocument();
    expect(screen.getByText(/Files panel auto-collapsed/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Show Files' }));
    expect(files).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    expect(screen.getByTestId(`${host.id}-pty`)).toBe(terminal);
    await userEvent.click(screen.getByRole('button', { name: 'Files panel' }));
    act(() => { width = 900; observers.forEach((observer) => observer.notify()); });
    expect(files).toBeVisible();
    expect(Number(screen.getByRole('separator').getAttribute('aria-valuenow'))).toBeLessThanOrEqual(512);
    expect(filesApi.open).toHaveBeenCalledOnce();
  });

  it('runs at most one monitoring poller across Overview, Terminal monitoring toggle, and Combine split', async () => {
    const other = { ...host, id: 'other-host', displayName: 'Other host' };
    vi.mocked(hostApi.list).mockResolvedValue([host, other]);
    vi.mocked(hostApi.session).mockImplementation(async (id) => ({ ...connected, hostId: id }));
    renderApp();
    await userEvent.click(await screen.findByRole('button', { name: `Open ${host.displayName}` }));
    expect(await screen.findByRole('region', { name: 'SSH workspace monitoring' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Live monitoring' })).not.toBeInTheDocument();

    // Terminal hides monitoring cards and System info by default.
    await userEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    expect(screen.queryByRole('region', { name: 'Live monitoring' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'System info' })).not.toBeInTheDocument();

    // Toggling Show monitoring mounts a single monitoring region cleanly.
    await userEvent.click(screen.getByRole('button', { name: 'Show monitoring' }));
    expect(screen.getAllByRole('region', { name: 'Live monitoring' })).toHaveLength(1);
    const sampleCountBeforeCombine = vi.mocked(monitorApi.sample).mock.calls.length;

    await userEvent.click(await screen.findByRole('button', { name: 'Open terminal' }));
    await combine();
    expect(screen.queryByRole('region', { name: 'SSH workspace monitoring' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('region', { name: 'Live monitoring' })).toHaveLength(1);
    expect(monitorApi.sample).toHaveBeenCalledTimes(sampleCountBeforeCombine);

    await userEvent.selectOptions(screen.getByLabelText('Select a host'), other.id);
    expect(screen.queryByRole('region', { name: `Files on ${host.displayName}` })).not.toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Select a host'), host.id);
    expect(screen.getAllByRole('region', { name: `Files on ${host.displayName}` })).toHaveLength(1);
    expect(screen.getAllByRole('region', { name: 'Live monitoring' })).toHaveLength(1);
    expect(filesApi.open).toHaveBeenCalledOnce();
    expect(terminalApi.open).toHaveBeenCalledOnce();
  });

  it('separates Overview and Terminal workspaces while keeping PTY and SFTP sessions mounted', async () => {
    renderApp();
    await userEvent.click(await screen.findByRole('button', { name: `Open ${host.displayName}` }));
    expect(await screen.findByRole('region', { name: 'SSH workspace monitoring' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Live monitoring' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'System info' })).toBeInTheDocument();

    await userEvent.click(await screen.findByRole('button', { name: 'Open terminal' }));
    const terminalNode = await screen.findByTestId(`${host.id}-pty`);
    const ptyInput = screen.getByRole('textbox', { name: 'Synthetic Shell' });
    await userEvent.type(ptyInput, ' persisted');
    await combine();

    // Switch to dedicated Terminal workspace: monitoring & System info hide by default, PTY & SFTP remain identical.
    await userEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    expect(screen.queryByRole('region', { name: 'Live monitoring' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'System info' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show monitoring' })).toBeInTheDocument();
    expect(screen.getByTestId(`${host.id}-pty`)).toBe(terminalNode);
    expect(screen.getByRole('textbox', { name: 'Synthetic Shell' })).toHaveValue(
      'Synthetic local scrollback persisted',
    );
    await combine();
    expect(screen.getByDisplayValue('/synthetic')).toBeVisible();

    // Show & Hide monitoring toggle in Terminal without disturbing PTY or SFTP.
    await userEvent.click(screen.getByRole('button', { name: 'Show monitoring' }));
    expect(screen.getByRole('region', { name: 'Live monitoring' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hide monitoring' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Hide monitoring' }));
    expect(screen.queryByRole('region', { name: 'Live monitoring' })).not.toBeInTheDocument();
    expect(screen.getByTestId(`${host.id}-pty`)).toBe(terminalNode);

    // Returning to Overview restores bottom monitoring strip and System info without remounting PTY/SFTP.
    await userEvent.click(
      within(screen.getByRole('navigation', { name: 'Host navigation' })).getByRole('button', {
        name: 'Overview',
      }),
    );
    expect(screen.getByRole('region', { name: 'SSH workspace monitoring' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'System info' })).toBeInTheDocument();
    expect(screen.getByTestId(`${host.id}-pty`)).toBe(terminalNode);
    expect(terminalApi.open).toHaveBeenCalledOnce();
    expect(filesApi.open).toHaveBeenCalledOnce();
  });

  it('renders bottom SSH workspace monitoring strip on connected Overview and toggles System info without interrupting PTY scrollback', async () => {
    renderApp();
    await userEvent.click(await screen.findByRole('button', { name: `Open ${host.displayName}` }));
    expect(await screen.findByRole('region', { name: 'SSH workspace monitoring' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Live monitoring' })).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Open terminal' }));
    const terminalNode = await screen.findByTestId(`${host.id}-pty`);
    const ptyInput = screen.getByRole('textbox', { name: 'Synthetic Shell' });
    await userEvent.type(ptyInput, ' unified');

    const sysInfoButton = screen.getByRole('button', { name: 'System info' });
    await userEvent.click(sysInfoButton);
    expect(screen.getByRole('region', { name: 'Host system details' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'System information' })).toBeInTheDocument();
    expect(screen.getByTestId(`${host.id}-pty`)).toBe(terminalNode);
    expect(screen.getByRole('textbox', { name: 'Synthetic Shell' })).toHaveValue(
      'Synthetic local scrollback unified',
    );

    await userEvent.click(screen.getByRole('button', { name: 'Hide system info' }));
    expect(screen.queryByRole('region', { name: 'Host system details' })).not.toBeInTheDocument();
    expect(screen.getByTestId(`${host.id}-pty`)).toBe(terminalNode);
    expect(terminalApi.open).toHaveBeenCalledOnce();
  });

  it('keeps the Terminal toolbar strictly above Live monitoring across toggles, combined files, and Focus restore', async () => {
    const client = await openTerminal();
    const ptyInput = await screen.findByRole('textbox', { name: 'Synthetic Shell' });
    await userEvent.type(ptyInput, ' stable');
    await combine();

    const toolbar = screen.getByRole('banner', { name: `${host.displayName} workspace toolbar` });
    await userEvent.click(within(toolbar).getByRole('button', { name: 'Show monitoring' }));

    const monitoring = screen.getByRole('region', { name: 'Live monitoring' });
    const hideBtn = within(toolbar).getByRole('button', { name: 'Hide monitoring' });
    expect(hideBtn).toBeInTheDocument();
    expect(
      toolbar.compareDocumentPosition(monitoring) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    await userEvent.click(within(toolbar).getByRole('button', { name: 'Focus' }));
    expect(screen.queryByRole('region', { name: 'Live monitoring' })).not.toBeInTheDocument();
    await userEvent.click(within(toolbar).getByRole('button', { name: 'Exit focus' }));
    expect(screen.getByRole('region', { name: 'Live monitoring' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: `Files on ${host.displayName}` })).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Synthetic Shell' })).toHaveValue(
      'Synthetic local scrollback stable',
    );
    expect(terminalApi.open).toHaveBeenCalledOnce();
    expect(filesApi.open).toHaveBeenCalledOnce();
    expect(client.isFetching()).toBeGreaterThanOrEqual(0);
  });
});

describe('manual update availability check', () => {
  it('does not check on mount, disables while pending, and allows a second manual check', async () => {
    let finishCheck!: (snapshot: UpdateOperationSnapshot) => void;
    vi.mocked(updateApi.check)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finishCheck = resolve;
        }),
      )
      .mockResolvedValueOnce({
        currentVersion: '0.1.0',
        phase: 'upToDate',
        availableVersion: null,
        announcementId: null,
        verifiedArtifactId: null,
        installationSupported: false,
      });
    renderApp();
    await screen.findByText('Your next server starts here.');
    await waitFor(() => expect(updateApi.state).toHaveBeenCalledTimes(1));
    expect(updateApi.check).not.toHaveBeenCalled();
    expect(updateApi.download).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    expect(updateApi.check).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Checking…' })).toBeDisabled();
    finishCheck({
      currentVersion: '0.1.0',
      phase: 'upToDate',
      availableVersion: null,
      announcementId: null,
      verifiedArtifactId: null,
      installationSupported: false,
    });
    expect(await screen.findByText('UBGOps 0.1.0 is up to date.')).toBeInTheDocument();
    const checkButton = screen.getByRole('button', { name: 'Check for updates' });
    expect(checkButton).toBeEnabled();
    expect(updateApi.check).toHaveBeenCalledTimes(1);

    await userEvent.click(checkButton);
    await waitFor(() => expect(updateApi.check).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('UBGOps 0.1.0 is up to date.')).toBeInTheDocument();
  });

  it('calls an available update announced and offers only explicit download and verify', async () => {
    vi.mocked(updateApi.check).mockResolvedValue({
      currentVersion: '0.1.0',
      phase: 'updateAnnounced',
      availableVersion: '0.2.0',
      announcementId: 'announcement-1',
      verifiedArtifactId: null,
      installationSupported: false,
    });
    renderApp();
    await waitFor(() => expect(updateApi.state).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    expect(await screen.findByText('Update 0.2.0 is announced.')).toBeInTheDocument();
    expect(
      screen.getByText('Download and verification require a separate explicit action.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/verified/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download and verify' })).toBeEnabled();
    expect(
      screen.queryByRole('button', { name: /install|restart|open release|copy url/i }),
    ).not.toBeInTheDocument();
  });

  it('downloads the exact announcement once and says verified only after the backend result', async () => {
    let finishDownload!: (snapshot: UpdateOperationSnapshot) => void;
    vi.mocked(updateApi.check).mockResolvedValue({
      currentVersion: '0.1.0',
      phase: 'updateAnnounced',
      availableVersion: '0.2.0',
      announcementId: 'announcement-1',
      verifiedArtifactId: null,
      installationSupported: false,
    });
    vi.mocked(updateApi.download).mockReturnValue(
      new Promise((resolve) => {
        finishDownload = resolve;
      }),
    );
    renderApp();
    await waitFor(() => expect(updateApi.state).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Download and verify' }));
    expect(updateApi.download).toHaveBeenCalledExactlyOnceWith('announcement-1');
    expect(screen.getByText('Downloading and verifying…')).toBeInTheDocument();
    expect(screen.queryByText(/was downloaded and verified/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Downloading…' })).toBeDisabled();

    finishDownload({
      currentVersion: '0.1.0',
      phase: 'verified',
      availableVersion: '0.2.0',
      announcementId: null,
      verifiedArtifactId: null,
      installationSupported: false,
    });
    expect(
      await screen.findByText(
        'Update 0.2.0 was downloaded and verified against the UBGOps updater key; not installed.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Download and verify' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /install|restart/i })).not.toBeInTheDocument();
  });

  it('requires a second explicit Windows install action and cancel preserves authority', async () => {
    vi.mocked(updateApi.state).mockResolvedValue({
      currentVersion: '0.1.0',
      phase: 'verified',
      availableVersion: '0.2.0',
      announcementId: null,
      verifiedArtifactId: 'verified-1',
      installationSupported: true,
    });
    vi.mocked(updateApi.install).mockReturnValue(new Promise(() => {}));
    renderApp();
    const install = await screen.findByRole('button', { name: 'Install update' });
    await userEvent.click(install);
    expect(updateApi.install).not.toHaveBeenCalled();
    expect(document.querySelector('.topbar .update-install-confirmation')).toBeNull();
    const dialog = screen.getByRole('dialog', { name: 'Confirm update installation' });
    expect(dialog).toHaveTextContent('UBGOps will not reopen automatically');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: 'Confirm update installation' })).not.toBeInTheDocument();
    expect(updateApi.install).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Install update' })).toBeEnabled();

    await userEvent.click(screen.getByRole('button', { name: 'Install update' }));
    const reopened = screen.getByRole('dialog', { name: 'Confirm update installation' });
    fireEvent(reopened, new Event('cancel', { cancelable: true }));
    expect(screen.queryByRole('dialog', { name: 'Confirm update installation' })).not.toBeInTheDocument();
    expect(updateApi.install).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: 'Install update' }));
    const finalDialog = screen.getByRole('dialog', { name: 'Confirm update installation' });
    await userEvent.click(within(finalDialog).getByRole('button', { name: 'Install and close UBGOps' }));
    expect(updateApi.install).toHaveBeenCalledExactlyOnceWith('verified-1');
    expect(screen.queryByRole('dialog', { name: 'Confirm update installation' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Preparing installer…' })).toBeDisabled();
  });

  it('keeps non-Windows verified state neutral without an install action', async () => {
    vi.mocked(updateApi.state).mockResolvedValue({
      currentVersion: '0.1.0',
      phase: 'verified',
      availableVersion: '0.2.0',
      announcementId: null,
      verifiedArtifactId: null,
      installationSupported: false,
    });
    renderApp();
    expect(
      await screen.findByText('In-app installation is not enabled on this platform.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /install/i })).not.toBeInTheDocument();
  });

  it('surfaces a safe sealed-state failure without retrying installation', async () => {
    vi.mocked(updateApi.state).mockResolvedValue({
      currentVersion: '0.1.0',
      phase: 'verified',
      availableVersion: '0.2.0',
      announcementId: null,
      verifiedArtifactId: 'verified-2',
      installationSupported: true,
    });
    vi.mocked(updateApi.install).mockRejectedValue({
      code: 'updateInstall',
      message:
        'The verified installer could not be launched. Close and restart UBGOps before continuing.',
      hostKey: null,
    });
    renderApp();
    await userEvent.click(await screen.findByRole('button', { name: 'Install update' }));
    await userEvent.click(screen.getByRole('button', { name: 'Install and close UBGOps' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Close and restart UBGOps');
    expect(updateApi.install).toHaveBeenCalledExactlyOnceWith('verified-2');
    expect(screen.getByRole('button', { name: 'Check for updates' })).toBeDisabled();
  });

  it('clears stale download authority on failure and requires a fresh check', async () => {
    vi.mocked(updateApi.check).mockResolvedValue({
      currentVersion: '0.1.0',
      phase: 'updateAnnounced',
      availableVersion: '0.2.0',
      announcementId: 'stale-id',
      verifiedArtifactId: null,
      installationSupported: false,
    });
    vi.mocked(updateApi.download).mockRejectedValue({
      code: 'updateConflict',
      message: 'The update state changed. Check for updates again.',
      hostKey: null,
    });
    renderApp();
    await waitFor(() => expect(updateApi.state).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Download and verify' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The update state changed. Check for updates again.',
    );
    expect(screen.queryByText('Update 0.2.0 is announced.')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Download and verify' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check for updates' })).toBeEnabled();
  });

  it('removes stale success when a new manual check fails and shows the safe error', async () => {
    vi.mocked(updateApi.check)
      .mockResolvedValueOnce({
        currentVersion: '0.1.0',
        phase: 'upToDate',
        availableVersion: null,
        announcementId: null,
        verifiedArtifactId: null,
        installationSupported: false,
      })
      .mockRejectedValueOnce({
        code: 'updateCheck',
        message: 'The update service could not be checked right now.',
        hostKey: null,
      });
    renderApp();
    await userEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    expect(await screen.findByText('UBGOps 0.1.0 is up to date.')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The update service could not be checked right now.',
    );
    expect(screen.queryByText('UBGOps 0.1.0 is up to date.')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check for updates' })).toBeEnabled();
    expect(updateApi.check).toHaveBeenCalledTimes(2);
  });
});

describe('workspace flows', () => {
  it('keeps container metadata out of query, mutation, selection and browser storage', async () => {
    const canary = 'synthetic container memory-only assertion';
    vi.mocked(hostApi.list).mockResolvedValue([host]);
    vi.mocked(hostApi.session).mockResolvedValue(connected);
    vi.mocked(containersApi.list).mockResolvedValue({
      hostId: host.id, hostSessionId: connected.hostSessionId!, observedAt: '2026-09-28T10:00:00Z', provider: 'dockerSystem',
      entries: [{ id: 'a'.repeat(64), name: canary, image: 'fixture/image:1', state: 'running', status: 'Up', ports: '', networks: 'bridge' }],
    });
    const localWrite = vi.spyOn(Storage.prototype, 'setItem');
    const client = renderApp();
    await userEvent.click(await screen.findByRole('button', { name: 'Open Test gateway' }));
    await userEvent.click(screen.getByRole('button', { name: 'Containers' }));
    expect(await screen.findByText(canary)).toBeInTheDocument();
    expect(JSON.stringify(client.getQueryCache().getAll().map((query) => query.state))).not.toContain(canary);
    expect(JSON.stringify(client.getMutationCache().getAll().map((mutation) => mutation.state))).not.toContain(canary);
    expect(JSON.stringify(useSelection.getState())).not.toContain(canary);
    expect(localWrite).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Security' }));
    expect(screen.queryByText(canary)).not.toBeInTheDocument();
    localWrite.mockRestore();
  });
  it('keeps journal content out of query, mutation, selection and browser storage', async () => {
    const canary = 'synthetic logs memory-only assertion';
    vi.mocked(hostApi.list).mockResolvedValue([host]);
    vi.mocked(hostApi.session).mockResolvedValue(connected);
    vi.mocked(logsApi.list).mockResolvedValue({ hostId: host.id, hostSessionId: connected.hostSessionId!, observedAt: '2026-09-27T10:00:00Z', entries: [
      { timestamp: '2026-09-27T10:00:00.000000Z', priority: 'info', unit: null, identifier: null, messageState: 'text', message: canary },
    ] });
    const localWrite = vi.spyOn(Storage.prototype, 'setItem');
    const client = renderApp();
    await userEvent.click(await screen.findByRole('button', { name: 'Open Test gateway' }));
    await userEvent.click(screen.getByRole('button', { name: 'Logs' }));
    expect(await screen.findByText(canary)).toBeInTheDocument();
    expect(JSON.stringify(client.getQueryCache().getAll().map((query) => query.state))).not.toContain(canary);
    expect(JSON.stringify(client.getMutationCache().getAll().map((mutation) => mutation.state))).not.toContain(canary);
    expect(JSON.stringify(useSelection.getState())).not.toContain(canary);
    expect(localWrite).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Security' }));
    expect(screen.queryByText(canary)).not.toBeInTheDocument();
    localWrite.mockRestore();
  });
  it('enables Services, Network, Security, Logs and Containers for the selected host', async () => {
    vi.mocked(hostApi.list).mockResolvedValue([host]);
    renderApp();
    await userEvent.click(await screen.findByRole('button', { name: 'Open Test gateway' }));
    const services = screen.getByRole('button', { name: 'Services' });
    expect(services).toBeEnabled();
    await userEvent.click(services);
    expect(await screen.findByText('Connect this host to inspect system services.')).toBeInTheDocument();
    const network = screen.getByRole('button', { name: 'Network' });
    expect(network).toBeEnabled();
    await userEvent.click(network);
    expect(await screen.findByText('Connect this host to inspect network interfaces.')).toBeInTheDocument();
    const security = screen.getByRole('button', { name: 'Security' });
    expect(security).toBeEnabled();
    await userEvent.click(security);
    expect(await screen.findByRole('heading', { name: 'Security' })).toBeInTheDocument();
    expect(await screen.findByText('Not pinned')).toBeInTheDocument();
    const logs = screen.getByRole('button', { name: 'Logs' });
    expect(logs).toBeEnabled();
    await userEvent.click(logs);
    expect(await screen.findByText('Connect this host to inspect recent system journal entries.')).toBeInTheDocument();
    expect(logsApi.list).not.toHaveBeenCalled();
    const containers = screen.getByRole('button', { name: 'Containers' });
    expect(containers).toBeEnabled();
    await userEvent.click(containers);
    expect(await screen.findByText('Connect this host to inspect local Docker containers.')).toBeInTheDocument();
    expect(containersApi.list).not.toHaveBeenCalled();
  });
  it('has an honest empty state and disables host workspaces without a selection', async () => {
    renderApp();
    expect(await screen.findByText('Your next server starts here.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Containers' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Services' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Logs' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Security' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Network' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Terminal' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Files' })).toBeDisabled();
  });
  it('saves credentials without retaining them in query caches, UI store or browser storage', async () => {
    const localWrite = vi.spyOn(Storage.prototype, 'setItem');
    let hosts: Host[] = [];
    vi.mocked(hostApi.list).mockImplementation(async () => hosts);
    vi.mocked(hostApi.save).mockImplementation(async (input) => {
      const saved = { ...input, id: host.id };
      hosts = [saved];
      return { host: saved, auditStatus: 'persisted' };
    });
    const client = renderApp();
    await userEvent.click(await screen.findByRole('button', { name: 'Add your first host' }));
    await userEvent.type(screen.getByLabelText('Display name'), 'Test gateway');
    await userEvent.type(screen.getByLabelText('Hostname or IP'), 'gateway.example.test');
    await userEvent.type(screen.getByLabelText('Username'), 'deploy');
    await userEvent.selectOptions(screen.getByLabelText('Method'), 'password');
    await userEvent.type(screen.getByLabelText('Password'), 'never-cache-this-secret');
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Add host' }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(hostApi.save).toHaveBeenCalledWith(
      expect.objectContaining({ displayName: 'Test gateway' }),
      { password: 'never-cache-this-secret', privateKey: null, passphrase: null },
    );
    expect(
      JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map((query) => query.state),
      ),
    ).not.toContain('never-cache-this-secret');
    expect(
      JSON.stringify(
        client
          .getMutationCache()
          .getAll()
          .map((mutation) => mutation.state),
      ),
    ).not.toContain('never-cache-this-secret');
    expect(JSON.stringify(useSelection.getState())).not.toContain('never-cache-this-secret');
    expect(localWrite).not.toHaveBeenCalled();
  });
  it('never displays another host’s discovery after switching selection', async () => {
    const other = {
      ...host,
      id: 'test-host-2',
      displayName: 'Test worker',
      connection: { ...host.connection, hostname: 'worker.example.test' },
    };
    vi.mocked(hostApi.list).mockResolvedValue([host, other]);
    vi.mocked(hostApi.session).mockImplementation(async (id) =>
      id === host.id ? connected : { ...disconnected, hostId: id },
    );
    renderApp();
    await screen.findByRole('button', { name: `Open ${host.displayName}` });
    await userEvent.selectOptions(screen.getByLabelText('Select a host'), host.id);
    expect(await screen.findByText('Debian GNU/Linux')).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Select a host'), other.id);
    expect(await screen.findByRole('heading', { name: 'Test worker' })).toBeInTheDocument();
    expect(screen.queryByText('Debian GNU/Linux')).not.toBeInTheDocument();
    expect(screen.getByText('Ready when you are')).toBeInTheDocument();
  });

  it('opens Command Palette with Ctrl+K, ignores Ctrl+Shift+K, and toggles Terminal focus without remounting active PTY/SFTP', async () => {
    const other: Host = {
      ...host,
      id: 'test-host-2',
      displayName: 'Test worker',
      connection: { ...host.connection, hostname: 'worker.example.test' },
    };
    vi.mocked(hostApi.list).mockResolvedValue([host, other]);
    vi.mocked(hostApi.session).mockResolvedValue(connected);
    vi.mocked(terminalApi.open).mockImplementation(async (id, size) => ({
      id: `${id}-pty`,
      hostId: id,
      hostSessionId: connected.hostSessionId!,
      label: 'Shell',
      size,
      state: 'open',
      error: null,
    }));

    const { container } = render(
      <QueryClientProvider
        client={
          new QueryClient({
            defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
          })
        }
      >
        <App />
      </QueryClientProvider>,
    );

    await userEvent.click(await screen.findByRole('button', { name: `Open ${host.displayName}` }));
    await userEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    await userEvent.click(screen.getByRole('button', { name: 'Show monitoring' }));
    expect(screen.getByRole('region', { name: 'Live monitoring' })).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Open terminal' }));
    const ptyInput = await screen.findByRole('textbox', { name: 'Synthetic Shell' });
    await userEvent.type(ptyInput, ' persisted');

    fireEvent.keyDown(window, { key: 'K', ctrlKey: true, shiftKey: true });
    expect(screen.queryByRole('dialog', { name: 'Command palette' })).not.toBeInTheDocument();

    const callsBeforeFocus = vi.mocked(monitorApi.sample).mock.calls.length;
    await userEvent.click(screen.getByRole('button', { name: 'Focus' }));
    expect(container.querySelector('.app-shell')).toHaveClass('app-shell--terminal-focus');
    expect(screen.queryByRole('region', { name: 'Live monitoring' })).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Synthetic Shell' })).toHaveValue(
      'Synthetic local scrollback persisted',
    );
    expect(terminalApi.open).toHaveBeenCalledOnce();

    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const palette = screen.getByRole('dialog', { name: 'Command palette' });
    expect(palette).toBeInTheDocument();
    await userEvent.click(within(palette).getByRole('option', { name: /Exit focus mode/i }));
    expect(container.querySelector('.app-shell')).not.toHaveClass('app-shell--terminal-focus');
    expect(screen.getByRole('region', { name: 'Live monitoring' })).toBeInTheDocument();
    expect(vi.mocked(monitorApi.sample).mock.calls.length).toBeGreaterThan(callsBeforeFocus);
    expect(screen.getByRole('textbox', { name: 'Synthetic Shell' })).toHaveValue(
      'Synthetic local scrollback persisted',
    );
    expect(terminalApi.open).toHaveBeenCalledOnce();
  });

  it('preserves active PTY across read-only Monaco viewing and disposes host models on host deletion', async () => {
    vi.mocked(hostApi.list).mockResolvedValue([host]);
    vi.mocked(hostApi.session).mockResolvedValue(connected);
    vi.mocked(terminalApi.open).mockImplementation(async (id, size) => ({
      id: `${id}-pty`,
      hostId: id,
      hostSessionId: connected.hostSessionId!,
      label: 'Shell',
      size,
      state: 'open',
      error: null,
    }));
    vi.mocked(filesApi.open).mockImplementation(async (id) => ({
      id: `${id}-sftp`,
      hostId: id,
      hostSessionId: connected.hostSessionId!,
      protocolVersion: 3,
      rootPath: '/synthetic',
      extensions: [],
      limits: {
        maxPacketBytes: '262144',
        maxReadBytes: '65536',
        maxWriteBytes: '65536',
        maxOpenHandles: '64',
        clientChunkBytes: '65536',
        listingEntryCap: 5000,
      },
      observationRevision: 3,
    }));
    vi.mocked(filesApi.list).mockImplementation(async (session, path) => ({
      hostId: session.hostId,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      path,
      partial: false,
      entryCap: 5000,
      entries: [
        {
          name: 'synthetic-file',
          displayName: 'synthetic-file',
          path: `${path}/synthetic-file`,
          kind: 'file',
          sizeBytes: '15',
          modifiedAt: null,
          permissions: '-rw-r--r--',
          uid: null,
          gid: null,
        },
      ],
    }));
    vi.mocked(filesApi.openReadOnly).mockResolvedValue({
      id: 'app-ro-1',
      hostId: host.id,
      hostSessionId: connected.hostSessionId!,
      sftpSessionId: `${host.id}-sftp`,
      path: '/synthetic/synthetic-file',
      displayName: '/synthetic/synthetic-file',
      text: 'service=ubgops\n',
      originalBytes: 15,
      newline: 'lf',
      bom: false,
      maxBytes: 1_048_576,
      modifiedAt: null,
      permissions: '-rw-r--r--',
    });
    vi.mocked(hostApi.disconnect).mockResolvedValue(undefined);
    vi.mocked(hostApi.delete).mockResolvedValue({ auditStatus: 'persisted' });

    const client = renderApp();
    await userEvent.click(await screen.findByRole('button', { name: `Open ${host.displayName}` }));
    await userEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Open terminal' }));
    const ptyInput = await screen.findByRole('textbox', { name: 'Synthetic Shell' });
    await userEvent.type(ptyInput, ' running');

    await userEvent.click(screen.getByRole('button', { name: 'Files' }));
    await screen.findByDisplayValue('/synthetic');
    await userEvent.click(screen.getByRole('button', { name: 'View' }));
    const surface = await screen.findByTestId('mock-monaco-surface');
    expect(surface).toHaveAttribute('data-doc-id', 'app-ro-1');

    await userEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    expect(screen.getByRole('textbox', { name: 'Synthetic Shell' })).toHaveValue(
      'Synthetic local scrollback running',
    );
    expect(terminalApi.open).toHaveBeenCalledOnce();

    // Deleting the host revokes & cleans up its read-only document state cleanly.
    await userEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Overview' }));
    vi.mocked(hostApi.session).mockResolvedValue(disconnected);
    await userEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    await userEvent.click(screen.getByRole('button', { name: 'Delete host' }));
    await waitFor(() => expect(hostApi.delete).toHaveBeenCalledWith(host.id));
    expect(screen.queryByTestId('mock-monaco-surface')).not.toBeInTheDocument();
    expect(client.getQueryCache().getAll().some((q) => JSON.stringify(q.state).includes('app-ro-1'))).toBe(false);
  });

  it('surfaces a non-fatal audit warning on host save and delete when audit persistence fails', async () => {
    let hosts: Host[] = [];
    vi.mocked(hostApi.list).mockImplementation(async () => hosts);
    vi.mocked(hostApi.save).mockImplementation(async (input) => {
      const saved = { ...input, id: host.id };
      hosts = [saved];
      return { host: saved, auditStatus: 'failed' };
    });
    vi.mocked(hostApi.delete).mockImplementation(async () => {
      hosts = [];
      return { auditStatus: 'failed' };
    });
    vi.mocked(hostApi.session).mockResolvedValue(disconnected);

    renderApp();
    await userEvent.click(await screen.findByRole('button', { name: 'Add your first host' }));
    await userEvent.type(screen.getByLabelText('Display name'), 'Audit Test Host');
    await userEvent.type(screen.getByLabelText('Hostname or IP'), 'audit.example.test');
    await userEvent.type(screen.getByLabelText('Username'), 'ops');
    await userEvent.selectOptions(screen.getByLabelText('Method'), 'password');
    await userEvent.type(screen.getByLabelText('Password'), 'synthetic-pw');
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Add host' }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(await screen.findByTestId('app-audit-warning-notice')).toHaveTextContent(
      'Saved host "Audit Test Host", but the local audit record could not be persisted.',
    );

    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    await userEvent.click(screen.getByRole('button', { name: 'Delete host' }));
    await waitFor(() => expect(hostApi.delete).toHaveBeenCalledWith(host.id));
    expect(await screen.findByTestId('app-audit-warning-notice')).toHaveTextContent(
      'Deleted host "Audit Test Host", but the local audit record could not be persisted.',
    );
  });

  it('toggles Editor Focus from viewer and Command Palette cleanly while keeping active PTY intact', async () => {
    vi.mocked(hostApi.list).mockResolvedValue([host]);
    vi.mocked(hostApi.session).mockResolvedValue(connected);
    vi.mocked(terminalApi.open).mockImplementation(async (id, size) => ({
      id: `${id}-pty`,
      hostId: id,
      hostSessionId: connected.hostSessionId!,
      label: 'Shell',
      size,
      state: 'open',
      error: null,
    }));
    vi.mocked(filesApi.open).mockImplementation(async (id) => ({
      id: `${id}-sftp`,
      hostId: id,
      hostSessionId: connected.hostSessionId!,
      protocolVersion: 3,
      rootPath: '/synthetic',
      extensions: [],
      limits: {
        maxPacketBytes: '262144',
        maxReadBytes: '65536',
        maxWriteBytes: '65536',
        maxOpenHandles: '64',
        clientChunkBytes: '65536',
        listingEntryCap: 5000,
      },
      observationRevision: 3,
    }));
    vi.mocked(filesApi.list).mockImplementation(async (session, path) => ({
      hostId: session.hostId,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      path,
      partial: false,
      entryCap: 5000,
      entries: [
        {
          name: 'Program.cs',
          displayName: 'Program.cs',
          path: `${path}/Program.cs`,
          kind: 'file',
          sizeBytes: '24',
          modifiedAt: null,
          permissions: '-rw-r--r--',
          uid: null,
          gid: null,
        },
      ],
    }));
    vi.mocked(filesApi.openReadOnly).mockResolvedValue({
      id: 'app-focus-ro-1',
      hostId: host.id,
      hostSessionId: connected.hostSessionId!,
      sftpSessionId: `${host.id}-sftp`,
      path: '/synthetic/Program.cs',
      displayName: '/synthetic/Program.cs',
      text: 'class Program {}\n',
      originalBytes: 17,
      newline: 'lf',
      bom: false,
      maxBytes: 1_048_576,
      modifiedAt: null,
      permissions: '-rw-r--r--',
    });

    const view = render(
      <QueryClientProvider
        client={
          new QueryClient({
            defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
          })
        }
      >
        <App />
      </QueryClientProvider>,
    );
    const shellRoot = view.container.querySelector('.app-shell')!;
    await userEvent.click(await screen.findByRole('button', { name: `Open ${host.displayName}` }));
    await userEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Open terminal' }));
    const ptyInput = await screen.findByRole('textbox', { name: 'Synthetic Shell' });
    await userEvent.type(ptyInput, ' focus-ok');

    await userEvent.click(screen.getByRole('button', { name: 'Files' }));
    await screen.findByDisplayValue('/synthetic');
    const filesRegion = screen.getByRole('region', { name: `Files on ${host.displayName}` });

    await userEvent.click(screen.getByRole('button', { name: 'View' }));
    await screen.findByTestId('mock-monaco-surface');

    await userEvent.click(screen.getByRole('button', { name: 'Maximize' }));
    expect(filesRegion).not.toBeVisible();
    await userEvent.click(within(screen.getByTestId('readonly-editor-panel')).getByRole('button', { name: 'Restore split' }));
    expect(filesRegion).toBeVisible();

    await userEvent.click(within(screen.getByRole('banner', { name: `${host.displayName} workspace toolbar` })).getByRole('button', { name: 'Focus' }));
    expect(shellRoot).toHaveClass('app-shell--workspace-focus');

    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const palette = screen.getByRole('dialog', { name: 'Command palette' });
    await userEvent.click(within(palette).getByRole('option', { name: /Exit focus mode/i }));
    expect(shellRoot).not.toHaveClass('app-shell--workspace-focus');

    // Closing the last document while focused restores the workspace and shell chrome cleanly.
    await userEvent.click(within(screen.getByRole('banner', { name: `${host.displayName} workspace toolbar` })).getByRole('button', { name: 'Focus' }));
    expect(shellRoot).toHaveClass('app-shell--workspace-focus');
    await userEvent.click(screen.getByRole('button', { name: 'Close Program.cs' }));
    await screen.findByTestId('readonly-editor-empty');
    await userEvent.click(within(screen.getByRole('banner', { name: `${host.displayName} workspace toolbar` })).getByRole('button', { name: 'Exit focus' }));
    expect(shellRoot).not.toHaveClass('app-shell--workspace-focus');

    await userEvent.click(
      within(screen.getByRole('navigation', { name: 'Host navigation' })).getByRole('button', {
        name: 'Terminal',
      }),
    );
    expect(screen.getByRole('textbox', { name: 'Synthetic Shell' })).toHaveValue(
      'Synthetic local scrollback focus-ok',
    );
    expect(terminalApi.open).toHaveBeenCalledOnce();
  });

  it('keeps Exit focus available across disconnect/reconnect and disables focus on Browse files, host switch, or Goal 02C Edit', async () => {
    const secondHost: Host = {
      ...host,
      id: 'host-2',
      displayName: 'Secondary Lab',
      connection: { ...host.connection, hostname: 'secondary.example.test' },
    };
    vi.mocked(hostApi.list).mockResolvedValue([host, secondHost]);
    const sessionsByHost: Record<string, typeof connected> = {
      [host.id]: connected,
      [secondHost.id]: { ...connected, hostId: secondHost.id, hostSessionId: 'session-2' },
    };
    vi.mocked(hostApi.session).mockImplementation(async (id) => sessionsByHost[id] ?? disconnected);
    vi.mocked(terminalApi.open).mockImplementation(async (id, size) => ({
      id: `${id}-pty`,
      hostId: id,
      hostSessionId: sessionsByHost[id]?.hostSessionId ?? 'session-1',
      label: 'Shell',
      size,
      state: 'open',
      error: null,
    }));
    vi.mocked(filesApi.open).mockImplementation(async (id) => ({
      id: `${id}-sftp`,
      hostId: id,
      hostSessionId: sessionsByHost[id]?.hostSessionId ?? 'session-1',
      protocolVersion: 3,
      rootPath: '/synthetic',
      extensions: [],
      limits: {
        maxPacketBytes: '262144',
        maxReadBytes: '65536',
        maxWriteBytes: '65536',
        maxOpenHandles: '64',
        clientChunkBytes: '65536',
        listingEntryCap: 5000,
      },
      observationRevision: 3,
    }));
    vi.mocked(filesApi.list).mockImplementation(async (session, path) => ({
      hostId: session.hostId,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      path,
      partial: false,
      entryCap: 5000,
      entries: [
        {
          name: 'Program.cs',
          displayName: 'Program.cs',
          path: `${path}/Program.cs`,
          kind: 'file',
          sizeBytes: '24',
          modifiedAt: null,
          permissions: '-rw-r--r--',
          uid: null,
          gid: null,
        },
      ],
    }));
    vi.mocked(filesApi.openReadOnly).mockResolvedValue({
      id: 'app-focus-ro-2',
      hostId: host.id,
      hostSessionId: connected.hostSessionId!,
      sftpSessionId: `${host.id}-sftp`,
      path: '/synthetic/Program.cs',
      displayName: '/synthetic/Program.cs',
      text: 'class Program {}\n',
      originalBytes: 17,
      newline: 'lf',
      bom: false,
      maxBytes: 1_048_576,
      modifiedAt: null,
      permissions: '-rw-r--r--',
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
    });
    const view = render(
      <QueryClientProvider client={client}>
        <App />
      </QueryClientProvider>,
    );
    const shellRoot = view.container.querySelector('.app-shell')!;
    await userEvent.click(await screen.findByRole('button', { name: `Open ${host.displayName}` }));
    await userEvent.click(screen.getByRole('button', { name: 'Files' }));
    await screen.findByDisplayValue('/synthetic');
    await userEvent.click(screen.getByRole('button', { name: 'View' }));
    await screen.findByTestId('mock-monaco-surface');
    await userEvent.click(within(screen.getByRole('banner', { name: `${host.displayName} workspace toolbar` })).getByRole('button', { name: 'Focus' }));
    expect(shellRoot).toHaveClass('app-shell--workspace-focus');

    // Disconnect and reconnect while focused: visible Exit focus control remains accessible.
    sessionsByHost[host.id] = { ...disconnected, observationRevision: 4 };
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['sessions', host.id] });
    });
    expect(await screen.findByText(/Disconnected read-only snapshot/)).toBeInTheDocument();
    expect(shellRoot).toHaveClass('app-shell--workspace-focus');
    expect(within(screen.getByRole('banner', { name: `${host.displayName} workspace toolbar` })).getByRole('button', { name: 'Exit focus' })).toBeInTheDocument();

    sessionsByHost[host.id] = {
      ...connected,
      hostSessionId: 'session-reconnected',
      observationRevision: 5,
    };
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['sessions', host.id] });
    });
    expect(within(screen.getByRole('banner', { name: `${host.displayName} workspace toolbar` })).getByRole('button', { name: 'Exit focus' })).toBeInTheDocument();

    // While Files is already visible, Show Files must not be rendered as a no-op.
    const filesRegion = screen.getByRole('region', { name: `Files on ${host.displayName}` });
    expect(screen.queryByRole('button', { name: 'Show Files' })).not.toBeInTheDocument();
    // Hide Files; Show Files now appears once in the editor and restores Files without unmounting the tab.
    await userEvent.click(screen.getByRole('button', { name: 'Files panel' }));
    expect(filesRegion).not.toBeVisible();
    expect(screen.getAllByRole('button', { name: 'Show Files' })).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Show Files' }));
    expect(filesRegion).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Show Files' })).not.toBeInTheDocument();

    // Switching hosts keeps chromeFocus scoped or exits cleanly without leaking host-1 viewer to host-2.
    await userEvent.click(within(screen.getByRole('banner', { name: `${host.displayName} workspace toolbar` })).getByRole('button', { name: 'Exit focus' }));
    expect(shellRoot).not.toHaveClass('app-shell--workspace-focus');
    await userEvent.selectOptions(screen.getByLabelText('Select a host'), secondHost.id);
    expect(shellRoot).not.toHaveClass('app-shell--workspace-focus');
    const hiddenTab = document.querySelector('.readonly-tab-name');
    expect(hiddenTab).toHaveTextContent('Program.cs');
    expect(hiddenTab).not.toBeVisible();
    expect(screen.queryByRole('tab', { name: /Program\.cs/ })).not.toBeInTheDocument();
  });

  it('suppresses native browser context menu outside editable fields while preserving inputs and textareas', async () => {
    renderApp();
    const shell = await screen.findByRole('main');
    const shellMenuEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    shell.dispatchEvent(shellMenuEvent);
    expect(shellMenuEvent.defaultPrevented).toBe(true);

    const input = document.createElement('input');
    const textarea = document.createElement('textarea');
    shell.append(input, textarea);
    try {
      const inputEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      input.dispatchEvent(inputEvent);
      expect(inputEvent.defaultPrevented).toBe(false);

      const textareaEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      textarea.dispatchEvent(textareaEvent);
      expect(textareaEvent.defaultPrevented).toBe(false);
    } finally {
      input.remove();
      textarea.remove();
    }
  });

  it('blocks browser reload and navigation shortcuts globally while refreshing active SFTP directory on F5 outside terminal and Monaco', async () => {
    const nested = '/synthetic/nested';
    vi.mocked(hostApi.list).mockResolvedValue([host]);
    vi.mocked(hostApi.session).mockResolvedValue(connected);
    vi.mocked(terminalApi.open).mockImplementation(async (id, size) => ({
      id: `${id}-pty`,
      hostId: id,
      hostSessionId: connected.hostSessionId!,
      label: 'Shell',
      size,
      state: 'open',
      error: null,
    }));
    vi.mocked(filesApi.open).mockImplementation(async (id) => ({
      id: `${id}-sftp`,
      hostId: id,
      hostSessionId: connected.hostSessionId!,
      protocolVersion: 3,
      rootPath: '/synthetic',
      extensions: [],
      limits: {
        maxPacketBytes: '262144',
        maxReadBytes: '65536',
        maxWriteBytes: '65536',
        maxOpenHandles: '64',
        clientChunkBytes: '65536',
        listingEntryCap: 5000,
      },
      observationRevision: 3,
    }));
    vi.mocked(filesApi.list).mockImplementation(async (session, path) => ({
      hostId: session.hostId,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      path,
      partial: false,
      entryCap: 5000,
      entries:
        path === nested
          ? [
              {
                name: 'app.conf',
                displayName: 'app.conf',
                path: `${nested}/app.conf`,
                kind: 'file',
                sizeBytes: '42',
                modifiedAt: null,
                permissions: '-rw-r--r--',
                uid: null,
                gid: null,
              },
            ]
          : [],
    }));

    renderApp();
    await userEvent.click(await screen.findByRole('button', { name: `Open ${host.displayName}` }));
    const addressInput = await screen.findByLabelText('Remote path');
    await userEvent.clear(addressInput);
    await userEvent.type(addressInput, `${nested}{Enter}`);
    await screen.findByText('app.conf');

    const shortcuts: KeyboardEventInit[] = [
      { key: 'F5', code: 'F5' },
      { key: 'F5', code: 'F5', shiftKey: true },
      { key: 'r', code: 'KeyR', ctrlKey: true },
      { key: 'р', code: 'KeyR', ctrlKey: true },
      { key: 'R', code: 'KeyR', ctrlKey: true, shiftKey: true },
      { key: 'ArrowLeft', code: 'ArrowLeft', altKey: true },
      { key: 'ArrowRight', code: 'ArrowRight', altKey: true },
      { key: 'BrowserRefresh' },
      { key: 'BrowserBack' },
      { key: 'BrowserForward' },
    ];
    for (const init of shortcuts) {
      const ev = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
      window.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(true);
    }

    // Window-level F5 (document.body focus) refreshes the active nested SFTP directory without resetting to root.
    vi.mocked(filesApi.list).mockClear();
    (document.activeElement as HTMLElement | null)?.blur?.();
    const f5Window = new KeyboardEvent('keydown', {
      key: 'F5',
      code: 'F5',
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(f5Window);
    expect(f5Window.defaultPrevented).toBe(true);
    await waitFor(() =>
      expect(filesApi.list).toHaveBeenCalledWith(expect.objectContaining({ id: `${host.id}-sftp` }), nested),
    );
    expect(screen.getByLabelText('Remote path')).toHaveValue(nested);

    // F5 / Ctrl+R inside .xterm or .monaco-editor and Ctrl+R inside <input> block reload without refreshing SFTP.
    const shell = screen.getByRole('main');
    const xterm = document.createElement('div');
    xterm.className = 'xterm';
    const xtermInput = document.createElement('textarea');
    xtermInput.className = 'xterm-helper-textarea';
    xterm.append(xtermInput);
    const monaco = document.createElement('div');
    monaco.className = 'monaco-editor';
    const monacoInput = document.createElement('textarea');
    monaco.append(monacoInput);
    const field = document.createElement('input');
    shell.append(xterm, monaco, field);
    try {
      vi.mocked(filesApi.list).mockClear();
      for (const [el, init] of [
        [xtermInput, { key: 'F5', code: 'F5' }],
        [xtermInput, { key: 'r', code: 'KeyR', ctrlKey: true }],
        [monacoInput, { key: 'F5', code: 'F5' }],
        [monacoInput, { key: 'r', code: 'KeyR', ctrlKey: true }],
        [field, { key: 'r', code: 'KeyR', ctrlKey: true }],
      ] as const) {
        const ev = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
        el.dispatchEvent(ev);
        expect(ev.defaultPrevented).toBe(true);
      }
      expect(filesApi.list).not.toHaveBeenCalled();
    } finally {
      xterm.remove();
      monaco.remove();
      field.remove();
    }
  });
});
