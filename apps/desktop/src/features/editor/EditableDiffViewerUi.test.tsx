import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect, useImperativeHandle } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  FileOperationPlan,
  RemoteTextDocument,
  SftpSessionInfo,
  TransferJob,
} from '@ubgops/protocol';
import { filesApi } from '../../api/client';
import { connected, host } from '../../test/fixtures';
import { evaluateDiffComputationResult } from './diffMetrics';
import type { MonacoDiffHandle, MonacoDiffSurfaceProps } from './MonacoDiffSurface';
import type { MonacoViewerHandle, MonacoViewerSurfaceProps } from './MonacoViewerSurface';
import { ReadOnlyEditorPanel } from './ReadOnlyEditorPanel';
import { ReadOnlyEditorProvider, useReadOnlyEditor } from './ReadOnlyEditorRegistry';

const diffSpy = {
  undo: vi.fn(() => true),
  redo: vi.fn(() => true),
  openFind: vi.fn(),
  openReplace: vi.fn(),
  goToNextChange: vi.fn(() => true),
  goToPreviousChange: vi.fn(() => true),
  simulateNarrowResize: null as ((effective: 'side-by-side' | 'inline') => void) | null,
};

vi.mock('./MonacoViewerSurface', () => ({
  default: function MockViewerSurface({
    documentId,
    text,
    ariaLabel,
    viewerRef,
    editable = false,
    onContentChange,
    onSaveShortcut,
  }: MonacoViewerSurfaceProps) {
    useImperativeHandle(
      viewerRef,
      (): MonacoViewerHandle => ({
        openFind: diffSpy.openFind,
        openReplace: diffSpy.openReplace,
        focusEditor: vi.fn(),
        undo: diffSpy.undo,
        redo: diffSpy.redo,
        compactUndoHistory: vi.fn(() => true),
        getValueLf: () => text,
        getAlternativeVersionId: () => 2,
      }),
      [text],
    );
    return (
      <div
        data-testid="mock-editor-surface"
        data-doc-id={documentId}
        data-editable={String(editable)}
      >
        <textarea
          readOnly={!editable}
          aria-label={ariaLabel}
          value={text}
          onChange={(e) => onContentChange?.(e.target.value, 2, { canUndo: true, canRedo: false })}
        />
        <button type="button" data-testid="mock-editor-save" onClick={() => onSaveShortcut?.()}>
          Save shortcut
        </button>
      </div>
    );
  },
}));

