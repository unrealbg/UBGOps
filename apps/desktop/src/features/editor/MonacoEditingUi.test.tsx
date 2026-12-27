import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useImperativeHandle } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DirectoryListing,
  FileOperationPlan,
  RemoteReadOnlyDocument,
  RemoteTextDocument,
  SftpSessionInfo,
  TransferJob,
} from '@ubgops/protocol';
import { filesApi, hostApi, monitorApi } from '../../api/client';
import { connected, host } from '../../test/fixtures';
import { FilesWorkspace } from '../files/FilesWorkspace';
import { HostOverview } from '../overview/HostOverview';
import {
  ReadOnlyEditorProvider,
  useReadOnlyEditor,
  type ReadOnlyDocumentTab,
} from './ReadOnlyEditorRegistry';
import { ReadOnlyEditorPanel } from './ReadOnlyEditorPanel';
import type { MonacoViewerHandle, MonacoViewerSurfaceProps } from './MonacoViewerSurface';
import { MAX_EDITOR_PAYLOAD_BYTES } from './textCodec';

const viewerHandleSpy = {
  openFind: vi.fn(),
  openReplace: vi.fn(),
  focusEditor: vi.fn(),
  undo: vi.fn(() => true),
  redo: vi.fn(() => true),
  compactUndoHistory: vi.fn(() => true),
};

vi.mock('./MonacoViewerSurface', () => ({
  default: function MockMonacoSurface({
    documentId,
    text,
    languageId,
    fontSize,
    wordWrap,
    ariaLabel,
    viewerRef,
    editable = false,
    onContentChange,
    onCursorChange,
    onSaveShortcut,
    onBufferGuardRejected,
    onUndoHistoryCompacted,
  }: MonacoViewerSurfaceProps) {
    useImperativeHandle(
      viewerRef,
      (): MonacoViewerHandle => ({
        openFind: viewerHandleSpy.openFind,
        openReplace: viewerHandleSpy.openReplace,
        focusEditor: viewerHandleSpy.focusEditor,
        undo: viewerHandleSpy.undo,
        redo: viewerHandleSpy.redo,
        compactUndoHistory: viewerHandleSpy.compactUndoHistory,
        getValueLf: () => text,
        getAlternativeVersionId: () => 2,
      }),
      [text],
    );
    return (
      <div
        data-testid="mock-monaco-surface"
        data-doc-id={documentId}
        data-language={languageId}
        data-font-size={fontSize}
        data-word-wrap={wordWrap}
        data-editable={String(editable)}
      >
        <textarea
          readOnly={!editable}
          aria-label={ariaLabel}
          value={text}
          onChange={(event) => {
            onContentChange?.(event.target.value, 2, { canUndo: true, canRedo: false });
          }}
        />
        <button
          type="button"
          data-testid="mock-cursor-move"
          onClick={() => onCursorChange?.({ lineNumber: 4, column: 12 })}
        >
          Move cursor
        </button>
        <button
          type="button"
          data-testid="mock-save-shortcut"
          onClick={() => onSaveShortcut?.()}
        >
          Trigger Ctrl+S
        </button>
        <button
          type="button"
          data-testid="mock-guard-reject"
          onClick={() => onBufferGuardRejected?.('Buffer exceeds 1,048,576 UTF-8 byte ceiling.')}
        >
          Reject buffer
        </button>
        <button
          type="button"
          data-testid="mock-undo-compact"
          onClick={() => onUndoHistoryCompacted?.('Undo history rebased at byte ceiling.')}
        >
          Compact undo
        </button>
      </div>
    );
  },
}));

vi.mock('../../api/client', async (original) => ({
  ...(await original<typeof import('../../api/client')>()),
  hostApi: {
    session: vi.fn(),
    connect: vi.fn(),
    disconnect: vi.fn(),
    reconnect: vi.fn(),
    refresh: vi.fn(),
    trust: vi.fn(),
  },
  monitorApi: { sample: vi.fn() },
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
}));

