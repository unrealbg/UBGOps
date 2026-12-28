import type { Host, RemoteTextDocument, SftpSessionInfo, TransferJob } from '@ubgops/protocol';
import {
  ReadOnlyEditorPanel,
  type QuickOpenRemoteFile,
} from '../editor/ReadOnlyEditorPanel';
import type {
  PendingReadOnlyOpen,
  ReadOnlyDocumentTab,
  useReadOnlyEditor,
} from '../editor/ReadOnlyEditorRegistry';

type ReadOnlyEditorRegistryValue = ReturnType<typeof useReadOnlyEditor>;
import { RemoteTextEditor } from './RemoteTextEditor';

export interface FilesEmbeddedViewerProps {
  readonly host: Host;
  readonly sftp: SftpSessionInfo | null;
  readonly connected: boolean;
  readonly ownsConnection: boolean;
  readonly stale: boolean;
  readonly canMutate: boolean;
  readonly visible: boolean;
  readonly editorHoisted: boolean;
  readonly editor: RemoteTextDocument | null;
  readonly transfers: TransferJob[];
  readonly registry: ReadOnlyEditorRegistryValue;
  readonly hostTabs: ReadOnlyDocumentTab[];
  readonly activeHostTab: ReadOnlyDocumentTab | null;
  readonly hostPending: PendingReadOnlyOpen[];
  readonly hostViewerError: string | null;
  readonly viewerFocusedNow: boolean;
  readonly availableViewerFiles: readonly QuickOpenRemoteFile[];
  readonly currentPath: string | null;
  readonly focusTransfersExpanded: boolean;
  readonly onToggleTransfers: () => void;
  readonly onToggleEditorFocus?: () => void;
  readonly onExitEditorFocus?: () => void;
  readonly onTextEditorOpenChange?: (open: boolean) => void;
  readonly onDirtyChange: (dirty: boolean) => void;
  readonly onTransferActiveChange: (active: boolean) => void;
  readonly onDocumentChange: (nextDocument: RemoteTextDocument) => void;
  readonly onCloseLegacyEditor: () => void;
  readonly onLegacyEditorGuardChange: (active: boolean) => void;
  readonly onUpdateViewerOpen: (open: boolean) => void;
}

