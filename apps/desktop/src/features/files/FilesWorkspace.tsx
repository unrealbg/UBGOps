import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  ConflictPolicy,
  RemoteEntry,
  RemoteTextDocument,
  SftpSessionInfo,
  TransferJob,
} from '@ubgops/protocol';
import { Button } from '@ubgops/ui';
import { useHostSession } from '../../api/queries';
import { sameSftpSession, useHostSftpSession } from '../workspace/useHostSftpSession';
import {
  ReadOnlyEditorProvider,
  useOptionalReadOnlyEditor,
  useReadOnlyEditor,
} from '../editor/ReadOnlyEditorRegistry';
import {
  type Approval,
  type CopyStatusState,
  type CreatedFileNoticeState,
  type EmptyContextMenuState,
  type EntryDialog,
  type FilesWorkspaceProps,
  type RowContextMenuState,
} from './filesWorkspaceTypes';
import { FilesWorkspaceNotices } from './FilesWorkspaceNotices';
import { FilesWorkspaceToolbar } from './FilesWorkspaceToolbar';
import { FilesDirectoryTable } from './FilesDirectoryTable';
import { FilesTransferQueue, FilesTransferStrip } from './FilesTransferStrip';
import { FilesEmbeddedViewer, FilesHoistedLegacyEditorModal } from './FilesEmbeddedViewer';
import { FilesWorkspaceOverlays } from './FilesWorkspaceOverlays';
import { useFilesDirectoryNavigation } from './useFilesDirectoryNavigation';
import { useFilesTransferLifecycle } from './useFilesTransferLifecycle';
import { useFilesEditorLaunchers } from './useFilesEditorLaunchers';
import { useFilesPlanAndTransferActions } from './useFilesPlanAndTransferActions';
import { useFilesFollowAndDragDrop } from './useFilesFollowAndDragDrop';
import { useFilesLayoutAndMenus } from './useFilesLayoutAndMenus';

export function FilesWorkspace(props: FilesWorkspaceProps) {
  const outerRegistry = useOptionalReadOnlyEditor();
  if (outerRegistry) {
    return <FilesWorkspaceInner {...props} />;
  }
  return (
    <ReadOnlyEditorProvider>
      <FilesWorkspaceInner {...props} />
    </ReadOnlyEditorProvider>
  );
}

