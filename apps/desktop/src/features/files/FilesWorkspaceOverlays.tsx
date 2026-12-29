import type { ConflictPolicy, RemoteEntry, SftpSessionInfo } from '@ubgops/protocol';
import { Icon } from '../../components/Icon';
import type { HostRetainedUnresolvedState } from '../editor/ReadOnlyEditorRegistry';
import { EntryDialogModal, FileApprovalModal } from './FileApprovalModal';
import { FilesEmptyContextMenu, FilesRowContextMenu } from './FilesContextMenus';
import { FilesUnresolvedMutationsModal } from './FilesUnresolvedMutationsModal';
import { RemotePropertiesModal } from './RemotePropertiesModal';
import type {
  Approval,
  EmptyContextMenuState,
  EntryDialog,
  RowContextMenuState,
} from './filesWorkspaceTypes';

export interface FilesWorkspaceOverlaysProps {
  readonly hostDisplayName: string;
  readonly visible: boolean;
  readonly connected: boolean;
  readonly canMutate: boolean;
  readonly canRefresh: boolean;
  readonly canCopyRemotePath: boolean;
  readonly hasEditor: boolean;
  readonly hasSftp: boolean;
  readonly currentPath: string | null;
  readonly selected: Set<string>;
  readonly selectedEntries: RemoteEntry[];
  readonly dialog: EntryDialog;
  readonly liveApproval: Approval | null;
  readonly conflictPolicy: ConflictPolicy;
  readonly replanningConflict: boolean;
  readonly activeRowContextMenu: RowContextMenuState | null;
  readonly activeEmptyContextMenu: EmptyContextMenuState | null;
  readonly dragHoverCount: number | null;
  readonly properties: RemoteEntry | null;
  readonly permDraftMode: number | null;
  readonly permOctalInput: string;
  readonly permValidationError: string | null;
  readonly permApplyError: string | null;
  readonly applyingPermissions: boolean;
  readonly propertiesPermReadOnlyReason: string | null;
  readonly propertiesPermEditable: boolean;
  readonly propertiesCurrentMode: number | null;
  readonly unresolvedModalOpen: boolean;
  readonly retainedUnresolved: HostRetainedUnresolvedState;
  readonly currentSftp: SftpSessionInfo | null;
  readonly onResolveUnresolved: (keys?: readonly string[]) => void;
  readonly onCloseUnresolvedModal: () => void;
  readonly onChangeDialog: (next: EntryDialog) => void;
  readonly onCloseDialog: () => void;
  readonly onSubmitDialog: () => void;
  readonly onReplanConflictPolicy: (nextPolicy: ConflictPolicy) => void;
  readonly onDiscardPlans: () => void;
  readonly onExecutePlans: () => void;
  readonly onCloseRowMenu: () => void;
  readonly onCloseEmptyMenu: () => void;
  readonly onEditDetached: (target: RemoteEntry) => void;
  readonly onEditDocked: (target: RemoteEntry) => void;
  readonly onViewReadOnly: (target: RemoteEntry) => void;
  readonly onDownload: (paths: string[]) => void;
  readonly onOpenEntryDialog: (next: Exclude<EntryDialog, null>) => void;
  readonly onOpenDirectory: (path: string) => void;
  readonly onPrepareDelete: (targets?: RemoteEntry[]) => void;
  readonly onShowProperties: (target: RemoteEntry) => void;
  readonly onCopyPath: (path: string) => void;
  readonly onRefresh: () => void;
  readonly onUpload: () => void;
  readonly onUploadFolder: () => void;
  readonly onTogglePermissionBit: (bit: number) => void;
  readonly onOctalChange: (value: string) => void;
  readonly onApplyPermissions: () => void;
  readonly onClosePropertiesModal: () => void;
}

