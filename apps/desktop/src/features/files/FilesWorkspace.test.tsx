import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DirectoryListing, FileOperationPlan, RemoteTextDocument, SftpSessionInfo } from '@ubgops/protocol';
import { hostApi, filesApi } from '../../api/client';
import { hostKeys } from '../../api/queries';
import { connected, disconnected, host } from '../../test/fixtures';
import { FilesWorkspace } from './FilesWorkspace';
import { formatRemotePermissions } from './remotePath';
import { ReadOnlyEditorProvider, useReadOnlyEditor } from '../editor/ReadOnlyEditorRegistry';

vi.mock('../editor/MonacoViewerSurface', () => ({
  default: ({ documentId, text, ariaLabel }: { documentId: string; text: string; ariaLabel: string }) => (
    <div data-testid="mock-monaco-surface" data-doc-id={documentId}>
      <textarea readOnly aria-label={ariaLabel} value={text} />
    </div>
  ),
}));

vi.mock('../../api/client', async (original) => ({
  ...(await original<typeof import('../../api/client')>()),
  hostApi: { session: vi.fn() },
  filesApi: {
    open: vi.fn(), list: vi.fn(), properties: vi.fn(), chooseUploadFiles: vi.fn(),
    chooseUploadFolder: vi.fn(),
    openText: vi.fn(), openReadOnly: vi.fn(), cancelReadOnlyOpen: vi.fn(),
    planTextSave: vi.fn(), discardTextDocument: vi.fn(),
    chooseDownloadDirectory: vi.fn(),
    claimDragDropUpload: vi.fn(),
    discardDragDrop: vi.fn().mockResolvedValue(undefined),
    planUpload: vi.fn(),
    planDownload: vi.fn(),
    planCreateDirectory: vi.fn(),
    planCreateFile: vi.fn(),
    planRename: vi.fn(),
    planDelete: vi.fn(),
    planSetPermissions: vi.fn(),
    execute: vi.fn(), discardPlan: vi.fn(), discardGrant: vi.fn(),
    transfers: vi.fn(), cancel: vi.fn(), planRetry: vi.fn(),
  },
}));

const session: SftpSessionInfo = {
  id: 'sftp-1', hostId: host.id, hostSessionId: connected.hostSessionId!, protocolVersion: 3,
  extensions: [{ name: 'posix-rename@openssh.com', version: '1' }],
  limits: { maxPacketBytes: '262144', maxReadBytes: '65536', maxWriteBytes: '65536', maxOpenHandles: '64', clientChunkBytes: '65536', listingEntryCap: 5000 },
  rootPath: '/home/test',
  observationRevision: 2,
};