export function FilesEmbeddedViewer({
  host,
  sftp,
  connected,
  ownsConnection,
  stale,
  canMutate,
  visible,
  editorHoisted,
  editor,
  transfers,
  registry,
  hostTabs,
  activeHostTab,
  hostPending,
  hostViewerError,
  viewerFocusedNow,
  availableViewerFiles,
  currentPath,
  focusTransfersExpanded,
  onToggleTransfers,
  onToggleEditorFocus,
  onExitEditorFocus,
  onTextEditorOpenChange,
  onDirtyChange,
  onTransferActiveChange,
  onDocumentChange,
  onCloseLegacyEditor,
  onLegacyEditorGuardChange,
  onUpdateViewerOpen,
}: FilesEmbeddedViewerProps) {
  if (editor && !editorHoisted) {
    return (
      <RemoteTextEditor
        initial={editor}
        host={host}
        session={sftp}
        connected={connected}
        visible={visible}
        transfers={transfers}
        onDirtyChange={onDirtyChange}
        onTransferActiveChange={onTransferActiveChange}
        onDocumentChange={onDocumentChange}
        onClose={() => {
          onCloseLegacyEditor();
          onTextEditorOpenChange?.(false);
        }}
        onModalGuardChange={onLegacyEditorGuardChange}
      />
    );
  }

  return (
    <ReadOnlyEditorPanel
      hostDisplayName={host.displayName}
      tabs={hostTabs}
      totalOpenCount={registry.documents.length}
      activeTab={activeHostTab}
      pendingOpens={hostPending}
      error={hostViewerError}
      hostConnected={connected && ownsConnection && !stale}
      canPromoteToEditable={canMutate && !editor}
      onSelectTab={(documentId) => registry.selectDocument(host.id, documentId)}
      onChangeLanguage={registry.setDocumentLanguage}
      onCanCloseTab={(documentId) => registry.canCloseTab(documentId)}
      onCloseTab={(documentId) => {
        const remainingTabs = hostTabs.filter((tab) => tab.id !== documentId);
        if (registry.closeDocument(documentId) && remainingTabs.length === 0) {
          onExitEditorFocus?.();
          if (hostPending.length === 0 && !hostViewerError) {
            onUpdateViewerOpen(false);
          }
        }
      }}
      onConfirmForceCloseTab={(documentId) => {
        const remainingTabs = hostTabs.filter((tab) => tab.id !== documentId);
        if (
          registry.closeDocument(documentId, { confirmDiscard: true }) &&
          remainingTabs.length === 0
        ) {
          onExitEditorFocus?.();
          if (hostPending.length === 0 && !hostViewerError) {
            onUpdateViewerOpen(false);
          }
        }
      }}
      onCloseAllHostTabs={() => {
        if (registry.closeHostDocuments(host.id)) {
          registry.clearHostError(host.id);
          onExitEditorFocus?.();
          if (hostPending.length === 0) {
            onUpdateViewerOpen(false);
          }
        }
      }}
      onConfirmForceCloseHostTabs={() => {
        if (registry.closeHostDocuments(host.id, { confirmDiscard: true })) {
          registry.clearHostError(host.id);
          onExitEditorFocus?.();
          if (hostPending.length === 0) {
            onUpdateViewerOpen(false);
          }
        }
      }}
      onPromoteToEditable={(documentId) => {
        if (sftp && canMutate) {
          void registry.promoteToEditable(documentId, sftp);
        }
      }}
      onBufferChange={(documentId, nextLfText, undoRedo) => {
        registry.updateEditableBuffer(documentId, nextLfText, undoRedo);
      }}
      onPrepareSave={(documentId) => {
        if (!sftp || !canMutate) return Promise.resolve(null);
        return registry.prepareSave(documentId, sftp);
      }}
      onCancelSaveApproval={(documentId) => registry.cancelSavePreparation(documentId)}
      onApproveSave={(documentId) => {
        if (!sftp || !canMutate) return Promise.resolve(null);
        return registry.executeSave(documentId, sftp);
      }}
      onReloadDocument={(documentId, options) => {
        if (!sftp || !canMutate) return Promise.resolve(null);
        return registry.reloadDocument(documentId, sftp, options);
      }}
      onDiscardChanges={(documentId) => registry.discardChanges(documentId)}
      onStartConflictRecovery={(documentId, options) => {
        if (!sftp || !canMutate) return Promise.resolve(null);
        return registry.startConflictRecovery(documentId, sftp, options);
      }}
      onApplyConflictRecovery={registry.applyConflictRecovery}
      onCancelConflictRecovery={registry.cancelConflictRecovery}
      onUpdateConflictRecoveryDraft={registry.updateConflictRecoveryDraft}
      onCancelPending={(requestId) => {
        void registry.cancelOpen(host.id, requestId);
      }}
      onDismissError={() => {
        registry.clearHostError(host.id);
        if (hostTabs.length === 0 && hostPending.length === 0) {
          onUpdateViewerOpen(false);
        }
      }}
      onDismissAuditWarning={registry.dismissAuditWarning}
      onBrowseFiles={() => {
        onUpdateViewerOpen(false);
      }}
      focused={viewerFocusedNow}
      onToggleFocus={hostTabs.length > 0 ? onToggleEditorFocus : undefined}
      availableFiles={availableViewerFiles}
      currentDirectoryPath={currentPath}
      canOpenFiles={canMutate && !editor}
      onOpenFile={(path) => {
        if (sftp && canMutate) {
          void registry.openDocument(sftp, path);
        }
      }}
      activeTransferCount={transfers.length}
      transfersExpanded={focusTransfersExpanded}
      onToggleTransfers={onToggleTransfers}
      historyVersions={activeHostTab ? registry.getDocumentHistory(activeHostTab.id) : []}
      historyBudget={registry.getHistoryBudgetStats()}
      onRestoreHistoryVersion={(documentId, versionId, options) =>
        registry.restoreHistoryVersion(documentId, versionId, options)
      }
    />
  );
}

export interface FilesHoistedLegacyEditorModalProps {
  readonly editor: RemoteTextDocument;
  readonly host: Host;
  readonly sftp: SftpSessionInfo | null;
  readonly connected: boolean;
  readonly visible: boolean;
  readonly transfers: TransferJob[];
  readonly onDirtyChange: (dirty: boolean) => void;
  readonly onTransferActiveChange: (active: boolean) => void;
  readonly onDocumentChange: (nextDocument: RemoteTextDocument) => void;
  readonly onClose: () => void;
  readonly onModalGuardChange: (active: boolean) => void;
}

export function FilesHoistedLegacyEditorModal({
  editor,
  host,
  sftp,
  connected,
  visible,
  transfers,
  onDirtyChange,
  onTransferActiveChange,
  onDocumentChange,
  onClose,
  onModalGuardChange,
}: FilesHoistedLegacyEditorModalProps) {
  return (
    <div
      className="legacy-editor-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Legacy text editor for ${editor.path}`}
      hidden={!visible}
      aria-hidden={!visible || undefined}
      inert={!visible || undefined}
    >
      <div className="legacy-editor-modal">
        <RemoteTextEditor
          initial={editor}
          host={host}
          session={sftp}
          connected={connected}
          visible={visible}
          transfers={transfers}
          onDirtyChange={onDirtyChange}
          onTransferActiveChange={onTransferActiveChange}
          onDocumentChange={onDocumentChange}
          onClose={onClose}
          onModalGuardChange={onModalGuardChange}
        />
      </div>
    </div>
  );
}