vi.mock('./MonacoDiffSurface', () => ({
  default: function MockDiffSurface({
    mode,
    documentId,
    originalText,
    modifiedText,
    editable = false,
    layoutMode = 'side-by-side',
    hideUnchangedRegions = false,
    diffRef,
    onDiffStateChange,
    onEffectiveLayoutChange,
    onContentChange,
  }: MonacoDiffSurfaceProps) {
    const computed = evaluateDiffComputationResult({
      originalLf: originalText,
      modifiedLf: modifiedText,
      lineChanges:
        originalText === modifiedText
          ? []
          : [
              {
                originalStartLineNumber: 1,
                originalEndLineNumber: Math.max(1, originalText.split('\n').length - 1),
                modifiedStartLineNumber: 1,
                modifiedEndLineNumber: Math.max(1, modifiedText.split('\n').length - 1),
                charChanges: undefined,
              },
            ],
    });

    useEffect(() => {
      onDiffStateChange?.(computed);
      onEffectiveLayoutChange?.(layoutMode);
      if (mode === 'live') {
        diffSpy.simulateNarrowResize = onEffectiveLayoutChange ?? null;
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [mode, documentId, originalText, modifiedText, layoutMode]);

    useImperativeHandle(
      diffRef,
      (): MonacoDiffHandle => ({
        openFind: diffSpy.openFind,
        openReplace: diffSpy.openReplace,
        focusEditor: vi.fn(),
        undo: diffSpy.undo,
        redo: diffSpy.redo,
        compactUndoHistory: vi.fn(() => true),
        getValueLf: () => modifiedText,
        getAlternativeVersionId: () => 3,
        goToNextChange: diffSpy.goToNextChange,
        goToPreviousChange: diffSpy.goToPreviousChange,
        getDiffSnapshot: () => computed,
      }),
      [modifiedText, computed],
    );

    return (
      <div
        data-testid={mode === 'review' ? 'mock-review-diff-surface' : 'mock-live-diff-surface'}
        data-mode={mode}
        data-doc-id={documentId}
        data-layout-mode={layoutMode}
        data-hide-unchanged={String(hideUnchangedRegions)}
        data-editable={String(editable)}
      >
        <textarea
          readOnly
          aria-label={`${mode}-original-pane`}
          value={originalText}
        />
        <textarea
          readOnly={!editable || mode === 'review'}
          aria-label={`${mode}-modified-pane`}
          value={modifiedText}
          onChange={(e) => {
            if (editable && mode === 'live') {
              onContentChange?.(e.target.value, 3, { canUndo: true, canRedo: true });
            }
          }}
        />
      </div>
    );
  },
}));

vi.mock('../../api/client', async (original) => ({
  ...(await original<typeof import('../../api/client')>()),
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
  id: 'sftp-diff-ui-1',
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
  observationRevision: 5,
};

function makeRemoteDoc(id: string, path: string, text: string): RemoteTextDocument {
  return {
    id,
    hostId: host.id,
    hostSessionId: connected.hostSessionId!,
    sftpSessionId: session.id,
    path,
    text,
    originalBytes: new TextEncoder().encode(text).length,
    newline: 'crLf',
    bom: true,
    maxBytes: 1_048_576,
  };
}

function makePlan(id: string, path: string, content: string): FileOperationPlan {
  return {
    id,
    hostId: host.id,
    hostSessionId: session.hostSessionId,
    sftpSessionId: session.id,
    kind: 'editText',
    risk: 'high',
    conflictPolicy: null,
    items: [
      {
        sourceDisplay: 'Edited text',
        destinationDisplay: path,
        sizeBytes: String(new TextEncoder().encode(content).length),
      },
    ],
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
    confirmedBytes: '10',
    totalBytes: '10',
    error: null,
    retryable: false,
  };
}

function Harness({ isConnected = true }: { isConnected?: boolean }) {
  const reg = useReadOnlyEditor();
  const hostTabs = reg.documents.filter((d) => d.hostId === host.id);
  const activeTab =
    hostTabs.find((d) => d.id === reg.activeByHost[host.id]) ?? hostTabs[0] ?? null;

  useEffect(() => {
    reg.registerHost(host.id);
    reg.syncHostConnection(
      host.id,
      isConnected,
      isConnected ? connected.hostSessionId! : null,
      isConnected ? session.id : null,
      1,
    );
  }, [reg, isConnected]);

  return (
    <div>
      <button
        type="button"
        data-testid="open-first"
        onClick={() => void reg.openEditableDocument(session, '/etc/app.conf')}
      >
        Open first
      </button>
      <button
        type="button"
        data-testid="open-second"
        onClick={() => void reg.openEditableDocument(session, '/etc/other.conf')}
      >
        Open second
      </button>
      {activeTab && (
        <div data-testid="harness-tab-gen" data-gen={activeTab.bufferGeneration}>
          {activeTab.draftText}
        </div>
      )}
      <ReadOnlyEditorPanel
        hostDisplayName={host.displayName}
        tabs={hostTabs}
        totalOpenCount={reg.documents.length}
        activeTab={activeTab}
        pendingOpens={reg.pendingOpens}
        error={reg.errorsByHost[host.id] ?? null}
        hostConnected={isConnected}
        onSelectTab={(id) => reg.selectDocument(host.id, id)}
        onCloseTab={(id) => reg.closeDocument(id)}
        onCloseAllHostTabs={() => reg.closeHostDocuments(host.id)}
        onConfirmForceCloseTab={(id) => reg.closeDocument(id, { confirmDiscard: true })}
        onCanCloseTab={(id) => reg.canCloseTab(id)}
        onCancelPending={(reqId) => void reg.cancelOpen(host.id, reqId)}
        onDismissError={() => reg.clearHostError(host.id)}
        onBrowseFiles={vi.fn()}
        onBufferChange={(id, next, undoRedo) => reg.updateEditableBuffer(id, next, undoRedo)}
        onPrepareSave={(id) => reg.prepareSave(id, session)}
        onCancelSaveApproval={(id) => reg.cancelSavePreparation(id)}
        onApproveSave={(id) => reg.executeSave(id, session)}
      />
    </div>
  );
}

describe('Editable Diff Viewer UI & Save Approval snapshot integrity (02B.3A)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    diffSpy.simulateNarrowResize = null;
    vi.mocked(filesApi.openText).mockImplementation(async (_s, path) =>
      makeRemoteDoc(
        path.includes('other') ? 'ed-other' : 'ed-app',
        path,
        path.includes('other') ? 'other=1\n' : 'port=8080\n',
      ),
    );
    vi.mocked(filesApi.planTextSave).mockImplementation(async (_s, _docId, content) =>
      makePlan('plan-frozen-1', '/etc/app.conf', content),
    );
    vi.mocked(filesApi.discardEditorPlan).mockResolvedValue(true);
    vi.mocked(filesApi.discardTextDocument).mockResolvedValue();
    vi.mocked(filesApi.transfers).mockResolvedValue([]);
  });

  it('switches Editor <-> Diff seamlessly, updates bufferGeneration & undo/redo, renders narrow auto-inline, whitespace & newline flags', async () => {
    render(
      <ReadOnlyEditorProvider>
        <Harness />
      </ReadOnlyEditorProvider>,
    );

    fireEvent.click(screen.getByTestId('open-first'));
    await waitFor(() => expect(screen.getByTestId('mock-editor-surface')).toBeInTheDocument());
    expect(screen.getByTestId('harness-tab-gen')).toHaveAttribute('data-gen', '0');

    // Switch to Diff mode
    fireEvent.click(screen.getByRole('button', { name: 'Diff' }));
    const liveDiff = await screen.findByTestId('mock-live-diff-surface');
    expect(liveDiff).toHaveAttribute('data-editable', 'true');
    expect(liveDiff).toHaveAttribute('data-layout-mode', 'side-by-side');

    // Edit in Diff modified pane -> bufferGeneration increments, dirty & whitespace-only detected
    const modPane = screen.getByLabelText('live-modified-pane');
    fireEvent.change(modPane, { target: { value: 'port=8080   \n' } });
    await waitFor(() => expect(screen.getByTestId('harness-tab-gen')).toHaveAttribute('data-gen', '1'));
    expect(screen.getByTestId('live-diff-whitespace-flag')).toHaveTextContent('Whitespace-only change');

    // Trailing newline removed flag
    fireEvent.change(modPane, { target: { value: 'port=9090' } });
    expect(screen.getByTestId('live-diff-newline-flag')).toHaveTextContent('Final newline changed');

    // Toggle Inline & Hide unchanged & Prev/Next change
    fireEvent.click(screen.getByRole('button', { name: 'Inline' }));
    expect(screen.getByTestId('mock-live-diff-surface')).toHaveAttribute('data-layout-mode', 'inline');
    fireEvent.click(screen.getByRole('button', { name: 'Hide unchanged' }));
    expect(screen.getByTestId('mock-live-diff-surface')).toHaveAttribute('data-hide-unchanged', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Next change' }));
    fireEvent.click(screen.getByRole('button', { name: 'Prev change' }));
    expect(diffSpy.goToNextChange).toHaveBeenCalledTimes(1);
    expect(diffSpy.goToPreviousChange).toHaveBeenCalledTimes(1);

    // Side-by-side + narrow window resize shows Auto inline indicator
    fireEvent.click(screen.getByRole('button', { name: 'Side-by-side' }));
    expect(diffSpy.simulateNarrowResize).not.toBeNull();
    act(() => {
      diffSpy.simulateNarrowResize?.('inline');
    });
    expect(screen.getByTestId('live-diff-auto-inline')).toBeInTheDocument();

    // Undo/Redo toolbar buttons work across Diff <-> Editor switch
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }));
    expect(diffSpy.undo).toHaveBeenCalled();
    expect(diffSpy.redo).toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Editor' }));
    const edArea = (await screen.findByTestId('mock-editor-surface')).querySelector('textarea')!;
    expect(edArea).toHaveValue('port=9090');
    expect(screen.getByTestId('editor-dirty-status')).toHaveTextContent('Modified');

    // Close-guard protects dirty edits started in Diff mode
    fireEvent.click(screen.getByRole('button', { name: 'Close app.conf' }));
    expect(screen.getByText('Discard unsaved changes?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
  });

  it('freezes Save Approval diff snapshot against baseline, enforces read-only review panes, and supports DEF-09 concurrent local edit during T1 save', async () => {
    let resolveExecute!: (res: { jobs: TransferJob[]; auditStatus: 'persisted' | 'failed' }) => void;
    vi.mocked(filesApi.execute).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveExecute = resolve;
        }),
    );

    render(
      <ReadOnlyEditorProvider>
        <Harness />
      </ReadOnlyEditorProvider>,
    );

    fireEvent.click(screen.getByTestId('open-first'));
    await waitFor(() => expect(screen.getByTestId('mock-editor-surface')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Diff' }));
    const modPane = await screen.findByLabelText('live-modified-pane');
    fireEvent.change(modPane, { target: { value: 'port=9001\n' } });

    // Prepare save -> opens Save Approval modal with frozen read-only diff (port=8080\n vs port=9001\n)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const reviewDiff = await screen.findByTestId('mock-review-diff-surface');
    expect(reviewDiff).toHaveAttribute('data-mode', 'review');
    expect(reviewDiff).toHaveAttribute('data-editable', 'false');
    expect(screen.getByLabelText('review-original-pane')).toHaveValue('port=8080\n');
    expect(screen.getByLabelText('review-original-pane')).toHaveAttribute('readonly');
    expect(screen.getByLabelText('review-modified-pane')).toHaveValue('port=9001\n');
    expect(screen.getByLabelText('review-modified-pane')).toHaveAttribute('readonly');
    expect(screen.getByTestId('save-review-encoding-meta')).toHaveTextContent('BOM preserved');
    expect(screen.getByTestId('save-review-encoding-meta')).toHaveTextContent('CRLF');

    // Mutate underlying buffer while approval modal is open: background live diff stays frozen? Verify cancel discards cleanly
    fireEvent.click(screen.getByRole('button', { name: 'Save' }).closest('section') ? within(screen.getByRole('dialog')).getByRole('button', { name: 'Approve and Save' }) : screen.getByRole('button', { name: 'Approve and Save' }));

    // T1 save is now in flight -> DEF-09 allows concurrent T2 local edit directly in live Diff view
    await waitFor(() => expect(filesApi.execute).toHaveBeenCalledTimes(1));
    const modDuringSave = await screen.findByLabelText('live-modified-pane');
    expect(modDuringSave).not.toHaveAttribute('readonly');
    fireEvent.change(modDuringSave, { target: { value: 'port=9002-t2\n' } });
    expect(screen.getByTestId('harness-tab-gen')).toHaveTextContent('port=9002-t2');

    // Settle T1 job -> baseline updates to port=9001 while T2 concurrent local edit survives!
    vi.mocked(filesApi.transfers).mockResolvedValue([makeJob('job-t1', 'completed')]);
    vi.mocked(filesApi.openText).mockResolvedValue(
      makeRemoteDoc('ed-app-2', '/etc/app.conf', 'port=9001\n'),
    );
    resolveExecute({ jobs: [makeJob('job-t1', 'queued')], auditStatus: 'persisted' });

    await waitFor(() => expect(screen.getByLabelText('live-original-pane')).toHaveValue('port=9001\n'));
    expect(screen.getByLabelText('live-modified-pane')).toHaveValue('port=9002-t2\n');
    expect(screen.getByTestId('editor-dirty-status')).toHaveTextContent('Modified');
  });

  it('switches rapid tabs cleanly and flips Diff modified pane to read-only on disconnect without losing local edits', async () => {
    const { rerender } = render(
      <ReadOnlyEditorProvider>
        <Harness isConnected={true} />
      </ReadOnlyEditorProvider>,
    );

    fireEvent.click(screen.getByTestId('open-first'));
    await waitFor(() =>
      expect(screen.getByLabelText('Editable Monaco buffer for app.conf')).toBeInTheDocument(),
    );
    const appDocId = screen.getByTestId('mock-editor-surface').getAttribute('data-doc-id')!;

    fireEvent.click(screen.getByTestId('open-second'));
    await waitFor(() =>
      expect(screen.getByLabelText('Editable Monaco buffer for other.conf')).toBeInTheDocument(),
    );
    const otherDocId = screen.getByTestId('mock-editor-surface').getAttribute('data-doc-id')!;
    expect(otherDocId).not.toBe(appDocId);

    fireEvent.click(screen.getByRole('button', { name: 'Diff' }));
    const diffOther = await screen.findByTestId('mock-live-diff-surface');
    expect(diffOther).toHaveAttribute('data-doc-id', otherDocId);
    fireEvent.change(screen.getByLabelText('live-modified-pane'), {
      target: { value: 'other=dirty\n' },
    });

    // Switch back to first tab and then back to second tab rapidly
    fireEvent.click(screen.getByRole('tab', { name: /app\.conf/i }));
    await waitFor(() =>
      expect(screen.getByTestId('mock-live-diff-surface')).toHaveAttribute('data-doc-id', appDocId),
    );
    fireEvent.click(screen.getByRole('tab', { name: /other\.conf/i }));
    await waitFor(() =>
      expect(screen.getByTestId('mock-live-diff-surface')).toHaveAttribute('data-doc-id', otherDocId),
    );
    expect(screen.getByLabelText('live-modified-pane')).toHaveValue('other=dirty\n');

    // Disconnect flips modified pane read-only while preserving unsaved draftText
    rerender(
      <ReadOnlyEditorProvider>
        <Harness isConnected={false} />
      </ReadOnlyEditorProvider>,
    );
    await waitFor(() =>
      expect(screen.getByTestId('mock-live-diff-surface')).toHaveAttribute('data-editable', 'false'),
    );
    expect(screen.getByLabelText('live-modified-pane')).toHaveAttribute('readonly');
    expect(screen.getByLabelText('live-modified-pane')).toHaveValue('other=dirty\n');
  });

  it('never substitutes mutated live draftText for frozen savePlan baseline/snapshot and cancels approval cleanly', async () => {
    const onCancelSaveApproval = vi.fn(async () => true);
    render(
      <ReadOnlyEditorPanel
        hostDisplayName={host.displayName}
        tabs={[
          {
            id: 'tab-frozen-check',
            hostId: host.id,
            hostSessionId: connected.hostSessionId!,
            sftpSessionId: session.id,
            path: '/etc/frozen.conf',
            displayName: '/etc/frozen.conf',
            text: 'LIVE_BASE_MOVED\n',
            originalBytes: 12,
            newline: 'lf',
            bom: false,
            maxBytes: 1_048_576,
            modifiedAt: null,
            permissions: '-rw-r--r--',
            languageId: 'ini',
            languageLabel: 'INI',
            disconnected: false,
            editable: true,
            editState: 'savePreparation',
            lastSaveOutcome: 'none',
            activeSaveOpId: null,
            refreshPending: false,
            reloadPending: false,
            editDocumentId: 'ed-frozen-check',
            retainedAuthority: null,
            baselineText: 'LIVE_BASE_MOVED\n',
            draftText: 'MUTATED_LIVE_BUFFER\n',
            dirty: true,
            bufferGeneration: 9,
            modelRevision: 1,
            savePlan: {
              session: {
                hostId: host.id,
                hostSessionId: connected.hostSessionId!,
                id: session.id,
              },
              plan: makePlan('plan-frozen-strict', '/etc/frozen.conf', 'SNAP_FROZEN\n'),
              snapshotText: 'SNAP_FROZEN\n',
              baselineText: 'BASE_FROZEN\n',
              newline: 'crLf',
              bom: true,
              bufferGeneration: 7,
            },
            activeTransferJobId: null,
            editError: null,
            staleRevision: false,
            canUndo: true,
            canRedo: false,
            lastSavedAt: null,
            lastSettledSave: null,
          },
        ]}
        totalOpenCount={1}
        activeTab={{
          id: 'tab-frozen-check',
          hostId: host.id,
          hostSessionId: connected.hostSessionId!,
          sftpSessionId: session.id,
          path: '/etc/frozen.conf',
          displayName: '/etc/frozen.conf',
          text: 'LIVE_BASE_MOVED\n',
          originalBytes: 12,
          newline: 'lf',
          bom: false,
          maxBytes: 1_048_576,
          modifiedAt: null,
          permissions: '-rw-r--r--',
          languageId: 'ini',
          languageLabel: 'INI',
          disconnected: false,
          editable: true,
          editState: 'savePreparation',
          lastSaveOutcome: 'none',
          activeSaveOpId: null,
          refreshPending: false,
          reloadPending: false,
          editDocumentId: 'ed-frozen-check',
          retainedAuthority: null,
          baselineText: 'LIVE_BASE_MOVED\n',
          draftText: 'MUTATED_LIVE_BUFFER\n',
          dirty: true,
          bufferGeneration: 9,
          modelRevision: 1,
          savePlan: {
            session: {
              hostId: host.id,
              hostSessionId: connected.hostSessionId!,
              id: session.id,
            },
            plan: makePlan('plan-frozen-strict', '/etc/frozen.conf', 'SNAP_FROZEN\n'),
            snapshotText: 'SNAP_FROZEN\n',
            baselineText: 'BASE_FROZEN\n',
            newline: 'crLf',
            bom: true,
            bufferGeneration: 7,
          },
          activeTransferJobId: null,
          editError: null,
          staleRevision: false,
          canUndo: true,
          canRedo: false,
          lastSavedAt: null,
          lastSettledSave: null,
        }}
        pendingOpens={[]}
        error={null}
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onCloseAllHostTabs={vi.fn()}
        onCancelPending={vi.fn()}
        onDismissError={vi.fn()}
        onBrowseFiles={vi.fn()}
        onCancelSaveApproval={onCancelSaveApproval}
        onApproveSave={vi.fn()}
      />,
    );

    await screen.findByTestId('mock-review-diff-surface');
    expect(screen.getByLabelText('review-original-pane')).toHaveValue('BASE_FROZEN\n');
    expect(screen.getByLabelText('review-modified-pane')).toHaveValue('SNAP_FROZEN\n');
    expect(screen.getByLabelText('review-modified-pane')).not.toHaveValue('MUTATED_LIVE_BUFFER\n');

    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(onCancelSaveApproval).toHaveBeenCalledWith('tab-frozen-check');
  });
});
