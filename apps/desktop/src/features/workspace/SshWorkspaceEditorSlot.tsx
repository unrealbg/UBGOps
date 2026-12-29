import type { MutableRefObject } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import type { Host, SftpSessionInfo } from '@ubgops/protocol';
import { Button } from '@ubgops/ui';
import type { PendingReadOnlyOpen, ReadOnlyDocumentTab } from '../editor/editorRegistryTypes';
import { useReadOnlyEditor } from '../editor/ReadOnlyEditorRegistry';
import {
  ReadOnlyEditorPanel,
  type QuickOpenRemoteFile,
  type ReadOnlyEditorPanelHandle,
  type ReadOnlyEditorPanelUiState,
} from '../editor/ReadOnlyEditorPanel';
import type { HostHiddenEditorSummary } from './hiddenEditorState';

export function SshWorkspaceEditorSlot({
  host,
  isDetachedActive,
  detachedPhase,
  detachedInitialUiState,
  hostTabs,
  activeHostTab,
  hostPending,
  hostViewerError,
  hiddenEditorSummary,
  visible,
  filesPanelVisible,
  canMutateEditor,
  sftp,
  editingFrozenInDocked,
  editorModalGuard,
  maximized,
  chromeFocus,
  directorySnapshot,
  transfersCount,
  editorPanelRef,
  onFocusDetachedWindow,
  onRequestReattach,
  onRequestDetach,
  onBrowseFiles,
  onConfirmDialogChange,
  onToggleMaximize,
  onToggleFocus,
}: {
  host: Host;
  isDetachedActive: boolean;
  detachedPhase: 'docked' | 'detaching' | 'detached' | 'reattaching';
  detachedInitialUiState?: Partial<ReadOnlyEditorPanelUiState>;
  hostTabs: readonly ReadOnlyDocumentTab[];
  activeHostTab: ReadOnlyDocumentTab | null;
  hostPending: readonly PendingReadOnlyOpen[];
  hostViewerError: string | null;
  hiddenEditorSummary: HostHiddenEditorSummary;
  visible: boolean;
  filesPanelVisible: boolean;
  canMutateEditor: boolean;
  sftp: SftpSessionInfo | null;
  editingFrozenInDocked: boolean;
  editorModalGuard: boolean;
  maximized: boolean;
  chromeFocus: boolean;
  directorySnapshot: { currentPath: string | null; files: QuickOpenRemoteFile[] };
  transfersCount: number;
  editorPanelRef: MutableRefObject<ReadOnlyEditorPanelHandle | null>;
  onFocusDetachedWindow?: () => void;
  onRequestReattach?: () => void;
  onRequestDetach?: (hostId: string) => Promise<boolean> | void;
  onBrowseFiles: () => void;
  onConfirmDialogChange: (active: boolean) => void;
  onToggleMaximize: () => void;
  onToggleFocus: () => void;
}) {
  const editorRegistry = useReadOnlyEditor();

  if (isDetachedActive) {
    return (
      <div className="editor-detached-placeholder" data-testid="editor-detached-placeholder">
        <div className="editor-detached-placeholder-card">
          <div className="eyebrow">SECONDARY EDITOR WINDOW</div>
          <h3>{host.displayName} — Detached Monaco Window</h3>
          <p>
            {hostTabs.length} open document{hostTabs.length === 1 ? '' : 's'}
            {hiddenEditorSummary.dirtyCount > 0
              ? ` · ${hiddenEditorSummary.dirtyCount} modified`
              : ''}
            {activeHostTab ? ` · Active: ${activeHostTab.displayName}` : ''}
          </p>
          <div className="editor-detached-placeholder-actions">
            <Button
              variant="primary"
              data-testid="focus-detached-editor-btn"
              onClick={() => onFocusDetachedWindow?.()}
            >
              Focus Editor Window
            </Button>
            <Button
              data-testid="dock-detached-editor-btn"
              disabled={detachedPhase === 'reattaching'}
              onClick={() => onRequestReattach?.()}
            >
              {detachedPhase === 'reattaching' ? 'Docking…' : 'Dock into Main'}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <ReadOnlyEditorPanel
      hostDisplayName={host.displayName}
      tabs={hostTabs}
      totalOpenCount={editorRegistry.documents.length}
      activeTab={activeHostTab}
      pendingOpens={hostPending}
      error={hostViewerError}
      visible={visible}
      filesPanelVisible={filesPanelVisible}
      hostConnected={canMutateEditor}
      canPromoteToEditable={canMutateEditor}
      browseFilesLabel="Show Files"
      editingFrozen={editingFrozenInDocked}
      canDetach={isTauri()}
      detachDisabledReason={
        editorModalGuard
          ? 'Complete or cancel active Save Approval or Conflict Recovery before detaching.'
          : editingFrozenInDocked
            ? 'Detaching editor window…'
            : null
      }
      onDetach={() => onRequestDetach?.(host.id)}
      initialUiState={detachedInitialUiState}
      panelActionsRef={editorPanelRef}
      onSelectTab={(documentId) => editorRegistry.selectDocument(host.id, documentId)}
      onChangeLanguage={editorRegistry.setDocumentLanguage}
      onCanCloseTab={(documentId) => editorRegistry.canCloseTab(documentId)}
      onCloseTab={(documentId) => {
        if (editorRegistry.closeDocument(documentId)) {
          const remaining = hostTabs.filter((tab) => tab.id !== documentId);
          if (remaining.length === 0 && hostPending.length === 0 && !hostViewerError) {
            // Keep Editor slot open cleanly with its empty state unless user hides it.
          }
        }
      }}
      onConfirmForceCloseTab={(documentId) => {
        editorRegistry.closeDocument(documentId, { confirmDiscard: true });
      }}
      onCloseAllHostTabs={() => {
        if (editorRegistry.closeHostDocuments(host.id)) {
          editorRegistry.clearHostError(host.id);
        }
      }}
      onConfirmForceCloseHostTabs={() => {
        if (editorRegistry.closeHostDocuments(host.id, { confirmDiscard: true })) {
          editorRegistry.clearHostError(host.id);
        }
      }}
      onPromoteToEditable={(documentId) => {
        if (sftp && canMutateEditor) {
          void editorRegistry.promoteToEditable(documentId, sftp);
        }
      }}
      onBufferChange={(documentId, nextLfText, undoRedo) => {
        editorRegistry.updateEditableBuffer(documentId, nextLfText, undoRedo);
      }}
      onPrepareSave={(documentId) => {
        if (!sftp || !canMutateEditor) return Promise.resolve(null);
        return editorRegistry.prepareSave(documentId, sftp);
      }}
      onCancelSaveApproval={(documentId) => editorRegistry.cancelSavePreparation(documentId)}
      onApproveSave={(documentId) => {
        if (!sftp || !canMutateEditor) return Promise.resolve(null);
        return editorRegistry.executeSave(documentId, sftp);
      }}
      onReloadDocument={(documentId, options) => {
        if (!sftp || !canMutateEditor) return Promise.resolve(null);
        return editorRegistry.reloadDocument(documentId, sftp, options);
      }}
      onDiscardChanges={(documentId) => editorRegistry.discardChanges(documentId)}
      onStartConflictRecovery={(documentId, options) => {
        if (!sftp || !canMutateEditor) return Promise.resolve(null);
        return editorRegistry.startConflictRecovery(documentId, sftp, options);
      }}
      onApplyConflictRecovery={editorRegistry.applyConflictRecovery}
      onCancelConflictRecovery={editorRegistry.cancelConflictRecovery}
      onUpdateConflictRecoveryDraft={editorRegistry.updateConflictRecoveryDraft}
      onCancelPending={(requestId) => {
        void editorRegistry.cancelOpen(host.id, requestId);
      }}
      onDismissError={() => {
        editorRegistry.clearHostError(host.id);
      }}
      onDismissAuditWarning={editorRegistry.dismissAuditWarning}
      onBrowseFiles={onBrowseFiles}
      onConfirmDialogChange={onConfirmDialogChange}
      maximized={maximized}
      onToggleMaximize={onToggleMaximize}
      focused={chromeFocus}
      onToggleFocus={onToggleFocus}
      availableFiles={directorySnapshot.files}
      currentDirectoryPath={directorySnapshot.currentPath}
      canOpenFiles={Boolean(sftp && canMutateEditor)}
      onOpenFile={(path) => {
        if (sftp && canMutateEditor) {
          void editorRegistry.openDocument(sftp, path);
        }
      }}
      activeTransferCount={transfersCount}
      historyVersions={activeHostTab ? editorRegistry.getDocumentHistory(activeHostTab.id) : []}
      historyBudget={editorRegistry.getHistoryBudgetStats()}
      onRestoreHistoryVersion={(documentId, versionId, options) =>
        editorRegistry.restoreHistoryVersion(documentId, versionId, options)
      }
    />
  );
}