const session: SftpSessionInfo = {
  id: 'sftp-ui-1',
  hostId: host.id,
  hostSessionId: connected.hostSessionId!,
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
  rootPath: '/etc',
  observationRevision: 3,
};

const listing: DirectoryListing = {
  hostId: host.id,
  hostSessionId: connected.hostSessionId!,
  sftpSessionId: session.id,
  path: '/etc',
  partial: false,
  entryCap: 5000,
  entries: [
    {
      name: 'app.conf',
      displayName: 'app.conf',
      path: '/etc/app.conf',
      kind: 'file',
      sizeBytes: '12',
      modifiedAt: null,
      permissions: '-rw-r--r--',
      uid: 0,
      gid: 0,
    },
    {
      name: 'second.conf',
      displayName: 'second.conf',
      path: '/etc/second.conf',
      kind: 'file',
      sizeBytes: '8',
      modifiedAt: null,
      permissions: '-rw-r--r--',
      uid: 0,
      gid: 0,
    },
  ],
};

function makeRo(id: string, path: string, text: string): RemoteReadOnlyDocument {
  return {
    id,
    hostId: host.id,
    hostSessionId: session.hostSessionId,
    sftpSessionId: session.id,
    displayName: path.split('/').pop() ?? path,
    path,
    text,
    originalBytes: text.length,
    newline: 'lf',
    bom: false,
    maxBytes: MAX_EDITOR_PAYLOAD_BYTES,
    modifiedAt: null,
    permissions: '-rw-r--r--',
  };
}

function makeEd(id: string, path: string, text: string): RemoteTextDocument {
  return {
    id,
    hostId: host.id,
    hostSessionId: session.hostSessionId,
    sftpSessionId: session.id,
    path,
    text,
    originalBytes: text.length,
    newline: 'lf',
    bom: false,
    maxBytes: MAX_EDITOR_PAYLOAD_BYTES,
  };
}

function makePlan(id: string, path: string, bytes = 12): FileOperationPlan {
  return {
    id,
    hostId: host.id,
    hostSessionId: session.hostSessionId,
    sftpSessionId: session.id,
    kind: 'editText',
    risk: 'high',
    conflictPolicy: null,
    items: [{ sourceDisplay: 'Edited text', destinationDisplay: path, sizeBytes: String(bytes) }],
    expiresAt: '2099-01-01T00:00:00Z',
  };
}

function makeJob(id: string, state: TransferJob['state'], path = '/etc/app.conf'): TransferJob {
  return {
    id,
    hostId: host.id,
    hostSessionId: session.hostSessionId,
    sftpSessionId: session.id,
    direction: 'upload',
    sourceDisplay: 'Edited text',
    destinationDisplay: path,
    state,
    confirmedBytes: '12',
    totalBytes: '12',
    error: null,
    retryable: false,
  };
}

function renderFilesWithOverview() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  });
  let capturedApi!: ReturnType<typeof useReadOnlyEditor>;
  function Bridge() {
    capturedApi = useReadOnlyEditor();
    return null;
  }
  const view = render(
    <QueryClientProvider client={client}>
      <ReadOnlyEditorProvider>
        <Bridge />
        <HostOverview host={host} onEdit={vi.fn()} onDelete={vi.fn()} />
        <FilesWorkspace host={host} visible onShowOverview={vi.fn()} />
      </ReadOnlyEditorProvider>
    </QueryClientProvider>,
  );
  return { ...view, client, getApi: () => capturedApi };
}

