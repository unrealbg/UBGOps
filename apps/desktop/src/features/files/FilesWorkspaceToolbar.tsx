import { Fragment, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { ConflictPolicy, Host, RemoteEntry, SftpSessionInfo } from '@ubgops/protocol';
import { Button } from '@ubgops/ui';
import { Icon } from '../../components/Icon';
import { canonicalDisplayPath } from '../editor/editorLifecycle';
import type { FilesWorkspaceDensity, OverflowMenuLayout } from './filesWorkspaceSync';
import type { DirectoryListing, EntryDialog } from './filesWorkspaceTypes';

export interface BreadcrumbItem {
  readonly label: string;
  readonly path: string;
}

export interface FilesWorkspaceToolbarProps {
  host: Host;
  sftp: SftpSessionInfo | null;
  listing: DirectoryListing | null;
  compact: boolean;
  editorHoisted: boolean;
  hasEditor: boolean;
  openingEditor: boolean;
  loading: boolean;
  canMutate: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  canGoParent: boolean;
  canRefresh: boolean;
  parentPath: string | null;
  address: string;
  historyIndex: number;
  copyTargetPath: string | null;
  canCopyRemotePath: boolean;
  followTerminalFolder: boolean;
  onToggleFollowTerminalFolder?: () => void;
  density: FilesWorkspaceDensity;
  breadcrumbs: readonly BreadcrumbItem[];
  shouldCollapseCrumbs: boolean;
  rootCrumb: BreadcrumbItem | null;
  collapsedCrumbs: readonly BreadcrumbItem[];
  visibleTailCrumbs: readonly BreadcrumbItem[];
  breadcrumbMenuOpen: boolean;
  setBreadcrumbMenuOpen: Dispatch<SetStateAction<boolean>>;
  breadcrumbNavRef: MutableRefObject<HTMLElement | null>;
  breadcrumbOverflowRef: MutableRefObject<HTMLDivElement | null>;
  breadcrumbTriggerRef: MutableRefObject<HTMLButtonElement | null>;
  breadcrumbMenuRef: MutableRefObject<HTMLDivElement | null>;
  breadcrumbMenuFocusTargetRef: MutableRefObject<'first' | 'last'>;
  actionsMenuOpen: boolean;
  actionsMenuId: string;
  actionsMenuLayout: OverflowMenuLayout;
  setActionsMenuHostId: Dispatch<SetStateAction<string | null>>;
  actionsOverflowRef: MutableRefObject<HTMLDivElement | null>;
  actionsTriggerRef: MutableRefObject<HTMLButtonElement | null>;
  actionsMenuRef: MutableRefObject<HTMLDivElement | null>;
  actionsMenuFocusTargetRef: MutableRefObject<'first' | 'last'>;
  closeActionsMenu: (restoreFocus: boolean) => void;
  selectedEntries: readonly RemoteEntry[];
  singleSelectedEntry: RemoteEntry | null;
  singleSelectedFile: RemoteEntry | null;
  canInspectSelectedProperties: boolean;
  conflictPolicy: ConflictPolicy;
  setConflictPolicy: Dispatch<SetStateAction<ConflictPolicy>>;
  filter: string;
  setFilter: Dispatch<SetStateAction<string>>;
  filterOpen: boolean;
  setFilterOpen: Dispatch<SetStateAction<boolean>>;
  showHidden: boolean;
  setShowHidden: Dispatch<SetStateAction<boolean>>;
  showReadOnlyViewer: boolean;
  hostTabsCount: number;
  hostPendingCount: number;
  onSetAddress: (value: string) => void;
  onVisitHistory: (index: number) => void;
  onUp: () => void;
  onRefresh: () => void;
  onLoadDirectory: (session: SftpSessionInfo, path: string) => void;
  onCopyRemotePath: () => void;
  onUpload: () => void;
  onUploadFolder: () => void;
  onDownload: () => void;
  onViewReadOnly: (entry: RemoteEntry) => void;
  onOpenInMonaco: (entry: RemoteEntry) => void;
  onOpenLegacyEditor: (entry: RemoteEntry) => void;
  onOpenEntryDialog: (dialog: Exclude<EntryDialog, null>) => void;
  onPrepareDelete: () => void;
  onShowProperties: (entry: RemoteEntry) => void;
  onOpenViewer: () => void;
}

export function FilesWorkspaceToolbar({
  host,
  sftp,
  listing,
  compact,
  editorHoisted,
  hasEditor,
  openingEditor,
  loading,
  canMutate,
  canGoBack,
  canGoForward,
  canGoParent,
  canRefresh,
  parentPath,
  address,
  historyIndex,
  copyTargetPath,
  canCopyRemotePath,
  followTerminalFolder,
  onToggleFollowTerminalFolder,
  density,
  breadcrumbs,
  shouldCollapseCrumbs,
  rootCrumb,
  collapsedCrumbs,
  visibleTailCrumbs,
  breadcrumbMenuOpen,
  setBreadcrumbMenuOpen,
  breadcrumbNavRef,
  breadcrumbOverflowRef,
  breadcrumbTriggerRef,
  breadcrumbMenuRef,
  breadcrumbMenuFocusTargetRef,
  actionsMenuOpen,
  actionsMenuId,
  actionsMenuLayout,
  setActionsMenuHostId,
  actionsOverflowRef,
  actionsTriggerRef,
  actionsMenuRef,
  actionsMenuFocusTargetRef,
  closeActionsMenu,
  selectedEntries,
  singleSelectedEntry,
  singleSelectedFile,
  canInspectSelectedProperties,
  conflictPolicy,
  setConflictPolicy,
  filter,
  setFilter,
  filterOpen,
  setFilterOpen,
  showHidden,
  setShowHidden,
  showReadOnlyViewer,
  hostTabsCount,
  hostPendingCount,
  onSetAddress,
  onVisitHistory,
  onUp,
  onRefresh,
  onLoadDirectory,
  onCopyRemotePath,
  onUpload,
  onUploadFolder,
  onDownload,
  onViewReadOnly,
  onOpenInMonaco,
  onOpenLegacyEditor,
  onOpenEntryDialog,
  onPrepareDelete,
  onShowProperties,
  onOpenViewer,
}: FilesWorkspaceToolbarProps) {
  return (
    <>
      <div
        className={`files-toolbar ${compact && density.consolidateActions ? 'files-toolbar--compact-path' : ''}`}
        aria-label="File navigation"
      >
        {!(compact && density.consolidateActions) && (
          <div className="files-nav-group" role="group" aria-label="Directory navigation">
            <button
              type="button"
              className="files-nav-btn"
              disabled={!canGoBack}
              aria-label="Back"
              title={canGoBack ? 'Back to previous directory (Alt+Left)' : 'No previous directory in history (Alt+Left)'}
              onClick={() => onVisitHistory(historyIndex - 1)}
            >
              <Icon name="arrowLeft" size={16} />
            </button>
            <button
              type="button"
              className="files-nav-btn"
              disabled={!canGoForward}
              aria-label="Forward"
              title={canGoForward ? 'Forward in directory history (Alt+Right)' : 'No forward directory in history (Alt+Right)'}
              onClick={() => onVisitHistory(historyIndex + 1)}
            >
              <Icon name="arrowRight" size={16} />
            </button>
            <button
              type="button"
              className="files-nav-btn"
              disabled={!canGoParent}
              aria-label="Parent directory"
              title={parentPath ? `Open parent directory ${parentPath} (Alt+Up)` : 'Already at root directory (/)'}
              onClick={onUp}
            >
              <Icon name="arrowUp" size={16} />
            </button>
            <button
              type="button"
              className="files-nav-btn"
              disabled={!canRefresh}
              aria-label="Refresh"
              title={canRefresh ? 'Refresh current directory' : 'Directory unavailable to refresh'}
              onClick={onRefresh}
            >
              <Icon name="refresh" size={15} />
            </button>
          </div>
        )}
        <form
          className="files-address"
          onSubmit={(event) => {
            event.preventDefault();
            if (sftp) onLoadDirectory(sftp, address);
          }}
        >
          <label className="sr-only" htmlFor={`files-address-${host.id}`}>Remote path</label>
          <input
            id={`files-address-${host.id}`}
            value={address}
            title={address || 'Enter remote path'}
            onChange={(event) => onSetAddress(event.target.value)}
            spellCheck={false}
          />
          <Button type="submit" disabled={!sftp || loading}>Go</Button>
        </form>
        <Button
          type="button"
          variant="ghost"
          className={`files-copy-path-btn ${compact && density.consolidateActions ? 'files-icon-btn' : ''}`}
          aria-label="Copy remote path"
          title={
            copyTargetPath
              ? `Copy remote path (${canonicalDisplayPath(copyTargetPath)})`
              : 'No remote path available to copy'
          }
          disabled={!canCopyRemotePath}
          onClick={onCopyRemotePath}
        >
          {compact && density.consolidateActions ? (
            <Icon name="copy" size={13} />
          ) : density.veryNarrow ? (
            'Copy'
          ) : (
            'Copy path'
          )}
        </Button>
        {!(compact && density.consolidateActions) && onToggleFollowTerminalFolder && (
          <Button
            type="button"
            variant="ghost"
            className={`files-follow-btn ${followTerminalFolder ? 'is-active' : ''}`}
            aria-label="Follow terminal folder"
            aria-pressed={Boolean(followTerminalFolder)}
            title={
              followTerminalFolder
                ? 'Follow terminal folder: ON (click to pause)'
                : 'Follow terminal folder: OFF (click to sync with terminal cd)'
            }
            onClick={onToggleFollowTerminalFolder}
          >
            <Icon name="folderSync" size={13} />
            {!density.veryNarrow && 'Follow'}
          </Button>
        )}
      </div>
      {listing && breadcrumbs.length > 0 && (
        <nav
          ref={breadcrumbNavRef}
          className="files-breadcrumbs"
          aria-label="Remote path breadcrumbs"
          onKeyDown={(event) => {
            if (event.key === 'Escape' && breadcrumbMenuOpen) {
              event.preventDefault();
              event.stopPropagation();
              setBreadcrumbMenuOpen(false);
              breadcrumbTriggerRef.current?.focus();
            }
          }}
        >
          {shouldCollapseCrumbs && rootCrumb && (
            <>
              <button
                type="button"
                className="files-breadcrumb files-breadcrumb--root"
                title={rootCrumb.path}
                disabled={!sftp || loading}
                onClick={() => {
                  if (sftp) onLoadDirectory(sftp, rootCrumb.path);
                }}
              >
                {rootCrumb.label}
              </button>
              <span className="files-breadcrumb-sep" aria-hidden="true">
                <Icon name="chevronRight" size={12} />
              </span>
              <div ref={breadcrumbOverflowRef} className="files-breadcrumb-overflow">
                <button
                  ref={breadcrumbTriggerRef}
                  type="button"
                  className="files-breadcrumb files-breadcrumb--more"
                  aria-haspopup="menu"
                  aria-expanded={breadcrumbMenuOpen}
                  aria-label={`Show ${collapsedCrumbs.length} parent directories`}
                  title="Show hidden ancestor directories"
                  onClick={() => {
                    breadcrumbMenuFocusTargetRef.current = 'first';
                    setBreadcrumbMenuOpen((current) => !current);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                      event.preventDefault();
                      event.stopPropagation();
                      const wantLast = event.key === 'ArrowUp';
                      breadcrumbMenuFocusTargetRef.current = wantLast ? 'last' : 'first';
                      if (!breadcrumbMenuOpen) {
                        setBreadcrumbMenuOpen(true);
                      } else {
                        const items = Array.from(
                          breadcrumbMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
                        );
                        (wantLast ? items[items.length - 1] : items[0])?.focus();
                      }
                    }
                  }}
                >
                  …
                </button>
                {breadcrumbMenuOpen && (
                  <div
                    ref={breadcrumbMenuRef}
                    className="files-breadcrumb-menu"
                    role="menu"
                    aria-label="Ancestor directories"
                    onKeyDown={(event) => {
                      const items = Array.from(
                        breadcrumbMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
                      );
                      if (event.key === 'Escape') {
                        event.preventDefault();
                        event.stopPropagation();
                        setBreadcrumbMenuOpen(false);
                        breadcrumbTriggerRef.current?.focus();
                        return;
                      }
                      if (event.key === 'Tab') {
                        setBreadcrumbMenuOpen(false);
                        return;
                      }
                      if (items.length === 0) return;
                      const currentIndex = items.findIndex((item) => item === document.activeElement);
                      if (event.key === 'ArrowDown') {
                        event.preventDefault();
                        const next = currentIndex >= 0 ? (currentIndex + 1) % items.length : 0;
                        items[next]?.focus();
                      } else if (event.key === 'ArrowUp') {
                        event.preventDefault();
                        const next =
                          currentIndex >= 0
                            ? (currentIndex - 1 + items.length) % items.length
                            : items.length - 1;
                        items[next]?.focus();
                      } else if (event.key === 'Home') {
                        event.preventDefault();
                        items[0]?.focus();
                      } else if (event.key === 'End') {
                        event.preventDefault();
                        items[items.length - 1]?.focus();
                      }
                    }}
                  >
                    {collapsedCrumbs.map((crumb) => (
                      <button
                        key={crumb.path}
                        type="button"
                        role="menuitem"
                        title={crumb.path}
                        disabled={!sftp || loading}
                        onClick={() => {
                          if (!sftp) return;
                          setBreadcrumbMenuOpen(false);
                          onLoadDirectory(sftp, crumb.path);
                        }}
                      >
                        {crumb.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <span className="files-breadcrumb-sep" aria-hidden="true">
                <Icon name="chevronRight" size={12} />
              </span>
            </>
          )}
          {visibleTailCrumbs.map((crumb, index) => {
            const isCurrent = index === visibleTailCrumbs.length - 1;
            return (
              <Fragment key={crumb.path}>
                {index > 0 && (
                  <span className="files-breadcrumb-sep" aria-hidden="true">
                    <Icon name="chevronRight" size={12} />
                  </span>
                )}
                <button
                  type="button"
                  className={`files-breadcrumb ${crumb.path === '/' ? 'files-breadcrumb--root' : ''} ${isCurrent ? 'files-breadcrumb--current' : ''}`}
                  title={crumb.path}
                  aria-current={isCurrent ? 'location' : undefined}
                  disabled={!sftp || loading}
                  onClick={() => {
                    if (sftp && !isCurrent) onLoadDirectory(sftp, crumb.path);
                  }}
                >
                  {crumb.label}
                </button>
              </Fragment>
            );
          })}
        </nav>
      )}
      <div
        className={`files-actions ${density.consolidateActions ? 'files-actions--consolidated' : ''}`}
        hidden={compact && !editorHoisted}
      >
        {density.consolidateActions ? (
          <>
            {compact && (
              <>
                <button
                  type="button"
                  className="files-icon-btn"
                  disabled={!canGoBack}
                  aria-label="Back"
                  title={canGoBack ? 'Back to previous directory (Alt+Left)' : 'No previous directory in history (Alt+Left)'}
                  onClick={() => onVisitHistory(historyIndex - 1)}
                >
                  <Icon name="arrowLeft" size={14} />
                </button>
                <button
                  type="button"
                  className="files-icon-btn"
                  disabled={!canGoForward}
                  aria-label="Forward"
                  title={canGoForward ? 'Forward in directory history (Alt+Right)' : 'No forward directory in history (Alt+Right)'}
                  onClick={() => onVisitHistory(historyIndex + 1)}
                >
                  <Icon name="arrowRight" size={14} />
                </button>
                <button
                  type="button"
                  className="files-icon-btn"
                  disabled={!canGoParent}
                  aria-label="Parent directory"
                  title={parentPath ? `Open parent directory ${parentPath} (Alt+Up)` : 'Already at root directory (/)'}
                  onClick={onUp}
                >
                  <Icon name="arrowUp" size={14} />
                </button>
                <button
                  type="button"
                  className="files-icon-btn"
                  disabled={!canRefresh}
                  aria-label="Refresh"
                  title={canRefresh ? 'Refresh current directory' : 'Directory unavailable to refresh'}
                  onClick={onRefresh}
                >
                  <Icon name="refresh" size={13} />
                </button>
                <button
                  type="button"
                  className="files-icon-btn"
                  disabled={!canMutate}
                  aria-label="Upload files"
                  title="Upload files…"
                  onClick={onUpload}
                >
                  <Icon name="upload" size={13} />
                </button>
                <button
                  type="button"
                  className="files-icon-btn"
                  disabled={!canMutate}
                  aria-label="Upload folder"
                  title="Upload folder…"
                  onClick={onUploadFolder}
                >
                  <Icon name="folderUp" size={13} />
                </button>
                <button
                  type="button"
                  className="files-icon-btn"
                  disabled={
                    !canMutate ||
                    !selectedEntries.some((entry) => entry.kind === 'file' || entry.kind === 'directory')
                  }
                  aria-label="Download selected"
                  title="Download selected…"
                  onClick={onDownload}
                >
                  <Icon name="download" size={13} />
                </button>
                <button
                  type="button"
                  className="files-icon-btn"
                  disabled={!canMutate}
                  aria-label="New file"
                  title="New file"
                  onClick={() => onOpenEntryDialog({ type: 'createFile', value: '' })}
                >
                  <Icon name="filePlus" size={13} />
                </button>
                <button
                  type="button"
                  className="files-icon-btn"
                  disabled={!canMutate}
                  aria-label="New folder"
                  title="New folder"
                  onClick={() => onOpenEntryDialog({ type: 'mkdir', value: '' })}
                >
                  <Icon name="folderPlus" size={13} />
                </button>
                <button
                  type="button"
                  className={`files-icon-btn ${filterOpen ? 'is-active' : ''}`}
                  aria-label="Toggle filter"
                  aria-pressed={filterOpen}
                  title="Filter loaded entries"
                  onClick={() => setFilterOpen((current) => !current)}
                >
                  <Icon name="filter" size={13} />
                </button>
                {onToggleFollowTerminalFolder && (
                  <button
                    type="button"
                    className={`files-icon-btn ${followTerminalFolder ? 'is-active' : ''}`}
                    aria-label="Follow terminal folder"
                    aria-pressed={Boolean(followTerminalFolder)}
                    title={
                      followTerminalFolder
                        ? 'Follow terminal folder: ON (click to pause)'
                        : 'Follow terminal folder: OFF (click to sync with terminal cd)'
                    }
                    onClick={onToggleFollowTerminalFolder}
                  >
                    <Icon name="folderSync" size={13} />
                  </button>
                )}
              </>
            )}
            <Button
              aria-label="Edit in Monaco"
              title="Edit in Monaco"
              className={compact ? 'files-icon-btn' : undefined}
              disabled={!canMutate || hasEditor || !singleSelectedFile}
              onClick={() => {
                if (singleSelectedFile) onOpenInMonaco(singleSelectedFile);
              }}
            >
              {compact ? <Icon name="edit" size={13} /> : density.veryNarrow ? 'Monaco' : 'Edit in Monaco'}
            </Button>
            <Button
              aria-label="View (Read-only)"
              title="View (Read-only)"
              className={compact ? 'files-icon-btn' : undefined}
              disabled={!canMutate || hasEditor || !singleSelectedFile}
              onClick={() => {
                if (singleSelectedFile) onViewReadOnly(singleSelectedFile);
              }}
            >
              {compact ? <Icon name="eye" size={13} /> : density.narrow ? 'View' : 'View (Read-only)'}
            </Button>
            <Button
              variant="danger"
              aria-label="Delete"
              title="Delete selected"
              className={compact ? 'files-icon-btn files-icon-btn--danger' : undefined}
              disabled={!canMutate || selectedEntries.length === 0}
              onClick={onPrepareDelete}
            >
              {compact ? <Icon name="trash" size={13} /> : 'Delete'}
            </Button>
            <div
              ref={actionsOverflowRef}
              className="files-actions-overflow"
              onKeyDown={(event) => {
                if (actionsMenuOpen && event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  closeActionsMenu(true);
                }
              }}
              onBlur={(event) => {
                if (!actionsMenuOpen) return;
                const nextFocused = event.relatedTarget;
                if (nextFocused instanceof Node && !actionsOverflowRef.current?.contains(nextFocused)) {
                  closeActionsMenu(false);
                }
              }}
            >
              <button
                ref={actionsTriggerRef}
                type="button"
                className="button button--ghost files-actions-more-btn"
                aria-haspopup="menu"
                aria-expanded={actionsMenuOpen}
                aria-controls={actionsMenuId}
                aria-label="More file actions"
                title="More file actions"
                onClick={() => {
                  actionsMenuFocusTargetRef.current = 'first';
                  setActionsMenuHostId((current) => (current === host.id ? null : host.id));
                }}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    event.preventDefault();
                    event.stopPropagation();
                    const wantLast = event.key === 'ArrowUp';
                    actionsMenuFocusTargetRef.current = wantLast ? 'last' : 'first';
                    if (!actionsMenuOpen) {
                      setActionsMenuHostId(host.id);
                    } else {
                      const items = Array.from(
                        actionsMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
                      );
                      (wantLast ? items[items.length - 1] : items[0])?.focus();
                    }
                  }
                }}
              >
                More ▾
              </button>
              {actionsMenuOpen && (
                <div
                  id={actionsMenuId}
                  ref={actionsMenuRef}
                  className={`files-actions-menu ${actionsMenuLayout.placement === 'above' ? 'files-actions-menu--above' : ''}`}
                  data-placement={actionsMenuLayout.placement}
                  style={{ maxHeight: `${actionsMenuLayout.maxHeightPx}px` }}
                  role="menu"
                  aria-label="More file actions"
                  onKeyDown={(event) => {
                    if (event.key === 'Tab') {
                      closeActionsMenu(false);
                      return;
                    }
                    if (event.target instanceof HTMLSelectElement) {
                      return;
                    }
                    const items = Array.from(
                      actionsMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
                    );
                    if (items.length === 0) return;
                    const currentIndex = items.findIndex((item) => item === document.activeElement);
                    if (event.key === 'ArrowDown') {
                      event.preventDefault();
                      const next = currentIndex >= 0 ? (currentIndex + 1) % items.length : 0;
                      items[next]?.focus();
                    } else if (event.key === 'ArrowUp') {
                      event.preventDefault();
                      const next =
                        currentIndex >= 0
                          ? (currentIndex - 1 + items.length) % items.length
                          : items.length - 1;
                      items[next]?.focus();
                    } else if (event.key === 'Home') {
                      event.preventDefault();
                      items[0]?.focus();
                    } else if (event.key === 'End') {
                      event.preventDefault();
                      items[items.length - 1]?.focus();
                    }
                  }}
                >
                  <button
                    type="button"
                    role="menuitem"
                    aria-label="Edit"
                    disabled={!canMutate || hasEditor || openingEditor || !singleSelectedFile}
                    onClick={() => {
                      setActionsMenuHostId(null);
                      if (singleSelectedFile) onOpenLegacyEditor(singleSelectedFile);
                    }}
                  >
                    Edit (Legacy)
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!canMutate || !singleSelectedFile}
                    onClick={() => {
                      setActionsMenuHostId(null);
                      if (singleSelectedFile) {
                        onOpenEntryDialog({ type: 'rename', entry: singleSelectedFile, value: singleSelectedFile.name });
                      }
                    }}
                  >
                    Rename
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!canMutate}
                    onClick={() => {
                      setActionsMenuHostId(null);
                      onOpenEntryDialog({ type: 'mkdir', value: '' });
                    }}
                  >
                    New directory
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!canMutate}
                    onClick={() => {
                      setActionsMenuHostId(null);
                      onUpload();
                    }}
                  >
                    Upload files…
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!canMutate}
                    onClick={() => {
                      setActionsMenuHostId(null);
                      onUploadFolder();
                    }}
                  >
                    Upload folder…
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={
                      !canMutate ||
                      !selectedEntries.some((entry) => entry.kind === 'file' || entry.kind === 'directory')
                    }
                    onClick={() => {
                      setActionsMenuHostId(null);
                      onDownload();
                    }}
                  >
                    Download selected…
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!canInspectSelectedProperties}
                    onClick={() => {
                      setActionsMenuHostId(null);
                      if (singleSelectedEntry) onShowProperties(singleSelectedEntry);
                    }}
                  >
                    Properties
                  </button>
                  <div className="files-actions-menu-divider" role="separator" />
                  <div className="files-actions-menu-policy">
                    <label>
                      <span>Conflict</span>
                      <select
                        value={conflictPolicy}
                        onChange={(event) => setConflictPolicy(event.target.value as ConflictPolicy)}
                      >
                        <option value="skip">Skip</option>
                        <option value="keepBoth">Keep both</option>
                        <option value="replace">Replace</option>
                      </select>
                    </label>
                  </div>
                </div>
              )}
            </div>
          </>
        ) : (
          <>
            <Button disabled={!canMutate} onClick={onUpload}>Upload files…</Button>
            <Button disabled={!canMutate} onClick={onUploadFolder}>Upload folder…</Button>
            <Button
              disabled={
                !canMutate ||
                !selectedEntries.some((entry) => entry.kind === 'file' || entry.kind === 'directory')
              }
              onClick={onDownload}
            >
              Download selected…
            </Button>
            <Button
              disabled={!canMutate || hasEditor || !singleSelectedFile}
              onClick={() => {
                if (singleSelectedFile) onViewReadOnly(singleSelectedFile);
              }}
            >
              View (Read-only)
            </Button>
            <Button
              disabled={!canMutate || hasEditor || !singleSelectedFile}
              onClick={() => {
                if (singleSelectedFile) onOpenInMonaco(singleSelectedFile);
              }}
            >
              Edit in Monaco
            </Button>
            <Button
              disabled={!canMutate || hasEditor || openingEditor || !singleSelectedFile}
              onClick={() => {
                if (singleSelectedFile) onOpenLegacyEditor(singleSelectedFile);
              }}
            >
              Edit
            </Button>
            <Button disabled={!canMutate} onClick={() => onOpenEntryDialog({ type: 'createFile', value: '' })}>New file</Button>
            <Button disabled={!canMutate} onClick={() => onOpenEntryDialog({ type: 'mkdir', value: '' })}>New directory</Button>
            <Button
              disabled={!canMutate || !singleSelectedFile}
              onClick={() => {
                if (singleSelectedFile) {
                  onOpenEntryDialog({ type: 'rename', entry: singleSelectedFile, value: singleSelectedFile.name });
                }
              }}
            >
              Rename
            </Button>
            <Button variant="danger" disabled={!canMutate || selectedEntries.length === 0} onClick={onPrepareDelete}>Delete</Button>
            <label>
              Conflict{' '}
              <select value={conflictPolicy} onChange={(event) => setConflictPolicy(event.target.value as ConflictPolicy)}>
                <option value="skip">Skip</option>
                <option value="keepBoth">Keep both</option>
                <option value="replace">Replace</option>
              </select>
            </label>
          </>
        )}
      </div>
      {density.condenseViewOptions ? (
        <div className="files-view-options files-view-options--compact">
          {filterOpen && (
            <label className="files-filter-field">
              <span className="sr-only">Filter loaded entries</span>
              <input
                aria-label="Filter loaded entries"
                placeholder="Filter…"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
            </label>
          )}
          <label className="files-hidden-toggle" title="Show hidden files">
            <input
              type="checkbox"
              aria-label="Show hidden"
              checked={showHidden}
              onChange={(event) => setShowHidden(event.target.checked)}
            />
            <span>Hidden</span>
          </label>
          <span
            className="files-entry-count"
            title={listing ? `${listing.entries.length}${listing.partial ? '+' : ''} loaded` : 'No listing'}
          >
            {listing ? `${listing.entries.length}${listing.partial ? '+' : ''}` : '0'}
          </span>
          {!editorHoisted && !compact && !hasEditor && !showReadOnlyViewer && (hostTabsCount > 0 || hostPendingCount > 0) && (
            <Button onClick={onOpenViewer}>
              Open viewer ({hostTabsCount})
            </Button>
          )}
        </div>
      ) : (
        <div className="files-view-options">
          <label>
            <input type="checkbox" checked={showHidden} onChange={(event) => setShowHidden(event.target.checked)} /> Show hidden
          </label>
          <label>
            Filter loaded entries{' '}
            <input value={filter} onChange={(event) => setFilter(event.target.value)} />
          </label>
          <span>{listing ? `${listing.entries.length}${listing.partial ? '+' : ''} loaded` : 'No listing'}</span>
          {!editorHoisted && !compact && !hasEditor && !showReadOnlyViewer && (hostTabsCount > 0 || hostPendingCount > 0) && (
            <Button onClick={onOpenViewer}>
              Open viewer ({hostTabsCount})
            </Button>
          )}
        </div>
      )}
    </>
  );
}
