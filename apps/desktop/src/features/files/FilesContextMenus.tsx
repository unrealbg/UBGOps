import type { RemoteEntry } from '@ubgops/protocol';
import { Icon } from '../../components/Icon';
import type {
  EmptyContextMenuState,
  EntryDialog,
  RowContextMenuState,
} from './filesWorkspaceTypes';

export interface FilesRowContextMenuProps {
  menu: RowContextMenuState;
  canMutate: boolean;
  hasEditor: boolean;
  hasSftp: boolean;
  selected: ReadonlySet<string>;
  selectedEntries: readonly RemoteEntry[];
  onClose: () => void;
  onEditDetached: (entry: RemoteEntry) => void;
  onEditDocked: (entry: RemoteEntry) => void;
  onViewReadOnly: (entry: RemoteEntry) => void;
  onDownload: (paths: string[]) => void;
  onOpenEntryDialog: (dialog: Exclude<EntryDialog, null>) => void;
  onOpenDirectory: (path: string) => void;
  onPrepareDelete: (targets: RemoteEntry[]) => void;
  onShowProperties: (entry: RemoteEntry) => void;
  onCopyPath: (path: string) => void;
}

export function FilesRowContextMenu({
  menu,
  canMutate,
  hasEditor,
  hasSftp,
  selected,
  selectedEntries,
  onClose,
  onEditDetached,
  onEditDocked,
  onViewReadOnly,
  onDownload,
  onOpenEntryDialog,
  onOpenDirectory,
  onPrepareDelete,
  onShowProperties,
  onCopyPath,
}: FilesRowContextMenuProps) {
  return (
    <div
      className="files-row-context-menu"
      role="menu"
      aria-label="Entry actions"
      style={{ left: menu.x, top: menu.y }}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {menu.entry.kind === 'file' && (
        <>
          <button
            type="button"
            role="menuitem"
            disabled={!canMutate || hasEditor}
            onClick={() => {
              const target = menu.entry;
              onClose();
              onEditDetached(target);
            }}
          >
            <Icon name="edit" size={13} /> Edit in detached window
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={!canMutate || hasEditor}
            onClick={() => {
              const target = menu.entry;
              onClose();
              onEditDocked(target);
            }}
          >
            <Icon name="edit" size={13} /> Edit docked
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={!canMutate || hasEditor}
            onClick={() => {
              const target = menu.entry;
              onClose();
              onViewReadOnly(target);
            }}
          >
            <Icon name="eye" size={13} /> View (Read-only)
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={!canMutate}
            onClick={() => {
              const target = menu.entry;
              const targetPaths = selected.has(target.path)
                ? selectedEntries
                    .filter((e) => e.kind === 'file' || e.kind === 'directory')
                    .map((e) => e.path)
                : [target.path];
              onClose();
              onDownload(targetPaths.length > 0 ? targetPaths : [target.path]);
            }}
          >
            <Icon name="download" size={13} /> Download…
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={!canMutate}
            onClick={() => {
              const target = menu.entry;
              onClose();
              onOpenEntryDialog({ type: 'rename', entry: target, value: target.name });
            }}
          >
            <Icon name="edit" size={13} /> Rename
          </button>
        </>
      )}
      {menu.entry.kind === 'directory' && (
        <>
          <button
            type="button"
            role="menuitem"
            disabled={!hasSftp}
            onClick={() => {
              const target = menu.entry;
              onClose();
              onOpenDirectory(target.path);
            }}
          >
            <Icon name="folderOpen" size={13} /> Open
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={!canMutate}
            onClick={() => {
              const target = menu.entry;
              const targetPaths = selected.has(target.path)
                ? selectedEntries
                    .filter((e) => e.kind === 'file' || e.kind === 'directory')
                    .map((e) => e.path)
                : [target.path];
              onClose();
              onDownload(targetPaths.length > 0 ? targetPaths : [target.path]);
            }}
          >
            <Icon name="download" size={13} /> Download folder…
          </button>
        </>
      )}
      <button
        type="button"
        role="menuitem"
        className="is-danger"
        disabled={!canMutate}
        onClick={() => {
          const target = menu.entry;
          const targets =
            selected.has(target.path) && selectedEntries.length > 0
              ? [...selectedEntries]
              : [target];
          onClose();
          onPrepareDelete(targets);
        }}
      >
        <Icon name="trash" size={13} /> Delete
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          const target = menu.entry;
          onClose();
          onShowProperties(target);
        }}
      >
        <Icon name="info" size={13} /> Properties
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          const target = menu.entry;
          onClose();
          onCopyPath(target.path);
        }}
      >
        <Icon name="copy" size={13} /> Copy path
      </button>
    </div>
  );
}

export interface FilesEmptyContextMenuProps {
  menu: EmptyContextMenuState;
  canRefresh: boolean;
  canMutate: boolean;
  canCopyRemotePath: boolean;
  currentPath: string | null;
  onClose: () => void;
  onRefresh: () => void;
  onUpload: () => void;
  onUploadFolder: () => void;
  onOpenEntryDialog: (dialog: Exclude<EntryDialog, null>) => void;
  onCopyPath: (path: string) => void;
}

export function FilesEmptyContextMenu({
  menu,
  canRefresh,
  canMutate,
  canCopyRemotePath,
  currentPath,
  onClose,
  onRefresh,
  onUpload,
  onUploadFolder,
  onOpenEntryDialog,
  onCopyPath,
}: FilesEmptyContextMenuProps) {
  return (
    <div
      className="files-row-context-menu"
      role="menu"
      aria-label="Directory actions"
      style={{ left: menu.x, top: menu.y }}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        role="menuitem"
        disabled={!canRefresh}
        onClick={() => {
          onClose();
          onRefresh();
        }}
      >
        <Icon name="refresh" size={13} /> Refresh
      </button>
      <button
        type="button"
        role="menuitem"
        disabled={!canMutate}
        onClick={() => {
          onClose();
          onUpload();
        }}
      >
        <Icon name="upload" size={13} /> Upload files…
      </button>
      <button
        type="button"
        role="menuitem"
        disabled={!canMutate}
        onClick={() => {
          onClose();
          onUploadFolder();
        }}
      >
        <Icon name="folderUp" size={13} /> Upload folder…
      </button>
      <button
        type="button"
        role="menuitem"
        disabled={!canMutate}
        onClick={() => {
          onClose();
          onOpenEntryDialog({ type: 'createFile', value: '' });
        }}
      >
        <Icon name="filePlus" size={13} /> New file…
      </button>
      <button
        type="button"
        role="menuitem"
        disabled={!canMutate}
        onClick={() => {
          onClose();
          onOpenEntryDialog({ type: 'mkdir', value: '' });
        }}
      >
        <Icon name="folderPlus" size={13} /> New folder
      </button>
      <button
        type="button"
        role="menuitem"
        disabled={!canCopyRemotePath || !currentPath}
        onClick={() => {
          const target = currentPath;
          onClose();
          if (target) onCopyPath(target);
        }}
      >
        <Icon name="copy" size={13} /> Copy current path
      </button>
    </div>
  );
}