beforeEach(() => {
  vi.resetAllMocks();
  viewerHandleSpy.openFind.mockClear();
  viewerHandleSpy.openReplace.mockClear();
  viewerHandleSpy.undo.mockClear().mockReturnValue(true);
  viewerHandleSpy.redo.mockClear().mockReturnValue(true);
  vi.mocked(hostApi.session).mockResolvedValue(connected);
  vi.mocked(hostApi.disconnect).mockResolvedValue();
  vi.mocked(hostApi.reconnect).mockResolvedValue();
  vi.mocked(monitorApi.sample).mockResolvedValue({
    hostId: host.id,
    hostSessionId: connected.hostSessionId!,
    observedAt: new Date().toISOString(),
    cpuUsagePercent: null,
    memoryUsedBytes: null,
    memoryTotalBytes: null,
    rootUsedBytes: null,
    rootTotalBytes: null,
    swapUsedBytes: null,
    swapTotalBytes: null,
    networkRxBytesPerSecond: null,
    networkTxBytesPerSecond: null,
    diskIo: null,
    warnings: [],
  });
  vi.mocked(filesApi.open).mockResolvedValue(session);
  vi.mocked(filesApi.list).mockResolvedValue(listing);
  vi.mocked(filesApi.transfers).mockResolvedValue([]);
  vi.mocked(filesApi.discardTextDocument).mockResolvedValue();
  vi.mocked(filesApi.discardEditorPlan).mockResolvedValue(true);
  vi.mocked(filesApi.discardPlan).mockResolvedValue();
  vi.mocked(filesApi.cancelReadOnlyOpen).mockResolvedValue(true);
});

