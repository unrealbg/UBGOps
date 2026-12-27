import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import type {
  ConflictPolicy,
  RemoteEntry,
  RemoteTextDocument,
  SftpSessionInfo,
  TransferJob,
} from '@ubgops/protocol';
import { Button } from '@ubgops/ui';
import { applicationError, filesApi } from '../../api/client';
import { isSftpRefreshShortcut } from '../../browserNavigationGuard';
import { useHostSession } from '../../api/queries';
import { Icon } from '../../components/Icon';
import { hasBinaryExtension } from '../../components/FileTypeIcon';
import { buildRemoteBreadcrumbs, parentRemotePath } from './remotePath';
import { RemoteTextEditor } from './RemoteTextEditor';
import { ReadOnlyEditorPanel } from '../editor/ReadOnlyEditorPanel';
import { sameSftpSession, useHostSftpSession } from '../workspace/useHostSftpSession';
import { canonicalDisplayPath } from '../editor/editorLifecycle';
import {
  ReadOnlyEditorProvider,
  useOptionalReadOnlyEditor,
  useReadOnlyEditor,
} from '../editor/ReadOnlyEditorRegistry';
import {
  MAX_REMOTE_EDITOR_BYTES,
  compareOptionalBigInt,
  isActiveTransferState,
  jobSessionKey,
  transferSessionKey,
  type Approval,
  type BinaryOpenPrompt,
  type CopyStatusState,
  type CreatedFileNoticeState,
  type DirectoryListing,
  type EmptyContextMenuState,
  type EntryDialog,
  type FilesSortKey,
  type FilesWorkspaceProps,
  type RecentTerminalStripState,
  type RefreshErrorState,
  type RowContextMenuState,
} from './filesWorkspaceTypes';
import { FilesWorkspaceNotices } from './FilesWorkspaceNotices';
import { FilesWorkspaceToolbar } from './FilesWorkspaceToolbar';
import { FilesDirectoryTable } from './FilesDirectoryTable';
import { FilesTransferQueue, FilesTransferStrip } from './FilesTransferStrip';
import { EntryDialogModal, FileApprovalModal } from './FileApprovalModal';
import { FilesEmptyContextMenu, FilesRowContextMenu } from './FilesContextMenus';
import { RemotePropertiesModal } from './RemotePropertiesModal';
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
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [address, setAddress] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const historyRef = useRef<string[]>([]);
  const historyIndexRef = useRef(-1);
  const [internalViewerOpen, setInternalViewerOpen] = useState(false);
  const viewerOpen = controlledViewerOpen !== undefined ? controlledViewerOpen : internalViewerOpen;
  function updateViewerOpen(next: boolean) {
    if (controlledViewerOpen === undefined) {
      setInternalViewerOpen(next);
    }
    onViewerOpenChange?.(next);
    if (!next) {
      onExitEditorFocus?.();
    }
  }
  const [focusTransfersExpanded, setFocusTransfersExpanded] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState('');
  const [filterOpen, setFilterOpen] = useState(true);
  const [showHidden, setShowHidden] = useState(false);
  const [sort, setSort] = useState<FilesSortKey>('name');
  const [descending, setDescending] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [blockedByMonacoEditor, setBlockedByMonacoEditor] = useState(false);
  const [refreshError, setRefreshError] = useState<RefreshErrorState | null>(null);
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
  const [copyStatus, setCopyStatus] = useState<CopyStatusState | null>(null);
  const [createdFileNotice, setCreatedFileNotice] = useState<CreatedFileNoticeState | null>(null);
  const [dragHoverCount, setDragHoverCount] = useState<number | null>(null);
  const [replanningConflict, setReplanningConflict] = useState(false);
  const [binaryOpenPrompt, setBinaryOpenPrompt] = useState<BinaryOpenPrompt | null>(null);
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
  const [transfers, setTransfers] = useState<TransferJob[]>([]);
  const [transferSpeeds, setTransferSpeeds] = useState<Record<string, number>>({});
  const [recentTerminalStrip, setRecentTerminalStrip] = useState<RecentTerminalStripState | null>(
    null,
  );
  const [editor, setEditor] = useState<RemoteTextDocument | null>(null);
  const [openingEditor, setOpeningEditor] = useState(false);
  const [legacyTransferActive, setLegacyTransferActive] = useState(false);
  const [legacyEditorGuardActive, setLegacyEditorGuardActive] = useState(false);
  const [planningFileOpCount, setPlanningFileOpCount] = useState(0);

  const openingEditorGuard = useRef(false);
  const planningFileOpCountRef = useRef(0);
  const legacyEditorGuardRef = useRef(false);
  const dialogRef = useRef<EntryDialog>(null);
  const mounted = useRef(true);
  const visibleNow = useRef(visible);
  useLayoutEffect(() => {
    visibleNow.current = visible;
  }, [visible]);
  const requestGeneration = useRef(0);
  const approvalGeneration = useRef(0);
  const activeSession = useRef<SftpSessionInfo | null>(null);
  const approvalRef = useRef<Approval | null>(null);
  const loadedSessionRef = useRef<SftpSessionInfo | null>(null);
  const listingPathRef = useRef<string | null>(null);
  const registryRef = useRef(registry);
  const confirmedSaveRevisionRef = useRef(registry.confirmedSaveRevision);
  const transfersRef = useRef<TransferJob[]>([]);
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
  const inFlightRefreshRef = useRef<{
    token: number;
    sessionKey: string;
    path: string;
    coveredSeq: number;
  } | null>(null);
  const refreshTokenRef = useRef(0);
  const queuedRefreshRef = useRef<{
    session: SftpSessionInfo;
    sessionKey: string;
    path: string;
    acknowledgeSeq: number;
    force?: boolean;
  } | null>(null);
  const lastConfirmedRefreshSeqByDirRef = useRef<{
    sessionKey: string;
    byDir: Map<string, number>;
  } | null>(null);
  const activeDispatchedFileMutationRef = useRef<string | null>(null);
  const copyStatusTimerRef = useRef<number | null>(null);
  const transferSpeedSampleRef = useRef<Map<string, { bytes: bigint; timeMs: number; bps: number }>>(
    new Map(),
  );
  const trackedTransferIdsBySessionRef = useRef<Map<string, Set<string>>>(new Map());
  const recentTerminalStripRef = useRef<RecentTerminalStripState | null>(null);
  const lastSftpSessionKeyRef = useRef<string | null>(null);
  const recentTerminalTimerRef = useRef<number | null>(null);
  const uploadRefreshBaselineInitializedRef = useRef(false);
  const autoRefreshedUploadJobIdsRef = useRef<Set<string>>(new Set());
  const pendingUploadRefreshDirsRef = useRef<Set<string>>(new Set());
  const uploadAutoRefreshTimerRef = useRef<number | null>(null);
  const followDebounceTimerRef = useRef<number | null>(null);
  const followNegativeCacheRef = useRef<{ sessionKey: string; entries: Map<string, number> } | null>(
    null,
  );
  const triggerCoalescedRefreshRef = useRef<
    (
      initialSession: SftpSessionInfo,
      initialPath: string,
      initialAckSeq?: number,
      options?: { force?: boolean },
    ) => void
  >(() => undefined);

  useLayoutEffect(() => {
    registryRef.current = registry;
    confirmedSaveRevisionRef.current = registry.confirmedSaveRevision;
  }, [registry]);

  useLayoutEffect(() => {
    transfersRef.current = transfers;
  }, [transfers]);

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
      if (recentTerminalTimerRef.current !== null) {
        window.clearTimeout(recentTerminalTimerRef.current);
        recentTerminalTimerRef.current = null;
      }
      if (uploadAutoRefreshTimerRef.current !== null) {
        window.clearTimeout(uploadAutoRefreshTimerRef.current);
        uploadAutoRefreshTimerRef.current = null;
      }
      if (followDebounceTimerRef.current !== null) {
        window.clearTimeout(followDebounceTimerRef.current);
        followDebounceTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    uploadRefreshBaselineInitializedRef.current = false;
    autoRefreshedUploadJobIdsRef.current.clear();
    pendingUploadRefreshDirsRef.current.clear();
    trackedTransferIdsBySessionRef.current.clear();
    transferSpeedSampleRef.current.clear();
    recentTerminalStripRef.current = null;
    lastSftpSessionKeyRef.current = null;
    if (recentTerminalTimerRef.current !== null) {
      window.clearTimeout(recentTerminalTimerRef.current);
      recentTerminalTimerRef.current = null;
    }
    if (uploadAutoRefreshTimerRef.current !== null) {
      window.clearTimeout(uploadAutoRefreshTimerRef.current);
      uploadAutoRefreshTimerRef.current = null;
    }
    let active = true;
    void Promise.resolve().then(() => {
      if (active && mounted.current) {
        setRecentTerminalStrip(null);
      }
    });
    return () => {
      active = false;
    };
  }, [host.id]);

  const hostSessionId = coordinator.hostSessionId;
  const connected = coordinator.connected;
  const connectionOwner = `${host.id}:${connected ? hostSessionId : ''}`;
  const previousOwner = useRef(connectionOwner);
  const compact = presentation === 'compact';
  const ownsConnection = coordinator.ownsConnection;
  const connectedNowRef = useRef(connected);
  const ownsConnectionNowRef = useRef(ownsConnection);
  const listingMatchesCurrentSftp =
    !listing ||
    (!!sftp &&
      listing.hostId === sftp.hostId &&
      listing.hostSessionId === sftp.hostSessionId &&
      listing.sftpSessionId === sftp.id);
  const stale = coordinator.sftpStale || !listingMatchesCurrentSftp;
  const canMutate = connected && ownsConnection && !stale && !loading;
  const liveApproval =
    connected && ownsConnection && approval && sftp && sameSftpSession(approval.session, sftp)
      ? approval
      : null;
  const filesGuardActive = Boolean(
    liveApproval || dialog || planningFileOpCount > 0 || legacyEditorGuardActive || applyingPermissions,
  );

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
      const active =
        forcedActive ||
        Boolean(
          hasLiveApprovalInRef() ||
            dialogRef.current ||
            planningFileOpCountRef.current > 0 ||
            legacyEditorGuardRef.current,
        );
      onLegacyModalGuardChange?.(active);
    },
    [hasLiveApprovalInRef, onLegacyModalGuardChange],
  );

  useLayoutEffect(() => {
    activeSession.current = sftp;
    connectedNowRef.current = connected;
    ownsConnectionNowRef.current = ownsConnection;
  }, [connected, ownsConnection, sftp]);

  useLayoutEffect(() => {
    dialogRef.current = dialog;
  }, [dialog]);

  useLayoutEffect(() => {
    reportFilesGuardNow();
  }, [filesGuardActive, reportFilesGuardNow]);

  useEffect(
    () => () => {
      onLegacyModalGuardChange?.(false);
    },
    [onLegacyModalGuardChange],
  );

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

  const handleLegacyEditorGuardChange = useCallback(
    (active: boolean) => {
      legacyEditorGuardRef.current = active;
      setLegacyEditorGuardActive(active);
      reportFilesGuardNow(active);
    },
    [reportFilesGuardNow],
  );

  useLayoutEffect(() => {
    listingPathRef.current = listing?.path ?? null;
  }, [listing]);

  useLayoutEffect(() => {
    if (previousOwner.current === connectionOwner) return;
    previousOwner.current = connectionOwner;
    requestGeneration.current += 1;
    approvalGeneration.current += 1;
    approvalRef.current = null;
    loadedSessionRef.current = null;
    inFlightRefreshRef.current = null;
    queuedRefreshRef.current = null;
    lastConfirmedRefreshSeqByDirRef.current = null;
    trackedTransferIdsBySessionRef.current.clear();
    transferSpeedSampleRef.current.clear();
    recentTerminalStripRef.current = null;
    lastSftpSessionKeyRef.current = null;
    if (recentTerminalTimerRef.current !== null) {
      window.clearTimeout(recentTerminalTimerRef.current);
      recentTerminalTimerRef.current = null;
    }
    reportFilesGuardNow();
  }, [connectionOwner, reportFilesGuardNow]);

  const recordDirRefreshWatermark = useCallback((sessionKey: string, dirPath: string, seq: number) => {
    if (seq <= 0) return;
    let bucket = lastConfirmedRefreshSeqByDirRef.current;
    if (!bucket || bucket.sessionKey !== sessionKey) {
      bucket = { sessionKey, byDir: new Map() };
      lastConfirmedRefreshSeqByDirRef.current = bucket;
    }
    const prev = bucket.byDir.get(dirPath) ?? 0;
    if (prev < seq) {
      if (!bucket.byDir.has(dirPath) && bucket.byDir.size >= 64) {
        const oldest = bucket.byDir.keys().next().value;
        if (oldest !== undefined) bucket.byDir.delete(oldest);
      }
      bucket.byDir.set(dirPath, seq);
    }
  }, []);

  const loadDirectory = useCallback(
    async (
      session: SftpSessionInfo,
      target: string,
      mode:
        | { type: 'push' }
        | { type: 'replace' }
        | { type: 'history'; targetIndex?: number; preserveError?: boolean }
        | { type: 'refresh-preserve'; acknowledgeSeq?: number }
        | { type: 'follow' } = { type: 'push' },
    ): Promise<boolean> => {
      const isFollow = mode.type === 'follow';
      const isPreserveRefresh = mode.type === 'refresh-preserve';
      const preserveExistingError =
        isFollow || isPreserveRefresh || (mode.type === 'history' && mode.preserveError === true);
      if (!isPreserveRefresh && !isFollow) {
        queuedRefreshRef.current = null;
        inFlightRefreshRef.current = null;
        setRefreshError(null);
      }
      const preFetchRevision = confirmedSaveRevisionRef.current;
      const generation = ++requestGeneration.current;
      if (!isFollow) {
        setLoading(true);
      }
      if (!preserveExistingError) {
        setError(null);
        setBlockedByMonacoEditor(false);
      }
      try {
        const result = await filesApi.list(session, target);
        if (!mounted.current || generation !== requestGeneration.current) return false;
        if (
          !activeSession.current ||
          !sameSftpSession(activeSession.current, session) ||
          result.hostId !== session.hostId ||
          result.hostSessionId !== session.hostSessionId ||
          result.sftpSessionId !== session.id
        ) {
          return false;
        }
        const sessionKey = `${session.hostId}:${session.hostSessionId}:${session.id}`;
        const ackSeq = isPreserveRefresh
          ? (mode.acknowledgeSeq ?? preFetchRevision)
          : preFetchRevision;
        recordDirRefreshWatermark(sessionKey, result.path, ackSeq);
        registryRef.current.acknowledgeDirectoryRefresh(session, result.path, ackSeq);
        listingPathRef.current = result.path;
        setRefreshError(null);
        setListing({
          hostId: result.hostId,
          hostSessionId: result.hostSessionId,
          sftpSessionId: result.sftpSessionId,
          path: result.path,
          entries: result.entries,
          partial: result.partial,
          entryCap: result.entryCap,
        });
        if (isPreserveRefresh) {
          const addressInputId = `files-address-${session.hostId}`;
          if (typeof document !== 'undefined' && document.activeElement?.id !== addressInputId) {
            setAddress(result.path);
          }
          const presentPaths = new Set(result.entries.map((entry) => entry.path));
          setSelected((current) => {
            if (current.size === 0) return current;
            const next = new Set<string>();
            for (const item of current) {
              if (presentPaths.has(item)) next.add(item);
            }
            return next.size === current.size ? current : next;
          });
        } else {
          setAddress(result.path);
          setSelected(new Set());
          setBreadcrumbMenuOpen(false);
        }
        if (mode.type === 'push') {
          const nextHistory = [
            ...historyRef.current.slice(0, historyIndexRef.current + 1),
            result.path,
          ];
          const nextIndex = nextHistory.length - 1;
          historyRef.current = nextHistory;
          historyIndexRef.current = nextIndex;
          setHistory(nextHistory);
          setHistoryIndex(nextIndex);
        } else if (mode.type === 'follow') {
          if (historyRef.current[historyIndexRef.current] !== result.path) {
            const nextHistory = [
              ...historyRef.current.slice(0, historyIndexRef.current + 1),
              result.path,
            ];
            const nextIndex = nextHistory.length - 1;
            historyRef.current = nextHistory;
            historyIndexRef.current = nextIndex;
            setHistory(nextHistory);
            setHistoryIndex(nextIndex);
          }
        } else if (mode.type === 'replace') {
          historyRef.current = [result.path];
          historyIndexRef.current = 0;
          setHistory([result.path]);
          setHistoryIndex(0);
        } else if (mode.type === 'history' && typeof mode.targetIndex === 'number') {
          const boundedIndex = Math.max(
            0,
            Math.min(historyRef.current.length - 1, mode.targetIndex),
          );
          historyIndexRef.current = boundedIndex;
          setHistoryIndex(boundedIndex);
        }
        return true;
      } catch (reason) {
        if (mounted.current && generation === requestGeneration.current) {
          if (isFollow) {
            return false;
          }
          const message = applicationError(reason).message;
          if (preserveExistingError) {
            setRefreshError({ path: target, message });
          } else {
            setBlockedByMonacoEditor(false);
            setError(message);
          }
        }
        return false;
      } finally {
        if (!isFollow && mounted.current && generation === requestGeneration.current) {
          setLoading(false);
        }
      }
    },
    [recordDirRefreshWatermark],
  );

  const triggerCoalescedRefresh = useCallback(
    (
      initialSession: SftpSessionInfo,
      initialPath: string,
      initialAckSeq = 0,
      options?: { force?: boolean },
    ) => {
      if (
        !mounted.current ||
        !visibleNow.current ||
        !activeSession.current ||
        !sameSftpSession(activeSession.current, initialSession)
      ) {
        return;
      }
      if (!options?.force && listingPathRef.current !== initialPath) {
        return;
      }
      const initialKey = `${initialSession.hostId}:${initialSession.hostSessionId}:${initialSession.id}`;
      const requestedAckSeq =
        initialAckSeq > 0 ? initialAckSeq : confirmedSaveRevisionRef.current;
      const lastBucket = lastConfirmedRefreshSeqByDirRef.current;
      const lastDirSeq =
        lastBucket && lastBucket.sessionKey === initialKey
          ? (lastBucket.byDir.get(initialPath) ?? 0)
          : 0;
      if (!options?.force && requestedAckSeq > 0 && requestedAckSeq <= lastDirSeq) {
        return;
      }
      const activeRefresh = inFlightRefreshRef.current;
      if (
        activeRefresh &&
        activeRefresh.sessionKey === initialKey &&
        activeRefresh.path === initialPath
      ) {
        if (!options?.force && requestedAckSeq <= activeRefresh.coveredSeq) {
          return;
        }
        const prevSeq = queuedRefreshRef.current?.acknowledgeSeq ?? 0;
        queuedRefreshRef.current = {
          session: initialSession,
          sessionKey: initialKey,
          path: initialPath,
          acknowledgeSeq: Math.max(prevSeq, requestedAckSeq),
          force: options?.force || queuedRefreshRef.current?.force,
        };
        return;
      }
      void (async () => {
        let nextSession: SftpSessionInfo | null = initialSession;
        let nextPath = initialPath;
        let nextAckSeq = requestedAckSeq;
        let nextForce = Boolean(options?.force);
        while (nextSession) {
          const sessionKey = `${nextSession.hostId}:${nextSession.hostSessionId}:${nextSession.id}`;
          const coveredSeq = Math.max(nextAckSeq, confirmedSaveRevisionRef.current);
          const currentBucket = lastConfirmedRefreshSeqByDirRef.current;
          const currentDirSeq =
            currentBucket && currentBucket.sessionKey === sessionKey
              ? (currentBucket.byDir.get(nextPath) ?? 0)
              : 0;
          if (!nextForce && coveredSeq > 0 && coveredSeq <= currentDirSeq) {
            nextSession = null;
            continue;
          }
          const token = ++refreshTokenRef.current;
          inFlightRefreshRef.current = {
            token,
            sessionKey,
            path: nextPath,
            coveredSeq,
          };
          try {
            await loadDirectory(nextSession, nextPath, {
              type: 'refresh-preserve',
              acknowledgeSeq: coveredSeq,
            });
          } finally {
            if (inFlightRefreshRef.current?.token === token) {
              inFlightRefreshRef.current = null;
            }
          }
          const queued = queuedRefreshRef.current;
          queuedRefreshRef.current = null;
          if (
            !queued ||
            queued.sessionKey !== sessionKey ||
            !mounted.current ||
            !activeSession.current ||
            !sameSftpSession(activeSession.current, queued.session)
          ) {
            nextSession = null;
            continue;
          }
          if (
            visibleNow.current &&
            (queued.force || listingPathRef.current === queued.path) &&
            (queued.force || queued.acknowledgeSeq > coveredSeq)
          ) {
            nextSession = queued.session;
            nextPath = queued.path;
            nextAckSeq = queued.acknowledgeSeq;
            nextForce = Boolean(queued.force);
          } else {
            nextSession = null;
          }
        }
      })();
    },
    [loadDirectory],
  );

  useLayoutEffect(() => {
    triggerCoalescedRefreshRef.current = triggerCoalescedRefresh;
  }, [triggerCoalescedRefresh]);

  const entries = useMemo(() => {
    const query = filter.toLocaleLowerCase();
    return [...(listing?.entries ?? [])]
      .filter(
        (entry) =>
          (showHidden || !entry.name.startsWith('.')) &&
          entry.displayName.toLocaleLowerCase().includes(query),
      )
      .sort((left, right) => {
        const leftIsDir = left.kind === 'directory' ? 0 : 1;
        const rightIsDir = right.kind === 'directory' ? 0 : 1;
        if (leftIsDir !== rightIsDir) return leftIsDir - rightIsDir;
        let comparison = 0;
        if (sort === 'name') comparison = left.displayName.localeCompare(right.displayName);
        if (sort === 'size') comparison = compareOptionalBigInt(left.sizeBytes, right.sizeBytes);
        if (sort === 'modified') comparison = (left.modifiedAt ?? '').localeCompare(right.modifiedAt ?? '');
        return descending ? -comparison : comparison;
      });
  }, [listing, filter, showHidden, sort, descending]);
  const selectedEntries = (listing?.entries ?? []).filter((entry) => selected.has(entry.path));

  function toggle(path: string, checked: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(path);
      else next.delete(path);
      return next;
    });
  }

  const {
    owner,
    isCurrent,
    ingestTransferSnapshot,
    runOrPublishTransferPlan,
    replanConflictPolicy,
    upload,
    uploadFolder,
    download,
    prepareDelete,
    prepareEntryDialog,
    executePlans,
    discardPlans,
    retry,
    showProperties,
    closePropertiesModal,
    propertiesPermReadOnlyReason,
    propertiesPermEditable,
    propertiesCurrentMode,
    togglePermissionBit,
    handlePermissionOctalChange,
    applyPermissions,
  } = useFilesPlanAndTransferActions({
    hostId: host.id,
    sftp,
    listing,
    selectedEntries,
    conflictPolicy,
    dialog,
    properties,
    permDraftMode,
    permValidationError,
    applyingPermissions,
    canMutate,
    mounted,
    visibleNow,
    activeSession,
    approvalGeneration,
    approvalRef,
    listingPathRef,
    registryRef,
    transfersRef,
    activeDispatchedFileMutationRef,
    transferSpeedSampleRef,
    trackedTransferIdsBySessionRef,
    recentTerminalStripRef,
    recentTerminalTimerRef,
    uploadRefreshBaselineInitializedRef,
    autoRefreshedUploadJobIdsRef,
    pendingUploadRefreshDirsRef,
    uploadAutoRefreshTimerRef,
    triggerCoalescedRefreshRef,
    setApproval,
    setConflictPolicy,
    setReplanningConflict,
    setError,
    setAuditWarning,
    setBlockedByMonacoEditor,
    setSelected,
    setCreatedFileNotice,
    setTransfers,
    setTransferSpeeds,
    setRecentTerminalStrip,
    setProperties,
    setPermDraftMode,
    setPermOctalInput,
    setPermValidationError,
    setPermApplyError,
    setApplyingPermissions,
    reportFilesGuardNow,
    beginPlanningFileOp,
    endPlanningFileOp,
    closeEntryDialog,
    loadDirectory,
  });

  useEffect(() => {
    if (!sftp) {
      loadedSessionRef.current = null;
      inFlightRefreshRef.current = null;
      queuedRefreshRef.current = null;
      lastConfirmedRefreshSeqByDirRef.current = null;
      requestGeneration.current += 1;
      approvalGeneration.current += 1;
      approvalRef.current = null;
      reportFilesGuardNow();
      let active = true;
      void Promise.resolve().then(() => {
        if (!active || !mounted.current) return;
        setApproval(null);
        setRefreshError(null);
        setAuditWarningState(null);
      });
      return () => {
        active = false;
      };
    }

    if (!visible) return;

    const alreadyLoadedForSession =
      loadedSessionRef.current !== null && sameSftpSession(loadedSessionRef.current, sftp);
    if (alreadyLoadedForSession) return;

    loadedSessionRef.current = sftp;
    approvalGeneration.current += 1;
    approvalRef.current = null;
    reportFilesGuardNow();
    const targetPath = listingPathRef.current;
    let active = true;
    void Promise.resolve().then(() => {
      if (!active || !mounted.current) return;
      setApproval(null);
      void loadDirectory(
        sftp,
        targetPath ?? sftp.rootPath,
        targetPath ? { type: 'history' } : { type: 'replace' },
      );
    });
    return () => {
      active = false;
    };
  }, [loadDirectory, reportFilesGuardNow, sftp, visible]);

  useEffect(() => {
    if (!visible || !sftp || !connected || !ownsConnection || !listing || !listingMatchesCurrentSftp) {
      return;
    }
    const invalidation = registryRef.current.getSessionConfirmedInvalidations(sftp);
    const dirInvalidation = invalidation.directories.find(
      (entry) => entry.parentPath === listing.path,
    );
    const sessionKey = `${sftp.hostId}:${sftp.hostSessionId}:${sftp.id}`;
    const lastBucket = lastConfirmedRefreshSeqByDirRef.current;
    const lastDirSeq =
      lastBucket && lastBucket.sessionKey === sessionKey
        ? (lastBucket.byDir.get(listing.path) ?? 0)
        : 0;
    const overflowSeq =
      invalidation.overflowSeq !== null && lastDirSeq < invalidation.overflowSeq
        ? invalidation.overflowSeq
        : 0;
    const requiredSeq = Math.max(dirInvalidation?.seq ?? 0, overflowSeq);
    if (requiredSeq <= 0 || requiredSeq <= lastDirSeq) {
      return;
    }
    const activeRefresh = inFlightRefreshRef.current;
    if (
      activeRefresh &&
      activeRefresh.sessionKey === sessionKey &&
      activeRefresh.path === listing.path &&
      requiredSeq <= activeRefresh.coveredSeq
    ) {
      return;
    }
    let active = true;
    void Promise.resolve().then(() => {
      if (active && mounted.current) {
        triggerCoalescedRefresh(sftp, listing.path, requiredSeq);
      }
    });
    return () => {
      active = false;
    };
  }, [
    connected,
    listing,
    listingMatchesCurrentSftp,
    ownsConnection,
    registry.confirmedSaveRevision,
    sftp,
    triggerCoalescedRefresh,
    visible,
  ]);

  useEffect(() => {
    let shouldClearStrip = false;
    if (!connected) {
      trackedTransferIdsBySessionRef.current.clear();
      transferSpeedSampleRef.current.clear();
      lastSftpSessionKeyRef.current = null;
      if (recentTerminalStripRef.current !== null) {
        shouldClearStrip = true;
      }
    } else if (sftp) {
      const liveKey = transferSessionKey(sftp);
      lastSftpSessionKeyRef.current = liveKey;
      for (const key of Array.from(trackedTransferIdsBySessionRef.current.keys())) {
        if (key !== liveKey) {
          trackedTransferIdsBySessionRef.current.delete(key);
        }
      }
      if (
        recentTerminalStripRef.current &&
        jobSessionKey(recentTerminalStripRef.current.job) !== liveKey
      ) {
        shouldClearStrip = true;
      }
    } else if (lastSftpSessionKeyRef.current !== null) {
      const retiredKey = lastSftpSessionKeyRef.current;
      trackedTransferIdsBySessionRef.current.delete(retiredKey);
      lastSftpSessionKeyRef.current = null;
      if (
        recentTerminalStripRef.current &&
        jobSessionKey(recentTerminalStripRef.current.job) === retiredKey
      ) {
        shouldClearStrip = true;
      }
    }
    if (!shouldClearStrip) return;
    recentTerminalStripRef.current = null;
    if (recentTerminalTimerRef.current !== null) {
      window.clearTimeout(recentTerminalTimerRef.current);
      recentTerminalTimerRef.current = null;
    }
    let active = true;
    void Promise.resolve().then(() => {
      if (active && mounted.current) {
        setRecentTerminalStrip(null);
      }
    });
    return () => {
      active = false;
    };
  }, [host.id, connected, sftp]);

  const visibleRecentTerminalStrip =
    recentTerminalStrip &&
    connected &&
    recentTerminalStrip.job.hostId === host.id &&
    (!sftp ||
      (recentTerminalStrip.job.hostSessionId === sftp.hostSessionId &&
        recentTerminalStrip.job.sftpSessionId === sftp.id))
      ? recentTerminalStrip
      : null;

  const dismissRecentTerminalStrip = useCallback(() => {
    if (recentTerminalTimerRef.current !== null) {
      window.clearTimeout(recentTerminalTimerRef.current);
      recentTerminalTimerRef.current = null;
    }
    recentTerminalStripRef.current = null;
    setRecentTerminalStrip(null);
  }, []);

  useEffect(() => {
    if ((!visible && !legacyTransferActive) || !connected) return;
    let active = true;
    const poll = () => {
      void filesApi
        .transfers(host.id)
        .then((value) => {
          if (!active) return;
          ingestTransferSnapshot(value);
        })
        .catch(() => undefined);
    };
    poll();
    const timer = window.setInterval(poll, 500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [host.id, visible, legacyTransferActive, connected, ingestTransferSnapshot]);

  const {
    registerExternalEdit,
    unregisterExternalEdit,
    setExternalEditDirty,
  } = registry;

  useEffect(() => {
    registry.syncTransfers(transfers);
  }, [registry, transfers]);

  useEffect(() => {
    if (!editor) return;
    registerExternalEdit(
      { hostId: editor.hostId, hostSessionId: editor.hostSessionId, id: editor.sftpSessionId },
      editor.path,
      editor.id,
    );
    return () => {
      unregisterExternalEdit(editor.id);
    };
  }, [editor, registerExternalEdit, unregisterExternalEdit]);

  const handleExternalDirtyChange = useCallback(
    (dirty: boolean) => {
      if (editor) {
        setExternalEditDirty(editor.id, dirty);
      }
    },
    [editor, setExternalEditDirty],
  );

  async function openEditor(entry: RemoteEntry) {
    if (entry.kind !== 'file' || editor || openingEditorGuard.current || registry.isCloseAdmissionFrozen()) return;
    const precheckSession = owner();
    const reservationId = registry.reserveExternalEdit(precheckSession, entry.path);
    if (!reservationId) {
      setError(
        registry.hasUnresolvedMutationFence(precheckSession, entry.path)
          ? `Cannot edit "${canonicalDisplayPath(entry.path)}": an unresolved remote mutation protection is still active on this host.`
          : 'This file already has an active editable Monaco session. Close or save it before opening the modal editor.',
      );
      return;
    }
    openingEditorGuard.current = true;
    setOpeningEditor(true);
    let session: SftpSessionInfo | null = null;
    let generation = approvalGeneration.current;
    let committed = false;
    let handedOffToAbandon = false;
    try {
      session = owner();
      generation = approvalGeneration.current;
      const document = await filesApi.openText(session, entry.path);
      if (
        mounted.current &&
        visibleNow.current &&
        !registry.isCloseAdmissionFrozen() &&
        isCurrent(session, generation) &&
        document.hostId === session.hostId &&
        document.hostSessionId === session.hostSessionId &&
        document.sftpSessionId === session.id &&
        registry.commitExternalEdit(reservationId, document.id)
      ) {
        committed = true;
        setEditor(document);
        onTextEditorOpenChange?.(true);
        onExitEditorFocus?.();
      } else {
        handedOffToAbandon = true;
        registry.abandonExternalEdit(reservationId, document);
      }
    } catch (reason) {
      if (mounted.current && session && isCurrent(session, generation)) {
        setError(applicationError(reason).message);
      }
    } finally {
      if (!committed && !handedOffToAbandon) {
        registry.releaseExternalEdit(reservationId);
      }
      openingEditorGuard.current = false;
      if (mounted.current) setOpeningEditor(false);
    }
  }

  async function viewReadOnly(entry: RemoteEntry) {
    if (entry.kind !== 'file' || editor || !sftp || !connected || !ownsConnection || stale) return;
    setError(null);
    setBlockedByMonacoEditor(false);
    if (editorHoisted) {
      if (onRevealEditor?.() === false) return;
    } else {
      updateViewerOpen(true);
    }
    await registry.openDocument(sftp, entry.path);
  }

  async function openInMonaco(
    entry: RemoteEntry,
    options?: { onFilePolicyError?: (message: string) => void },
  ) {
    if (entry.kind !== 'file' || editor || !sftp || !connected || !ownsConnection || stale) return;
    setError(null);
    setBlockedByMonacoEditor(false);
    setBinaryOpenPrompt(null);
    if (editorHoisted) {
      if (onRevealEditor?.() === false) return;
    } else {
      updateViewerOpen(true);
    }
    await registry.openEditableDocument(sftp, entry.path, options);
  }

  async function openInDetachedMonaco(
    entry: RemoteEntry,
    options?: { onFilePolicyError?: (message: string) => void },
  ) {
    if (entry.kind !== 'file' || editor || !sftp || !connected || !ownsConnection || stale) return;
    setError(null);
    setBlockedByMonacoEditor(false);
    setBinaryOpenPrompt(null);
    const opened = await registry.openEditableDocument(sftp, entry.path, options);
    if (!opened) return;
    if (onOpenInDetachedEditor) {
      const detached = await onOpenInDetachedEditor();
      if (detached) return;
    }
    if (editorHoisted) {
      onRevealEditor?.();
    } else {
      updateViewerOpen(true);
    }
  }

  function handleEntryDoubleClick(entry: RemoteEntry) {
    if (entry.kind === 'directory' && sftp) {
      setRowContextMenu(null);
      void loadDirectory(sftp, entry.path);
      return;
    }
    if (entry.kind !== 'file' || !sftp || !canMutate || editor) return;
    setRowContextMenu(null);
    const oversized = entry.sizeBytes != null && BigInt(entry.sizeBytes) > MAX_REMOTE_EDITOR_BYTES;
    const likelyBinary = hasBinaryExtension(entry.name);
    if (oversized || likelyBinary) {
      setBinaryOpenPrompt({
        entry,
        reason: oversized
          ? `"${entry.displayName}" exceeds the 1 MiB inline editor limit.`
          : `"${entry.displayName}" appears to be a binary or archive file.`,
        allowTryText: !oversized,
      });
      return;
    }
    void openInDetachedMonaco(entry, {
      onFilePolicyError: (message) => {
        registry.clearHostError(host.id);
        setBinaryOpenPrompt({
          entry,
          reason:
            message || `"${entry.displayName}" cannot be opened in the inline text editor.`,
          allowTryText: false,
        });
      },
    });
  }

  const currentPath = listing?.path ?? null;
  const parentPath = currentPath ? parentRemotePath(currentPath) : null;
  const breadcrumbs = useMemo(
    () => (currentPath ? buildRemoteBreadcrumbs(currentPath) : []),
    [currentPath],
  );
  const canGoBack = !!sftp && historyIndex > 0;
  const canGoForward = !!sftp && historyIndex >= 0 && historyIndex < history.length - 1;
  const canGoParent = !!sftp && !!parentPath && !loading;
  const canRefresh = !!sftp && !!listing && !loading;

  function visitHistory(index: number) {
    const target = historyRef.current[index];
    if (!sftp || !connected || !ownsConnection || !target) return;
    void loadDirectory(sftp, target, { type: 'history', targetIndex: index });
  }

  function up() {
    if (!listing || !sftp || loading) return;
    const target = parentRemotePath(listing.path);
    if (!target) return;
    void loadDirectory(sftp, target);
  }

  const refreshCurrentDirectory = useCallback(() => {
    const activeSftp = activeSession.current ?? sftp;
    const targetPath = listingPathRef.current ?? listing?.path ?? null;
    if (!activeSftp || !targetPath || loading) return;
    void loadDirectory(activeSftp, targetPath, { type: 'refresh-preserve' });
  }, [listing?.path, loadDirectory, loading, sftp]);

  useEffect(() => {
    if (!visible || !sftp || editor) return;
    const handleWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!isSftpRefreshShortcut(event)) return;
      if (document.querySelector('dialog[open]')) return;
      event.preventDefault();
      if (event.repeat) return;
      refreshCurrentDirectory();
    };
    window.addEventListener('keydown', handleWindowKeyDown);
    return () => {
      window.removeEventListener('keydown', handleWindowKeyDown);
    };
  }, [editor, refreshCurrentDirectory, sftp, visible]);

  function handleWorkspaceKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (editor || !sftp) return;
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      target.closest(
        'input, textarea, select, [contenteditable="true"], .monaco-editor, .readonly-editor-panel',
      )
    ) {
      return;
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      if (event.key === 'ArrowLeft') {
        if (canGoBack) {
          event.preventDefault();
          visitHistory(historyIndex - 1);
        }
      } else if (event.key === 'ArrowRight') {
        if (canGoForward) {
          event.preventDefault();
          visitHistory(historyIndex + 1);
        }
      } else if (event.key === 'ArrowUp') {
        if (canGoParent) {
          event.preventDefault();
          up();
        }
      }
    }
  }

  const hostTabs = registry.documents.filter((doc) => doc.hostId === host.id);
  const hostPending = registry.pendingOpens.filter((item) => item.hostId === host.id);
  const hostViewerError = registry.errorsByHost[host.id] ?? null;
  const activeHostTab =
    hostTabs.find((doc) => doc.id === registry.activeByHost[host.id]) ?? hostTabs[0] ?? null;
  const availableViewerFiles = useMemo(
    () =>
      (listing?.entries ?? [])
        .filter((entry) => entry.kind === 'file')
        .map((entry) => ({
          name: entry.name,
          displayName: entry.displayName,
          path: entry.path,
          sizeBytes: entry.sizeBytes,
        })),
    [listing],
  );
  const showReadOnlyViewer =
    !editorHoisted &&
    !compact &&
    !editor &&
    viewerOpen &&
    (hostTabs.length > 0 || hostPending.length > 0 || hostViewerError !== null);
  const viewerFocusedNow = showReadOnlyViewer && hostTabs.length > 0 && editorFocused;
  const showTransfersQueue = transfers.length > 0 && (!viewerFocusedNow || focusTransfersExpanded);
  const displayedError = error ?? coordinator.sftpError;

  useEffect(() => {
    onDirectorySnapshotChange?.({
      currentPath,
      files: availableViewerFiles,
    });
  }, [availableViewerFiles, currentPath, onDirectorySnapshotChange]);

  useEffect(() => {
    onTransfersCountChange?.(transfers.length);
  }, [onTransfersCountChange, transfers.length]);

  const hasBreadcrumbs = Boolean(listing && breadcrumbs.length > 0 && !showReadOnlyViewer);
  const hasNotices = Boolean(
    !connected ||
      ((stale || (!!listing && !ownsConnection)) && connected) ||
      displayedError ||
      refreshError ||
      auditWarning ||
      binaryOpenPrompt ||
      createdFileNotice ||
      copyStatus,
  );
  const copyTargetPath = selectedEntries.length === 1 ? selectedEntries[0]!.path : currentPath;
  const canCopyRemotePath = Boolean(
    copyTargetPath && listing && sftp && connected && ownsConnection && !stale,
  );

  const {
    density,
    actionsMenuOpen,
    actionsMenuLayout,
    setActionsMenuHostId,
    closeActionsMenu,
    shouldCollapseCrumbs,
    rootCrumb,
    collapsedCrumbs,
    visibleTailCrumbs,
    handleCopyRemotePath,
  } = useFilesLayoutAndMenus({
    hostId: host.id,
    compact,
    visible,
    showReadOnlyViewer,
    hasBreadcrumbs,
    breadcrumbs,
    hasNotices,
    displayedError,
    refreshError,
    copyStatus,
    copyTargetPath,
    canCopyRemotePath,
    breadcrumbMenuOpen,
    setBreadcrumbMenuOpen,
    setCopyStatus,
    mounted,
    workspaceRef,
    controlsRef,
    breadcrumbNavRef,
    breadcrumbOverflowRef,
    breadcrumbMenuRef,
    breadcrumbMenuFocusTargetRef,
    actionsOverflowRef,
    actionsTriggerRef,
    actionsMenuRef,
    actionsMenuFocusTargetRef,
    copyStatusTimerRef,
  });

  const activeRowContextMenu =
    visible && rowContextMenu && rowContextMenu.path === currentPath ? rowContextMenu : null;
  const activeEmptyContextMenu =
    visible && emptyContextMenu && emptyContextMenu.path === currentPath ? emptyContextMenu : null;
  const hasActiveTransfer = transfers.some((job) => isActiveTransferState(job.state));

  useFilesFollowAndDragDrop({
    hostId: host.id,
    sftp,
    connected,
    ownsConnection,
    stale,
    visible,
    loading,
    filesGuardActive,
    properties,
    editor,
    binaryOpenPrompt,
    activeRowContextMenu,
    activeEmptyContextMenu,
    breadcrumbMenuOpen,
    actionsMenuOpen,
    dragHoverCount,
    hasActiveTransfer,
    followTerminalFolder,
    terminalCwd,
    conflictPolicy,
    mounted,
    visibleNow,
    activeSession,
    approvalGeneration,
    listingPathRef,
    workspaceRef,
    followDebounceTimerRef,
    followNegativeCacheRef,
    loadDirectory,
    setRowContextMenu,
    setEmptyContextMenu,
    setDragHoverCount,
    setError,
    isCurrent,
    beginPlanningFileOp,
    endPlanningFileOp,
    runOrPublishTransferPlan,
  });

  const singleSelectedEntry = selectedEntries.length === 1 ? selectedEntries[0]! : null;
  const singleSelectedFile =
    singleSelectedEntry && singleSelectedEntry.kind === 'file' ? singleSelectedEntry : null;
  const canInspectSelectedProperties = Boolean(
    singleSelectedEntry && sftp && connected && ownsConnection && !stale,
  );

  const workspaceClassName = [
    'files-workspace',
    compact ? 'files-workspace--compact' : '',
    showReadOnlyViewer ? 'files-workspace--viewer' : '',
    density.narrow ? 'files-workspace--narrow' : '',
    density.veryNarrow ? 'files-workspace--very-narrow' : '',
    density.short ? 'files-workspace--short' : '',
    density.veryShort ? 'files-workspace--very-short' : '',
    density.hideSecondaryColumns ? 'files-workspace--condensed-cols' : '',
    density.consolidateActions ? 'files-workspace--consolidated' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const openPolicyErrorPrompt = (target: RemoteEntry) => ({
    onFilePolicyError: (message: string) => {
      registry.clearHostError(host.id);
      setBinaryOpenPrompt({
        entry: target,
        reason:
          message || `"${target.displayName}" cannot be opened in the inline text editor.`,
        allowTryText: false,
      });
    },
  });

  return (
    <section
      ref={workspaceRef}
      className={workspaceClassName}
      aria-label={`Files on ${host.displayName}`}
      hidden={!visible}
      onKeyDown={handleWorkspaceKeyDown}
    >
      {!viewerFocusedNow && (
        <div
          ref={controlsRef}
          className={`files-controls ${showReadOnlyViewer ? 'files-controls--viewer' : ''}`}
        >
          <header className="files-heading">
            <div className="files-heading-title">
              {!density.compactHeading && <div className="eyebrow">SFTP WORKSPACE</div>}
              <h1 title={`${host.displayName} files`}>{host.displayName} files</h1>
            </div>
            {showReadOnlyViewer && currentPath && (
              <span className="files-viewer-path mono" title={currentPath}>
                {currentPath}
              </span>
            )}
            <div className="files-heading-meta">
              <div className="files-session">
                {sftp
                  ? `SFTP v${sftp.protocolVersion}`
                  : connected
                    ? coordinator.opening
                      ? 'Opening SFTP…'
                      : 'SFTP unavailable'
                    : 'Disconnected'}
              </div>
              {compact && onShowFull && (
                <Button
                  aria-label={editorHoisted ? 'Maximize Files' : 'Open full Files view'}
                  title={editorHoisted ? 'Maximize Files' : 'Open full Files view'}
                  onClick={() => {
                    setActionsMenuHostId(null);
                    onShowFull();
                  }}
                >
                  {editorHoisted
                    ? density.veryNarrow
                      ? 'Maximize'
                      : 'Maximize Files'
                    : 'Open full Files view'}
                </Button>
              )}
            </div>
          </header>
          {hasNotices && (
            <FilesWorkspaceNotices
              noticesMaxHeightPx={density.noticesMaxHeightPx}
              connected={connected}
              listing={listing}
              stale={stale}
              ownsConnection={ownsConnection}
              sftp={sftp}
              coordinatorOpening={coordinator.opening}
              coordinatorSftpError={coordinator.sftpError}
              displayedError={displayedError}
              blockedByMonacoEditor={blockedByMonacoEditor}
              hasEditor={!!editor}
              editorHoisted={editorHoisted}
              canMutate={canMutate}
              refreshError={refreshError}
              auditWarning={auditWarning}
              binaryOpenPrompt={binaryOpenPrompt}
              copyStatus={copyStatus}
              createdFileNotice={createdFileNotice}
              onShowOverview={onShowOverview}
              onRetryOpenSftp={coordinator.retryOpen}
              onRevealEditor={() => {
                if (editorHoisted) {
                  onRevealEditor?.();
                } else {
                  updateViewerOpen(true);
                }
              }}
              onDismissError={() => {
                setError(null);
                setBlockedByMonacoEditor(false);
                coordinator.clearError();
              }}
              onRetryRefresh={(path) => {
                if (sftp) triggerCoalescedRefresh(sftp, path, 0, { force: true });
              }}
              onDismissRefreshError={() => setRefreshError(null)}
              onDismissAuditWarning={() => setAuditWarningState(null)}
              onDownloadBinaryPrompt={(target) => {
                void download([target.path]);
              }}
              onTryTextBinaryPrompt={(target) => {
                void openInDetachedMonaco(target, openPolicyErrorPrompt(target));
              }}
              onDismissBinaryPrompt={() => setBinaryOpenPrompt(null)}
              onDismissCopyStatus={() => setCopyStatus(null)}
              onOpenCreatedFile={(matching) => {
                void openInDetachedMonaco(matching);
              }}
              onDismissCreatedFile={() => setCreatedFileNotice(null)}
            />
          )}
          {!showReadOnlyViewer && (
            <FilesWorkspaceToolbar
              host={host}
              sftp={sftp}
              listing={listing}
              compact={compact}
              editorHoisted={editorHoisted}
              hasEditor={!!editor}
              openingEditor={openingEditor}
              loading={loading}
              canMutate={canMutate}
              canGoBack={canGoBack}
              canGoForward={canGoForward}
              canGoParent={canGoParent}
              canRefresh={canRefresh}
              parentPath={parentPath}
              address={address}
              historyIndex={historyIndex}
              copyTargetPath={copyTargetPath}
              canCopyRemotePath={canCopyRemotePath}
              followTerminalFolder={followTerminalFolder}
              onToggleFollowTerminalFolder={onToggleFollowTerminalFolder}
              density={density}
              breadcrumbs={breadcrumbs}
              shouldCollapseCrumbs={shouldCollapseCrumbs}
              rootCrumb={rootCrumb}
              collapsedCrumbs={collapsedCrumbs}
              visibleTailCrumbs={visibleTailCrumbs}
              breadcrumbMenuOpen={breadcrumbMenuOpen}
              setBreadcrumbMenuOpen={setBreadcrumbMenuOpen}
              breadcrumbNavRef={breadcrumbNavRef}
              breadcrumbOverflowRef={breadcrumbOverflowRef}
              breadcrumbTriggerRef={breadcrumbTriggerRef}
              breadcrumbMenuRef={breadcrumbMenuRef}
              breadcrumbMenuFocusTargetRef={breadcrumbMenuFocusTargetRef}
              actionsMenuOpen={actionsMenuOpen}
              actionsMenuId={actionsMenuId}
              actionsMenuLayout={actionsMenuLayout}
              setActionsMenuHostId={setActionsMenuHostId}
              actionsOverflowRef={actionsOverflowRef}
              actionsTriggerRef={actionsTriggerRef}
              actionsMenuRef={actionsMenuRef}
              actionsMenuFocusTargetRef={actionsMenuFocusTargetRef}
              closeActionsMenu={closeActionsMenu}
              selectedEntries={selectedEntries}
              singleSelectedEntry={singleSelectedEntry}
              singleSelectedFile={singleSelectedFile}
              canInspectSelectedProperties={canInspectSelectedProperties}
              conflictPolicy={conflictPolicy}
              setConflictPolicy={setConflictPolicy}
              filter={filter}
              setFilter={setFilter}
              filterOpen={filterOpen}
              setFilterOpen={setFilterOpen}
              showHidden={showHidden}
              setShowHidden={setShowHidden}
              showReadOnlyViewer={showReadOnlyViewer}
              hostTabsCount={hostTabs.length}
              hostPendingCount={hostPending.length}
              onSetAddress={setAddress}
              onVisitHistory={visitHistory}
              onUp={up}
              onRefresh={refreshCurrentDirectory}
              onLoadDirectory={(session, path) => {
                void loadDirectory(session, path);
              }}
              onCopyRemotePath={() => {
                void handleCopyRemotePath();
              }}
              onUpload={() => {
                void upload();
              }}
              onUploadFolder={() => {
                void uploadFolder();
              }}
              onDownload={() => {
                void download();
              }}
              onViewReadOnly={(entry) => {
                void viewReadOnly(entry);
              }}
              onOpenInMonaco={(entry) => {
                void openInMonaco(entry);
              }}
              onOpenLegacyEditor={(entry) => {
                void openEditor(entry);
              }}
              onOpenEntryDialog={openEntryDialog}
              onPrepareDelete={() => {
                void prepareDelete();
              }}
              onShowProperties={(entry) => {
                void showProperties(entry);
              }}
              onOpenViewer={() => updateViewerOpen(true)}
            />
          )}
        </div>
      )}
      {editor && !editorHoisted ? (
        <RemoteTextEditor
          initial={editor}
          host={host}
          session={sftp}
          connected={connected}
          visible={visible}
          transfers={transfers}
          onDirtyChange={handleExternalDirtyChange}
          onTransferActiveChange={setLegacyTransferActive}
          onDocumentChange={(nextDocument) => setEditor(nextDocument)}
          onClose={() => {
            setEditor(null);
            onTextEditorOpenChange?.(false);
          }}
          onModalGuardChange={handleLegacyEditorGuardChange}
        />
      ) : showReadOnlyViewer ? (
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
                updateViewerOpen(false);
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
                updateViewerOpen(false);
              }
            }
          }}
          onCloseAllHostTabs={() => {
            if (registry.closeHostDocuments(host.id)) {
              registry.clearHostError(host.id);
              onExitEditorFocus?.();
              if (hostPending.length === 0) {
                updateViewerOpen(false);
              }
            }
          }}
          onConfirmForceCloseHostTabs={() => {
            if (registry.closeHostDocuments(host.id, { confirmDiscard: true })) {
              registry.clearHostError(host.id);
              onExitEditorFocus?.();
              if (hostPending.length === 0) {
                updateViewerOpen(false);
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
              updateViewerOpen(false);
            }
          }}
          onDismissAuditWarning={registry.dismissAuditWarning}
          onBrowseFiles={() => {
            updateViewerOpen(false);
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
          onToggleTransfers={() => setFocusTransfersExpanded((current) => !current)}
          historyVersions={activeHostTab ? registry.getDocumentHistory(activeHostTab.id) : []}
          historyBudget={registry.getHistoryBudgetStats()}
          onRestoreHistoryVersion={(documentId, versionId, options) =>
            registry.restoreHistoryVersion(documentId, versionId, options)
          }
        />
      ) : (
        <FilesDirectoryTable
          workspaceRef={workspaceRef}
          loading={loading}
          listing={listing}
          entries={entries}
          parentPath={parentPath}
          currentPath={currentPath}
          sftp={sftp}
          stale={stale}
          compact={compact}
          editorHoisted={editorHoisted}
          hasEditor={!!editor}
          canMutate={canMutate}
          sort={sort}
          descending={descending}
          selected={selected}
          rowContextMenu={rowContextMenu}
          emptyContextMenu={emptyContextMenu}
          onSetSort={(nextSort, nextDescending) => {
            setSort(nextSort);
            setDescending(nextDescending);
          }}
          onUp={up}
          onToggleEntry={toggle}
          onSetSelected={setSelected}
          onEntryDoubleClick={handleEntryDoubleClick}
          onSetRowContextMenu={setRowContextMenu}
          onSetEmptyContextMenu={setEmptyContextMenu}
          onViewReadOnly={(entry) => {
            void viewReadOnly(entry);
          }}
          onOpenInMonaco={(entry) => {
            void openInMonaco(entry);
          }}
          onShowProperties={(entry) => {
            void showProperties(entry);
          }}
        />
      )}
      {compact && (
        <FilesTransferStrip
          transfers={transfers}
          recentTerminalStrip={visibleRecentTerminalStrip}
          transferSpeeds={transferSpeeds}
          sftp={sftp}
          onDismissRecentTerminal={dismissRecentTerminalStrip}
        />
      )}
      <FilesTransferQueue
        hidden={compact || !showTransfersQueue}
        transfers={transfers}
        sftp={sftp}
        onRetry={(job) => {
          void retry(job);
        }}
      />
      {editor && editorHoisted && (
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
              onDirtyChange={handleExternalDirtyChange}
              onTransferActiveChange={setLegacyTransferActive}
              onDocumentChange={(nextDocument) => setEditor(nextDocument)}
              onClose={() => {
                setEditor(null);
                onTextEditorOpenChange?.(false);
              }}
              onModalGuardChange={handleLegacyEditorGuardChange}
            />
          </div>
        </div>
      )}
      {visible && dialog && (
        <EntryDialogModal
          dialog={dialog}
          connected={connected}
          canMutate={canMutate}
          onChangeValue={setDialog}
          onClose={closeEntryDialog}
          onSubmit={() => {
            void prepareEntryDialog();
          }}
        />
      )}
      {visible && liveApproval && (
        <FileApprovalModal
          hostDisplayName={host.displayName}
          liveApproval={liveApproval}
          conflictPolicy={conflictPolicy}
          replanningConflict={replanningConflict}
          onReplanConflictPolicy={(nextPolicy) => {
            void replanConflictPolicy(nextPolicy);
          }}
          onDiscard={() => {
            void discardPlans();
          }}
          onExecute={() => {
            void executePlans();
          }}
        />
      )}
      {activeRowContextMenu && (
        <FilesRowContextMenu
          menu={activeRowContextMenu}
          canMutate={canMutate}
          hasEditor={!!editor}
          hasSftp={!!sftp}
          selected={selected}
          selectedEntries={selectedEntries}
          onClose={() => setRowContextMenu(null)}
          onEditDetached={(target) => {
            void openInDetachedMonaco(target, openPolicyErrorPrompt(target));
          }}
          onEditDocked={(target) => {
            void openInMonaco(target, openPolicyErrorPrompt(target));
          }}
          onViewReadOnly={(target) => {
            void viewReadOnly(target);
          }}
          onDownload={(paths) => {
            void download(paths);
          }}
          onOpenEntryDialog={openEntryDialog}
          onOpenDirectory={(path) => {
            if (sftp) void loadDirectory(sftp, path);
          }}
          onPrepareDelete={(targets) => {
            void prepareDelete(targets);
          }}
          onShowProperties={(target) => {
            void showProperties(target);
          }}
          onCopyPath={(path) => {
            void handleCopyRemotePath(path);
          }}
        />
      )}
      {activeEmptyContextMenu && (
        <FilesEmptyContextMenu
          menu={activeEmptyContextMenu}
          canRefresh={canRefresh}
          canMutate={canMutate}
          canCopyRemotePath={canCopyRemotePath}
          currentPath={currentPath}
          onClose={() => setEmptyContextMenu(null)}
          onRefresh={refreshCurrentDirectory}
          onUpload={() => {
            void upload();
          }}
          onUploadFolder={() => {
            void uploadFolder();
          }}
          onOpenEntryDialog={openEntryDialog}
          onCopyPath={(path) => {
            void handleCopyRemotePath(path);
          }}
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
          onToggleBit={togglePermissionBit}
          onOctalChange={handlePermissionOctalChange}
          onApply={() => {
            void applyPermissions();
          }}
          onClose={closePropertiesModal}
        />
      )}
    </section>
  );
}