function FilesWorkspaceInner({
  host,
  visible,
  onShowOverview,
  presentation = 'full',
  editorFocused = false,
  viewerOpen: controlledViewerOpen,
  onViewerOpenChange,
  onTextEditorOpenChange,
  onToggleEditorFocus,
  onExitEditorFocus,
  onShowFull,
  sftpCoordinator: externalCoordinator,
  editorHoisted = false,
  onRevealEditor,
  onOpenInDetachedEditor,
  onDirectorySnapshotChange,
  onTransfersCountChange,
  onLegacyModalGuardChange,
  followTerminalFolder = false,
  onToggleFollowTerminalFolder,
  terminalCwd = null,
}: FilesWorkspaceProps) {
  const registry = useReadOnlyEditor();
  const connection = useHostSession(host.id, 1_000);
  const internalCoordinator = useHostSftpSession({
    hostId: host.id,
    connection: connection.data,
    connectionIsError: connection.isError,
    shouldEnsureOpen: !externalCoordinator && visible,
    enabled: !externalCoordinator,
    syncRegistry: !externalCoordinator,
  });
  const coordinator = externalCoordinator ?? internalCoordinator;
  const sftp = coordinator.sftp;

  const [error, setError] = useState<string | null>(null);
  const [blockedByMonacoEditor, setBlockedByMonacoEditor] = useState(false);
  const [blockedByRetainedMutation, setBlockedByRetainedMutation] = useState(false);
  const [unresolvedModalOpen, setUnresolvedModalOpen] = useState(false);
  const [auditWarningState, setAuditWarningState] = useState<{
    hostId: string;
    message: string;
  } | null>(null);
  const auditWarning =
    auditWarningState?.hostId === host.id ? auditWarningState.message : null;
  const setAuditWarning = useCallback(
    (message: string | null) => {
      setAuditWarningState(message ? { hostId: host.id, message } : null);
    },
    [host.id],
  );
  const clearAuditWarning = useCallback(() => setAuditWarningState(null), []);
  const [copyStatus, setCopyStatus] = useState<CopyStatusState | null>(null);
  const [createdFileNotice, setCreatedFileNotice] = useState<CreatedFileNoticeState | null>(null);
  const [dragHoverCount, setDragHoverCount] = useState<number | null>(null);
  const [replanningConflict, setReplanningConflict] = useState(false);
  const [rowContextMenu, setRowContextMenu] = useState<RowContextMenuState | null>(null);
  const [emptyContextMenu, setEmptyContextMenu] = useState<EmptyContextMenuState | null>(null);
  const [breadcrumbMenuOpen, setBreadcrumbMenuOpen] = useState(false);
  const actionsMenuId = useId();
  const [conflictPolicy, setConflictPolicy] = useState<ConflictPolicy>('skip');
  const [approval, setApproval] = useState<Approval | null>(null);
  const [dialog, setDialog] = useState<EntryDialog>(null);
  const [properties, setProperties] = useState<RemoteEntry | null>(null);
  const [permDraftMode, setPermDraftMode] = useState<number | null>(null);
  const [permOctalInput, setPermOctalInput] = useState('');
  const [permValidationError, setPermValidationError] = useState<string | null>(null);
  const [permApplyError, setPermApplyError] = useState<string | null>(null);
  const [applyingPermissions, setApplyingPermissions] = useState(false);
  const [editor, setEditor] = useState<RemoteTextDocument | null>(null);
  const [legacyTransferActive, setLegacyTransferActive] = useState(false);
  const [planningFileOpCount, setPlanningFileOpCount] = useState(0);

  const planningFileOpCountRef = useRef(0);
  const legacyEditorGuardRef = useRef(false);
  const dialogRef = useRef<EntryDialog>(null);
  const mounted = useRef(true);
  const visibleNow = useRef(visible);
  useLayoutEffect(() => { visibleNow.current = visible; }, [visible]);
  const approvalGeneration = useRef(0);
  const activeSession = useRef<SftpSessionInfo | null>(null);
  const approvalRef = useRef<Approval | null>(null);
  const registryRef = useRef(registry);
  const breadcrumbNavRef = useRef<HTMLElement | null>(null);
  const breadcrumbOverflowRef = useRef<HTMLDivElement | null>(null);
  const breadcrumbTriggerRef = useRef<HTMLButtonElement | null>(null);
  const breadcrumbMenuRef = useRef<HTMLDivElement | null>(null);
  const breadcrumbMenuFocusTargetRef = useRef<'first' | 'last'>('first');
  const workspaceRef = useRef<HTMLElement | null>(null);
  const controlsRef = useRef<HTMLDivElement | null>(null);
  const actionsOverflowRef = useRef<HTMLDivElement | null>(null);
  const actionsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const actionsMenuRef = useRef<HTMLDivElement | null>(null);
  const actionsMenuFocusTargetRef = useRef<'first' | 'last'>('first');
  const activeDispatchedFileMutationRef = useRef<string | null>(null);
  const ingestTransferSnapshotRef = useRef<(value: TransferJob[]) => void>(() => undefined);
  const copyStatusTimerRef = useRef<number | null>(null);
  const followDebounceTimerRef = useRef<number | null>(null);
  const followNegativeCacheRef = useRef<{ sessionKey: string; entries: Map<string, number> } | null>(
    null,
  );

  useLayoutEffect(() => { registryRef.current = registry; }, [registry]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (activeDispatchedFileMutationRef.current !== null) {
        registryRef.current.retainDispatchedFileMutationOnDispose(
          activeDispatchedFileMutationRef.current,
        );
        activeDispatchedFileMutationRef.current = null;
      }
      if (copyStatusTimerRef.current !== null) {
        window.clearTimeout(copyStatusTimerRef.current);
        copyStatusTimerRef.current = null;
      }
      if (followDebounceTimerRef.current !== null) {
        window.clearTimeout(followDebounceTimerRef.current);
        followDebounceTimerRef.current = null;
      }
    };
  }, []);

  const hostSessionId = coordinator.hostSessionId;
  const connected = coordinator.connected;
  const connectionOwner = `${host.id}:${connected ? hostSessionId : ''}`;
  const previousOwner = useRef(connectionOwner);
  const compact = presentation === 'compact';
  const ownsConnection = coordinator.ownsConnection;
  const connectedNowRef = useRef(connected);
  const ownsConnectionNowRef = useRef(ownsConnection);
  const liveApproval =
    connected && ownsConnection && approval && sftp && sameSftpSession(approval.session, sftp)
      ? approval
      : null;

  const hasLiveApprovalInRef = useCallback(() => {
    const currentApproval = approvalRef.current;
    const liveSftp = activeSession.current;
    return Boolean(
      connectedNowRef.current &&
        ownsConnectionNowRef.current &&
        currentApproval &&
        liveSftp &&
        sameSftpSession(currentApproval.session, liveSftp),
    );
  }, []);

  const reportFilesGuardNow = useCallback(
    (forcedActive?: boolean) => {
      onLegacyModalGuardChange?.(
        Boolean(
          forcedActive ||
            hasLiveApprovalInRef() ||
            dialogRef.current ||
            planningFileOpCountRef.current > 0 ||
            legacyEditorGuardRef.current,
        ),
      );
    },
    [hasLiveApprovalInRef, onLegacyModalGuardChange],
  );

  useLayoutEffect(() => {
    activeSession.current = sftp;
    connectedNowRef.current = connected;
    ownsConnectionNowRef.current = ownsConnection;
  }, [connected, ownsConnection, sftp]);
  useLayoutEffect(() => { dialogRef.current = dialog; }, [dialog]);
  useEffect(() => () => { onLegacyModalGuardChange?.(false); }, [onLegacyModalGuardChange]);

  const beginPlanningFileOp = useCallback(() => {
    planningFileOpCountRef.current += 1;
    setPlanningFileOpCount((count) => count + 1);
    reportFilesGuardNow(true);
  }, [reportFilesGuardNow]);

  const endPlanningFileOp = useCallback(() => {
    planningFileOpCountRef.current = Math.max(0, planningFileOpCountRef.current - 1);
    setPlanningFileOpCount((count) => Math.max(0, count - 1));
    reportFilesGuardNow();
  }, [reportFilesGuardNow]);

  const openEntryDialog = useCallback(
    (next: Exclude<EntryDialog, null>) => {
      dialogRef.current = next;
      reportFilesGuardNow(true);
      setDialog(next);
    },
    [reportFilesGuardNow],
  );

  const closeEntryDialog = useCallback(() => {
    dialogRef.current = null;
    setDialog(null);
    reportFilesGuardNow();
  }, [reportFilesGuardNow]);

  const resetApprovalState = useCallback(() => {
    approvalGeneration.current += 1;
    approvalRef.current = null;
  }, []);

  const hasOpenMenuRef = useRef(false);
  const nav = useFilesDirectoryNavigation({
    sftp, connected, ownsConnection, visible, hasEditor: !!editor, mounted, visibleNow,
    activeSession, registry, registryRef, onResetApprovalState: resetApprovalState, setApproval,
    setError, setBlockedByMonacoEditor, clearAuditWarning, setBreadcrumbMenuOpen,
    reportFilesGuardNow, onDirectorySnapshotChange, hasOpenMenuRef,
  });

  const xfer = useFilesTransferLifecycle({
    hostId: host.id, sftp, connected, visible, legacyTransferActive,
    mounted, registry, ingestTransferSnapshotRef, onTransfersCountChange,
  });

  const stale = coordinator.sftpStale || !nav.listingMatchesCurrentSftp;
  const canMutate = connected && ownsConnection && !stale && !nav.loading;

  const actions = useFilesPlanAndTransferActions({
    hostId: host.id, sftp, listing: nav.listing, selectedEntries: nav.selectedEntries,
    conflictPolicy, dialog, properties, permDraftMode, permValidationError,
    applyingPermissions, canMutate, mounted, visibleNow, activeSession,
    approvalGeneration, approvalRef, listingPathRef: nav.listingPathRef, registryRef,
    transfersRef: xfer.transfersRef, activeDispatchedFileMutationRef,
    transferSpeedSampleRef: xfer.transferSpeedSampleRef,
    trackedTransferIdsBySessionRef: xfer.trackedTransferIdsBySessionRef,
    recentTerminalStripRef: xfer.recentTerminalStripRef,
    recentTerminalTimerRef: xfer.recentTerminalTimerRef,
    unacknowledgedUnknownJobsRef: xfer.unacknowledgedUnknownJobsRef,
    dismissedUnknownJobIdsBySessionRef: xfer.dismissedUnknownJobIdsBySessionRef,
    uploadRefreshBaselineInitializedRef: xfer.uploadRefreshBaselineInitializedRef,
    autoRefreshedUploadJobIdsRef: xfer.autoRefreshedUploadJobIdsRef,
    pendingUploadRefreshDirsRef: xfer.pendingUploadRefreshDirsRef,
    uploadAutoRefreshTimerRef: xfer.uploadAutoRefreshTimerRef,
    triggerCoalescedRefreshRef: nav.triggerCoalescedRefreshRef,
    setApproval, setConflictPolicy, setReplanningConflict, setError, setAuditWarning,
    setBlockedByMonacoEditor, setBlockedByRetainedMutation, setSelected: nav.setSelected, setCreatedFileNotice,
    setTransfers: xfer.setTransfers, setTransferSpeeds: xfer.setTransferSpeeds,
    setRecentTerminalStrip: xfer.setRecentTerminalStrip,
    setUnacknowledgedUnknownJobs: xfer.setUnacknowledgedUnknownJobs, setProperties, setPermDraftMode,
    setPermOctalInput, setPermValidationError, setPermApplyError, setApplyingPermissions,
    reportFilesGuardNow, beginPlanningFileOp, endPlanningFileOp, closeEntryDialog,
    loadDirectory: nav.loadDirectory,
  });

  useLayoutEffect(() => {
    ingestTransferSnapshotRef.current = actions.ingestTransferSnapshot;
  }, [actions.ingestTransferSnapshot]);

  const launchers = useFilesEditorLaunchers({
    hostId: host.id, sftp, connected, ownsConnection, stale, canMutate, editorHoisted,
    controlledViewerOpen, onViewerOpenChange, onTextEditorOpenChange, onExitEditorFocus,
    onRevealEditor, onOpenInDetachedEditor, editor, setEditor, registry, mounted,
    visibleNow, approvalGeneration, legacyEditorGuardRef, owner: actions.owner,
    isCurrent: actions.isCurrent, loadDirectory: nav.loadDirectory, setError,
    setBlockedByMonacoEditor, setRowContextMenu, reportFilesGuardNow,
  });

  const filesGuardActive = Boolean(
    liveApproval || dialog || planningFileOpCount > 0 || launchers.legacyEditorGuardActive || applyingPermissions || unresolvedModalOpen,
  );
  useLayoutEffect(() => { reportFilesGuardNow(); }, [filesGuardActive, reportFilesGuardNow]);

  useLayoutEffect(() => {
    if (previousOwner.current === connectionOwner) return;
    previousOwner.current = connectionOwner;
    approvalGeneration.current += 1;
    approvalRef.current = null;
    nav.resetNavigationForOwnerChange();
    xfer.resetTransfersForOwnerChange();
    reportFilesGuardNow();
  }, [connectionOwner, nav, reportFilesGuardNow, xfer]);

  const hostTabs = registry.documents.filter((doc) => doc.hostId === host.id);
  const hostPending = registry.pendingOpens.filter((item) => item.hostId === host.id);
  const hostViewerError = registry.errorsByHost[host.id] ?? null;
  const activeHostTab =
    hostTabs.find((doc) => doc.id === registry.activeByHost[host.id]) ?? hostTabs[0] ?? null;
  const showReadOnlyViewer =
    !editorHoisted &&
    !compact &&
    !editor &&
    launchers.viewerOpen &&
    (hostTabs.length > 0 || hostPending.length > 0 || hostViewerError !== null);
  const viewerFocusedNow = showReadOnlyViewer && hostTabs.length > 0 && editorFocused;
  const showTransfersQueue =
    xfer.transfers.length > 0 && (!viewerFocusedNow || launchers.focusTransfersExpanded);
  const displayedError = error ?? coordinator.sftpError;

  const retainedUnresolved = useMemo(
    () => registry.getHostRetainedUnresolvedMutations(host.id),
    // protectedWorkVersion signals imperative map updates inside ReadOnlyEditorRegistry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [host.id, registry, registry.protectedWorkVersion],
  );
  const hasRetainedUnresolved =
    retainedUnresolved.entries.length > 0 || retainedUnresolved.overflowed;

  const hasBreadcrumbs = Boolean(nav.listing && nav.breadcrumbs.length > 0 && !showReadOnlyViewer);
  const hasNotices = Boolean(
    !connected ||
      ((stale || (!!nav.listing && !ownsConnection)) && connected) ||
      displayedError ||
      hasRetainedUnresolved ||
      nav.refreshError ||
      auditWarning ||
      launchers.binaryOpenPrompt ||
      createdFileNotice ||
      copyStatus,
  );

  const handleResolveRetainedMutations = useCallback(
    (keys?: readonly string[]) => {
      registry.resolveHostRetainedUnresolvedMutations(host.id, keys);
      setUnresolvedModalOpen(false);
      setError(null);
      setBlockedByRetainedMutation(false);
      if (sftp && connected && ownsConnection && nav.currentPath) {
        nav.refreshCurrentDirectory();
      }
    },
    [connected, host.id, nav, ownsConnection, registry, sftp],
  );
  const copyTargetPath =
    nav.selectedEntries.length === 1 ? nav.selectedEntries[0]!.path : nav.currentPath;
  const canCopyRemotePath = Boolean(
    copyTargetPath && nav.listing && sftp && connected && ownsConnection && !stale,
  );

  const layout = useFilesLayoutAndMenus({
    hostId: host.id, compact, visible, showReadOnlyViewer, hasBreadcrumbs,
    breadcrumbs: nav.breadcrumbs, hasNotices, displayedError,
    refreshError: nav.refreshError, copyStatus, copyTargetPath, canCopyRemotePath,
    breadcrumbMenuOpen, setBreadcrumbMenuOpen, setCopyStatus, mounted,
    workspaceRef, controlsRef, breadcrumbNavRef, breadcrumbOverflowRef,
    breadcrumbMenuRef, breadcrumbMenuFocusTargetRef, actionsOverflowRef,
    actionsTriggerRef, actionsMenuRef, actionsMenuFocusTargetRef, copyStatusTimerRef,
  });

  const activeRowContextMenu =
    visible && rowContextMenu && rowContextMenu.path === nav.currentPath ? rowContextMenu : null;
  const activeEmptyContextMenu =
    visible && emptyContextMenu && emptyContextMenu.path === nav.currentPath ? emptyContextMenu : null;
  const hasOpenMenuNow = Boolean(
    activeRowContextMenu || activeEmptyContextMenu || breadcrumbMenuOpen || layout.actionsMenuOpen,
  );
  useLayoutEffect(() => {
    hasOpenMenuRef.current = hasOpenMenuNow;
  }, [hasOpenMenuNow]);

  useFilesFollowAndDragDrop({
    hostId: host.id, sftp, connected, ownsConnection, stale, visible,
    loading: nav.loading, filesGuardActive, properties, editor,
    binaryOpenPrompt: launchers.binaryOpenPrompt, activeRowContextMenu,
    activeEmptyContextMenu, breadcrumbMenuOpen, actionsMenuOpen: layout.actionsMenuOpen,
    dragHoverCount, hasActiveTransfer: xfer.hasActiveTransfer, followTerminalFolder,
    terminalCwd, conflictPolicy, mounted, visibleNow, activeSession, approvalGeneration,
    listingPathRef: nav.listingPathRef, workspaceRef, followDebounceTimerRef,
    followNegativeCacheRef, loadDirectory: nav.loadDirectory, setRowContextMenu,
    setEmptyContextMenu, setDragHoverCount, setError, isCurrent: actions.isCurrent,
    beginPlanningFileOp, endPlanningFileOp,
    runOrPublishTransferPlan: actions.runOrPublishTransferPlan,
  });

  const singleSelectedEntry = nav.selectedEntries.length === 1 ? nav.selectedEntries[0]! : null;
  const singleSelectedFile =
    singleSelectedEntry && singleSelectedEntry.kind === 'file' ? singleSelectedEntry : null;
  const canInspectSelectedProperties = Boolean(
    singleSelectedEntry && sftp && connected && ownsConnection && !stale,
  );
  const workspaceClassName = [
    'files-workspace',
    compact ? 'files-workspace--compact' : '',
    showReadOnlyViewer ? 'files-workspace--viewer' : '',
    layout.density.narrow ? 'files-workspace--narrow' : '',
    layout.density.veryNarrow ? 'files-workspace--very-narrow' : '',
    layout.density.short ? 'files-workspace--short' : '',
    layout.density.veryShort ? 'files-workspace--very-short' : '',
    layout.density.hideSecondaryColumns ? 'files-workspace--condensed-cols' : '',
    layout.density.consolidateActions ? 'files-workspace--consolidated' : '',
  ].filter(Boolean).join(' ');

  return (
    <section
      ref={workspaceRef}
      className={workspaceClassName}
      aria-label={`Files on ${host.displayName}`}
      hidden={!visible}
      onKeyDown={nav.handleWorkspaceKeyDown}
    >
      {!viewerFocusedNow && (
        <div
          ref={controlsRef}
          className={`files-controls ${showReadOnlyViewer ? 'files-controls--viewer' : ''}`}
        >
          <header className="files-heading">
            <div className="files-heading-title">
              {!layout.density.compactHeading && <div className="eyebrow">SFTP WORKSPACE</div>}
              <h1 title={`${host.displayName} files`}>{host.displayName} files</h1>
            </div>
            {showReadOnlyViewer && nav.currentPath && (
              <span className="files-viewer-path mono" title={nav.currentPath}>{nav.currentPath}</span>
            )}
            <div className="files-heading-meta">
              <div className="files-session">
                {sftp ? `SFTP v${sftp.protocolVersion}` : connected ? (coordinator.opening ? 'Opening SFTP…' : 'SFTP unavailable') : 'Disconnected'}
              </div>
              {compact && onShowFull && (
                <Button
                  aria-label={editorHoisted ? 'Maximize Files' : 'Open full Files view'}
                  title={editorHoisted ? 'Maximize Files' : 'Open full Files view'}
                  onClick={() => { layout.setActionsMenuHostId(null); onShowFull(); }}
                >
                  {editorHoisted ? (layout.density.veryNarrow ? 'Maximize' : 'Maximize Files') : 'Open full Files view'}
                </Button>
              )}
            </div>
          </header>
          {hasNotices && (
            <FilesWorkspaceNotices
              noticesMaxHeightPx={layout.density.noticesMaxHeightPx}
              connected={connected} listing={nav.listing} stale={stale}
              ownsConnection={ownsConnection} sftp={sftp}
              coordinatorOpening={coordinator.opening} coordinatorSftpError={coordinator.sftpError}
              displayedError={displayedError} blockedByMonacoEditor={blockedByMonacoEditor}
              blockedByRetainedMutation={blockedByRetainedMutation}
              retainedUnresolved={retainedUnresolved}
              hasEditor={!!editor} editorHoisted={editorHoisted} canMutate={canMutate}
              refreshError={nav.refreshError} auditWarning={auditWarning}
              binaryOpenPrompt={launchers.binaryOpenPrompt} copyStatus={copyStatus}
              createdFileNotice={createdFileNotice} onShowOverview={onShowOverview}
              onRetryOpenSftp={coordinator.retryOpen}
              onRevealEditor={() => { if (editorHoisted) onRevealEditor?.(); else launchers.updateViewerOpen(true); }}
              onOpenUnresolvedModal={() => setUnresolvedModalOpen(true)}
              onDismissError={() => {
                setError(null);
                setBlockedByMonacoEditor(false);
                setBlockedByRetainedMutation(false);
                coordinator.clearError();
              }}
              onRetryRefresh={(path) => { if (sftp) nav.triggerCoalescedRefresh(sftp, path, 0, { force: true }); }}
              onDismissRefreshError={() => nav.setRefreshError(null)}
              onDismissAuditWarning={clearAuditWarning}
              onDownloadBinaryPrompt={(target) => { void actions.download([target.path]); }}
              onTryTextBinaryPrompt={(target) => { void launchers.openInDetachedMonaco(target, launchers.openPolicyErrorPrompt(target)); }}
              onDismissBinaryPrompt={() => launchers.setBinaryOpenPrompt(null)}
              onDismissCopyStatus={() => setCopyStatus(null)}
              onOpenCreatedFile={(matching) => { void launchers.openInDetachedMonaco(matching); }}
              onDismissCreatedFile={() => setCreatedFileNotice(null)}
            />
          )}
          {!showReadOnlyViewer && (
            <FilesWorkspaceToolbar
              host={host} sftp={sftp} listing={nav.listing} compact={compact}
              editorHoisted={editorHoisted} hasEditor={!!editor}
              openingEditor={launchers.openingEditor} loading={nav.loading} canMutate={canMutate}
              canGoBack={nav.canGoBack} canGoForward={nav.canGoForward}
              canGoParent={nav.canGoParent} canRefresh={nav.canRefresh}
              parentPath={nav.parentPath} address={nav.address} historyIndex={nav.historyIndex}
              copyTargetPath={copyTargetPath} canCopyRemotePath={canCopyRemotePath}
              followTerminalFolder={followTerminalFolder}
              onToggleFollowTerminalFolder={onToggleFollowTerminalFolder}
              density={layout.density} breadcrumbs={nav.breadcrumbs}
              shouldCollapseCrumbs={layout.shouldCollapseCrumbs} rootCrumb={layout.rootCrumb}
              collapsedCrumbs={layout.collapsedCrumbs} visibleTailCrumbs={layout.visibleTailCrumbs}
              breadcrumbMenuOpen={breadcrumbMenuOpen} setBreadcrumbMenuOpen={setBreadcrumbMenuOpen}
              breadcrumbNavRef={breadcrumbNavRef} breadcrumbOverflowRef={breadcrumbOverflowRef}
              breadcrumbTriggerRef={breadcrumbTriggerRef} breadcrumbMenuRef={breadcrumbMenuRef}
              breadcrumbMenuFocusTargetRef={breadcrumbMenuFocusTargetRef}
              actionsMenuOpen={layout.actionsMenuOpen} actionsMenuId={actionsMenuId}
              actionsMenuLayout={layout.actionsMenuLayout}
              setActionsMenuHostId={layout.setActionsMenuHostId}
              actionsOverflowRef={actionsOverflowRef} actionsTriggerRef={actionsTriggerRef}
              actionsMenuRef={actionsMenuRef} actionsMenuFocusTargetRef={actionsMenuFocusTargetRef}
              closeActionsMenu={layout.closeActionsMenu} selectedEntries={nav.selectedEntries}
              singleSelectedEntry={singleSelectedEntry} singleSelectedFile={singleSelectedFile}
              canInspectSelectedProperties={canInspectSelectedProperties}
              conflictPolicy={conflictPolicy} setConflictPolicy={setConflictPolicy}
              filter={nav.filter} setFilter={nav.setFilter} filterOpen={nav.filterOpen}
              setFilterOpen={nav.setFilterOpen} showHidden={nav.showHidden}
              setShowHidden={nav.setShowHidden} showReadOnlyViewer={showReadOnlyViewer}
              hostTabsCount={hostTabs.length} hostPendingCount={hostPending.length}
              onSetAddress={nav.setAddress} onVisitHistory={nav.visitHistory}
              onUp={nav.up} onRefresh={nav.refreshCurrentDirectory}
              onLoadDirectory={(session, path) => { void nav.loadDirectory(session, path); }}
              onCopyRemotePath={() => { void layout.handleCopyRemotePath(); }}
              onUpload={() => { void actions.upload(); }}
              onUploadFolder={() => { void actions.uploadFolder(); }}
              onDownload={() => { void actions.download(); }}
              onViewReadOnly={(entry) => { void launchers.viewReadOnly(entry); }}
              onOpenInMonaco={(entry) => { void launchers.openInMonaco(entry); }}
              onOpenLegacyEditor={(entry) => { void launchers.openEditor(entry); }}
              onOpenEntryDialog={openEntryDialog}
              onPrepareDelete={() => { void actions.prepareDelete(); }}
              onShowProperties={(entry) => { void actions.showProperties(entry); }}
              onOpenViewer={() => launchers.updateViewerOpen(true)}
            />
          )}
        </div>
      )}
      {(editor && !editorHoisted) || showReadOnlyViewer ? (
        <FilesEmbeddedViewer
          host={host} sftp={sftp} connected={connected} ownsConnection={ownsConnection}
          stale={stale} canMutate={canMutate} visible={visible} editorHoisted={editorHoisted}
          editor={editor} transfers={xfer.transfers} registry={registry} hostTabs={hostTabs}
          activeHostTab={activeHostTab} hostPending={hostPending} hostViewerError={hostViewerError}
          viewerFocusedNow={viewerFocusedNow} availableViewerFiles={nav.availableViewerFiles}
          currentPath={nav.currentPath} focusTransfersExpanded={launchers.focusTransfersExpanded}
          onToggleTransfers={() => launchers.setFocusTransfersExpanded((current) => !current)}
          onToggleEditorFocus={onToggleEditorFocus} onExitEditorFocus={onExitEditorFocus}
          onTextEditorOpenChange={onTextEditorOpenChange}
          onDirtyChange={launchers.handleExternalDirtyChange}
          onTransferActiveChange={setLegacyTransferActive}
          onDocumentChange={setEditor} onCloseLegacyEditor={() => setEditor(null)}
          onLegacyEditorGuardChange={launchers.handleLegacyEditorGuardChange}
          onUpdateViewerOpen={launchers.updateViewerOpen}
        />
      ) : (
        <FilesDirectoryTable
          workspaceRef={workspaceRef} loading={nav.loading} listing={nav.listing}
          entries={nav.entries} parentPath={nav.parentPath} currentPath={nav.currentPath}
          sftp={sftp} stale={stale} compact={compact} editorHoisted={editorHoisted}
          hasEditor={!!editor} canMutate={canMutate} dragHoverActive={dragHoverCount !== null} sort={nav.sort} descending={nav.descending}
          selected={nav.selected} rowContextMenu={rowContextMenu} emptyContextMenu={emptyContextMenu}
          onSetSort={(nextSort, nextDescending) => { nav.setSort(nextSort); nav.setDescending(nextDescending); }}
          onUp={nav.up} onSelectEntry={nav.selectEntry} onClearSelection={nav.clearSelection}
          onSetSelectedWithAnchor={nav.setSelectedWithAnchor}
          onEntryDoubleClick={launchers.handleEntryDoubleClick}
          onSetRowContextMenu={setRowContextMenu} onSetEmptyContextMenu={setEmptyContextMenu}
          onViewReadOnly={(entry) => { void launchers.viewReadOnly(entry); }}
          onOpenInMonaco={(entry) => { void launchers.openInMonaco(entry); }}
          onShowProperties={(entry) => { void actions.showProperties(entry); }}
        />
      )}
      {compact && (
        <FilesTransferStrip
          transfers={xfer.transfers}
          recentTerminalStrip={xfer.visibleRecentTerminalStrip}
          unknownOutcomeJobs={xfer.visibleUnknownTransferJobs}
          transferSpeeds={xfer.transferSpeeds}
          sftp={sftp}
          onDismissRecentTerminal={xfer.dismissRecentTerminalStrip}
          onDismissUnknownOutcomes={xfer.dismissUnknownOutcomeJobs}
        />
      )}
      <FilesTransferQueue
        hidden={compact || !showTransfersQueue}
        transfers={xfer.transfers}
        sftp={sftp}
        onRetry={(job) => { void actions.retry(job); }}
      />
      {editor && editorHoisted && (
        <FilesHoistedLegacyEditorModal
          editor={editor} host={host} sftp={sftp} connected={connected} visible={visible}
          transfers={xfer.transfers} onDirtyChange={launchers.handleExternalDirtyChange}
          onTransferActiveChange={setLegacyTransferActive} onDocumentChange={setEditor}
          onClose={() => { setEditor(null); onTextEditorOpenChange?.(false); }}
          onModalGuardChange={launchers.handleLegacyEditorGuardChange}
        />
      )}
      <FilesWorkspaceOverlays
        hostDisplayName={host.displayName} visible={visible} connected={connected}
        canMutate={canMutate} canRefresh={nav.canRefresh} canCopyRemotePath={canCopyRemotePath}
        hasEditor={!!editor} hasSftp={!!sftp} currentPath={nav.currentPath}
        selected={nav.selected} selectedEntries={nav.selectedEntries} dialog={dialog}
        liveApproval={liveApproval} conflictPolicy={conflictPolicy}
        replanningConflict={replanningConflict} activeRowContextMenu={activeRowContextMenu}
        activeEmptyContextMenu={activeEmptyContextMenu} dragHoverCount={dragHoverCount}
        properties={properties} permDraftMode={permDraftMode} permOctalInput={permOctalInput}
        permValidationError={permValidationError} permApplyError={permApplyError}
        applyingPermissions={applyingPermissions}
        propertiesPermReadOnlyReason={actions.propertiesPermReadOnlyReason}
        propertiesPermEditable={actions.propertiesPermEditable}
        propertiesCurrentMode={actions.propertiesCurrentMode}
        unresolvedModalOpen={unresolvedModalOpen}
        retainedUnresolved={retainedUnresolved}
        currentSftp={sftp}
        onResolveUnresolved={handleResolveRetainedMutations}
        onCloseUnresolvedModal={() => setUnresolvedModalOpen(false)}
        onChangeDialog={setDialog} onCloseDialog={closeEntryDialog}
        onSubmitDialog={() => { void actions.prepareEntryDialog(); }}
        onReplanConflictPolicy={(nextPolicy) => { void actions.replanConflictPolicy(nextPolicy); }}
        onDiscardPlans={() => { void actions.discardPlans(); }}
        onExecutePlans={() => { void actions.executePlans(); }}
        onCloseRowMenu={() => setRowContextMenu(null)}
        onCloseEmptyMenu={() => setEmptyContextMenu(null)}
        onEditDetached={(target) => { void launchers.openInDetachedMonaco(target, launchers.openPolicyErrorPrompt(target)); }}
        onEditDocked={(target) => { void launchers.openInMonaco(target, launchers.openPolicyErrorPrompt(target)); }}
        onViewReadOnly={(target) => { void launchers.viewReadOnly(target); }}
        onDownload={(paths) => { void actions.download(paths); }}
        onOpenEntryDialog={openEntryDialog}
        onOpenDirectory={(path) => { if (sftp) void nav.loadDirectory(sftp, path); }}
        onPrepareDelete={(targets) => { void actions.prepareDelete(targets); }}
        onShowProperties={(target) => { void actions.showProperties(target); }}
        onCopyPath={(path) => { void layout.handleCopyRemotePath(path); }}
        onRefresh={nav.refreshCurrentDirectory}
        onUpload={() => { void actions.upload(); }}
        onUploadFolder={() => { void actions.uploadFolder(); }}
        onTogglePermissionBit={actions.togglePermissionBit}
        onOctalChange={actions.handlePermissionOctalChange}
        onApplyPermissions={() => { void actions.applyPermissions(); }}
        onClosePropertiesModal={actions.closePropertiesModal}
      />
    </section>
  );
}