export function FilesWorkspaceOverlays({
  hostDisplayName,
  visible,
  connected,
  canMutate,
  canRefresh,
  canCopyRemotePath,
  hasEditor,
  hasSftp,
  currentPath,
  selected,
  selectedEntries,
  dialog,
  liveApproval,
  conflictPolicy,
  replanningConflict,
  activeRowContextMenu,
  activeEmptyContextMenu,
  dragHoverCount,
  properties,
  permDraftMode,
  permOctalInput,
  permValidationError,
  permApplyError,
  applyingPermissions,
  propertiesPermReadOnlyReason,
  propertiesPermEditable,
  propertiesCurrentMode,
  unresolvedModalOpen,
  retainedUnresolved,
  currentSftp,
  onResolveUnresolved,
  onCloseUnresolvedModal,
  onChangeDialog,
  onCloseDialog,
  onSubmitDialog,
  onReplanConflictPolicy,
  onDiscardPlans,
  onExecutePlans,
  onCloseRowMenu,
  onCloseEmptyMenu,
  onEditDetached,
  onEditDocked,
  onViewReadOnly,
  onDownload,
  onOpenEntryDialog,
  onOpenDirectory,
  onPrepareDelete,
  onShowProperties,
  onCopyPath,
  onRefresh,
  onUpload,
  onUploadFolder,
  onTogglePermissionBit,
  onOctalChange,
  onApplyPermissions,
  onClosePropertiesModal,
}: FilesWorkspaceOverlaysProps) {
  return (
    <>
      {visible && dialog && (
        <EntryDialogModal
          dialog={dialog}
          connected={connected}
          canMutate={canMutate}
          onChangeValue={onChangeDialog}
          onClose={onCloseDialog}
          onSubmit={onSubmitDialog}
        />
      )}
      {visible && liveApproval && (
        <FileApprovalModal
          hostDisplayName={hostDisplayName}
          liveApproval={liveApproval}
          conflictPolicy={conflictPolicy}
          replanningConflict={replanningConflict}
          onReplanConflictPolicy={onReplanConflictPolicy}
          onDiscard={onDiscardPlans}
          onExecute={onExecutePlans}
        />
      )}
      {activeRowContextMenu && (
        <FilesRowContextMenu
          menu={activeRowContextMenu}
          canMutate={canMutate}
          hasEditor={hasEditor}
          hasSftp={hasSftp}
          selected={selected}
          selectedEntries={selectedEntries}
          onClose={onCloseRowMenu}
          onEditDetached={onEditDetached}
          onEditDocked={onEditDocked}
          onViewReadOnly={onViewReadOnly}
          onDownload={onDownload}
          onOpenEntryDialog={onOpenEntryDialog}
          onOpenDirectory={onOpenDirectory}
          onPrepareDelete={onPrepareDelete}
          onShowProperties={onShowProperties}
          onCopyPath={onCopyPath}
        />
      )}
      {activeEmptyContextMenu && (
        <FilesEmptyContextMenu
          menu={activeEmptyContextMenu}
          canRefresh={canRefresh}
          canMutate={canMutate}
          canCopyRemotePath={canCopyRemotePath}
          currentPath={currentPath}
          onClose={onCloseEmptyMenu}
          onRefresh={onRefresh}
          onUpload={onUpload}
          onUploadFolder={onUploadFolder}
          onOpenEntryDialog={onOpenEntryDialog}
          onCopyPath={onCopyPath}
        />
      )}
      {visible && dragHoverCount !== null && (
        <div className="files-drop-overlay" data-testid="files-drop-overlay" aria-live="polite">
          <Icon name="upload" size={24} />
          <strong>
            Drop {dragHoverCount === 1 ? 'item' : `${dragHoverCount} items`} to upload
          </strong>
          {currentPath && <span className="mono">{currentPath}</span>}
        </div>
      )}
      {visible && unresolvedModalOpen && (
        <FilesUnresolvedMutationsModal
          hostDisplayName={hostDisplayName}
          entries={retainedUnresolved.entries}
          overflowed={retainedUnresolved.overflowed}
          overflowReason={retainedUnresolved.overflowReason}
          currentSftp={currentSftp}
          onResolve={onResolveUnresolved}
          onClose={onCloseUnresolvedModal}
        />
      )}
      {visible && properties && (
        <RemotePropertiesModal
          properties={properties}
          permDraftMode={permDraftMode}
          permOctalInput={permOctalInput}
          permValidationError={permValidationError}
          permApplyError={permApplyError}
          applyingPermissions={applyingPermissions}
          canMutate={canMutate}
          propertiesPermReadOnlyReason={propertiesPermReadOnlyReason}
          propertiesPermEditable={propertiesPermEditable}
          propertiesCurrentMode={propertiesCurrentMode}
          onToggleBit={onTogglePermissionBit}
          onOctalChange={onOctalChange}
          onApply={onApplyPermissions}
          onClose={onClosePropertiesModal}
        />
      )}
    </>
  );
}