function listing(path: string, owner: Pick<SftpSessionInfo, 'id' | 'hostId' | 'hostSessionId'> = session): DirectoryListing {
  return {
    hostId: owner.hostId, hostSessionId: owner.hostSessionId, sftpSessionId: owner.id,
    path, partial: false, entryCap: 5000,
    entries: [{ name: 'данни.bin', displayName: 'данни.bin', path: `${path}/данни.bin`, kind: 'file', sizeBytes: '9007199254740993', modifiedAt: null, permissions: '100600', uid: 1000, gid: 1000 }],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

function uploadPlan(id = 'plan-upload'): FileOperationPlan {
  return {
    id, hostId: host.id, hostSessionId: session.hostSessionId, sftpSessionId: session.id,
    kind: 'upload', risk: 'moderate', conflictPolicy: 'skip', items: [], expiresAt: '2026-10-01T20:00:00Z',
  };
}

const nextSession: SftpSessionInfo = { ...session, id: 'sftp-2', hostSessionId: 'connection-2' };

const uploadGrant = { id: 'grant-upload', kind: 'uploadFiles' as const, items: [], expiresAt: '2026-10-01T20:00:00Z' };
const textDocument: RemoteTextDocument = {
  id: 'document-a', hostId: host.id, hostSessionId: session.hostSessionId, sftpSessionId: session.id,
  path: '/home/test/данни.bin', text: 'old', originalBytes: 3, newline: 'lf', bom: false, maxBytes: 1048576,
};

function renderFiles(visible = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const result = render(<QueryClientProvider client={client}><FilesWorkspace host={host} visible={visible} onShowOverview={vi.fn()} /></QueryClientProvider>);
  return { ...result, client };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(hostApi.session).mockResolvedValue(connected);
  vi.mocked(filesApi.open).mockResolvedValue(session);
  vi.mocked(filesApi.list).mockImplementation(async (owner, path) => listing(path, owner));
  vi.mocked(filesApi.transfers).mockResolvedValue([]);
  vi.mocked(filesApi.discardTextDocument).mockResolvedValue();
});

describe('Files workspace boundaries', () => {
  it('preserves one SFTP owner, directory, selection and history across full, compact and hidden modes', async () => {
    const view = renderFiles();
    await screen.findByDisplayValue('/home/test');
    const input = screen.getByLabelText('Remote path');
    await userEvent.clear(input);
    await userEvent.type(input, '/synthetic/sub{Enter}');
    const selection = await screen.findByRole('checkbox', { name: 'Select данни.bin' });
    await userEvent.click(selection);
    const workspace = screen.getByRole('region', { name: `Files on ${host.displayName}` });
    const showFull = vi.fn();
    const pane = (visible: boolean, presentation: 'full' | 'compact') => <QueryClientProvider client={view.client}>
      <FilesWorkspace host={host} visible={visible} presentation={presentation} onShowOverview={vi.fn()} onShowFull={showFull} />
    </QueryClientProvider>;
    view.rerender(pane(true, 'compact'));
    expect(screen.getByLabelText('Remote path')).toHaveValue('/synthetic/sub');
    expect(selection).toBeChecked();
    expect(screen.getByRole('button', { name: 'Back' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Upload files…' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Open full Files view' }));
    expect(showFull).toHaveBeenCalledOnce();
    view.rerender(pane(false, 'compact'));
    expect(workspace).not.toBeVisible();
    view.rerender(pane(true, 'full'));
    expect(screen.getByRole('region', { name: `Files on ${host.displayName}` })).toBe(workspace);
    expect(selection).toBeChecked();
    expect(filesApi.open).toHaveBeenCalledOnce();
    expect(filesApi.list).toHaveBeenCalledTimes(2);
  });

  it('keeps hidden approvals out of the native modal layer without executing or rebinding them', async () => {
    vi.mocked(filesApi.chooseUploadFiles).mockResolvedValue(uploadGrant);
    vi.mocked(filesApi.planUpload).mockResolvedValue(uploadPlan());
    vi.mocked(filesApi.execute).mockResolvedValue({ jobs: [], auditStatus: 'persisted' });
    const view = renderFiles();
    await screen.findByDisplayValue('/home/test');
    await userEvent.click(screen.getByRole('button', { name: 'Upload files…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Approve file operation' });
    view.rerender(<QueryClientProvider client={view.client}><FilesWorkspace host={host} visible={false} onShowOverview={vi.fn()} /></QueryClientProvider>);
    expect(dialog).not.toHaveAttribute('open');
    expect(document.querySelector('dialog[open]')).toBeNull();
    expect(filesApi.execute).not.toHaveBeenCalled();
    expect(filesApi.discardPlan).not.toHaveBeenCalled();
    view.rerender(<QueryClientProvider client={view.client}><FilesWorkspace host={host} visible presentation="compact" onShowOverview={vi.fn()} /></QueryClientProvider>);
    await userEvent.click(await screen.findByRole('button', { name: 'Approve and execute' }));
    expect(filesApi.execute).toHaveBeenCalledExactlyOnceWith(session, 'plan-upload');
    expect(filesApi.open).toHaveBeenCalledOnce();
    expect(filesApi.cancel).not.toHaveBeenCalled();
  });

  it('reuses an in-flight SFTP open across StrictMode and hidden transitions', async () => {
    const opening = deferred<SftpSessionInfo>();
    vi.mocked(filesApi.open).mockReturnValueOnce(opening.promise);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const pane = (visible: boolean) => <StrictMode><QueryClientProvider client={client}>
      <FilesWorkspace host={host} visible={visible} onShowOverview={vi.fn()} />
    </QueryClientProvider></StrictMode>;
    const view = render(pane(true));
    await waitFor(() => expect(filesApi.open).toHaveBeenCalledOnce());
    for (let transition = 0; transition < 3; transition += 1) {
      view.rerender(pane(false));
      view.rerender(pane(true));
      await act(async () => { await Promise.resolve(); });
      expect(filesApi.open).toHaveBeenCalledOnce();
    }
    view.rerender(pane(false));
    await act(async () => { opening.resolve(session); });
    expect(filesApi.list).not.toHaveBeenCalled();
    view.rerender(pane(true));
    await screen.findByDisplayValue('/home/test');
    expect(filesApi.open).toHaveBeenCalledOnce();
    expect(filesApi.list).toHaveBeenCalledOnce();
  });

  it('starts one fresh open on the first visible activation after a hidden rejection', async () => {
    const first = deferred<SftpSessionInfo>();
    const recovery = deferred<SftpSessionInfo>();
    vi.mocked(filesApi.open).mockReturnValueOnce(first.promise).mockReturnValueOnce(recovery.promise);
    const view = renderFiles();
    const pane = (visible: boolean) => <QueryClientProvider client={view.client}>
      <FilesWorkspace host={host} visible={visible} onShowOverview={vi.fn()} />
    </QueryClientProvider>;
    await waitFor(() => expect(filesApi.open).toHaveBeenCalledOnce());
    view.rerender(pane(false));
    await act(async () => { first.reject(new Error('Synthetic hidden open failure')); });
    expect(filesApi.open).toHaveBeenCalledOnce();
    expect(filesApi.list).not.toHaveBeenCalled();
    view.rerender(pane(true));
    await waitFor(() => expect(filesApi.open).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    const recovered = { ...session, id: 'sftp-recovered' };
    await act(async () => { recovery.resolve(recovered); });
    await screen.findByDisplayValue(recovered.rootPath);
    expect(filesApi.list).toHaveBeenCalledExactlyOnceWith(recovered, recovered.rootPath);
    view.rerender(pane(false));
    view.rerender(pane(true));
    expect(filesApi.open).toHaveBeenCalledTimes(2);
    expect(filesApi.list).toHaveBeenCalledOnce();
  });

  it('does not let an obsolete connection rejection evict the current pending open', async () => {
    const obsolete = deferred<SftpSessionInfo>();
    const current = deferred<SftpSessionInfo>();
    vi.mocked(filesApi.open).mockReturnValueOnce(obsolete.promise).mockReturnValueOnce(current.promise);
    const view = renderFiles();
    const pane = (visible: boolean) => <QueryClientProvider client={view.client}>
      <FilesWorkspace host={host} visible={visible} onShowOverview={vi.fn()} />
    </QueryClientProvider>;
    await waitFor(() => expect(filesApi.open).toHaveBeenCalledOnce());
    vi.mocked(hostApi.session).mockResolvedValue({ ...connected, hostSessionId: nextSession.hostSessionId });
    await act(async () => { view.client.setQueryData(hostKeys.session(host.id), { ...connected, hostSessionId: nextSession.hostSessionId }); });
    await waitFor(() => expect(filesApi.open).toHaveBeenCalledTimes(2));
    await act(async () => { obsolete.reject(new Error('Synthetic obsolete open failure')); });
    for (let transition = 0; transition < 2; transition += 1) {
      view.rerender(pane(false));
      view.rerender(pane(true));
      await act(async () => { await Promise.resolve(); });
      expect(filesApi.open).toHaveBeenCalledTimes(2);
    }
    await act(async () => { current.resolve(nextSession); });
    await screen.findByDisplayValue(nextSession.rootPath);
    expect(filesApi.list).toHaveBeenCalledExactlyOnceWith(nextSession, nextSession.rootPath);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not retry permanent failures without a new visibility or ownership transition', async () => {
    vi.useFakeTimers();
    const view = renderFiles(false);
    try {
      vi.mocked(filesApi.open).mockRejectedValue(new Error('Synthetic permanent open failure'));
      const pane = (visible: boolean) => <QueryClientProvider client={view.client}>
        <FilesWorkspace host={host} visible={visible} onShowOverview={vi.fn()} />
      </QueryClientProvider>;
      view.rerender(pane(true));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(filesApi.open).toHaveBeenCalledOnce();
      expect(screen.getByRole('alert')).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(filesApi.open).toHaveBeenCalledOnce();
      view.rerender(pane(false));
      view.rerender(pane(true));
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(filesApi.open).toHaveBeenCalledTimes(2);
      vi.mocked(hostApi.session).mockResolvedValue({ ...connected, hostSessionId: nextSession.hostSessionId });
      await act(async () => {
        view.client.setQueryData(hostKeys.session(host.id), { ...connected, hostSessionId: nextSession.hostSessionId });
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(filesApi.open).toHaveBeenCalledTimes(3);
      expect(filesApi.list).not.toHaveBeenCalled();
    } finally { view.unmount(); vi.useRealTimers(); }
  });

  it('stops transfer polling on hide without cancelling accepted backend work', async () => {
    vi.useFakeTimers();
    try {
      const view = renderFiles();
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(filesApi.transfers).toHaveBeenCalled();
      const calls = vi.mocked(filesApi.transfers).mock.calls.length;
      view.rerender(<QueryClientProvider client={view.client}><FilesWorkspace host={host} visible={false} onShowOverview={vi.fn()} /></QueryClientProvider>);
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      expect(filesApi.transfers).toHaveBeenCalledTimes(calls);
      expect(filesApi.cancel).not.toHaveBeenCalled();
      view.unmount();
    } finally { vi.useRealTimers(); }
  });

  it('rejects an SFTP open returned for a different SSH connection', async () => {
    vi.mocked(filesApi.open).mockResolvedValueOnce(nextSession);
    renderFiles();
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(filesApi.list).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Upload files…' })).toBeDisabled();
    expect(filesApi.execute).not.toHaveBeenCalled();
  });

  it('does not publish a directory listing returned under another SFTP owner', async () => {
    vi.mocked(filesApi.list).mockResolvedValueOnce({ ...listing('/synthetic'), sftpSessionId: 'other-sftp' });
    renderFiles();
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.queryByRole('checkbox', { name: 'Select данни.bin' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Remote path')).toHaveValue('');
    expect(filesApi.execute).not.toHaveBeenCalled();
  });

  it('keeps the old listing read-only when a replacement connection cannot refresh it', async () => {
    vi.mocked(filesApi.open).mockResolvedValueOnce(session).mockResolvedValueOnce(nextSession);
    const view = renderFiles();
    await screen.findByDisplayValue('/home/test');
    vi.mocked(filesApi.list).mockRejectedValueOnce(new Error('synthetic listing failure'));
    await act(async () => { view.client.setQueryData(hostKeys.session(host.id), { ...connected, hostSessionId: nextSession.hostSessionId }); });
    await waitFor(() => expect(filesApi.list).toHaveBeenCalledWith(nextSession, '/home/test'));
    expect(await screen.findByText(/This listing belongs to an old connection/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Upload files…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'New directory' })).toBeDisabled();
    expect(filesApi.execute).not.toHaveBeenCalled();
  });

  it('places the focused editor in the primary Files slot and restores the listing on Close', async () => {
    vi.mocked(filesApi.openText).mockResolvedValue(textDocument);
    renderFiles();
    await screen.findByRole('checkbox', { name: 'Select данни.bin' });
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select данни.bin' }));
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));

    const workspace = screen.getByRole('region', { name: `Files on ${host.displayName}` });
    const editor = await screen.findByRole('region', { name: 'Remote text editor' });
    expect(editor.parentElement).toBe(workspace);
    expect(workspace.querySelector('.files-table-wrap')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Remote text' })).toHaveFocus();
    expect(workspace.querySelector('.transfer-queue')).toBeInTheDocument();
    expect(editor.compareDocumentPosition(workspace.querySelector('.transfer-queue')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('region', { name: 'Remote text editor' })).not.toBeInTheDocument();
    expect(workspace.querySelector('.files-table-wrap')).toBeInTheDocument();
    expect(filesApi.discardTextDocument).toHaveBeenCalledExactlyOnceWith(
      { hostId: session.hostId, hostSessionId: session.hostSessionId, id: session.id }, textDocument.id);
  });

  it('enables Edit only for one selected regular file', async () => {
    vi.mocked(filesApi.list).mockImplementation(async (_, path) => ({
      ...listing(path), entries: [
        ...listing(path).entries,
        { name: 'folder', displayName: 'folder', path: `${path}/folder`, kind: 'directory', sizeBytes: null, modifiedAt: null, permissions: null, uid: null, gid: null },
        { name: 'link', displayName: 'link', path: `${path}/link`, kind: 'symlink', sizeBytes: null, modifiedAt: null, permissions: null, uid: null, gid: null },
      ],
    }));
    renderFiles();
    const edit = await screen.findByRole('button', { name: 'Edit' });
    expect(edit).toBeDisabled();
    await screen.findByRole('checkbox', { name: 'Select folder' });
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select folder' }));
    expect(edit).toBeDisabled();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select folder' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select link' }));
    expect(edit).toBeDisabled();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select link' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select данни.bin' }));
    expect(edit).toBeEnabled();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select folder' }));
    expect(edit).toBeDisabled();
  });

  it('keeps a dirty editor mounted while Files is hidden and blocks replacing it', async () => {
    vi.mocked(filesApi.openText).mockResolvedValue(textDocument);
    const result = renderFiles();
    await screen.findByRole('checkbox', { name: 'Select данни.bin' });
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select данни.bin' }));
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const editor = await screen.findByRole('textbox', { name: 'Remote text' });
    await userEvent.type(editor, 'new');
    expect(screen.getByRole('button', { name: 'Edit' })).toBeDisabled();
    const workspace = screen.getByRole('region', { name: `Files on ${host.displayName}` });
    result.rerender(<QueryClientProvider client={result.client}><FilesWorkspace host={host} visible={false} onShowOverview={vi.fn()} /></QueryClientProvider>);
    expect(workspace).toBeInTheDocument();
    expect(workspace).not.toBeVisible();
    expect(screen.queryByRole('textbox', { name: 'Remote text' })).not.toBeInTheDocument();
    expect(filesApi.discardTextDocument).not.toHaveBeenCalled();
    result.rerender(<QueryClientProvider client={result.client}><FilesWorkspace host={host} visible onShowOverview={vi.fn()} /></QueryClientProvider>);
    expect(screen.getByRole('region', { name: `Files on ${host.displayName}` })).toBe(workspace);
    expect(screen.getByRole('textbox', { name: 'Remote text' })).toHaveValue('oldnew');
    expect(filesApi.openText).toHaveBeenCalledOnce();
    expect(filesApi.discardTextDocument).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(await screen.findByRole('dialog', { name: 'Discard unsaved changes?' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(screen.queryByRole('region', { name: 'Remote text editor' })).not.toBeInTheDocument();
    expect(workspace.querySelector('.files-table-wrap')).toBeInTheDocument();
    expect(filesApi.discardTextDocument).toHaveBeenCalledExactlyOnceWith(
      { hostId: session.hostId, hostSessionId: session.hostSessionId, id: session.id }, textDocument.id);
  });
  it('retires a delayed open token under its old session after disconnect', async () => {
    const opening = deferred<Awaited<ReturnType<typeof filesApi.openText>>>();
    vi.mocked(filesApi.openText).mockReturnValue(opening.promise);
    const view = renderFiles();
    await screen.findByRole('checkbox', { name: 'Select данни.bin' });
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select данни.bin' }));
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await act(async () => { view.client.setQueryData(hostKeys.session(host.id), disconnected); });
    await screen.findByText(/Connect this host to browse files/);
    await act(async () => { opening.resolve({
      id: 'delayed-document', hostId: host.id, hostSessionId: session.hostSessionId, sftpSessionId: session.id,
      path: '/home/test/данни.bin', text: 'old', originalBytes: 3, newline: 'lf', bom: false, maxBytes: 1048576,
    }); await opening.promise; });
    expect(screen.queryByRole('textbox', { name: 'Remote text' })).not.toBeInTheDocument();
    expect(filesApi.discardTextDocument).toHaveBeenCalledExactlyOnceWith(
      { hostId: session.hostId, hostSessionId: session.hostSessionId, id: session.id }, 'delayed-document');
  });
  it('does not surface a delayed upload plan after disconnect', async () => {
    const planning = deferred<FileOperationPlan>();
    vi.mocked(filesApi.chooseUploadFiles).mockResolvedValue(uploadGrant);
    vi.mocked(filesApi.planUpload).mockReturnValue(planning.promise);
    const view = renderFiles();
    await screen.findByDisplayValue('/home/test');
    await userEvent.click(screen.getByRole('button', { name: 'Upload files…' }));
    await waitFor(() => expect(filesApi.planUpload).toHaveBeenCalledOnce());
    await act(async () => { view.client.setQueryData(hostKeys.session(host.id), disconnected); });
    await screen.findByText(/Connect this host to browse files/);
    await act(async () => { planning.resolve(uploadPlan()); await planning.promise; });
    expect(screen.queryByRole('dialog', { name: 'Approve file operation' })).not.toBeInTheDocument();
    expect(filesApi.discardPlan).toHaveBeenCalledWith(session, 'plan-upload');
  });

  it('does not rebind an old upload approval to a new SFTP session', async () => {
    const planning = deferred<FileOperationPlan>();
    vi.mocked(filesApi.open).mockResolvedValueOnce(session).mockResolvedValueOnce(nextSession);
    vi.mocked(filesApi.chooseUploadFiles).mockResolvedValue(uploadGrant);
    vi.mocked(filesApi.planUpload).mockReturnValue(planning.promise);
    const view = renderFiles();
    await screen.findByDisplayValue('/home/test');
    await userEvent.click(screen.getByRole('button', { name: 'Upload files…' }));
    await waitFor(() => expect(filesApi.planUpload).toHaveBeenCalledOnce());
    await act(async () => { view.client.setQueryData(hostKeys.session(host.id), disconnected); });
    await screen.findByText(/Connect this host to browse files/);
    await act(async () => { view.client.setQueryData(hostKeys.session(host.id), { ...connected, hostSessionId: nextSession.hostSessionId }); });
    await waitFor(() => expect(filesApi.list).toHaveBeenCalledWith(nextSession, '/home/test'));
    await act(async () => { planning.resolve(uploadPlan()); await planning.promise; });
    expect(screen.queryByRole('dialog', { name: 'Approve file operation' })).not.toBeInTheDocument();
    expect(filesApi.discardPlan).toHaveBeenCalledWith(session, 'plan-upload');
    expect(filesApi.discardPlan).not.toHaveBeenCalledWith(nextSession, 'plan-upload');
    expect(filesApi.execute).not.toHaveBeenCalled();
  });

  it('ignores an old planning response when the connected SSH identity changes', async () => {
    const planning = deferred<FileOperationPlan>();
    vi.mocked(filesApi.open).mockResolvedValueOnce(session).mockResolvedValueOnce(nextSession);
    vi.mocked(filesApi.chooseUploadFiles).mockResolvedValue(uploadGrant);
    vi.mocked(filesApi.planUpload).mockReturnValue(planning.promise);
    const view = renderFiles();
    await screen.findByDisplayValue('/home/test');
    await userEvent.click(screen.getByRole('button', { name: 'Upload files…' }));
    await waitFor(() => expect(filesApi.planUpload).toHaveBeenCalledOnce());
    await act(async () => { view.client.setQueryData(hostKeys.session(host.id), { ...connected, hostSessionId: nextSession.hostSessionId }); });
    await waitFor(() => expect(filesApi.list).toHaveBeenCalledWith(nextSession, '/home/test'));
    await act(async () => { planning.resolve(uploadPlan()); await planning.promise; });
    expect(screen.queryByRole('dialog', { name: 'Approve file operation' })).not.toBeInTheDocument();
    expect(filesApi.discardPlan).toHaveBeenCalledWith(session, 'plan-upload');
    expect(filesApi.execute).not.toHaveBeenCalled();
  });

  it('ignores a delayed download plan after disconnect and discards under its old owner', async () => {
    const planning = deferred<FileOperationPlan>();
    vi.mocked(filesApi.chooseDownloadDirectory).mockResolvedValue({
      id: 'grant-download', kind: 'downloadDirectory', items: [], expiresAt: '2026-10-01T20:00:00Z',
    });
    vi.mocked(filesApi.planDownload).mockReturnValue(planning.promise);
    const view = renderFiles();
    await screen.findByDisplayValue('/home/test');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select данни.bin' }));
    await userEvent.click(screen.getByRole('button', { name: 'Download selected…' }));
    await waitFor(() => expect(filesApi.planDownload).toHaveBeenCalledOnce());
    await act(async () => { view.client.setQueryData(hostKeys.session(host.id), disconnected); });
    await screen.findByText(/Connect this host to browse files/);
    const plan = { ...uploadPlan('plan-download-stale'), kind: 'download' as const };
    await act(async () => { planning.resolve(plan); await planning.promise; });
    expect(screen.queryByRole('dialog', { name: 'Approve file operation' })).not.toBeInTheDocument();
    expect(filesApi.discardPlan).toHaveBeenCalledWith(session, 'plan-download-stale');
  });

  it('removes an already visible approval when the host disconnects', async () => {
    vi.mocked(filesApi.chooseUploadFiles).mockResolvedValue(uploadGrant);
    vi.mocked(filesApi.planUpload).mockResolvedValue(uploadPlan());
    const view = renderFiles();
    await screen.findByDisplayValue('/home/test');
    await userEvent.click(screen.getByRole('button', { name: 'Upload files…' }));
    expect(await screen.findByRole('dialog', { name: 'Approve file operation' })).toBeInTheDocument();
    await act(async () => { view.client.setQueryData(hostKeys.session(host.id), disconnected); });
    await screen.findByText(/Connect this host to browse files/);
    expect(screen.queryByRole('dialog', { name: 'Approve file operation' })).not.toBeInTheDocument();
    expect(filesApi.execute).not.toHaveBeenCalled();
  });

  it('executes a current approval once and removes it before a second click', async () => {
    vi.mocked(filesApi.chooseUploadFiles).mockResolvedValue(uploadGrant);
    vi.mocked(filesApi.planUpload).mockResolvedValue(uploadPlan());
    vi.mocked(filesApi.execute).mockResolvedValue({ jobs: [], auditStatus: 'persisted' });
    renderFiles();
    await screen.findByDisplayValue('/home/test');
    await userEvent.click(screen.getByRole('button', { name: 'Upload files…' }));
    const approve = await screen.findByRole('button', { name: 'Approve and execute' });
    await act(async () => { fireEvent.click(approve); fireEvent.click(approve); });
    await waitFor(() => expect(filesApi.execute).toHaveBeenCalledTimes(1));
    expect(filesApi.execute).toHaveBeenCalledWith(session, 'plan-upload');
    expect(screen.queryByRole('dialog', { name: 'Approve file operation' })).not.toBeInTheDocument();
  });

  it('handles an in-flight Approve rejection after disconnect without retrying', async () => {
    let rejectExecute!: (reason: Error) => void;
    vi.mocked(filesApi.chooseUploadFiles).mockResolvedValue(uploadGrant);
    vi.mocked(filesApi.planUpload).mockResolvedValue(uploadPlan());
    vi.mocked(filesApi.execute).mockReturnValue(new Promise((_, reject) => { rejectExecute = reject; }));
    vi.mocked(filesApi.discardPlan).mockResolvedValue(undefined);
    const view = renderFiles();
    await screen.findByDisplayValue('/home/test');
    await userEvent.click(screen.getByRole('button', { name: 'Upload files…' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Approve and execute' }));
    expect(filesApi.execute).toHaveBeenCalledTimes(1);
    await act(async () => { view.client.setQueryData(hostKeys.session(host.id), disconnected); });
    await screen.findByText(/Connect this host to browse files/);
    await act(async () => { rejectExecute(new Error('SFTP closed')); });
    expect(screen.queryByRole('dialog', { name: 'Approve file operation' })).not.toBeInTheDocument();
    expect(filesApi.execute).toHaveBeenCalledTimes(1);
  });

  it('drops a visible old approval when the connected SSH identity changes', async () => {
    vi.mocked(filesApi.open).mockResolvedValueOnce(session).mockResolvedValueOnce(nextSession);
    vi.mocked(filesApi.chooseUploadFiles).mockResolvedValue(uploadGrant);
    vi.mocked(filesApi.planUpload).mockResolvedValue(uploadPlan());
    const view = renderFiles();
    await screen.findByDisplayValue('/home/test');
    await userEvent.click(screen.getByRole('button', { name: 'Upload files…' }));
    expect(await screen.findByRole('dialog', { name: 'Approve file operation' })).toBeInTheDocument();
    await act(async () => { view.client.setQueryData(hostKeys.session(host.id), { ...connected, hostSessionId: nextSession.hostSessionId }); });
    await waitFor(() => expect(filesApi.list).toHaveBeenCalledWith(nextSession, '/home/test'));
    expect(screen.queryByRole('dialog', { name: 'Approve file operation' })).not.toBeInTheDocument();
    expect(filesApi.execute).not.toHaveBeenCalled();
  });

  it('ignores a delayed create-directory plan after disconnect', async () => {
    const planning = deferred<FileOperationPlan>();
    vi.mocked(filesApi.planCreateDirectory).mockReturnValue(planning.promise);
    const view = renderFiles();
    await screen.findByDisplayValue('/home/test');
    await userEvent.click(screen.getByRole('button', { name: 'New directory' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'new-directory');
    await userEvent.click(screen.getByRole('button', { name: 'Review plan' }));
    await waitFor(() => expect(filesApi.planCreateDirectory).toHaveBeenCalledOnce());
    await act(async () => { view.client.setQueryData(hostKeys.session(host.id), disconnected); });
    await screen.findByText(/Connect this host to browse files/);
    const plan = { ...uploadPlan('plan-create-stale'), kind: 'createDirectory' as const, conflictPolicy: null };
    await act(async () => { planning.resolve(plan); await planning.promise; });
    expect(screen.queryByRole('dialog', { name: 'Approve file operation' })).not.toBeInTheDocument();
    expect(filesApi.discardPlan).toHaveBeenCalledWith(session, 'plan-create-stale');
  });

  it('handles a rejected Cancel around turnover without double-discard or an unhandled rejection', async () => {
    vi.mocked(filesApi.chooseUploadFiles).mockResolvedValue(uploadGrant);
    vi.mocked(filesApi.planUpload).mockResolvedValue(uploadPlan());
    vi.mocked(filesApi.discardPlan).mockRejectedValue(new Error('SFTP closed'));
    const view = renderFiles();
    await screen.findByDisplayValue('/home/test');
    await userEvent.click(screen.getByRole('button', { name: 'Upload files…' }));
    const close = await screen.findByRole('button', { name: 'Close dialog' });
    await act(async () => {
      fireEvent.click(close);
      fireEvent.click(close);
      view.client.setQueryData(hostKeys.session(host.id), disconnected);
    });
    await screen.findByText(/Connect this host to browse files/);
    expect(filesApi.discardPlan).toHaveBeenCalledTimes(1);
    expect(filesApi.discardPlan).toHaveBeenCalledWith(session, 'plan-upload');
    expect(filesApi.execute).not.toHaveBeenCalled();
  });

  it('keeps the picker target bound to the directory visible when selection began', async () => {
    const picker = deferred<{ id: string; kind: 'uploadFiles'; items: []; expiresAt: string } | null>();
    vi.mocked(filesApi.chooseUploadFiles).mockReturnValue(picker.promise);
    vi.mocked(filesApi.planUpload).mockResolvedValue({
      id: 'plan-1', hostId: host.id, hostSessionId: session.hostSessionId,
      sftpSessionId: session.id, kind: 'upload', risk: 'moderate', conflictPolicy: 'skip',
      items: [], expiresAt: '2026-09-15T20:00:00Z',
    });
    renderFiles();
    expect(await screen.findByRole('button', { name: /данни\.bin/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Upload files…' }));
    expect(filesApi.chooseUploadFiles).toHaveBeenCalledWith(session);
    const address = screen.getByLabelText('Remote path');
    await userEvent.clear(address);
    await userEvent.type(address, '/home/other{Enter}');
    await screen.findByDisplayValue('/home/other');
    picker.resolve({ id: 'grant-1', kind: 'uploadFiles', items: [], expiresAt: '2026-09-15T20:00:00Z' });
    await waitFor(() => expect(filesApi.planUpload).toHaveBeenCalledWith(session, 'grant-1', '/home/test', 'skip', true));
  });

  it('ignores an older delayed directory response and keeps lossless progress text', async () => {
    const slow = deferred<DirectoryListing>();
    vi.mocked(filesApi.list).mockImplementation(async (_, path) => path === '/slow' ? slow.promise : listing(path));
    vi.mocked(filesApi.transfers).mockResolvedValue([{
      id: 'job-1', hostId: host.id, hostSessionId: session.hostSessionId, sftpSessionId: session.id,
      direction: 'download', sourceDisplay: 'large.bin', destinationDisplay: 'large.bin',
      state: 'transferring', confirmedBytes: '9007199254740993', totalBytes: '18014398509481986', error: null, retryable: false,
    }]);
    renderFiles();
    await screen.findByDisplayValue('/home/test');
    const address = screen.getByLabelText('Remote path');
    await userEvent.clear(address); await userEvent.type(address, '/slow{Enter}');
    await userEvent.clear(address); await userEvent.type(address, '/newest{Enter}');
    expect(await screen.findByDisplayValue('/newest')).toBeInTheDocument();
    slow.resolve(listing('/slow'));
    await waitFor(() => expect(screen.getByDisplayValue('/newest')).toBeInTheDocument());
    expect(await screen.findByText('9007199254740993 / 18014398509481986 bytes (50%)')).toBeInTheDocument();
  });

  it('does not cancel backend transfers when the workspace unmounts', async () => {
    const view = renderFiles();
    await screen.findByDisplayValue('/home/test');
    view.rerender(<QueryClientProvider client={view.client}><FilesWorkspace host={host} visible={false} onShowOverview={vi.fn()} /></QueryClientProvider>);
    expect(filesApi.cancel).not.toHaveBeenCalled();
  });

  it('shows the full final download target and discards a cancelled approval', async () => {
    vi.mocked(filesApi.chooseDownloadDirectory).mockResolvedValue({
      id: 'grant-download', kind: 'downloadDirectory', items: [], expiresAt: '2026-09-15T20:00:00Z',
    });
    vi.mocked(filesApi.planDownload).mockResolvedValue({
      id: 'plan-download', hostId: host.id, hostSessionId: session.hostSessionId,
      sftpSessionId: session.id, kind: 'download', risk: 'moderate', conflictPolicy: 'keepBoth',
      items: [{
        sourceDisplay: 'данни.bin',
        destinationDisplay: 'C:\\Users\\owner\\Downloads\\данни (1).bin',
        sizeBytes: '9007199254740993',
      }],
      expiresAt: '2026-09-15T20:00:00Z',
    });
    vi.mocked(filesApi.discardPlan).mockResolvedValue(undefined);
    renderFiles();
    await screen.findByDisplayValue('/home/test');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select данни.bin' }));
    await userEvent.selectOptions(screen.getByLabelText('Conflict'), 'keepBoth');
    await userEvent.click(screen.getByRole('button', { name: 'Download selected…' }));

    expect(await screen.findByText('C:\\Users\\owner\\Downloads\\данни (1).bin')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(filesApi.discardPlan).toHaveBeenCalledWith(session, 'plan-download'));
    expect(filesApi.discardPlan).toHaveBeenCalledTimes(1);
    expect(filesApi.execute).not.toHaveBeenCalled();
  });

  it('provides accessible navigation tooltips, keyboard shortcuts, and a non-selectable parent (..) row', async () => {
    renderFiles();
    await screen.findByDisplayValue('/home/test');

    const back = screen.getByRole('button', { name: 'Back' });
    const forward = screen.getByRole('button', { name: 'Forward' });
    const parent = screen.getByRole('button', { name: 'Parent directory' });
    const refresh = screen.getByRole('button', { name: 'Refresh' });

    expect(back).toBeDisabled();
    expect(back).toHaveAttribute('title', expect.stringContaining('Alt+Left'));
    expect(forward).toBeDisabled();
    expect(forward).toHaveAttribute('title', expect.stringContaining('Alt+Right'));
    expect(parent).toBeEnabled();
    expect(parent).toHaveAttribute('title', expect.stringContaining('/home'));
    expect(refresh).toBeEnabled();
    expect(refresh).toHaveAttribute('title', 'Refresh current directory');

    // Non-selectable '..' row exists in non-root directory and navigates cleanly via parent directory.
    const parentRowBtn = screen.getByRole('button', { name: 'Parent directory (..)' });
    expect(parentRowBtn).toBeInTheDocument();
    const parentTr = parentRowBtn.closest('tr')!;
    expect(parentTr.querySelector('input[type="checkbox"]')).toBeNull();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Rename' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled();

    // Alt+Up inside Remote path input must NOT trigger navigation.
    const pathInput = screen.getByLabelText('Remote path');
    fireEvent.keyDown(pathInput, { key: 'ArrowUp', altKey: true });
    expect(filesApi.list).toHaveBeenCalledTimes(1);

    // Clicking '..' row navigates up to /home; then Alt+Up navigates to '/', where '..' hides.
    await userEvent.click(parentRowBtn);
    await screen.findByDisplayValue('/home');
    expect(screen.getByRole('button', { name: 'Back' })).toBeEnabled();

    const workspace = screen.getByRole('region', { name: `Files on ${host.displayName}` });
    fireEvent.keyDown(workspace, { key: 'ArrowUp', altKey: true });
    await screen.findByDisplayValue('/');
    expect(screen.getByRole('button', { name: 'Parent directory' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Parent directory (..)' })).not.toBeInTheDocument();

    // Alt+Left and Alt+Right traverse folder history cleanly.
    fireEvent.keyDown(workspace, { key: 'ArrowLeft', altKey: true });
    await screen.findByDisplayValue('/home');
    fireEvent.keyDown(workspace, { key: 'ArrowRight', altKey: true });
    await screen.findByDisplayValue('/');
    expect(filesApi.open).toHaveBeenCalledOnce();
  });

  it('supports interactive ancestor breadcrumbs, collapsed long-path expansion, and literal special segments', async () => {
    const longPath = '/var/www/ubgops services/café#1?v=%20/releases/2026-11/configs';
    vi.mocked(filesApi.list).mockImplementation(async (owner, path) =>
      listing(path === '/home/test' ? longPath : path, owner),
    );
    renderFiles();
    await screen.findByDisplayValue(longPath);

    const nav = screen.getByRole('navigation', { name: 'Remote path breadcrumbs' });
    expect(within(nav).getByRole('button', { name: 'configs' })).toHaveAttribute('aria-current', 'location');
    const expand = within(nav).getByRole('button', { name: /Show \d+ parent directories/ });
    expect(expand).toHaveAttribute('aria-expanded', 'false');

    await userEvent.click(expand);
    expect(expand).toHaveAttribute('aria-expanded', 'true');
    const literalItem = within(nav).getByRole('menuitem', { name: 'café#1?v=%20' });
    await userEvent.click(literalItem);
    await screen.findByDisplayValue('/var/www/ubgops services/café#1?v=%20');
    expect(filesApi.list).toHaveBeenLastCalledWith(session, '/var/www/ubgops services/café#1?v=%20');

    // Escape closes overflow menu if opened again.
    const pathInput = screen.getByLabelText('Remote path');
    await userEvent.clear(pathInput);
    await userEvent.type(pathInput, `${longPath}{Enter}`);
    await screen.findByDisplayValue(longPath);
    const expandAgain = within(nav).getByRole('button', { name: /Show \d+ parent directories/ });
    await userEvent.click(expandAgain);
    expect(within(nav).getByRole('menu', { name: 'Ancestor directories' })).toBeInTheDocument();
    fireEvent.keyDown(nav, { key: 'Escape' });
    expect(within(nav).queryByRole('menu', { name: 'Ancestor directories' })).not.toBeInTheDocument();
    expect(filesApi.open).toHaveBeenCalledOnce();
  });

  it('L-05 keeps committed history index intact across permission failures, rapid Back/Forward, and out-of-order responses', async () => {
    renderFiles();
    await screen.findByDisplayValue('/home/test');

    const pathInput = screen.getByLabelText('Remote path');
    await userEvent.clear(pathInput);
    await userEvent.type(pathInput, '/etc{Enter}');
    await screen.findByDisplayValue('/etc');

    await userEvent.clear(pathInput);
    await userEvent.type(pathInput, '/var/log{Enter}');
    await screen.findByDisplayValue('/var/log');

    const back = screen.getByRole('button', { name: 'Back' });
    const forward = screen.getByRole('button', { name: 'Forward' });
    expect(back).toBeEnabled();
    expect(forward).toBeDisabled();

    // 1. Failed history Back (deleted or permission denied) leaves committed directory and Back/Forward unchanged.
    vi.mocked(filesApi.list).mockRejectedValueOnce({
      code: 'fileTransfer',
      message: 'Permission denied for /etc',
      hostKey: null,
    });
    await userEvent.click(back);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Permission denied for /etc'));
    expect(screen.getByLabelText('Remote path')).toHaveValue('/var/log');
    expect(back).toBeEnabled();
    expect(forward).toBeDisabled();

    // 2. Rapid Back + Forward with out-of-order responses only commits the latest generation.
    // Navigate Back cleanly to /etc first so both Back (/home/test) and Forward (/var/log) are enabled.
    vi.mocked(filesApi.list).mockResolvedValueOnce(listing('/etc'));
    await userEvent.click(back);
    await screen.findByDisplayValue('/etc');
    expect(back).toBeEnabled();
    expect(forward).toBeEnabled();

    const slowBack = deferred<DirectoryListing>();
    const fastForward = deferred<DirectoryListing>();
    vi.mocked(filesApi.list)
      .mockReturnValueOnce(slowBack.promise)
      .mockReturnValueOnce(fastForward.promise);

    await userEvent.click(back);
    await userEvent.click(forward);

    await act(async () => {
      fastForward.resolve(listing('/var/log'));
    });
    await screen.findByDisplayValue('/var/log');

    await act(async () => {
      slowBack.resolve(listing('/home/test'));
    });
    expect(screen.getByLabelText('Remote path')).toHaveValue('/var/log');
    expect(screen.getByRole('button', { name: 'Forward' })).toBeDisabled();
  });

  it('exposes read-only Monaco viewing without mutation IPC while keeping Goal 02C Edit intact', async () => {
    vi.mocked(filesApi.openReadOnly).mockResolvedValue({
      id: 'ro-doc-1',
      hostId: host.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      path: '/home/test/данни.bin',
      displayName: '/home/test/данни.bin',
      text: 'readonly preview\n',
      originalBytes: 17,
      newline: 'lf',
      bom: false,
      maxBytes: 1_048_576,
      modifiedAt: null,
      permissions: '-rw-r--r--',
    });

    renderFiles();
    await screen.findByDisplayValue('/home/test');
    const selection = await screen.findByRole('checkbox', { name: 'Select данни.bin' });
    await userEvent.click(selection);

    await userEvent.click(screen.getByRole('button', { name: 'View (Read-only)' }));
    const surface = await screen.findByTestId('mock-monaco-surface');
    expect(surface).toHaveAttribute('data-doc-id', 'ro-doc-1');
    expect(screen.getByTestId('readonly-status-badge')).toHaveTextContent('Read-Only');
    expect(filesApi.openReadOnly).toHaveBeenCalledTimes(1);
    expect(filesApi.openText).not.toHaveBeenCalled();
    expect(filesApi.planTextSave).not.toHaveBeenCalled();
    expect(filesApi.execute).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Save / review' })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Browse files' }));
    await screen.findByRole('button', { name: 'Open viewer (1)' });
  });

  it('omits empty Transfer queue chrome, supports opening additional files via +, and shows active transfers when queued', async () => {
    vi.mocked(filesApi.openReadOnly).mockImplementation(async (ownerSession, _reqId, path) => ({
      id: `doc-${path}`,
      hostId: host.id,
      hostSessionId: ownerSession.hostSessionId,
      sftpSessionId: ownerSession.id,
      path,
      displayName: path,
      text: path.endsWith('.cs') ? 'Console.WriteLine("ok");\n' : 'worker_processes auto;\n',
      originalBytes: 24,
      newline: 'lf',
      bom: false,
      maxBytes: 1_048_576,
      modifiedAt: null,
      permissions: '-rw-r--r--',
    }));

    vi.mocked(filesApi.list).mockResolvedValueOnce({
      hostId: host.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      path: '/home/test',
      partial: false,
      entryCap: 5000,
      entries: [
        {
          name: 'Program.cs',
          displayName: 'Program.cs',
          path: '/home/test/Program.cs',
          kind: 'file',
          sizeBytes: '24',
          modifiedAt: null,
          permissions: '-rw-r--r--',
          uid: null,
          gid: null,
        },
        {
          name: 'nginx.conf',
          displayName: 'nginx.conf',
          path: '/home/test/nginx.conf',
          kind: 'file',
          sizeBytes: '23',
          modifiedAt: null,
          permissions: '-rw-r--r--',
          uid: null,
          gid: null,
        },
      ],
    });

    renderFiles();
    await screen.findByDisplayValue('/home/test');
    expect(screen.queryByRole('region', { name: 'Transfer queue' })).not.toBeInTheDocument();

    const rowProgram = (await screen.findByText(/Program\.cs/)).closest('tr')!;
    await userEvent.click(within(rowProgram).getByRole('button', { name: 'View' }));
    await screen.findByTestId('mock-monaco-surface');

    await userEvent.click(screen.getByRole('button', { name: 'Open another remote file' }));
    await userEvent.click(screen.getByRole('button', { name: /nginx\.conf/ }));
    await waitFor(() => expect(filesApi.openReadOnly).toHaveBeenCalledTimes(2));
    expect(screen.getByText('2 / 8 open')).toBeInTheDocument();

    // Browse directories… preserves all opened tabs.
    await userEvent.click(screen.getByRole('button', { name: 'Open another remote file' }));
    await userEvent.click(screen.getByRole('button', { name: 'Browse directories…' }));
    await screen.findByRole('button', { name: 'Open viewer (2)' });
  });

  it('shows active Transfers toggle during Editor Focus and exits focus cleanly on close or Browse files', async () => {
    vi.mocked(filesApi.transfers).mockResolvedValue([
      {
        id: 'job-focus-1',
        hostId: host.id,
        hostSessionId: session.hostSessionId,
        sftpSessionId: session.id,
        direction: 'download',
        sourceDisplay: '/home/test/archive.tar.gz',
        destinationDisplay: 'archive.tar.gz',
        state: 'transferring',
        confirmedBytes: '512',
        totalBytes: '1024',
        error: null,
        retryable: false,
      },
    ]);
    vi.mocked(filesApi.openReadOnly).mockResolvedValue({
      id: 'focus-tx-doc',
      hostId: host.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      path: '/home/test/данни.bin',
      displayName: '/home/test/данни.bin',
      text: 'focus transfer test\n',
      originalBytes: 20,
      newline: 'lf',
      bom: false,
      maxBytes: 1_048_576,
      modifiedAt: null,
      permissions: '-rw-r--r--',
    });

    const onExitFocus = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <QueryClientProvider client={client}>
        <FilesWorkspace
          host={host}
          visible
          editorFocused
          onToggleEditorFocus={vi.fn()}
          onExitEditorFocus={onExitFocus}
          onShowOverview={vi.fn()}
        />
      </QueryClientProvider>,
    );

    await screen.findByDisplayValue('/home/test');
    await userEvent.click(await screen.findByRole('button', { name: 'View' }));
    await screen.findByTestId('mock-monaco-surface');

    const transfersBtn = await screen.findByRole('button', { name: 'Transfers (1)' });
    expect(screen.queryByRole('region', { name: 'Transfer queue' })).not.toBeInTheDocument();
    await userEvent.click(transfersBtn);
    expect(await screen.findByRole('region', { name: 'Transfer queue' })).toBeInTheDocument();
    expect(screen.getByText('512 / 1024 bytes (50%)')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /Close данни\.bin/ }));
    expect(onExitFocus).toHaveBeenCalled();
  });

  it('blocks legacy RemoteTextEditor when coordinator holds write authority on the same session and path, and unlocks after close', async () => {
    vi.mocked(filesApi.openText).mockResolvedValue(textDocument);
    let registryHandle!: ReturnType<typeof useReadOnlyEditor>;
    function RegistryProbe() {
      registryHandle = useReadOnlyEditor();
      return null;
    }

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <ReadOnlyEditorProvider>
        <RegistryProbe />
        <QueryClientProvider client={client}>
          <FilesWorkspace host={host} visible onShowOverview={vi.fn()} />
        </QueryClientProvider>
      </ReadOnlyEditorProvider>,
    );

    await screen.findByDisplayValue('/home/test');
    await act(async () => {
      await registryHandle.openEditableDocument(session, '/home/test/данни.bin');
    });
    expect(registryHandle.hasActiveEditAuthority(session, '/home/test/данни.bin')).toBe(true);

    const selection = await screen.findByRole('checkbox', { name: 'Select данни.bin' });
    await userEvent.click(selection);
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));

    expect(
      await screen.findByText(/active editable Monaco session\. Close or save it before opening the modal editor/i),
    ).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: /Edit /i })).not.toBeInTheDocument();

    // Close the coordinator tab cleanly -> legacy Edit succeeds on click
    const tabId = registryHandle.documents[0]!.id;
    await act(async () => {
      expect(registryHandle.closeDocument(tabId)).toBe(true);
    });
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(await screen.findByRole('textbox', { name: 'Remote text' })).toBeInTheDocument();

    // Closing RemoteTextEditor releases external authority cleanly
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() =>
      expect(registryHandle.hasActiveEditAuthority(session, '/home/test/данни.bin')).toBe(false),
    );
  });

  it('sorts directories before files regardless of sort direction and renders inline SVG file-type icons', async () => {
    vi.mocked(filesApi.list).mockImplementation(async (owner, path) => ({
      hostId: owner.hostId,
      hostSessionId: owner.hostSessionId,
      sftpSessionId: owner.id,
      path,
      partial: false,
      entryCap: 5000,
      entries: [
        { name: 'alpha.txt', displayName: 'alpha.txt', path: `${path}/alpha.txt`, kind: 'file', sizeBytes: '12', modifiedAt: null, permissions: '0644', uid: 1000, gid: 1000 },
        { name: 'zeta-dir', displayName: 'zeta-dir', path: `${path}/zeta-dir`, kind: 'directory', sizeBytes: null, modifiedAt: null, permissions: '0755', uid: 1000, gid: 1000 },
        { name: 'deploy.sh', displayName: 'deploy.sh', path: `${path}/deploy.sh`, kind: 'file', sizeBytes: '40', modifiedAt: null, permissions: '0755', uid: 1000, gid: 1000 },
        { name: 'beta-dir', displayName: 'beta-dir', path: `${path}/beta-dir`, kind: 'directory', sizeBytes: null, modifiedAt: null, permissions: '0755', uid: 1000, gid: 1000 },
      ],
    }));

    const { container } = renderFiles();
    await screen.findByDisplayValue('/home/test');

    const names = () =>
      Array.from(container.querySelectorAll('tbody tr:not(.files-parent-row) .file-name-label')).map(
        (node) => node.textContent,
      );
    expect(names()).toEqual(['beta-dir', 'zeta-dir', 'alpha.txt', 'deploy.sh']);

    // Reverse name sort keeps folders pinned above files.
    await userEvent.click(screen.getByRole('button', { name: 'Name' }));
    expect(names()).toEqual(['zeta-dir', 'beta-dir', 'deploy.sh', 'alpha.txt']);

    expect(container.querySelector('svg[data-file-icon-kind="folder"]')).not.toBeNull();
    expect(container.querySelector('svg[data-file-icon-kind="text"]')).not.toBeNull();
    expect(container.querySelector('svg[data-file-icon-kind="shell"]')).not.toBeNull();
  });

  it('offers inline Download prompt on double-clicking oversized, binary, or filePolicy-rejected files', async () => {
    vi.mocked(filesApi.list).mockImplementation(async (owner, path) => ({
      hostId: owner.hostId,
      hostSessionId: owner.hostSessionId,
      sftpSessionId: owner.id,
      path,
      partial: false,
      entryCap: 5000,
      entries: [
        { name: 'backup.tar.gz', displayName: 'backup.tar.gz', path: `${path}/backup.tar.gz`, kind: 'file', sizeBytes: '2048', modifiedAt: null, permissions: '0644', uid: 1000, gid: 1000 },
        { name: 'huge.log', displayName: 'huge.log', path: `${path}/huge.log`, kind: 'file', sizeBytes: String(2 * 1024 * 1024), modifiedAt: null, permissions: '0644', uid: 1000, gid: 1000 },
        { name: 'secret.txt', displayName: 'secret.txt', path: `${path}/secret.txt`, kind: 'file', sizeBytes: '16', modifiedAt: null, permissions: '0644', uid: 1000, gid: 1000 },
      ],
    }));
    vi.mocked(filesApi.openText).mockRejectedValueOnce({
      code: 'filePolicy',
      message: 'Binary NUL bytes are not supported in the inline editor.',
      hostKey: null,
    });

    renderFiles();
    await screen.findByDisplayValue('/home/test');

    // Archive file triggers client-side binary prompt with Try opening as text option.
    const archiveRow = screen.getByRole('button', { name: 'backup.tar.gz' }).closest('tr')!;
    fireEvent.doubleClick(archiveRow);
    const archivePrompt = await screen.findByTestId('files-binary-prompt');
    expect(archivePrompt).toHaveTextContent(/binary or archive/i);
    expect(within(archivePrompt).getByRole('button', { name: 'Download…' })).toBeVisible();
    expect(within(archivePrompt).getByRole('button', { name: 'Try opening as text' })).toBeVisible();
    expect(filesApi.openText).not.toHaveBeenCalled();

    // Oversized file triggers prompt without Try opening as text.
    const hugeRow = screen.getByRole('button', { name: 'huge.log' }).closest('tr')!;
    fireEvent.doubleClick(hugeRow);
    const hugePrompt = await screen.findByTestId('files-binary-prompt');
    expect(hugePrompt).toHaveTextContent(/exceeds the 1 MiB/i);
    expect(within(hugePrompt).queryByRole('button', { name: 'Try opening as text' })).toBeNull();

    // Backend filePolicy rejection falls back to inline Download prompt.
    const textRow = screen.getByRole('button', { name: 'secret.txt' }).closest('tr')!;
    fireEvent.doubleClick(textRow);
    await waitFor(() => expect(filesApi.openText).toHaveBeenCalledWith(session, '/home/test/secret.txt'));
    const policyPrompt = await screen.findByTestId('files-binary-prompt');
    expect(policyPrompt).toHaveTextContent(/Binary NUL bytes/i);
    expect(within(policyPrompt).getByRole('button', { name: 'Download…' })).toBeVisible();
  });

  it('opens row context menu preserving multi-selection on selected rows and guards unsafe paths', async () => {
    vi.mocked(filesApi.list).mockImplementation(async (owner, path) => ({
      hostId: owner.hostId,
      hostSessionId: owner.hostSessionId,
      sftpSessionId: owner.id,
      path,
      partial: false,
      entryCap: 5000,
      entries: [
        { name: 'logs', displayName: 'logs', path: `${path}/logs`, kind: 'directory', sizeBytes: null, modifiedAt: null, permissions: '0755', uid: 1000, gid: 1000 },
        { name: 'a.txt', displayName: 'a.txt', path: `${path}/a.txt`, kind: 'file', sizeBytes: '10', modifiedAt: null, permissions: '0644', uid: 1000, gid: 1000 },
        { name: 'b.txt', displayName: 'b.txt', path: `${path}/b.txt`, kind: 'file', sizeBytes: '20', modifiedAt: null, permissions: '0644', uid: 1000, gid: 1000 },
      ],
    }));

    renderFiles();
    await screen.findByDisplayValue('/home/test');

    // Select both files, then right-click one of them -> both remain checked.
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select a.txt' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select b.txt' }));
    fireEvent.contextMenu(screen.getByRole('button', { name: 'a.txt' }).closest('tr')!, { clientX: 60, clientY: 60 });

    const fileMenu = await screen.findByRole('menu', { name: 'Entry actions' });
    expect(within(fileMenu).getByRole('menuitem', { name: 'Edit in detached window' })).toBeVisible();
    expect(within(fileMenu).getByRole('menuitem', { name: 'Edit docked' })).toBeVisible();
    expect(within(fileMenu).getByRole('menuitem', { name: 'View (Read-only)' })).toBeVisible();
    expect(within(fileMenu).getByRole('menuitem', { name: 'Download…' })).toBeVisible();
    expect(within(fileMenu).getByRole('menuitem', { name: 'Rename' })).toBeVisible();
    expect(within(fileMenu).getByRole('menuitem', { name: 'Delete' })).toBeVisible();
    expect(within(fileMenu).getByRole('menuitem', { name: 'Properties' })).toBeVisible();
    expect(within(fileMenu).getByRole('menuitem', { name: 'Copy path' })).toBeVisible();
    expect(screen.getByRole('checkbox', { name: 'Select a.txt' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Select b.txt' })).toBeChecked();

    // Right-clicking directory replaces selection and exposes Download folder… as of PR 2b.
    fireEvent.contextMenu(screen.getByRole('button', { name: 'logs' }).closest('tr')!, { clientX: 60, clientY: 60 });
    const dirMenu = await screen.findByRole('menu', { name: 'Entry actions' });
    expect(within(dirMenu).getByRole('menuitem', { name: 'Open' })).toBeVisible();
    expect(within(dirMenu).getByRole('menuitem', { name: 'Delete' })).toBeVisible();
    expect(within(dirMenu).getByRole('menuitem', { name: 'Download folder…' })).toBeVisible();
    expect(screen.getByRole('checkbox', { name: 'Select logs' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Select a.txt' })).not.toBeChecked();
  });

  it('reloads the active nested directory on Refresh without resetting to rootPath', async () => {
    const nested = '/data/www/resume/wwwroot/updates';
    vi.mocked(filesApi.list).mockImplementation(async (owner, path) => ({
      hostId: owner.hostId,
      hostSessionId: owner.hostSessionId,
      sftpSessionId: owner.id,
      path,
      partial: false,
      entryCap: 5000,
      entries:
        path === nested
          ? [{ name: 'release.json', displayName: 'release.json', path: `${nested}/release.json`, kind: 'file', sizeBytes: '128', modifiedAt: null, permissions: '0644', uid: 1000, gid: 1000 }]
          : [{ name: 'subdir', displayName: 'subdir', path: `${path}/subdir`, kind: 'directory', sizeBytes: null, modifiedAt: null, permissions: '0755', uid: 1000, gid: 1000 }],
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <QueryClientProvider client={client}>
        <FilesWorkspace host={host} visible presentation="compact" onShowOverview={vi.fn()} />
      </QueryClientProvider>,
    );
    await screen.findByDisplayValue('/home/test');
    const addressInput = screen.getByLabelText('Remote path');
    await userEvent.clear(addressInput);
    await userEvent.type(addressInput, `${nested}{Enter}`);
    await screen.findByText('release.json');
    vi.mocked(filesApi.list).mockClear();

    // Update mock response to confirm Refresh pulls updated listing from the nested path.
    vi.mocked(filesApi.list).mockImplementation(async (owner, path) => ({
      hostId: owner.hostId,
      hostSessionId: owner.hostSessionId,
      sftpSessionId: owner.id,
      path,
      partial: false,
      entryCap: 5000,
      entries: [{ name: 'latest.json', displayName: 'latest.json', path: `${path}/latest.json`, kind: 'file', sizeBytes: '256', modifiedAt: null, permissions: '0644', uid: 1000, gid: 1000 }],
    }));

    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByText('latest.json');
    expect(filesApi.list).toHaveBeenCalledExactlyOnceWith(session, nested);
    expect(screen.getByLabelText('Remote path')).toHaveValue(nested);
  });

  it('opens empty-space directory context menu and refreshes currentPath', async () => {
    const nested = '/data/www/resume/wwwroot/updates';
    vi.mocked(filesApi.list).mockImplementation(async (owner, path) => ({
      hostId: owner.hostId,
      hostSessionId: owner.hostSessionId,
      sftpSessionId: owner.id,
      path,
      partial: false,
      entryCap: 5000,
      entries: [
        { name: 'version.json', displayName: 'version.json', path: `${path}/version.json`, kind: 'file', sizeBytes: '64', modifiedAt: null, permissions: '0644', uid: 1000, gid: 1000 },
      ],
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const { container } = render(
      <QueryClientProvider client={client}>
        <FilesWorkspace host={host} visible presentation="compact" onShowOverview={vi.fn()} />
      </QueryClientProvider>,
    );
    await screen.findByDisplayValue('/home/test');
    const addressInput = screen.getByLabelText('Remote path');
    await userEvent.clear(addressInput);
    await userEvent.type(addressInput, `${nested}{Enter}`);
    await screen.findByText('version.json');
    vi.mocked(filesApi.list).mockClear();

    const tableWrap = container.querySelector('.files-table-wrap')!;
    const menuEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 120 });
    act(() => {
      tableWrap.dispatchEvent(menuEvent);
    });
    expect(menuEvent.defaultPrevented).toBe(true);

    const dirMenu = await screen.findByRole('menu', { name: 'Directory actions' });
    expect(within(dirMenu).getByRole('menuitem', { name: 'Refresh' })).toBeVisible();
    expect(within(dirMenu).getByRole('menuitem', { name: 'Upload files…' })).toBeVisible();
    expect(within(dirMenu).getByRole('menuitem', { name: 'New folder' })).toBeVisible();
    expect(within(dirMenu).getByRole('menuitem', { name: 'Copy current path' })).toBeVisible();

    await userEvent.click(within(dirMenu).getByRole('menuitem', { name: 'Refresh' }));
    await waitFor(() => expect(filesApi.list).toHaveBeenCalledExactlyOnceWith(session, nested));
  });

  it('opens double-clicked text file directly in detached Monaco and falls back to docked if unavailable', async () => {
    vi.mocked(filesApi.list).mockImplementation(async (owner, path) => ({
      hostId: owner.hostId,
      hostSessionId: owner.hostSessionId,
      sftpSessionId: owner.id,
      path,
      partial: false,
      entryCap: 5000,
      entries: [
        { name: 'notes.txt', displayName: 'notes.txt', path: `${path}/notes.txt`, kind: 'file', sizeBytes: '20', modifiedAt: null, permissions: '0644', uid: 1000, gid: 1000 },
        { name: 'fallback.txt', displayName: 'fallback.txt', path: `${path}/fallback.txt`, kind: 'file', sizeBytes: '20', modifiedAt: null, permissions: '0644', uid: 1000, gid: 1000 },
      ],
    }));
    vi.mocked(filesApi.openText).mockImplementation(async (owner, path) => ({
      id: `doc-${path}`,
      hostId: owner.hostId,
      hostSessionId: owner.hostSessionId,
      sftpSessionId: owner.id,
      path,
      text: 'hello',
      originalBytes: 5,
      newline: 'lf',
      bom: false,
      maxBytes: 1048576,
    }));

    const onOpenInDetachedEditor = vi.fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const onRevealEditor = vi.fn(() => true);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <QueryClientProvider client={client}>
        <FilesWorkspace
          host={host}
          visible
          presentation="compact"
          editorHoisted
          onRevealEditor={onRevealEditor}
          onOpenInDetachedEditor={onOpenInDetachedEditor}
          onShowOverview={vi.fn()}
        />
      </QueryClientProvider>,
    );
    await screen.findByDisplayValue('/home/test');

    // Detached open succeeds -> never squeezes docked pane.
    fireEvent.doubleClick(screen.getByRole('button', { name: 'notes.txt' }).closest('tr')!);
    await waitFor(() => expect(onOpenInDetachedEditor).toHaveBeenCalledTimes(1));
    expect(filesApi.openText).toHaveBeenCalledWith(session, '/home/test/notes.txt');
    expect(onRevealEditor).not.toHaveBeenCalled();

    // Detached open unavailable -> falls back cleanly to docked Monaco.
    fireEvent.doubleClick(screen.getByRole('button', { name: 'fallback.txt' }).closest('tr')!);
    await waitFor(() => expect(onRevealEditor).toHaveBeenCalledTimes(1));
  });

  it('renders inline compact transfer progress strip with queued count, Cancel, and completion state', async () => {
    vi.mocked(filesApi.transfers).mockResolvedValue([
      {
        id: 'job-1',
        hostId: host.id,
        hostSessionId: session.hostSessionId,
        sftpSessionId: session.id,
        direction: 'upload',
        sourceDisplay: 'C:/tmp/installer.exe',
        destinationDisplay: '/data/www/installer.exe',
        state: 'transferring',
        confirmedBytes: '524288',
        totalBytes: '1048576',
        error: null,
        retryable: false,
      },
      {
        id: 'job-2',
        hostId: host.id,
        hostSessionId: session.hostSessionId,
        sftpSessionId: session.id,
        direction: 'download',
        sourceDisplay: '/data/www/app.log',
        destinationDisplay: 'C:/tmp/app.log',
        state: 'queued',
        confirmedBytes: '0',
        totalBytes: '2048',
        error: null,
        retryable: false,
      },
    ]);
    vi.mocked(filesApi.cancel).mockResolvedValue();

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <QueryClientProvider client={client}>
        <FilesWorkspace host={host} visible presentation="compact" onShowOverview={vi.fn()} />
      </QueryClientProvider>,
    );
    await screen.findByDisplayValue('/home/test');

    const strip = await screen.findByTestId('files-transfer-strip');
    expect(strip).toHaveTextContent('Uploading');
    expect(strip).toHaveTextContent('installer.exe');
    expect(strip).toHaveTextContent('+1 queued');
    expect(strip).toHaveTextContent('50%');
    expect(within(strip).getByRole('progressbar', { name: 'Transfer progress' })).toHaveAttribute('aria-valuenow', '50');

    await userEvent.click(within(strip).getByRole('button', { name: 'Cancel installer.exe' }));
    expect(filesApi.cancel).toHaveBeenCalledWith(session, 'job-1');

    // Transition to completed -> strip briefly shows Uploaded feedback.
    vi.mocked(filesApi.transfers).mockResolvedValue([
      {
        id: 'job-1',
        hostId: host.id,
        hostSessionId: session.hostSessionId,
        sftpSessionId: session.id,
        direction: 'upload',
        sourceDisplay: 'C:/tmp/installer.exe',
        destinationDisplay: '/data/www/installer.exe',
        state: 'completed',
        confirmedBytes: '1048576',
        totalBytes: '1048576',
        error: null,
        retryable: false,
      },
    ]);
    await waitFor(() => expect(screen.getByTestId('files-transfer-strip')).toHaveTextContent('Uploaded'), {
      timeout: 2000,
    });
  });

  it('refreshes the active nested directory on window-level F5 and Ctrl+R outside inputs', async () => {
    const nested = '/data/www/resume/wwwroot/updates';
    vi.mocked(filesApi.list).mockImplementation(async (owner, path) => ({
      hostId: owner.hostId,
      hostSessionId: owner.hostSessionId,
      sftpSessionId: owner.id,
      path,
      partial: false,
      entryCap: 5000,
      entries:
        path === nested
          ? [{ name: 'release.json', displayName: 'release.json', path: `${nested}/release.json`, kind: 'file', sizeBytes: '128', modifiedAt: null, permissions: '0644', uid: 1000, gid: 1000 }]
          : [],
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <QueryClientProvider client={client}>
        <FilesWorkspace host={host} visible presentation="compact" onShowOverview={vi.fn()} />
      </QueryClientProvider>,
    );
    await screen.findByDisplayValue('/home/test');
    const addressInput = screen.getByLabelText('Remote path');
    await userEvent.clear(addressInput);
    await userEvent.type(addressInput, `${nested}{Enter}`);
    await screen.findByText('release.json');
    vi.mocked(filesApi.list).mockClear();

    // Window-level F5 refreshes the nested directory even when focus is outside .files-workspace.
    addressInput.blur();
    const f5Event = new KeyboardEvent('keydown', { key: 'F5', code: 'F5', bubbles: true, cancelable: true });
    window.dispatchEvent(f5Event);
    expect(f5Event.defaultPrevented).toBe(true);
    await waitFor(() => expect(filesApi.list).toHaveBeenCalledExactlyOnceWith(session, nested));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled());

    // Ctrl+R inside the path <input> does NOT trigger SFTP refresh.
    vi.mocked(filesApi.list).mockClear();
    addressInput.focus();
    const inputCtrlR = new KeyboardEvent('keydown', { key: 'r', code: 'KeyR', ctrlKey: true, bubbles: true, cancelable: true });
    addressInput.dispatchEvent(inputCtrlR);
    expect(filesApi.list).not.toHaveBeenCalled();

    // Ctrl+R outside inputs refreshes the active nested directory.
    addressInput.blur();
    const windowCtrlR = new KeyboardEvent('keydown', { key: 'r', code: 'KeyR', ctrlKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(windowCtrlR);
    expect(windowCtrlR.defaultPrevented).toBe(true);
    await waitFor(() => expect(filesApi.list).toHaveBeenCalledExactlyOnceWith(session, nested));
  });

  it('auto-executes zero-conflict uploads without modal and re-plans conflicts in place without re-opening picker', async () => {
    vi.mocked(filesApi.chooseUploadFiles).mockResolvedValueOnce({
      id: 'grant-clean',
      kind: 'uploadFiles',
      items: [{ displayName: 'fresh.bin', sizeBytes: '12' }],
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    vi.mocked(filesApi.planUpload).mockResolvedValueOnce({
      id: 'plan-clean',
      hostId: host.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      kind: 'upload',
      risk: 'moderate',
      conflictPolicy: 'skip',
      items: [
        {
          sourceDisplay: 'fresh.bin',
          destinationDisplay: '/home/test/fresh.bin',
          sizeBytes: '12',
          action: 'createNew',
          hasConflict: false,
        },
      ],
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    vi.mocked(filesApi.execute).mockResolvedValue({ jobs: [], auditStatus: 'persisted' });
    vi.mocked(filesApi.discardPlan).mockResolvedValue();
    vi.mocked(filesApi.discardGrant).mockResolvedValue();

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <QueryClientProvider client={client}>
        <FilesWorkspace host={host} visible presentation="full" onShowOverview={vi.fn()} />
      </QueryClientProvider>,
    );
    await screen.findByDisplayValue('/home/test');

    await userEvent.click(screen.getByRole('button', { name: 'Upload files…' }));
    await waitFor(() => expect(filesApi.execute).toHaveBeenCalledWith(session, 'plan-clean'));
    expect(screen.queryByRole('dialog', { name: 'Approve file operation' })).not.toBeInTheDocument();

    // Conflicting upload opens modal with Conflict resolution selector and re-plans using retained grant.
    vi.mocked(filesApi.chooseUploadFiles).mockResolvedValueOnce({
      id: 'grant-conflict',
      kind: 'uploadFiles',
      items: [{ displayName: 'existing.txt', sizeBytes: '5' }],
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    vi.mocked(filesApi.planUpload)
      .mockResolvedValueOnce({
        id: 'plan-conflict-skip',
        hostId: host.id,
        hostSessionId: session.hostSessionId,
        sftpSessionId: session.id,
        kind: 'upload',
        risk: 'moderate',
        conflictPolicy: 'skip',
        items: [
          {
            sourceDisplay: 'existing.txt',
            destinationDisplay: '/home/test/existing.txt',
            sizeBytes: '5',
            action: 'skip',
            hasConflict: true,
          },
        ],
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      })
      .mockResolvedValueOnce({
        id: 'plan-conflict-replace',
        hostId: host.id,
        hostSessionId: session.hostSessionId,
        sftpSessionId: session.id,
        kind: 'upload',
        risk: 'moderate',
        conflictPolicy: 'replace',
        items: [
          {
            sourceDisplay: 'existing.txt',
            destinationDisplay: '/home/test/existing.txt',
            sizeBytes: '5',
            action: 'replaceExisting',
            hasConflict: true,
          },
        ],
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });

    await userEvent.click(screen.getByRole('button', { name: 'Upload files…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Approve file operation' });
    expect(within(dialog).getByTestId('files-conflict-policy')).toBeVisible();
    await userEvent.selectOptions(within(dialog).getByLabelText('Conflict resolution'), 'replace');
    await waitFor(() =>
      expect(filesApi.planUpload).toHaveBeenLastCalledWith(
        session,
        'grant-conflict',
        '/home/test',
        'replace',
        true,
      ),
    );
    expect(filesApi.chooseUploadFiles).toHaveBeenCalledTimes(2);
    expect(filesApi.discardPlan).toHaveBeenCalledWith(session, 'plan-conflict-skip');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Approve and execute' }));
    await waitFor(() => expect(filesApi.execute).toHaveBeenCalledWith(session, 'plan-conflict-replace'));
    expect(filesApi.discardGrant).toHaveBeenCalledWith(session, 'grant-conflict');
  });

  it('creates an empty remote file via New file button and offers Open in editor', async () => {
    vi.mocked(filesApi.planCreateFile).mockResolvedValueOnce({
      id: 'plan-create-file',
      hostId: host.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      kind: 'createFile',
      risk: 'low',
      conflictPolicy: null,
      items: [
        {
          sourceDisplay: 'New file',
          destinationDisplay: 'hello.conf',
          sizeBytes: '0',
          action: 'createNew',
          hasConflict: false,
        },
      ],
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    vi.mocked(filesApi.execute).mockResolvedValueOnce({ jobs: [], auditStatus: 'persisted' });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <QueryClientProvider client={client}>
        <FilesWorkspace host={host} visible presentation="full" onShowOverview={vi.fn()} />
      </QueryClientProvider>,
    );
    await screen.findByDisplayValue('/home/test');

    await userEvent.click(screen.getByRole('button', { name: 'New file' }));
    const dialog = await screen.findByRole('dialog', { name: 'Create remote file' });
    await userEvent.type(within(dialog).getByLabelText('Name'), 'hello.conf');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create file' }));

    await waitFor(() =>
      expect(filesApi.planCreateFile).toHaveBeenCalledWith(session, '/home/test', 'hello.conf'),
    );
    await waitFor(() => expect(filesApi.execute).toHaveBeenCalledWith(session, 'plan-create-file'));
    const createdNotice = await screen.findByTestId('files-created-notice');
    expect(createdNotice).toHaveTextContent('Created hello.conf.');
    expect(within(createdNotice).getByRole('button', { name: 'Open in editor' })).toBeVisible();
  });

  it('auto-refreshes active nested directory once when matching uploads complete and ignores other dirs or downloads', async () => {
    const nested = '/data/www/updates';
    vi.mocked(filesApi.list).mockImplementation(async (owner, path) => ({
      hostId: owner.hostId,
      hostSessionId: owner.hostSessionId,
      sftpSessionId: owner.id,
      path,
      partial: false,
      entryCap: 5000,
      entries:
        path === nested
          ? [{ name: 'index.html', displayName: 'index.html', path: `${nested}/index.html`, kind: 'file', sizeBytes: '12', modifiedAt: null, permissions: '-rw-r--r--', uid: 1000, gid: 1000 }]
          : [],
    }));
    vi.mocked(filesApi.transfers).mockResolvedValue([
      {
        id: 'up-active-1',
        hostId: host.id,
        hostSessionId: session.hostSessionId,
        sftpSessionId: session.id,
        direction: 'upload',
        sourceDisplay: 'release.bin',
        destinationDisplay: `${nested}/release.bin`,
        state: 'transferring',
        confirmedBytes: '5',
        totalBytes: '10',
        error: null,
        retryable: false,
      },
      {
        id: 'up-active-2',
        hostId: host.id,
        hostSessionId: session.hostSessionId,
        sftpSessionId: session.id,
        direction: 'upload',
        sourceDisplay: 'notes.txt',
        destinationDisplay: `${nested}/notes.txt`,
        state: 'transferring',
        confirmedBytes: '2',
        totalBytes: '4',
        error: null,
        retryable: false,
      },
    ]);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <QueryClientProvider client={client}>
        <FilesWorkspace host={host} visible presentation="compact" onShowOverview={vi.fn()} />
      </QueryClientProvider>,
    );
    await screen.findByDisplayValue('/home/test');
    const addressInput = screen.getByLabelText('Remote path');
    await userEvent.clear(addressInput);
    await userEvent.type(addressInput, `${nested}{Enter}`);
    await screen.findByText('index.html');
    await waitFor(() => expect(filesApi.transfers).toHaveBeenCalled());
    vi.mocked(filesApi.list).mockClear();

    // Complete upload to a different directory + completed download -> must NOT refresh active dir.
    vi.mocked(filesApi.transfers).mockResolvedValue([
      {
        id: 'up-active-1',
        hostId: host.id,
        hostSessionId: session.hostSessionId,
        sftpSessionId: session.id,
        direction: 'upload',
        sourceDisplay: 'release.bin',
        destinationDisplay: `${nested}/release.bin`,
        state: 'transferring',
        confirmedBytes: '5',
        totalBytes: '10',
        error: null,
        retryable: false,
      },
      {
        id: 'up-other-dir',
        hostId: host.id,
        hostSessionId: session.hostSessionId,
        sftpSessionId: session.id,
        direction: 'upload',
        sourceDisplay: 'other.bin',
        destinationDisplay: '/other/dir/other.bin',
        state: 'completed',
        confirmedBytes: '10',
        totalBytes: '10',
        error: null,
        retryable: false,
      },
      {
        id: 'dl-same-dir',
        hostId: host.id,
        hostSessionId: session.hostSessionId,
        sftpSessionId: session.id,
        direction: 'download',
        sourceDisplay: `${nested}/index.html`,
        destinationDisplay: 'index.html',
        state: 'completed',
        confirmedBytes: '12',
        totalBytes: '12',
        error: null,
        retryable: false,
      },
    ]);
    await waitFor(() => expect(vi.mocked(filesApi.transfers).mock.calls.length).toBeGreaterThanOrEqual(2), {
      timeout: 2000,
    });
    await new Promise((resolve) => window.setTimeout(resolve, 200));
    expect(filesApi.list).not.toHaveBeenCalled();

    // Both uploads in the active directory complete together -> coalesced single refresh preserving nested path.
    vi.mocked(filesApi.transfers).mockResolvedValue([
      {
        id: 'up-active-1',
        hostId: host.id,
        hostSessionId: session.hostSessionId,
        sftpSessionId: session.id,
        direction: 'upload',
        sourceDisplay: 'release.bin',
        destinationDisplay: `${nested}/release.bin`,
        state: 'completed',
        confirmedBytes: '10',
        totalBytes: '10',
        error: null,
        retryable: false,
      },
      {
        id: 'up-active-2',
        hostId: host.id,
        hostSessionId: session.hostSessionId,
        sftpSessionId: session.id,
        direction: 'upload',
        sourceDisplay: 'notes.txt',
        destinationDisplay: `${nested}/notes.txt`,
        state: 'completed',
        confirmedBytes: '4',
        totalBytes: '4',
        error: null,
        retryable: false,
      },
    ]);
    await waitFor(() => expect(filesApi.list).toHaveBeenCalledWith(session, nested), { timeout: 2500 });
    await new Promise((resolve) => window.setTimeout(resolve, 250));
    expect(filesApi.list).toHaveBeenCalledTimes(1);
  });

  it('formats symbolic and octal permissions in Remote properties', async () => {
    expect(formatRemotePermissions('drwxr-xr-x')).toBe('rwxr-xr-x (0755)');
    expect(formatRemotePermissions('-rw-r--r--')).toBe('rw-r--r-- (0644)');
    expect(formatRemotePermissions('0644')).toBe('rw-r--r-- (0644)');
    expect(formatRemotePermissions('100755')).toBe('rwxr-xr-x (0755)');
    expect(formatRemotePermissions('-rwsr-xr-x')).toBe('rwsr-xr-x (4755)');
    expect(formatRemotePermissions(null)).toBe('Unknown');

    vi.mocked(filesApi.list).mockResolvedValue({
      hostId: host.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      path: '/home/test',
      partial: false,
      entryCap: 5000,
      entries: [
        { name: 'public', displayName: 'public', path: '/home/test/public', kind: 'directory', sizeBytes: null, modifiedAt: null, permissions: 'drwxr-xr-x', uid: 0, gid: 0 },
        { name: 'index.html', displayName: 'index.html', path: '/home/test/index.html', kind: 'file', sizeBytes: '42', modifiedAt: null, permissions: '-rw-r--r--', uid: 33, gid: 33 },
      ],
    });
    vi.mocked(filesApi.properties)
      .mockResolvedValueOnce({ name: 'public', displayName: 'public', path: '/home/test/public', kind: 'directory', sizeBytes: null, modifiedAt: null, permissions: 'drwxr-xr-x', uid: 0, gid: 0 })
      .mockResolvedValueOnce({ name: 'index.html', displayName: 'index.html', path: '/home/test/index.html', kind: 'file', sizeBytes: '42', modifiedAt: null, permissions: '-rw-r--r--', uid: 33, gid: 33 });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <QueryClientProvider client={client}>
        <FilesWorkspace host={host} visible presentation="compact" onShowOverview={vi.fn()} />
      </QueryClientProvider>,
    );
    await screen.findByText('public');

    fireEvent.contextMenu(screen.getByRole('button', { name: 'public' }).closest('tr')!);
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Properties' }));
    const dirDialog = await screen.findByRole('dialog', { name: 'Remote properties' });
    expect(dirDialog).toHaveTextContent('rwxr-xr-x (0755)');
    await userEvent.click(within(dirDialog).getByRole('button', { name: 'Close' }));

    fireEvent.contextMenu(screen.getByRole('button', { name: 'index.html' }).closest('tr')!);
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Properties' }));
    const fileDialog = await screen.findByRole('dialog', { name: 'Remote properties' });
    expect(fileDialog).toHaveTextContent('rw-r--r-- (0644)');
  });

  it('auto-executes small zero-conflict folder upload and requires summary approval above threshold', async () => {
    const folderGrant = {
      id: 'grant-folder',
      kind: 'uploadTree' as const,
      items: [{ displayName: 'bundle', sizeBytes: null }],
      expiresAt: '2026-10-01T20:00:00Z',
    };
    const smallPlan: FileOperationPlan = {
      id: 'plan-tree-small',
      hostId: host.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      kind: 'uploadTree',
      risk: 'moderate',
      conflictPolicy: 'skip',
      items: [
        {
          sourceDisplay: 'bundle',
          destinationDisplay: '/srv/test/bundle',
          sizeBytes: '1024',
          action: 'createNew',
          hasConflict: false,
        },
      ],
      treeSummary: {
        rootDisplay: 'bundle',
        destinationDisplay: '/srv/test/bundle',
        totalDirectories: 2,
        totalFiles: 5,
        totalBytes: '1024',
        conflictCount: 0,
        skippedCount: 0,
      },
      expiresAt: '2026-10-01T20:00:00Z',
    };
    const largeByFilesPlan: FileOperationPlan = {
      ...smallPlan,
      id: 'plan-tree-large-files',
      treeSummary: {
        ...smallPlan.treeSummary!,
        totalFiles: 26,
        totalBytes: '2048',
      },
    };
    const largeByBytesPlan: FileOperationPlan = {
      ...smallPlan,
      id: 'plan-tree-large-bytes',
      treeSummary: {
        ...smallPlan.treeSummary!,
        totalFiles: 2,
        totalBytes: String(51 * 1024 * 1024),
      },
    };

    vi.mocked(filesApi.chooseUploadFolder).mockResolvedValue(folderGrant);
    vi.mocked(filesApi.planUpload).mockResolvedValueOnce(smallPlan);
    vi.mocked(filesApi.execute).mockResolvedValue({ jobs: [], auditStatus: 'persisted' });

    renderFiles();
    await screen.findByDisplayValue('/home/test');
    await userEvent.click(screen.getByRole('button', { name: 'Upload folder…' }));
    await waitFor(() =>
      expect(filesApi.execute).toHaveBeenCalledExactlyOnceWith(session, 'plan-tree-small'),
    );
    expect(screen.queryByRole('dialog', { name: 'Approve file operation' })).not.toBeInTheDocument();

    // Above 25 files -> summary approval modal
    vi.mocked(filesApi.planUpload).mockResolvedValueOnce(largeByFilesPlan);
    await userEvent.click(screen.getByRole('button', { name: 'Upload folder…' }));
    const filesDialog = await screen.findByRole('dialog', { name: 'Approve file operation' });
    const filesSummary = within(filesDialog).getByTestId('files-tree-summary');
    expect(filesSummary).toHaveTextContent('bundle');
    expect(filesSummary).toHaveTextContent('26');
    expect(filesSummary).toHaveTextContent('/srv/test/bundle');
    await userEvent.click(within(filesDialog).getByRole('button', { name: 'Approve and execute' }));
    await waitFor(() =>
      expect(filesApi.execute).toHaveBeenCalledWith(session, 'plan-tree-large-files'),
    );

    // Above 50 MiB -> summary approval modal
    vi.mocked(filesApi.planUpload).mockResolvedValueOnce(largeByBytesPlan);
    await userEvent.click(screen.getByRole('button', { name: 'Upload folder…' }));
    const bytesDialog = await screen.findByRole('dialog', { name: 'Approve file operation' });
    expect(within(bytesDialog).getByTestId('files-tree-summary')).toHaveTextContent('51.0 MiB');
    await userEvent.click(within(bytesDialog).getByRole('button', { name: 'Approve and execute' }));
    await waitFor(() =>
      expect(filesApi.execute).toHaveBeenCalledWith(session, 'plan-tree-large-bytes'),
    );
  });

  it('supports inline Replace re-planning for folder conflicts without re-opening picker', async () => {
    const folderGrant = {
      id: 'grant-folder-conflict',
      kind: 'uploadTree' as const,
      items: [{ displayName: 'site', sizeBytes: null }],
      expiresAt: '2026-10-01T20:00:00Z',
    };
    const skipPlan: FileOperationPlan = {
      id: 'plan-tree-skip',
      hostId: host.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      kind: 'uploadTree',
      risk: 'moderate',
      conflictPolicy: 'skip',
      items: [
        {
          sourceDisplay: 'site/index.html',
          destinationDisplay: '/srv/test/site/index.html',
          sizeBytes: '42',
          action: 'skip',
          hasConflict: true,
        },
      ],
      treeSummary: {
        rootDisplay: 'site',
        destinationDisplay: '/srv/test/site',
        totalDirectories: 1,
        totalFiles: 1,
        totalBytes: '42',
        conflictCount: 1,
        skippedCount: 1,
      },
      expiresAt: '2026-10-01T20:00:00Z',
    };
    const replacePlan: FileOperationPlan = {
      ...skipPlan,
      id: 'plan-tree-replace',
      conflictPolicy: 'replace',
      items: [{ ...skipPlan.items[0]!, action: 'replaceExisting' }],
      treeSummary: { ...skipPlan.treeSummary!, skippedCount: 0 },
    };

    vi.mocked(filesApi.chooseUploadFolder).mockResolvedValue(folderGrant);
    vi.mocked(filesApi.planUpload)
      .mockResolvedValueOnce(skipPlan)
      .mockResolvedValueOnce(replacePlan);
    vi.mocked(filesApi.discardPlan).mockResolvedValue();
    vi.mocked(filesApi.discardGrant).mockResolvedValue();
    vi.mocked(filesApi.execute).mockResolvedValue({ jobs: [], auditStatus: 'persisted' });

    renderFiles();
    await screen.findByDisplayValue('/home/test');
    await userEvent.click(screen.getByRole('button', { name: 'Upload folder…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Approve file operation' });
    const select = within(dialog).getByLabelText('Conflict resolution');
    await userEvent.selectOptions(select, 'replace');
    await waitFor(() =>
      expect(filesApi.planUpload).toHaveBeenLastCalledWith(
        session,
        'grant-folder-conflict',
        '/home/test',
        'replace',
        true,
      ),
    );
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Approve and execute' })).toBeEnabled());
    expect(filesApi.chooseUploadFolder).toHaveBeenCalledTimes(1);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Approve and execute' }));
    await waitFor(() =>
      expect(filesApi.execute).toHaveBeenCalledWith(session, 'plan-tree-replace'),
    );
  });

  it('exposes Download folder… on directory rows and enables Download selected… for directories', async () => {
    vi.mocked(filesApi.list).mockResolvedValue({
      hostId: host.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      path: '/srv/test',
      partial: false,
      entryCap: 5000,
      entries: [
        {
          name: 'releases',
          displayName: 'releases',
          path: '/srv/test/releases',
          kind: 'directory',
          sizeBytes: null,
          modifiedAt: null,
          permissions: 'drwxr-xr-x',
          uid: 0,
          gid: 0,
        },
      ],
    });
    vi.mocked(filesApi.chooseDownloadDirectory).mockResolvedValue({
      id: 'grant-dl',
      kind: 'downloadDirectory',
      items: [{ displayName: 'D:\\tmp', sizeBytes: null }],
      expiresAt: '2026-10-01T20:00:00Z',
    });
    vi.mocked(filesApi.planDownload).mockResolvedValue({
      id: 'plan-dl-tree',
      hostId: host.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      kind: 'downloadTree',
      risk: 'moderate',
      conflictPolicy: 'skip',
      items: [
        {
          sourceDisplay: 'releases',
          destinationDisplay: 'D:\\tmp\\releases',
          sizeBytes: '128',
          action: 'createNew',
          hasConflict: false,
        },
      ],
      treeSummary: {
        rootDisplay: 'releases',
        destinationDisplay: 'D:\\tmp',
        totalDirectories: 1,
        totalFiles: 1,
        totalBytes: '128',
        conflictCount: 0,
        skippedCount: 0,
      },
      expiresAt: '2026-10-01T20:00:00Z',
    });
    vi.mocked(filesApi.execute).mockResolvedValue({ jobs: [], auditStatus: 'persisted' });

    renderFiles();
    await screen.findByText('releases');
    const downloadButton = screen.getByRole('button', { name: 'Download selected…' });
    expect(downloadButton).toBeDisabled();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select releases' }));
    expect(downloadButton).toBeEnabled();

    fireEvent.contextMenu(screen.getByRole('button', { name: 'releases' }).closest('tr')!);
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Download folder…' }));
    await waitFor(() =>
      expect(filesApi.planDownload).toHaveBeenCalledWith(
        session,
        'grant-dl',
        ['/srv/test/releases'],
        'skip',
        true,
      ),
    );
    await waitFor(() => expect(filesApi.execute).toHaveBeenCalledWith(session, 'plan-dl-tree'));
  });

  it('renders aggregate folder progress and supports Cancel in the compact transfer strip', async () => {
    vi.mocked(filesApi.transfers).mockResolvedValue([
      {
        id: 'tree-job-1',
        hostId: host.id,
        hostSessionId: session.hostSessionId,
        sftpSessionId: session.id,
        direction: 'upload',
        sourceDisplay: 'assets',
        destinationDisplay: '/srv/test/assets',
        state: 'transferring',
        confirmedBytes: '512',
        totalBytes: '1024',
        completedFiles: 3,
        totalFiles: 14,
        currentItemDisplay: 'sub/file.txt',
        error: null,
        retryable: false,
      },
    ]);
    vi.mocked(filesApi.cancel).mockResolvedValue();

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <QueryClientProvider client={client}>
        <FilesWorkspace host={host} visible presentation="compact" onShowOverview={vi.fn()} />
      </QueryClientProvider>,
    );
    const strip = await screen.findByTestId('files-transfer-strip');
    expect(strip).toHaveTextContent('assets (3 / 14 files · sub/file.txt)');
    expect(strip).toHaveTextContent('50%');
    await userEvent.click(within(strip).getByRole('button', { name: 'Cancel assets' }));
    await waitFor(() => expect(filesApi.cancel).toHaveBeenCalledExactlyOnceWith(session, 'tree-job-1'));
  });

  it('follows active terminal CWD with debounce, tilde expansion, silent error handling, negative cache, and toggle', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const onToggleFollow = vi.fn();
    const view = render(
      <QueryClientProvider client={client}>
        <FilesWorkspace
          host={host}
          visible
          followTerminalFolder
          onToggleFollowTerminalFolder={onToggleFollow}
          terminalCwd={null}
          onShowOverview={vi.fn()}
        />
      </QueryClientProvider>,
    );
    await screen.findByDisplayValue('/home/test');

    // Toggle button reflects ON state
    const toggleBtn = screen.getByRole('button', { name: 'Follow terminal folder' });
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(toggleBtn);
    expect(onToggleFollow).toHaveBeenCalledOnce();

    // Debounced follow with tilde expansion against sftp.rootPath
    view.rerender(
      <QueryClientProvider client={client}>
        <FilesWorkspace
          host={host}
          visible
          followTerminalFolder
          onToggleFollowTerminalFolder={onToggleFollow}
          terminalCwd={{ path: '~/logs', source: 'title', tildeRelative: true, seq: 1 }}
          onShowOverview={vi.fn()}
        />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(filesApi.list).toHaveBeenCalledWith(session, '/home/test/logs'), {
      timeout: 2000,
    });
    expect(await screen.findByDisplayValue('/home/test/logs')).toBeVisible();

    // Silent failure + negative cache (never shows an error banner, never floods SFTP)
    vi.mocked(filesApi.list).mockClear();
    vi.mocked(filesApi.list).mockRejectedValueOnce({
      code: 'notFound',
      message: 'Directory does not exist',
      hostKey: null,
    });
    view.rerender(
      <QueryClientProvider client={client}>
        <FilesWorkspace
          host={host}
          visible
          followTerminalFolder
          onToggleFollowTerminalFolder={onToggleFollow}
          terminalCwd={{ path: '/srv/missing', source: 'osc7', tildeRelative: false, seq: 2 }}
          onShowOverview={vi.fn()}
        />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(filesApi.list).toHaveBeenCalledWith(session, '/srv/missing'), {
      timeout: 2000,
    });
    expect(screen.queryByText(/Directory does not exist/i)).not.toBeInTheDocument();
    expect(screen.getByDisplayValue('/home/test/logs')).toBeVisible();

    // Repeating the same failing path is suppressed by the 30s negative cache
    view.rerender(
      <QueryClientProvider client={client}>
        <FilesWorkspace
          host={host}
          visible
          followTerminalFolder
          onToggleFollowTerminalFolder={onToggleFollow}
          terminalCwd={{ path: '/srv/missing', source: 'osc7', tildeRelative: false, seq: 3 }}
          onShowOverview={vi.fn()}
        />
      </QueryClientProvider>,
    );
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 400));
    });
    expect(filesApi.list).toHaveBeenCalledTimes(1);

    // Suppressed while follow toggle is OFF, then syncs when toggled ON
    vi.mocked(filesApi.list).mockClear();
    view.rerender(
      <QueryClientProvider client={client}>
        <FilesWorkspace
          host={host}
          visible
          followTerminalFolder={false}
          onToggleFollowTerminalFolder={onToggleFollow}
          terminalCwd={{ path: '/var/log', source: 'osc7', tildeRelative: false, seq: 4 }}
          onShowOverview={vi.fn()}
        />
      </QueryClientProvider>,
    );
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 400));
    });
    expect(filesApi.list).not.toHaveBeenCalled();

    view.rerender(
      <QueryClientProvider client={client}>
        <FilesWorkspace
          host={host}
          visible
          followTerminalFolder
          onToggleFollowTerminalFolder={onToggleFollow}
          terminalCwd={{ path: '/var/log', source: 'osc7', tildeRelative: false, seq: 4 }}
          onShowOverview={vi.fn()}
        />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(filesApi.list).toHaveBeenCalledWith(session, '/var/log'), {
      timeout: 2000,
    });
  });

  it('suppresses follow-terminal-folder while address input has focus, modal is open, or transfer is active', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    vi.mocked(filesApi.transfers).mockResolvedValue([
      {
        id: 'active-tx',
        hostId: host.id,
        hostSessionId: session.hostSessionId,
        sftpSessionId: session.id,
        direction: 'upload',
        sourceDisplay: 'a.bin',
        destinationDisplay: '/home/test/a.bin',
        state: 'transferring',
        confirmedBytes: '10',
        totalBytes: '100',
        error: null,
        retryable: false,
      },
    ]);
    const view = render(
      <QueryClientProvider client={client}>
        <FilesWorkspace
          host={host}
          visible
          followTerminalFolder
          onToggleFollowTerminalFolder={vi.fn()}
          terminalCwd={null}
          onShowOverview={vi.fn()}
        />
      </QueryClientProvider>,
    );
    await screen.findByDisplayValue('/home/test');
    await waitFor(() => expect(filesApi.transfers).toHaveBeenCalled());
    vi.mocked(filesApi.list).mockClear();

    view.rerender(
      <QueryClientProvider client={client}>
        <FilesWorkspace
          host={host}
          visible
          followTerminalFolder
          onToggleFollowTerminalFolder={vi.fn()}
          terminalCwd={{ path: '/etc/nginx', source: 'osc7', tildeRelative: false, seq: 1 }}
          onShowOverview={vi.fn()}
        />
      </QueryClientProvider>,
    );
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 400));
    });
    expect(filesApi.list).not.toHaveBeenCalled();

    // Clear transfer, but focus address bar -> still suppressed
    vi.mocked(filesApi.transfers).mockResolvedValue([]);
    const addressInput = screen.getByLabelText('Remote path');
    addressInput.focus();
    view.rerender(
      <QueryClientProvider client={client}>
        <FilesWorkspace
          host={host}
          visible
          followTerminalFolder
          onToggleFollowTerminalFolder={vi.fn()}
          terminalCwd={{ path: '/etc/nginx', source: 'osc7', tildeRelative: false, seq: 2 }}
          onShowOverview={vi.fn()}
        />
      </QueryClientProvider>,
    );
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 400));
    });
    expect(filesApi.list).not.toHaveBeenCalled();
  });

  it('syncs 3x3 checkboxes and octal input bidirectionally, validates bounds, and applies chmod with dual refresh', async () => {
    const fileEntry = {
      name: 'deploy.sh',
      displayName: 'deploy.sh',
      path: '/home/test/deploy.sh',
      kind: 'file' as const,
      sizeBytes: '128',
      modifiedAt: null,
      permissions: '-rw-r--r--',
      uid: 1000,
      gid: 1000,
    };
    const updatedEntry = { ...fileEntry, permissions: '-rwxr-xr-x' };
    vi.mocked(filesApi.list).mockImplementation(async (owner, path) => ({
      hostId: owner.hostId,
      hostSessionId: owner.hostSessionId,
      sftpSessionId: owner.id,
      path,
      partial: false,
      entryCap: 5000,
      entries: [fileEntry],
    }));
    vi.mocked(filesApi.properties)
      .mockResolvedValueOnce(fileEntry)
      .mockResolvedValueOnce(updatedEntry);
    vi.mocked(filesApi.planSetPermissions).mockResolvedValue({
      id: 'plan-chmod-1',
      hostId: host.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      kind: 'setPermissions',
      risk: 'moderate',
      conflictPolicy: null,
      items: [{ sourceDisplay: 'deploy.sh', destinationDisplay: '0644 -> 0755', sizeBytes: null }],
      expiresAt: '2026-10-01T20:00:00Z',
    });
    vi.mocked(filesApi.execute).mockResolvedValue({ jobs: [], auditStatus: 'persisted' });

    renderFiles();
    await screen.findByText('deploy.sh');
    await userEvent.click(screen.getByRole('button', { name: 'Properties' }));
    const dialog = await screen.findByRole('dialog', { name: 'Remote properties' });

    expect(within(dialog).getByLabelText('Octal permissions')).toHaveValue('0644');
    expect(within(dialog).getByText('rw-r--r-- (0644) → rw-r--r-- (0644)')).toBeInTheDocument();
    const applyBtn = within(dialog).getByRole('button', { name: 'Apply permissions' });
    expect(applyBtn).toBeDisabled();

    // Checkboxes -> octal sync
    await userEvent.click(within(dialog).getByLabelText('Owner Execute'));
    await userEvent.click(within(dialog).getByLabelText('Group Execute'));
    await userEvent.click(within(dialog).getByLabelText('Other Execute'));
    expect(within(dialog).getByLabelText('Octal permissions')).toHaveValue('0755');
    expect(within(dialog).getByText('rw-r--r-- (0644) → rwxr-xr-x (0755)')).toBeInTheDocument();
    expect(applyBtn).toBeEnabled();

    // Octal -> checkbox sync and validation errors
    const octalInput = within(dialog).getByLabelText('Octal permissions');
    await userEvent.clear(octalInput);
    await userEvent.type(octalInput, '0888');
    expect(within(dialog).getByRole('alert')).toHaveTextContent(/3 or 4 octal digits/i);
    expect(applyBtn).toBeDisabled();

    await userEvent.clear(octalInput);
    await userEvent.type(octalInput, '4755');
    expect(within(dialog).getByRole('alert')).toHaveTextContent(/Special bits/i);
    expect(applyBtn).toBeDisabled();

    await userEvent.clear(octalInput);
    await userEvent.type(octalInput, '755');
    expect(within(dialog).getByLabelText('Owner Execute')).toBeChecked();
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
    expect(applyBtn).toBeEnabled();

    const listCallsBefore = vi.mocked(filesApi.list).mock.calls.length;
    await userEvent.click(applyBtn);

    await waitFor(() => {
      expect(filesApi.planSetPermissions).toHaveBeenCalledWith(session, '/home/test/deploy.sh', 0o755);
      expect(filesApi.execute).toHaveBeenCalledWith(session, 'plan-chmod-1');
    });
    await waitFor(() => {
      expect(filesApi.properties).toHaveBeenCalledTimes(2);
      expect(vi.mocked(filesApi.list).mock.calls.length).toBeGreaterThan(listCallsBefore);
      expect(within(dialog).getByText('rwxr-xr-x (0755)')).toBeInTheDocument();
    });
    expect(within(dialog).getByRole('button', { name: 'Apply permissions' })).toBeDisabled();
  });

  it('shows non-recursive notice for directories and inline error when chmod fails', async () => {
    const dirEntry = {
      name: 'public',
      displayName: 'public',
      path: '/home/test/public',
      kind: 'directory' as const,
      sizeBytes: null,
      modifiedAt: null,
      permissions: 'drwxr-x---',
      uid: 1000,
      gid: 1000,
    };
    vi.mocked(filesApi.list).mockImplementation(async (owner, path) => ({
      hostId: owner.hostId,
      hostSessionId: owner.hostSessionId,
      sftpSessionId: owner.id,
      path,
      partial: false,
      entryCap: 5000,
      entries: [dirEntry],
    }));
    vi.mocked(filesApi.properties).mockResolvedValue(dirEntry);
    vi.mocked(filesApi.planSetPermissions).mockRejectedValue({
      code: 'sftpDenied',
      message: 'The remote account denied this file operation.',
    });

    renderFiles();
    await screen.findByText('public');
    await userEvent.click(screen.getByRole('button', { name: 'Properties' }));
    const dialog = await screen.findByRole('dialog', { name: 'Remote properties' });

    expect(within(dialog).getByText('Applies to this directory only (non-recursive).')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByLabelText('Other Execute'));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Apply permissions' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'The remote account denied this file operation.',
    );
    expect(screen.getByRole('dialog', { name: 'Remote properties' })).toBeInTheDocument();
  });

  it.each([
    {
      label: 'symlink',
      entry: { name: 'link', displayName: 'link', path: '/home/test/link', kind: 'symlink' as const, sizeBytes: null, modifiedAt: null, permissions: 'lrwxrwxrwx', uid: 0, gid: 0 },
      expectedNote: /symbolic links/i,
      expectedPermissionsText: 'rwxrwxrwx (0777)',
    },
    {
      label: 'missing POSIX metadata',
      entry: { name: 'opaque', displayName: 'opaque', path: '/home/test/opaque', kind: 'file' as const, sizeBytes: '10', modifiedAt: null, permissions: null, uid: null, gid: null },
      expectedNote: /unavailable/i,
      expectedPermissionsText: 'Unknown',
    },
    {
      label: 'special bits (setuid suid.bin)',
      entry: { name: 'suid.bin', displayName: 'suid.bin', path: '/home/test/suid.bin', kind: 'file' as const, sizeBytes: '10', modifiedAt: null, permissions: 'rwsr-xr-x', uid: 0, gid: 0 },
      expectedNote: /setuid, setgid, or sticky bits/i,
      expectedPermissionsText: 'rwsr-xr-x (4755)',
    },
  ])('renders permissions read-only for $label entries', async ({ entry, expectedNote, expectedPermissionsText }) => {
    vi.mocked(filesApi.list).mockImplementation(async (owner, path) => ({
      hostId: owner.hostId,
      hostSessionId: owner.hostSessionId,
      sftpSessionId: owner.id,
      path,
      partial: false,
      entryCap: 5000,
      entries: [entry],
    }));
    vi.mocked(filesApi.properties).mockResolvedValue(entry);

    renderFiles();
    await screen.findByText(entry.displayName);
    await userEvent.click(screen.getByRole('button', { name: 'Properties' }));
    const dialog = await screen.findByRole('dialog', { name: 'Remote properties' });

    const permissionsLabel = within(dialog).getByText('Permissions');
    expect(permissionsLabel.nextElementSibling).toHaveTextContent(expectedPermissionsText);
    expect(within(dialog).getByRole('note')).toHaveTextContent(expectedNote);
    expect(within(dialog).queryByRole('group', { name: 'POSIX permission bits' })).not.toBeInTheDocument();
    expect(within(dialog).queryByLabelText('Octal permissions')).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Apply permissions' })).not.toBeInTheDocument();
  });

  it('surfaces a non-fatal audit warning when execute_file_plan reports auditStatus failed while still updating state', async () => {
    vi.mocked(filesApi.planCreateFile).mockResolvedValueOnce({
      id: 'plan-create-audit-warn',
      hostId: host.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      kind: 'createFile',
      risk: 'low',
      conflictPolicy: null,
      items: [
        {
          sourceDisplay: 'New file',
          destinationDisplay: 'notes.txt',
          sizeBytes: '0',
          action: 'createNew',
          hasConflict: false,
        },
      ],
      expiresAt: '2026-10-01T20:00:00Z',
    });
    vi.mocked(filesApi.execute).mockResolvedValueOnce({ jobs: [], auditStatus: 'failed' });

    renderFiles();
    await screen.findByDisplayValue('/home/test');
    await userEvent.click(screen.getByRole('button', { name: 'New file' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Name'), 'notes.txt');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create file' }));

    expect(await screen.findByTestId('files-audit-warning-notice')).toHaveTextContent(
      'Created file "notes.txt", but the local audit record could not be persisted.',
    );
    expect(await screen.findByTestId('files-created-notice')).toHaveTextContent('notes.txt');
  });

  it.each([true, false])(
    'surfaces outcomeUnknown in compact transfer strip without retry (fast=%s)',
    async (fast) => {
      const queuedJob = {
        id: 'job-fast-unknown',
        hostId: host.id,
        hostSessionId: session.hostSessionId,
        sftpSessionId: session.id,
        direction: 'upload' as const,
        sourceDisplay: 'payload.bin',
        destinationDisplay: '/home/test/payload.bin',
        state: 'queued' as const,
        confirmedBytes: '0',
        totalBytes: '128',
        error: null,
        retryable: false,
      };
      const unknownJob = {
        ...queuedJob,
        state: 'outcomeUnknown' as const,
        error: {
          code: 'outcomeUnknown' as const,
          message: 'Remote commit status could not be confirmed.',
          hostKey: null,
        },
      };

      vi.mocked(filesApi.chooseUploadFiles).mockResolvedValueOnce({
        id: 'grant-fast',
        kind: 'uploadFiles',
        items: [{ displayName: 'payload.bin', sizeBytes: '128' }],
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      vi.mocked(filesApi.planUpload).mockResolvedValueOnce({
        id: 'plan-fast',
        hostId: host.id,
        hostSessionId: session.hostSessionId,
        sftpSessionId: session.id,
        kind: 'upload',
        risk: 'moderate',
        conflictPolicy: 'skip',
        items: [
          {
            sourceDisplay: 'payload.bin',
            destinationDisplay: '/home/test/payload.bin',
            sizeBytes: '128',
            action: 'createNew',
            hasConflict: false,
          },
        ],
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });

      let executed = false;
      let postExecutePolls = 0;
      vi.mocked(filesApi.execute).mockImplementationOnce(async () => {
        executed = true;
        return { jobs: [queuedJob], auditStatus: 'persisted' };
      });
      vi.mocked(filesApi.transfers).mockImplementation(async () => {
        if (!executed) return [];
        postExecutePolls += 1;
        if (!fast && postExecutePolls === 1) return [queuedJob];
        return [unknownJob];
      });

      const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
      render(
        <QueryClientProvider client={client}>
          <FilesWorkspace
            host={host}
            visible
            presentation="compact"
            editorHoisted
            onShowOverview={vi.fn()}
          />
        </QueryClientProvider>,
      );
      await screen.findByDisplayValue('/home/test');
      await userEvent.click(screen.getByRole('button', { name: 'Upload files…' }));

      await waitFor(() => {
        const strip = screen.getByTestId('files-transfer-strip');
        expect(strip).toBeVisible();
        expect(strip).toHaveClass('files-transfer-strip--unknown');
        expect(strip).toHaveTextContent(/outcome unknown/i);
      });
      expect(filesApi.execute).toHaveBeenCalledTimes(1);
    },
  );

  it('prefers outcomeUnknown over completed when both jobs terminate in the same poll', async () => {
    const unknownJob = {
      id: 'job-race-unknown',
      hostId: host.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      direction: 'upload' as const,
      sourceDisplay: 'a-unknown.bin',
      destinationDisplay: '/home/test/a-unknown.bin',
      state: 'outcomeUnknown' as const,
      confirmedBytes: '100',
      totalBytes: '200',
      error: {
        code: 'outcomeUnknown' as const,
        message: 'Upload outcome could not be confirmed.',
        hostKey: null,
      },
      retryable: false,
    };
    const completedJob = {
      id: 'job-race-complete',
      hostId: host.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      direction: 'upload' as const,
      sourceDisplay: 'z-complete.bin',
      destinationDisplay: '/home/test/z-complete.bin',
      state: 'completed' as const,
      confirmedBytes: '200',
      totalBytes: '200',
      error: null,
      retryable: false,
    };

    let pollCount = 0;
    vi.mocked(filesApi.transfers).mockImplementation(async () => {
      pollCount += 1;
      if (pollCount === 1) {
        return [
          { ...unknownJob, state: 'transferring', error: null },
          { ...completedJob, state: 'transferring' },
        ];
      }
      // Put completedJob AFTER unknownJob so iteration order would overwrite unknown if unprioritized.
      return [unknownJob, completedJob];
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <QueryClientProvider client={client}>
        <FilesWorkspace
          host={host}
          visible
          presentation="compact"
          editorHoisted
          onShowOverview={vi.fn()}
        />
      </QueryClientProvider>,
    );
    await screen.findByDisplayValue('/home/test');

    await waitFor(
      () => {
        const strip = screen.getByTestId('files-transfer-strip');
        expect(strip).toBeVisible();
        expect(strip).toHaveClass('files-transfer-strip--unknown');
        expect(strip).toHaveTextContent(/outcome unknown/i);
        expect(strip).not.toHaveTextContent(/\bUploaded\b/i);
        expect(strip).not.toHaveTextContent(/\bCompleted\b/i);
      },
      { timeout: 2500 },
    );
  });

  it.each([2000, 10000])(
    'independent 0.2.2: notify about an unknown upload while a second job runs for %i ms',
    async (secondJobDurationMs) => {
      vi.useFakeTimers();
      const firstActive = {
        id: 'job-first',
        hostId: host.id,
        hostSessionId: session.hostSessionId,
        sftpSessionId: session.id,
        direction: 'upload' as const,
        sourceDisplay: '/tmp/first.txt',
        destinationDisplay: '/home/test/first.txt',
        state: 'transferring' as const,
        confirmedBytes: '32',
        totalBytes: '128',
        error: null,
        retryable: false,
      };
      const firstUnknown = {
        ...firstActive,
        state: 'outcomeUnknown' as const,
        error: {
          code: 'outcomeUnknown' as const,
          message: 'Remote commit reply was lost.',
          hostKey: null,
        },
      };
      const secondActive = {
        id: 'job-second',
        hostId: host.id,
        hostSessionId: session.hostSessionId,
        sftpSessionId: session.id,
        direction: 'upload' as const,
        sourceDisplay: '/tmp/second.bin',
        destinationDisplay: '/home/test/second.bin',
        state: 'transferring' as const,
        confirmedBytes: '64',
        totalBytes: '512',
        error: null,
        retryable: false,
      };
      const secondCompleted = {
        ...secondActive,
        state: 'completed' as const,
        confirmedBytes: '512',
      };

      let firstPollAt: number | null = null;
      vi.mocked(filesApi.transfers).mockImplementation(async () => {
        const now = Date.now();
        if (firstPollAt === null) {
          firstPollAt = now;
        }
        const elapsed = now - firstPollAt;
        if (elapsed < 500) {
          return [firstActive, secondActive];
        }
        if (elapsed < 500 + secondJobDurationMs) {
          return [firstUnknown, secondActive];
        }
        return [firstUnknown, secondCompleted];
      });

      const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
      const view = render(
        <QueryClientProvider client={client}>
          <FilesWorkspace
            host={host}
            visible
            presentation="compact"
            editorHoisted
            onShowOverview={vi.fn()}
          />
        </QueryClientProvider>,
      );

      try {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(firstPollAt).not.toBeNull();

        // Advance past 500ms so first.txt becomes outcomeUnknown while second.bin keeps running.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(500);
        });
        const bannerDuring = screen.getByTestId('files-transfer-unknown-banner');
        expect(bannerDuring).toBeVisible();
        expect(bannerDuring.closest('[hidden]')).toBeNull();
        expect(bannerDuring).toHaveTextContent(/outcome unknown/i);
        expect(bannerDuring).toHaveTextContent('first.txt');
        expect(filesApi.execute).not.toHaveBeenCalled();

        // Advance until second.bin completes (and 10s past completion to confirm no auto-dismiss).
        await act(async () => {
          await vi.advanceTimersByTimeAsync(secondJobDurationMs);
        });
        const bannerAtComplete = screen.getByTestId('files-transfer-unknown-banner');
        expect(bannerAtComplete).toBeVisible();
        expect(bannerAtComplete.closest('[hidden]')).toBeNull();
        expect(bannerAtComplete).toHaveTextContent(/outcome unknown/i);
        expect(bannerAtComplete).toHaveTextContent('first.txt');

        await act(async () => {
          await vi.advanceTimersByTimeAsync(10_000);
        });
        const bannerAfterWait = screen.getByTestId('files-transfer-unknown-banner');
        expect(bannerAfterWait).toBeVisible();
        expect(bannerAfterWait.closest('[hidden]')).toBeNull();
        expect(bannerAfterWait).toHaveTextContent(/outcome unknown/i);
        expect(bannerAfterWait).toHaveTextContent('first.txt');
        expect(filesApi.execute).not.toHaveBeenCalled();

        // Dismiss clears warning and subsequent polls do not resurface it.
        fireEvent.click(within(bannerAfterWait).getByRole('button', { name: /dismiss/i }));
        expect(screen.queryByTestId('files-transfer-unknown-banner')).not.toBeInTheDocument();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1_500);
        });
        expect(screen.queryByTestId('files-transfer-unknown-banner')).not.toBeInTheDocument();
        expect(filesApi.execute).not.toHaveBeenCalled();
      } finally {
        view.unmount();
        vi.useRealTimers();
      }
    },
  );

  it('keeps two simultaneous outcomeUnknown filenames visible until explicitly dismissed', async () => {
    vi.useFakeTimers();
    const alphaUnknown = {
      id: 'job-alpha-unknown',
      hostId: host.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      direction: 'upload' as const,
      sourceDisplay: '/tmp/alpha.txt',
      destinationDisplay: '/home/test/alpha.txt',
      state: 'outcomeUnknown' as const,
      confirmedBytes: '10',
      totalBytes: '100',
      error: {
        code: 'outcomeUnknown' as const,
        message: 'Upload outcome unknown.',
        hostKey: null,
      },
      retryable: false,
    };
    const betaUnknown = {
      ...alphaUnknown,
      id: 'job-beta-unknown',
      sourceDisplay: '/tmp/beta.log',
      destinationDisplay: '/home/test/beta.log',
    };
    vi.mocked(filesApi.transfers).mockResolvedValue([alphaUnknown, betaUnknown]);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const view = render(
      <QueryClientProvider client={client}>
        <FilesWorkspace
          host={host}
          visible
          presentation="compact"
          editorHoisted
          onShowOverview={vi.fn()}
        />
      </QueryClientProvider>,
    );

    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_500);
      });
      const banner = screen.getByTestId('files-transfer-unknown-banner');
      expect(banner).toBeVisible();
      expect(banner.closest('[hidden]')).toBeNull();
      expect(banner).toHaveTextContent(/outcome unknown/i);
      expect(banner).toHaveTextContent('alpha.txt');
      expect(banner).toHaveTextContent('beta.log');
      expect(filesApi.execute).not.toHaveBeenCalled();

      fireEvent.click(within(banner).getByRole('button', { name: /dismiss/i }));
      expect(screen.queryByTestId('files-transfer-unknown-banner')).not.toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_500);
      });
      expect(screen.queryByTestId('files-transfer-unknown-banner')).not.toBeInTheDocument();
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it('keeps active sibling Cancel visible and functional alongside an outcomeUnknown warning', async () => {
    const unknownJob = {
      id: 'job-unknown-sibling',
      hostId: host.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      direction: 'upload' as const,
      sourceDisplay: '/tmp/first.txt',
      destinationDisplay: '/home/test/first.txt',
      state: 'outcomeUnknown' as const,
      confirmedBytes: '32',
      totalBytes: '128',
      error: {
        code: 'outcomeUnknown' as const,
        message: 'Commit status lost.',
        hostKey: null,
      },
      retryable: false,
    };
    const activeJob = {
      id: 'job-active-sibling',
      hostId: host.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      direction: 'upload' as const,
      sourceDisplay: '/tmp/second.bin',
      destinationDisplay: '/home/test/second.bin',
      state: 'transferring' as const,
      confirmedBytes: '64',
      totalBytes: '512',
      error: null,
      retryable: false,
    };
    vi.mocked(filesApi.transfers).mockResolvedValue([unknownJob, activeJob]);
    vi.mocked(filesApi.cancel).mockResolvedValue();

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <QueryClientProvider client={client}>
        <FilesWorkspace
          host={host}
          visible
          presentation="compact"
          editorHoisted
          onShowOverview={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const banner = await screen.findByTestId('files-transfer-unknown-banner');
    expect(banner).toBeVisible();
    expect(banner).toHaveTextContent('first.txt');

    const strip = screen.getByTestId('files-transfer-strip');
    expect(within(strip).getByRole('progressbar', { name: 'Transfer progress' })).toBeVisible();
    const cancelBtn = within(strip).getByRole('button', { name: 'Cancel second.bin' });
    expect(cancelBtn).toBeVisible();

    await userEvent.click(cancelBtn);
    expect(filesApi.cancel).toHaveBeenCalledExactlyOnceWith(session, 'job-active-sibling');
    expect(screen.getByTestId('files-transfer-unknown-banner')).toBeVisible();
  });

  it('clears outcomeUnknown warnings on SFTP session change and host switch', async () => {
    const unknownJob = {
      id: 'job-session-clear',
      hostId: host.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      direction: 'upload' as const,
      sourceDisplay: '/tmp/session-file.txt',
      destinationDisplay: '/home/test/session-file.txt',
      state: 'outcomeUnknown' as const,
      confirmedBytes: '32',
      totalBytes: '128',
      error: {
        code: 'outcomeUnknown' as const,
        message: 'Commit reply lost.',
        hostKey: null,
      },
      retryable: false,
    };
    const otherHost = { ...host, id: 'test-host-2', displayName: 'Second gateway' };
    const otherConnected = {
      ...connected,
      hostId: otherHost.id,
      hostSessionId: 'host-2-conn-1',
    };
    const otherSession: SftpSessionInfo = {
      ...session,
      id: 'sftp-host-2',
      hostId: otherHost.id,
      hostSessionId: otherConnected.hostSessionId,
    };

    vi.mocked(hostApi.session).mockImplementation(async (targetHostId) =>
      targetHostId === otherHost.id ? otherConnected : connected,
    );
    vi.mocked(filesApi.open)
      .mockResolvedValueOnce(session)
      .mockResolvedValueOnce(nextSession)
      .mockResolvedValueOnce(otherSession);
    vi.mocked(filesApi.transfers).mockImplementation(async (targetHostId) =>
      targetHostId === host.id ? [unknownJob] : [],
    );

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const view = render(
      <QueryClientProvider client={client}>
        <FilesWorkspace
          host={host}
          visible
          presentation="compact"
          editorHoisted
          onShowOverview={vi.fn()}
        />
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId('files-transfer-unknown-banner')).toHaveTextContent(
      'session-file.txt',
    );

    // Disconnect and reconnect under nextSession -> old session warning clears and does not resurface.
    await act(async () => {
      client.setQueryData(hostKeys.session(host.id), disconnected);
    });
    expect(screen.queryByTestId('files-transfer-unknown-banner')).not.toBeInTheDocument();

    vi.mocked(filesApi.transfers).mockResolvedValue([]);
    await act(async () => {
      client.setQueryData(hostKeys.session(host.id), {
        ...connected,
        hostSessionId: nextSession.hostSessionId,
      });
    });
    await waitFor(() => expect(filesApi.list).toHaveBeenCalledWith(nextSession, '/home/test'));
    expect(screen.queryByTestId('files-transfer-unknown-banner')).not.toBeInTheDocument();

    // Trigger a new warning on nextSession, then switch host -> warning clears cleanly.
    const nextUnknown = {
      ...unknownJob,
      id: 'job-next-session-clear',
      hostSessionId: nextSession.hostSessionId,
      sftpSessionId: nextSession.id,
      sourceDisplay: '/tmp/next-session-file.txt',
      destinationDisplay: '/home/test/next-session-file.txt',
    };
    vi.mocked(filesApi.transfers).mockImplementation(async (targetHostId) =>
      targetHostId === host.id ? [nextUnknown] : [],
    );
    expect(await screen.findByTestId('files-transfer-unknown-banner')).toHaveTextContent(
      'next-session-file.txt',
    );

    view.rerender(
      <QueryClientProvider client={client}>
        <FilesWorkspace
          host={otherHost}
          visible
          presentation="compact"
          editorHoisted
          onShowOverview={vi.fn()}
        />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(screen.queryByTestId('files-transfer-unknown-banner')).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(filesApi.open).toHaveBeenCalledWith(otherHost.id));
  });

  it('SFTP-03: shows retained unresolved mutation diagnostics and requires confirmation to resolve and clear', async () => {
    const subDirListing: DirectoryListing = {
      hostId: host.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      path: '/data/www/admin/wwwroot',
      partial: false,
      entryCap: 5000,
      entries: [
        {
          name: '_framework',
          displayName: '_framework',
          path: '/data/www/admin/wwwroot/_framework',
          kind: 'directory',
          sizeBytes: null,
          modifiedAt: null,
          permissions: '0755',
          uid: 1000,
          gid: 1000,
        },
      ],
    };
    vi.mocked(filesApi.list).mockImplementation(async () => subDirListing);
    vi.mocked(filesApi.planDelete).mockResolvedValue({
      id: 'plan-del-fw',
      hostId: host.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      kind: 'delete',
      risk: 'destructive',
      conflictPolicy: null,
      items: [{ sourceDisplay: '_framework', destinationDisplay: 'Permanent deletion', sizeBytes: null }],
      expiresAt: '2026-10-01T20:00:00Z',
    });

    let registryRef!: ReturnType<typeof useReadOnlyEditor>;
    function Probe() {
      registryRef = useReadOnlyEditor();
      return null;
    }

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <QueryClientProvider client={client}>
        <ReadOnlyEditorProvider>
          <Probe />
          <FilesWorkspace host={host} visible onShowOverview={vi.fn()} />
        </ReadOnlyEditorProvider>
      </QueryClientProvider>,
    );

    await screen.findByRole('button', { name: '_framework' });

    act(() => {
      registryRef.recordHostUnresolvedFileMutation(
        { hostId: host.id, hostSessionId: 'old-hs', id: 'old-sftp' },
        'plan-old',
        '/data/www/admin/wwwroot',
        undefined,
        'The remove-directory reply was lost.',
        'delete',
      );
    });

    const banner = await screen.findByTestId('files-retained-mutations-notice');
    expect(banner).toHaveAttribute('role', 'status');
    expect(banner).toHaveTextContent('/data/www/admin/wwwroot');
    expect(banner).toHaveTextContent(/delete/i);
    expect(banner).toHaveTextContent(/earlier session/i);

    // Attempting delete is blocked with Resolve / Clear action.
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select _framework' }));
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const errorAlert = await screen.findByRole('alert');
    expect(errorAlert).toHaveTextContent(/retained unresolved mutation/i);
    await userEvent.click(within(errorAlert).getByRole('button', { name: 'Resolve / Clear…' }));

    const modal = await screen.findByRole('dialog', { name: 'Resolve retained unresolved mutations' });
    const resolveButton = within(modal).getByRole('button', { name: 'Resolve & clear' });
    expect(resolveButton).toBeDisabled();
    expect(modal).toHaveTextContent('/data/www/admin/wwwroot');
    expect(modal).toHaveTextContent('Delete');
    expect(modal).toHaveTextContent('Earlier session');
    expect(modal).toHaveTextContent('Outcome unknown');

    await userEvent.click(
      within(modal).getByRole('checkbox', {
        name: /I have checked the remote server state/i,
      }),
    );
    expect(resolveButton).toBeEnabled();
    await userEvent.click(resolveButton);

    await waitFor(() =>
      expect(screen.queryByTestId('files-retained-mutations-notice')).not.toBeInTheDocument(),
    );
    expect(registryRef.getHostRetainedUnresolvedMutations(host.id).entries).toHaveLength(0);

    // Delete can now proceed to approval dialog.
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await screen.findByRole('dialog', { name: 'Approve file operation' });
  });

  it('SFTP-05: supports Windows-style Shift range, Ctrl/Meta toggle, Ctrl+A, Escape clear, and marquee selection excluding ..', async () => {
    const multiListing: DirectoryListing = {
      hostId: host.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      path: '/home/test/sub',
      partial: false,
      entryCap: 5000,
      entries: [
        { name: 'alpha.txt', displayName: 'alpha.txt', path: '/home/test/sub/alpha.txt', kind: 'file', sizeBytes: '10', modifiedAt: null, permissions: '0644', uid: 1000, gid: 1000 },
        { name: 'beta.txt', displayName: 'beta.txt', path: '/home/test/sub/beta.txt', kind: 'file', sizeBytes: '20', modifiedAt: null, permissions: '0644', uid: 1000, gid: 1000 },
        { name: 'gamma.txt', displayName: 'gamma.txt', path: '/home/test/sub/gamma.txt', kind: 'file', sizeBytes: '30', modifiedAt: null, permissions: '0644', uid: 1000, gid: 1000 },
        { name: 'delta.txt', displayName: 'delta.txt', path: '/home/test/sub/delta.txt', kind: 'file', sizeBytes: '40', modifiedAt: null, permissions: '0644', uid: 1000, gid: 1000 },
      ],
    };
    vi.mocked(filesApi.list).mockResolvedValue(multiListing);
    renderFiles();

    const alphaBtn = await screen.findByRole('button', { name: 'alpha.txt' });
    const betaBtn = screen.getByRole('button', { name: 'beta.txt' });
    const gammaBtn = screen.getByRole('button', { name: 'gamma.txt' });
    const deltaBtn = screen.getByRole('button', { name: 'delta.txt' });

    const cb = (name: string) => screen.getByRole('checkbox', { name: `Select ${name}` });

    // Alphabetical sort order is alpha.txt, beta.txt, delta.txt, gamma.txt.
    // Plain click selects single row and sets anchor.
    fireEvent.click(alphaBtn);
    expect(cb('alpha.txt')).toBeChecked();
    expect(cb('beta.txt')).not.toBeChecked();

    // Shift+Click selects inclusive range alpha..delta.
    fireEvent.click(deltaBtn, { shiftKey: true });
    expect(cb('alpha.txt')).toBeChecked();
    expect(cb('beta.txt')).toBeChecked();
    expect(cb('delta.txt')).toBeChecked();
    expect(cb('gamma.txt')).not.toBeChecked();

    // Ctrl+Click toggles gamma on without clearing existing selection.
    fireEvent.click(gammaBtn, { ctrlKey: true });
    expect(cb('alpha.txt')).toBeChecked();
    expect(cb('gamma.txt')).toBeChecked();

    // Meta+Click toggles beta off.
    fireEvent.click(betaBtn, { metaKey: true });
    expect(cb('beta.txt')).not.toBeChecked();
    expect(cb('delta.txt')).toBeChecked();
    expect(cb('gamma.txt')).toBeChecked();

    // Escape clears selection.
    const workspace = screen.getByRole('region', { name: `Files on ${host.displayName}` });
    fireEvent.keyDown(workspace, { key: 'Escape' });
    expect(cb('alpha.txt')).not.toBeChecked();
    expect(cb('delta.txt')).not.toBeChecked();
    expect(cb('gamma.txt')).not.toBeChecked();

    // Ctrl+A selects all entries excluding '..'.
    fireEvent.keyDown(workspace, { key: 'a', ctrlKey: true });
    expect(cb('alpha.txt')).toBeChecked();
    expect(cb('beta.txt')).toBeChecked();
    expect(cb('delta.txt')).toBeChecked();
    expect(cb('gamma.txt')).toBeChecked();
    expect(screen.getByRole('button', { name: 'Parent directory (..)' }).closest('tr')).not.toHaveClass(
      'is-selected',
    );
    expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled();

    // Rubber-band drag on empty space inside table wrapper selects intersected rows only.
    const wrap = workspace.querySelector('.files-table-wrap') as HTMLDivElement;
    const alphaRow = alphaBtn.closest('tr')!;
    const betaRow = betaBtn.closest('tr')!;
    const deltaRow = deltaBtn.closest('tr')!;
    const gammaRow = gammaBtn.closest('tr')!;
    vi.spyOn(wrap, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 400));
    vi.spyOn(alphaRow, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 40, 400, 30));
    vi.spyOn(betaRow, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 75, 400, 30));
    vi.spyOn(deltaRow, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 110, 400, 30));
    vi.spyOn(gammaRow, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 145, 400, 30));

    fireEvent.pointerDown(wrap, { button: 0, clientX: 20, clientY: 60 });
    fireEvent.pointerMove(window, { clientX: 200, clientY: 120 });
    expect(screen.getByTestId('files-selection-marquee')).toBeVisible();
    fireEvent.pointerUp(window, { clientX: 200, clientY: 120 });
    expect(cb('alpha.txt')).toBeChecked();
    expect(cb('beta.txt')).toBeChecked();
    expect(cb('delta.txt')).toBeChecked();
    expect(cb('gamma.txt')).not.toBeChecked();
  });
});