describe('Milestone 02B.2C Unified Monaco Editing UI', () => {
  it('supports Edit in Monaco, View -> Edit file promotion, toolbar controls, cursor status, Save approval, Undo notice, and Reload/Discard/Host guards', async () => {
    vi.mocked(filesApi.openReadOnly).mockResolvedValueOnce(makeRo('ro-1', '/etc/app.conf', 'key=1\n'));
    const { getApi } = renderFilesWithOverview();
    await screen.findByRole('checkbox', { name: 'Select app.conf' });

    // View (Read-only) opens read-only panel (Replace hidden when read-only)
    const actionsBar = document.querySelector('.files-actions') as HTMLElement;
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select app.conf' }));
    await userEvent.click(within(actionsBar).getByRole('button', { name: 'View (Read-only)' }));

    await screen.findByText('Read-only');
    expect(screen.queryByRole('button', { name: 'Replace' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeDisabled();

    // Edit file promotes read-only -> editable
    vi.mocked(filesApi.openText).mockResolvedValueOnce(makeEd('ed-1', '/etc/app.conf', 'key=1\n'));
    await userEvent.click(screen.getByRole('button', { name: 'Edit file' }));
    await screen.findByText('Editable clean');
    expect(screen.getByRole('button', { name: 'Replace' })).toBeEnabled();

    // Toolbar actions: Find, Replace, Cursor indicator, Undo compaction notice
    await userEvent.click(screen.getByRole('button', { name: 'Find' }));
    expect(viewerHandleSpy.openFind).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Replace' }));
    expect(viewerHandleSpy.openReplace).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByTestId('mock-cursor-move'));
    expect(screen.getByText('Ln 4, Col 12')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('mock-undo-compact'));
    expect(screen.getByText(/Undo history rebased/)).toBeInTheDocument();

    // Edit buffer -> Modified + dirty indicator + Undo/Redo toolbar enabled
    const textarea = await screen.findByRole('textbox', {
      name: 'Editable Monaco buffer for app.conf',
    });
    fireEvent.change(textarea, { target: { value: 'key=2\n' } });
    await waitFor(() =>
      expect(screen.getByTestId('editor-status-badge')).toHaveTextContent('Modified'),
    );
    expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(viewerHandleSpy.undo).toHaveBeenCalled();

    // Safe Save via Ctrl+S shortcut -> Safe Save Approval Modal -> Cancel discards plan
    vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(makePlan('plan-cancel', '/etc/app.conf', 6));
    await userEvent.click(screen.getByTestId('mock-save-shortcut'));
    await screen.findByText('Approve remote text save');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(filesApi.discardEditorPlan).toHaveBeenCalledWith(
      { hostId: host.id, hostSessionId: session.hostSessionId, id: session.id },
      'plan-cancel',
    ));
    expect(screen.getByTestId('editor-status-badge')).toHaveTextContent('Modified');

    // Dirty Disconnect host guard prompts confirmation modal and Cancel does not disconnect
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    await screen.findByText('Confirm disconnecting host');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(hostApi.disconnect).not.toHaveBeenCalled();

    // Safe Save Approval -> Approve and Save -> Save confirmed & refreshed authority
    vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(makePlan('plan-ok', '/etc/app.conf', 6));
    vi.mocked(filesApi.execute).mockResolvedValueOnce({ jobs: [makeJob('job-ok', 'completed')], auditStatus: 'persisted' });
    vi.mocked(filesApi.openText).mockResolvedValueOnce(makeEd('ed-2', '/etc/app.conf', 'key=2\n'));

    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Approve remote text save');
    await userEvent.click(screen.getByRole('button', { name: 'Approve and Save' }));
    await waitFor(() =>
      expect(screen.getByTestId('editor-status-badge')).toHaveTextContent('Save confirmed'),
    );
    expect(getApi().documents[0]?.dirty).toBe(false);

    // Dirty Close Tab shows Save & close / Discard and close; Save & close finishes clean close
    fireEvent.change(
      await screen.findByRole('textbox', { name: 'Editable Monaco buffer for app.conf' }),
      { target: { value: 'key=3\n' } },
    );
    await waitFor(() =>
      expect(screen.getByTestId('editor-status-badge')).toHaveTextContent('Modified'),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Close app.conf' }));
    await screen.findByText('Discard unsaved changes?');

    vi.mocked(filesApi.planTextSave).mockResolvedValueOnce(makePlan('plan-sc', '/etc/app.conf', 6));
    vi.mocked(filesApi.execute).mockResolvedValueOnce({ jobs: [makeJob('job-sc', 'completed')], auditStatus: 'persisted' });
    vi.mocked(filesApi.openText).mockResolvedValueOnce(makeEd('ed-3', '/etc/app.conf', 'key=3\n'));
    await userEvent.click(screen.getByRole('button', { name: 'Save and close…' }));
    await screen.findByText('Approve remote text save');
    await userEvent.click(screen.getByRole('button', { name: 'Approve and Save' }));
    await waitFor(() => expect(getApi().documents).toHaveLength(0));
  });

  it('opens directly via Edit in Monaco and enforces mutual exclusion with legacy Goal 02C Edit', async () => {
    vi.mocked(filesApi.openText).mockResolvedValueOnce(makeEd('ed-direct', '/etc/app.conf', 'v1\n'));
    renderFilesWithOverview();
    await screen.findByRole('checkbox', { name: 'Select app.conf' });

    const row = screen.getByRole('checkbox', { name: 'Select app.conf' }).closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: 'Edit in Monaco' }));
    await screen.findByText('Editable clean');

    // Browse back to files to test legacy Goal 02C Edit on the same open editable file
    await userEvent.click(screen.getByRole('button', { name: 'Browse files' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select app.conf' }));
    const actionsBar = document.querySelector('.files-actions') as HTMLElement;
    await userEvent.click(within(actionsBar).getByRole('button', { name: 'Edit' }));
    expect(screen.getByText(/already has an active editable Monaco session/)).toBeInTheDocument();

    // Open second file via Edit in Monaco and test Close All dirty warning
    vi.mocked(filesApi.openText).mockResolvedValueOnce(makeEd('ed-2b', '/etc/second.conf', 'b1\n'));
    const secondRow = screen.getByRole('checkbox', { name: 'Select second.conf' }).closest('tr')!;
    await userEvent.click(within(secondRow).getByRole('button', { name: 'Edit in Monaco' }));
    await screen.findByRole('tab', { name: /second\.conf/i });

    fireEvent.change(
      await screen.findByRole('textbox', { name: 'Editable Monaco buffer for second.conf' }),
      { target: { value: 'b2\n' } },
    );
    await userEvent.click(screen.getByRole('button', { name: 'Close all' }));
    await screen.findByText('Close all open editor tabs?');
    await userEvent.click(screen.getByRole('button', { name: 'Discard all and close' }));
    await waitFor(() => expect(screen.queryByRole('tab', { name: /second\.conf/i })).toBeNull());
  });

  it('renders clear badges and safe guards across all 15 Task 5 states including outcomeUnknown and conflict', () => {
    const baseTab: ReadOnlyDocumentTab = {
      id: 't1',
      hostId: host.id,
      hostSessionId: 'hs-1',
      sftpSessionId: 'sftp-1',
      displayName: 'cfg.conf',
      path: '/etc/cfg.conf',
      text: 'x\n',
      originalBytes: 2,
      newline: 'lf',
      bom: false,
      maxBytes: MAX_EDITOR_PAYLOAD_BYTES,
      modifiedAt: null,
      permissions: null,
      languageId: 'ini',
      languageLabel: 'INI / Conf',
      disconnected: false,
      editable: true,
      editState: 'editableClean',
      lastSaveOutcome: 'none',
      activeSaveOpId: null,
      refreshPending: false,
      reloadPending: false,
      editDocumentId: 'ed-1',
      retainedAuthority: null,
      baselineText: 'x\n',
      draftText: 'x\n',
      dirty: false,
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
    };

    const cases: Array<{
      patch: Partial<ReadOnlyDocumentTab>;
      expectedText: string;
      expectSaveDisabled?: boolean;
    }> = [
      { patch: { editable: false, editState: 'readOnly', editDocumentId: null }, expectedText: 'Read-only', expectSaveDisabled: true },
      { patch: { editable: false, editState: 'openingForEdit', editDocumentId: null }, expectedText: 'Opening for edit', expectSaveDisabled: true },
      { patch: { editState: 'editableClean' }, expectedText: 'Editable clean', expectSaveDisabled: true },
      { patch: { dirty: true, draftText: 'y\n', editState: 'editableModified' }, expectedText: 'Modified', expectSaveDisabled: false },
      { patch: { dirty: true, draftText: 'y\n', editState: 'savePreparation' }, expectedText: 'Preparing save', expectSaveDisabled: true },
      { patch: { dirty: true, draftText: 'y\n', editState: 'savePreparation', savePlan: { session, plan: makePlan('p', '/etc/cfg.conf'), snapshotText: 'y\n', bufferGeneration: 1 } }, expectedText: 'Awaiting approval', expectSaveDisabled: true },
      { patch: { dirty: true, draftText: 'y\n', editState: 'cancellingSave' }, expectedText: 'Cancelling preparation', expectSaveDisabled: true },
      { patch: { dirty: true, draftText: 'y\n', editState: 'saving', activeSaveOpId: 1 }, expectedText: 'Saving', expectSaveDisabled: true },
      { patch: { editState: 'saveConfirmed', lastSaveOutcome: 'confirmed' }, expectedText: 'Save confirmed', expectSaveDisabled: true },
      { patch: { dirty: true, draftText: 'y\n', editState: 'saveFailed', lastSaveOutcome: 'failed' }, expectedText: 'Save failed', expectSaveDisabled: false },
      { patch: { dirty: true, draftText: 'y\n', editState: 'conflictDetected', lastSaveOutcome: 'conflict', staleRevision: true, editDocumentId: null }, expectedText: 'Revision conflict', expectSaveDisabled: true },
      { patch: { editState: 'editableClean', staleRevision: true, editDocumentId: null }, expectedText: 'Stale authority', expectSaveDisabled: true },
      { patch: { dirty: true, draftText: 'y\n', editState: 'outcomeUnknown', lastSaveOutcome: 'outcomeUnknown', staleRevision: true, editDocumentId: null }, expectedText: 'Outcome unknown', expectSaveDisabled: true },
      { patch: { editState: 'reloading', reloadPending: true }, expectedText: 'Reloading', expectSaveDisabled: true },
      { patch: { disconnected: true, editState: 'disconnected' }, expectedText: 'Disconnected', expectSaveDisabled: true },
    ];

    for (const c of cases) {
      const tab = { ...baseTab, ...c.patch };
      const { unmount } = render(
        <ReadOnlyEditorPanel
          hostDisplayName={host.displayName}
          tabs={[tab]}
          totalOpenCount={1}
          activeTab={tab}
          pendingOpens={[]}
          error={null}
          hostConnected={!tab.disconnected}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onCloseAllHostTabs={vi.fn()}
          onCancelPending={vi.fn()}
          onDismissError={vi.fn()}
          onBrowseFiles={vi.fn()}
          onPromoteToEditable={vi.fn()}
          onBufferChange={vi.fn()}
          onPrepareSave={vi.fn()}
          onCancelSaveApproval={vi.fn()}
          onApproveSave={vi.fn()}
          onReloadDocument={vi.fn()}
          onDiscardChanges={vi.fn()}
        />,
      );
      expect(screen.getAllByText(c.expectedText).length).toBeGreaterThan(0);
      if (c.expectSaveDisabled !== undefined) {
        const saveBtn = screen.getByRole('button', { name: 'Save' });
        if (c.expectSaveDisabled) expect(saveBtn).toBeDisabled();
        else expect(saveBtn).toBeEnabled();
      }
      unmount();
    }
  });

  it('displays per-document auditWarning notice only on the warned tab and dismisses cleanly', () => {
    const tabA: ReadOnlyDocumentTab = {
      id: 'tab-a',
      hostId: host.id,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      displayName: 'app.conf',
      path: '/etc/app.conf',
      text: 'after\n',
      originalBytes: 6,
      newline: 'lf',
      bom: false,
      maxBytes: MAX_EDITOR_PAYLOAD_BYTES,
      modifiedAt: null,
      permissions: null,
      languageId: 'ini',
      languageLabel: 'INI / Conf',
      disconnected: false,
      editable: true,
      editState: 'saveConfirmed',
      lastSaveOutcome: 'confirmed',
      activeSaveOpId: null,
      refreshPending: false,
      reloadPending: false,
      editDocumentId: 'ed-after',
      retainedAuthority: null,
      baselineText: 'after\n',
      draftText: 'after\n',
      dirty: false,
      bufferGeneration: 1,
      modelRevision: 1,
      savePlan: null,
      activeTransferJobId: null,
      editError: null,
      auditWarning: 'The save was accepted, but the local audit record could not be persisted.',
      staleRevision: false,
      canUndo: false,
      canRedo: false,
      lastSavedAt: null,
      lastSettledSave: null,
    };
    const tabB: ReadOnlyDocumentTab = {
      ...tabA,
      id: 'tab-b',
      displayName: 'other.conf',
      path: '/etc/other.conf',
      editDocumentId: 'ed-other',
      auditWarning: null,
    };
    const onDismissAuditWarning = vi.fn();

    const { rerender } = render(
      <ReadOnlyEditorPanel
        hostDisplayName={host.displayName}
        tabs={[tabA, tabB]}
        totalOpenCount={2}
        activeTab={tabA}
        pendingOpens={[]}
        error={null}
        hostConnected
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onCloseAllHostTabs={vi.fn()}
        onCancelPending={vi.fn()}
        onDismissError={vi.fn()}
        onDismissAuditWarning={onDismissAuditWarning}
        onBrowseFiles={vi.fn()}
      />,
    );

    const notice = screen.getByTestId('editor-audit-warning-notice');
    expect(notice).toHaveTextContent(/audit record/i);
    fireEvent.click(within(notice).getByRole('button', { name: 'Dismiss' }));
    expect(onDismissAuditWarning).toHaveBeenCalledExactlyOnceWith('tab-a');

    // Second tab must not inherit the warning notice.
    rerender(
      <ReadOnlyEditorPanel
        hostDisplayName={host.displayName}
        tabs={[tabA, tabB]}
        totalOpenCount={2}
        activeTab={tabB}
        pendingOpens={[]}
        error={null}
        hostConnected
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onCloseAllHostTabs={vi.fn()}
        onCancelPending={vi.fn()}
        onDismissError={vi.fn()}
        onDismissAuditWarning={onDismissAuditWarning}
        onBrowseFiles={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('editor-audit-warning-notice')).not.toBeInTheDocument();
  });
});
