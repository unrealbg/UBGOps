import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import type {
  AppError,
  ConflictPolicy,
  FileOperationPlan,
  Host,
  RemoteEntry,
  RemoteTextDocument,
  SftpSessionInfo,
  TransferJob,
} from '@ubgops/protocol';
import { Button, Modal, Notice, Spinner } from '@ubgops/ui';
import { applicationError, filesApi } from '../../api/client';
import { isSftpRefreshShortcut } from '../../browserNavigationGuard';
import { useHostSession } from '../../api/queries';
import { Icon } from '../../components/Icon';
import { FileTypeIcon, hasBinaryExtension } from '../../components/FileTypeIcon';
import { bytesPerSecond } from '../overview/format';
import {
  buildRemoteBreadcrumbs,
  formatOctalMode,
  formatRemotePermissions,
  normalizeRemotePath,
  parentRemotePath,
  parseRemotePermissionsMode,
  parseUserOctalModeInput,
  resolveTildeRemotePath,
} from './remotePath';
import type { TerminalCwdSignal } from '../terminal/terminalCwd';
import {
  OVERFLOW_MENU_MAX_HEIGHT_PX,
  buildRenameDestinationPath,
  computeFilesWorkspaceDensity,
  computeOverflowMenuLayout,
  computeVisibleBreadcrumbs,
  evaluateFileMutationProtection,
  hasUnsafeClipboardPathChars,
  normalizeRemotePathForMatch,
  type FileMutationTarget,
  type OverflowMenuLayout,
} from './filesWorkspaceSync';
import { RemoteTextEditor } from './RemoteTextEditor';
import { ReadOnlyEditorPanel, type QuickOpenRemoteFile } from '../editor/ReadOnlyEditorPanel';
import { sameSftpSession, useHostSftpSession, type HostSftpCoordinatorState } from '../workspace/useHostSftpSession';
import { canonicalDisplayPath } from '../editor/editorLifecycle';
import {
  ReadOnlyEditorProvider,
  useOptionalReadOnlyEditor,
  useReadOnlyEditor,
} from '../editor/ReadOnlyEditorRegistry';

type EntryDialog =
  | { type: 'mkdir'; value: string }
  | { type: 'createFile'; value: string }
  | { type: 'rename'; entry: RemoteEntry; value: string }
  | null;
type HeldTransferGrant =
  | { kind: 'upload'; grantId: string; remoteDirectory: string }
  | { kind: 'download'; grantId: string; remotePaths: string[] };
type Approval = {
  session: SftpSessionInfo;
  generation: number;
  plans: FileOperationPlan[];
  operation?: 'delete' | 'rename';
  protectedTargets?: readonly FileMutationTarget[];
  planTargets?: ReadonlyArray<{ plan: FileOperationPlan; target: FileMutationTarget }>;
  openDocumentWarnings?: readonly string[];
  heldGrant?: HeldTransferGrant;
};

const AUTO_TREE_MAX_FILES = 25;
const AUTO_TREE_MAX_BYTES = 50n * 1024n * 1024n;
const FOLLOW_TERMINAL_DEBOUNCE_MS = 300;
const FOLLOW_NEGATIVE_CACHE_TTL_MS = 30_000;
const FOLLOW_NEGATIVE_CACHE_CAP = 64;

function canAutoExecuteTransferPlan(plan: FileOperationPlan): boolean {
  if (plan.kind === 'uploadTree' || plan.kind === 'downloadTree') {
    const summary = plan.treeSummary;
    return (
      summary != null &&
      summary.conflictCount === 0 &&
      summary.totalFiles <= AUTO_TREE_MAX_FILES &&
      safeParseBigInt(summary.totalBytes) <= AUTO_TREE_MAX_BYTES &&
      !plan.items.some((item) => item.hasConflict === true)
    );
  }
  return (
    (plan.kind === 'upload' || plan.kind === 'download') &&
    plan.items.length > 0 &&
    plan.items.every((item) => item.action === 'createNew' && item.hasConflict === false)
  );
}

function isPointInsideRect(x: number, y: number, rect: DOMRect): boolean {
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

const MAX_REMOTE_EDITOR_BYTES = 1_048_576n;

const KNOWN_FILE_MUTATION_NON_EXECUTION_CODES = new Set<AppError['code']>([
  'conflict',
  'notFound',
  'validation',
  'policy',
  'filePolicy',
  'sftpDenied',
  'sftpUnavailable',
  'cancelled',
]);

function ownsPlan(session: SftpSessionInfo, plan: FileOperationPlan) {
  return session.hostId === plan.hostId && session.hostSessionId === plan.hostSessionId && session.id === plan.sftpSessionId;
}

export function FilesWorkspace(props: {
  host: Host;
  visible: boolean;
  onShowOverview: () => void;
  presentation?: 'full' | 'compact';
  editorFocused?: boolean;
  viewerOpen?: boolean;
  onViewerOpenChange?: (open: boolean) => void;
  onTextEditorOpenChange?: (open: boolean) => void;
  onToggleEditorFocus?: () => void;
  onExitEditorFocus?: () => void;
  onShowFull?: () => void;
  sftpCoordinator?: HostSftpCoordinatorState;
  editorHoisted?: boolean;
  onRevealEditor?: () => boolean | void;
  onOpenInDetachedEditor?: () => Promise<boolean> | boolean;
  onDirectorySnapshotChange?: (snapshot: { currentPath: string | null; files: QuickOpenRemoteFile[] }) => void;
  onTransfersCountChange?: (count: number) => void;
  onLegacyModalGuardChange?: (active: boolean) => void;
  followTerminalFolder?: boolean;
  onToggleFollowTerminalFolder?: () => void;
  terminalCwd?: TerminalCwdSignal | null;
}) {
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
}: {
  host: Host;
  visible: boolean;
  onShowOverview: () => void;
  presentation?: 'full' | 'compact';
  editorFocused?: boolean;
  viewerOpen?: boolean;
  onViewerOpenChange?: (open: boolean) => void;
  onTextEditorOpenChange?: (open: boolean) => void;
  onToggleEditorFocus?: () => void;
  onExitEditorFocus?: () => void;
  onShowFull?: () => void;
  sftpCoordinator?: HostSftpCoordinatorState;
  editorHoisted?: boolean;
  onRevealEditor?: () => boolean | void;
  onOpenInDetachedEditor?: () => Promise<boolean> | boolean;
  onDirectorySnapshotChange?: (snapshot: { currentPath: string | null; files: QuickOpenRemoteFile[] }) => void;
  onTransfersCountChange?: (count: number) => void;
  onLegacyModalGuardChange?: (active: boolean) => void;
  followTerminalFolder?: boolean;
  onToggleFollowTerminalFolder?: () => void;
  terminalCwd?: TerminalCwdSignal | null;
}) {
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
  const [listing, setListing] = useState<{
    hostId: string;
    hostSessionId: string;
    sftpSessionId: string;
    path: string;
    entries: RemoteEntry[];
    partial: boolean;
    entryCap: number;
  } | null>(null);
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
  const [sort, setSort] = useState<'name' | 'size' | 'modified'>('name');
  const [descending, setDescending] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [blockedByMonacoEditor, setBlockedByMonacoEditor] = useState(false);
  const [refreshError, setRefreshError] = useState<{ path: string; message: string } | null>(null);
  const [copyStatus, setCopyStatus] = useState<{ tone: 'neutral' | 'warning'; message: string } | null>(null);
  const [createdFileNotice, setCreatedFileNotice] = useState<{ path: string; name: string } | null>(null);
  const [dragHoverCount, setDragHoverCount] = useState<number | null>(null);
  const [replanningConflict, setReplanningConflict] = useState(false);
  const [binaryOpenPrompt, setBinaryOpenPrompt] = useState<{
    entry: RemoteEntry;
    reason: string;
    allowTryText: boolean;
  } | null>(null);
  const [rowContextMenu, setRowContextMenu] = useState<{
    x: number;
    y: number;
    path: string | null;
    entry: RemoteEntry;
  } | null>(null);
  const [emptyContextMenu, setEmptyContextMenu] = useState<{
    x: number;
    y: number;
    path: string | null;
  } | null>(null);
  const [breadcrumbMenuOpen, setBreadcrumbMenuOpen] = useState(false);
  const [breadcrumbWidth, setBreadcrumbWidth] = useState(0);
  const [panelSize, setPanelSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const [actionsMenuHostId, setActionsMenuHostId] = useState<string | null>(null);
  const [actionsMenuLayout, setActionsMenuLayout] = useState<OverflowMenuLayout>({
    placement: 'below',
    maxHeightPx: OVERFLOW_MENU_MAX_HEIGHT_PX,
  });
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
  const [recentTerminalStrip, setRecentTerminalStrip] = useState<{
    job: TransferJob;
    expiresAt: number;
  } | null>(null);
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
  useLayoutEffect(() => { visibleNow.current = visible; }, [visible]);
  const requestGeneration = useRef(0);
  const approvalGeneration = useRef(0);
  const activeSession = useRef<SftpSessionInfo | null>(null);
  const approvalRef = useRef<Approval | null>(null);
  const loadedSessionRef = useRef<SftpSessionInfo | null>(null);
  const listingPathRef = useRef<string | null>(null);
  const registryRef = useRef(registry);
  const confirmedSaveRevisionRef = useRef(registry.confirmedSaveRevision);
  const transfersRef = useRef<TransferJob[]>(transfers);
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
  const transferSpeedSampleRef = useRef<Map<string, { bytes: bigint; timeMs: number; bps: number }>>(new Map());
  const seenActiveTransferIdsRef = useRef<Set<string>>(new Set());
  const recentTerminalTimerRef = useRef<number | null>(null);
  const uploadRefreshBaselineInitializedRef = useRef(false);
  const autoRefreshedUploadJobIdsRef = useRef<Set<string>>(new Set());
  const pendingUploadRefreshDirsRef = useRef<Set<string>>(new Set());
  const uploadAutoRefreshTimerRef = useRef<number | null>(null);
  const followDebounceTimerRef = useRef<number | null>(null);
  const followNegativeCacheRef = useRef<{ sessionKey: string; entries: Map<string, number> } | null>(null);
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
    if (uploadAutoRefreshTimerRef.current !== null) {
      window.clearTimeout(uploadAutoRefreshTimerRef.current);
      uploadAutoRefreshTimerRef.current = null;
    }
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
  const liveApproval = connected && ownsConnection && approval && sftp && sameSftpSession(approval.session, sftp) ? approval : null;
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
    reportFilesGuardNow();
  }, [connectionOwner, reportFilesGuardNow]);

  function discardHeldGrant(session: SftpSessionInfo, heldGrant?: HeldTransferGrant) {
    if (!heldGrant) return;
    void filesApi.discardGrant(session, heldGrant.grantId).catch(() => undefined);
  }
  function clearApproval() {
    approvalRef.current = null;
    setApproval(null);
    setReplanningConflict(false);
    reportFilesGuardNow();
  }
  function isCurrent(session: SftpSessionInfo, generation: number) {
    return mounted.current && generation === approvalGeneration.current && !!activeSession.current && sameSftpSession(session, activeSession.current);
  }
  function discardStale(session: SftpSessionInfo, plans: FileOperationPlan[]) {
    void Promise.allSettled(plans.filter((plan) => ownsPlan(session, plan)).map((plan) => filesApi.discardPlan(session, plan.id)));
  }
  function publishPlans(
    session: SftpSessionInfo,
    generation: number,
    plans: FileOperationPlan[],
    meta?: {
      operation?: 'delete' | 'rename';
      protectedTargets?: readonly FileMutationTarget[];
      planTargets?: ReadonlyArray<{ plan: FileOperationPlan; target: FileMutationTarget }>;
      openDocumentWarnings?: readonly string[];
      heldGrant?: HeldTransferGrant;
    },
  ) {
    if (!isCurrent(session, generation) || plans.some((plan) => !ownsPlan(session, plan))) {
      discardStale(session, plans);
      discardHeldGrant(session, meta?.heldGrant);
      return;
    }
    if (approvalRef.current) {
      discardStale(approvalRef.current.session, approvalRef.current.plans);
      discardHeldGrant(approvalRef.current.session, approvalRef.current.heldGrant);
    }
    const next: Approval = {
      session,
      generation,
      plans,
      ...(meta?.operation ? { operation: meta.operation } : {}),
      ...(meta?.protectedTargets ? { protectedTargets: meta.protectedTargets } : {}),
      ...(meta?.planTargets ? { planTargets: meta.planTargets } : {}),
      ...(meta?.openDocumentWarnings?.length ? { openDocumentWarnings: meta.openDocumentWarnings } : {}),
      ...(meta?.heldGrant ? { heldGrant: meta.heldGrant } : {}),
    };
    approvalRef.current = next;
    reportFilesGuardNow(true);
    setApproval(next);
  }
  const scheduleUploadDirectoryRefresh = useCallback((remoteDir: string) => {
    const normalized = normalizeRemoteDirPath(remoteDir);
    if (!normalized) return;
    pendingUploadRefreshDirsRef.current.add(normalized);
    if (uploadAutoRefreshTimerRef.current !== null) {
      window.clearTimeout(uploadAutoRefreshTimerRef.current);
    }
    uploadAutoRefreshTimerRef.current = window.setTimeout(() => {
      uploadAutoRefreshTimerRef.current = null;
      const pendingDirs = new Set(pendingUploadRefreshDirsRef.current);
      pendingUploadRefreshDirsRef.current.clear();
      const activeSftp = activeSession.current;
      const activeDir = listingPathRef.current;
      if (
        mounted.current &&
        visibleNow.current &&
        activeSftp &&
        activeDir &&
        pendingDirs.has(normalizeRemoteDirPath(activeDir))
      ) {
        triggerCoalescedRefreshRef.current(activeSftp, activeDir, 0, { force: true });
      }
    }, 120);
  }, []);

  const ingestTransferSnapshot = useCallback(
    (value: TransferJob[]) => {
      const nowMs = Date.now();
      const nextSpeeds: Record<string, number> = {};
      const nextActiveIds = new Set<string>();
      let newlyTerminated: TransferJob | null = null;
      const baselineReady = uploadRefreshBaselineInitializedRef.current;
      if (!baselineReady) {
        uploadRefreshBaselineInitializedRef.current = true;
      }
      for (const job of value) {
        if (isActiveTransferState(job.state)) {
          nextActiveIds.add(job.id);
          seenActiveTransferIdsRef.current.add(job.id);
          const currBytes = safeParseBigInt(job.confirmedBytes);
          const prev = transferSpeedSampleRef.current.get(job.id);
          if (prev && nowMs > prev.timeMs && currBytes >= prev.bytes) {
            const deltaBytes = Number(currBytes - prev.bytes);
            const deltaSec = (nowMs - prev.timeMs) / 1000;
            const instant = deltaSec > 0 ? deltaBytes / deltaSec : prev.bps;
            const bps = prev.bps > 0 ? prev.bps * 0.6 + instant * 0.4 : instant;
            transferSpeedSampleRef.current.set(job.id, { bytes: currBytes, timeMs: nowMs, bps });
            if (bps > 0) nextSpeeds[job.id] = bps;
          } else {
            transferSpeedSampleRef.current.set(job.id, {
              bytes: currBytes,
              timeMs: nowMs,
              bps: prev?.bps ?? 0,
            });
            if (prev && prev.bps > 0) nextSpeeds[job.id] = prev.bps;
          }
        } else {
          transferSpeedSampleRef.current.delete(job.id);
          if (seenActiveTransferIdsRef.current.has(job.id)) {
            seenActiveTransferIdsRef.current.delete(job.id);
            newlyTerminated = job;
          }
          if (job.direction === 'upload' && job.state === 'completed') {
            if (!baselineReady) {
              autoRefreshedUploadJobIdsRef.current.add(job.id);
            } else if (!autoRefreshedUploadJobIdsRef.current.has(job.id)) {
              autoRefreshedUploadJobIdsRef.current.add(job.id);
              const parentDir = parentRemotePath(job.destinationDisplay);
              const activeDir = listingPathRef.current;
              if (
                activeDir &&
                ((parentDir &&
                  normalizeRemoteDirPath(parentDir) === normalizeRemoteDirPath(activeDir)) ||
                  normalizeRemoteDirPath(job.destinationDisplay) === normalizeRemoteDirPath(activeDir))
              ) {
                scheduleUploadDirectoryRefresh(activeDir);
              }
            }
          }
        }
      }
      // Prune speed cache entries no longer present in value.
      for (const cachedId of Array.from(transferSpeedSampleRef.current.keys())) {
        if (!nextActiveIds.has(cachedId)) {
          transferSpeedSampleRef.current.delete(cachedId);
        }
      }
      transfersRef.current = value;
      setTransfers(value);
      setTransferSpeeds(nextSpeeds);
      if (newlyTerminated) {
        const ttlMs =
          newlyTerminated.state === 'failed' || newlyTerminated.state === 'outcomeUnknown'
            ? 8_000
            : 4_000;
        const expiresAt = nowMs + ttlMs;
        setRecentTerminalStrip({ job: newlyTerminated, expiresAt });
        if (recentTerminalTimerRef.current !== null) {
          window.clearTimeout(recentTerminalTimerRef.current);
        }
        recentTerminalTimerRef.current = window.setTimeout(() => {
          recentTerminalTimerRef.current = null;
          setRecentTerminalStrip((current) =>
            current && current.expiresAt <= Date.now() ? null : current,
          );
        }, ttlMs);
      }
    },
    [scheduleUploadDirectoryRefresh],
  );

  async function runOrPublishTransferPlan(
    session: SftpSessionInfo,
    generation: number,
    plan: FileOperationPlan,
    heldGrant?: HeldTransferGrant,
  ) {
    if (!isCurrent(session, generation) || !ownsPlan(session, plan)) {
      discardStale(session, [plan]);
      discardHeldGrant(session, heldGrant);
      return;
    }
    if (canAutoExecuteTransferPlan(plan)) {
      // Zero-conflict fast-path: Rust already consumed the grant when no conflict existed.
      await filesApi.execute(session, plan.id);
      if (isCurrent(session, generation)) {
        const refreshed = await filesApi.transfers(host.id).catch(() => null);
        if (refreshed && isCurrent(session, generation)) {
          ingestTransferSnapshot(refreshed);
        }
      }
      return;
    }
    const hasConflict =
      plan.items.some((item) => item.hasConflict === true) ||
      (plan.treeSummary?.conflictCount ?? 0) > 0;
    publishPlans(session, generation, [plan], {
      heldGrant: hasConflict ? heldGrant : undefined,
    });
  }
  async function replanConflictPolicy(nextPolicy: ConflictPolicy) {
    const pending = approvalRef.current;
    if (!pending?.heldGrant) {
      setConflictPolicy(nextPolicy);
      return;
    }
    const { session, generation, heldGrant, plans: previousPlans } = pending;
    setConflictPolicy(nextPolicy);
    setReplanningConflict(true);
    setError(null);
    discardStale(session, previousPlans);
    try {
      const nextPlan =
        heldGrant.kind === 'upload'
          ? await filesApi.planUpload(
              session,
              heldGrant.grantId,
              heldGrant.remoteDirectory,
              nextPolicy,
              true,
            )
          : await filesApi.planDownload(
              session,
              heldGrant.grantId,
              heldGrant.remotePaths,
              nextPolicy,
              true,
            );
      if (!isCurrent(session, generation)) {
        discardStale(session, [nextPlan]);
        discardHeldGrant(session, heldGrant);
        return;
      }
      const next: Approval = {
        session,
        generation,
        plans: [nextPlan],
        heldGrant,
      };
      approvalRef.current = next;
      setApproval(next);
    } catch (reason) {
      if (isCurrent(session, generation)) {
        clearApproval();
        setError(applicationError(reason).message);
      }
      discardHeldGrant(session, heldGrant);
    } finally {
      setReplanningConflict(false);
    }
  }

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

  const loadDirectory = useCallback(async (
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
        const nextHistory = [...historyRef.current.slice(0, historyIndexRef.current + 1), result.path];
        const nextIndex = nextHistory.length - 1;
        historyRef.current = nextHistory;
        historyIndexRef.current = nextIndex;
        setHistory(nextHistory);
        setHistoryIndex(nextIndex);
      } else if (mode.type === 'follow') {
        if (historyRef.current[historyIndexRef.current] !== result.path) {
          const nextHistory = [...historyRef.current.slice(0, historyIndexRef.current + 1), result.path];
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
      if (!isFollow && mounted.current && generation === requestGeneration.current) setLoading(false);
    }
  }, [recordDirRefreshWatermark]);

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
      const requestedAckSeq = initialAckSeq > 0 ? initialAckSeq : confirmedSaveRevisionRef.current;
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
    if ((!visible && !legacyTransferActive) || !connected) return;
    let active = true;
    const poll = () => {
      void filesApi.transfers(host.id).then((value) => {
        if (!active) return;
        ingestTransferSnapshot(value);
      }).catch(() => undefined);
    };
    poll();
    const timer = window.setInterval(poll, 500);
    return () => { active = false; window.clearInterval(timer); };
  }, [host.id, visible, legacyTransferActive, connected, ingestTransferSnapshot]);

  const entries = useMemo(() => {
    const query = filter.toLocaleLowerCase();
    return [...(listing?.entries ?? [])]
      .filter((entry) => (showHidden || !entry.name.startsWith('.')) && entry.displayName.toLocaleLowerCase().includes(query))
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

  function owner(session = sftp) {
    if (!session) throw new Error('SFTP unavailable');
    return session;
  }
  function toggle(path: string, checked: boolean) {
    setSelected((current) => { const next = new Set(current); if (checked) next.add(path); else next.delete(path); return next; });
  }
  async function upload() {
    let session: SftpSessionInfo | null = null;
    let generation = approvalGeneration.current;
    setError(null);
    beginPlanningFileOp();
    try {
      session = owner(); generation = approvalGeneration.current; const target = listing?.path; if (!target) return;
      const grant = await filesApi.chooseUploadFiles(session); if (!grant) return;
      if (!isCurrent(session, generation)) { void filesApi.discardGrant(session, grant.id).catch(() => undefined); return; }
      const plan = await filesApi.planUpload(session, grant.id, target, conflictPolicy, true);
      await runOrPublishTransferPlan(session, generation, plan, {
        kind: 'upload',
        grantId: grant.id,
        remoteDirectory: target,
      });
    } catch (reason) { if (session && isCurrent(session, generation)) setError(applicationError(reason).message); }
    finally { endPlanningFileOp(); }
  }
  async function uploadFolder() {
    let session: SftpSessionInfo | null = null;
    let generation = approvalGeneration.current;
    setError(null);
    beginPlanningFileOp();
    try {
      session = owner(); generation = approvalGeneration.current; const target = listing?.path; if (!target) return;
      const grant = await filesApi.chooseUploadFolder(session); if (!grant) return;
      if (!isCurrent(session, generation)) { void filesApi.discardGrant(session, grant.id).catch(() => undefined); return; }
      const plan = await filesApi.planUpload(session, grant.id, target, conflictPolicy, true);
      await runOrPublishTransferPlan(session, generation, plan, {
        kind: 'upload',
        grantId: grant.id,
        remoteDirectory: target,
      });
    } catch (reason) { if (session && isCurrent(session, generation)) setError(applicationError(reason).message); }
    finally { endPlanningFileOp(); }
  }
  async function download(explicitPaths?: string[]) {
    let session: SftpSessionInfo | null = null;
    let generation = approvalGeneration.current;
    setError(null);
    beginPlanningFileOp();
    try {
      session = owner(); generation = approvalGeneration.current;
      const paths =
        explicitPaths ??
        selectedEntries
          .filter((entry) => entry.kind === 'file' || entry.kind === 'directory')
          .map((entry) => entry.path);
      if (!paths.length) return;
      const grant = await filesApi.chooseDownloadDirectory(session); if (!grant) return;
      if (!isCurrent(session, generation)) { void filesApi.discardGrant(session, grant.id).catch(() => undefined); return; }
      const plan = await filesApi.planDownload(session, grant.id, paths, conflictPolicy, true);
      await runOrPublishTransferPlan(session, generation, plan, {
        kind: 'download',
        grantId: grant.id,
        remotePaths: paths,
      });
    } catch (reason) { if (session && isCurrent(session, generation)) setError(applicationError(reason).message); }
    finally { endPlanningFileOp(); }
  }
  async function prepareDelete(explicitEntries?: RemoteEntry[]) {
    const targetsToDelete = explicitEntries ?? selectedEntries;
    let session: SftpSessionInfo | null = null;
    let generation = approvalGeneration.current;
    setError(null);
    setBlockedByMonacoEditor(false);
    const next: FileOperationPlan[] = [];
    const planTargets: Array<{ plan: FileOperationPlan; target: FileMutationTarget }> = [];
    beginPlanningFileOp();
    try {
      session = owner(); generation = approvalGeneration.current;
      const targets: FileMutationTarget[] = targetsToDelete.map((entry) => ({
        sourcePath: entry.path,
        kind: entry.kind,
      }));
      const protection = evaluateFileMutationProtection({
        operation: 'delete',
        targets,
        snapshot: registryRef.current.getSessionProtectionSnapshot(session),
        transfers: transfersRef.current,
        session,
      });
      if (protection.blocked) {
        setBlockedByMonacoEditor(protection.hasMonacoBlocker);
        setError(protection.blockingReasons.join(' '));
        return;
      }
      for (let i = 0; i < targetsToDelete.length; i += 1) {
        const entry = targetsToDelete[i]!;
        if (!isCurrent(session, generation)) break;
        const plan = await filesApi.planDelete(session, entry.path);
        next.push(plan);
        planTargets.push({ plan, target: targets[i]! });
      }
      if (!isCurrent(session, generation)) {
        discardStale(session, next);
        return;
      }
      if (next.length) {
        const postPlanProtection = evaluateFileMutationProtection({
          operation: 'delete',
          targets,
          snapshot: registryRef.current.getSessionProtectionSnapshot(session),
          transfers: transfersRef.current,
          session,
        });
        if (postPlanProtection.blocked) {
          discardStale(session, next);
          setBlockedByMonacoEditor(postPlanProtection.hasMonacoBlocker);
          setError(postPlanProtection.blockingReasons.join(' '));
          return;
        }
        publishPlans(session, generation, next, {
          operation: 'delete',
          protectedTargets: targets,
          planTargets,
          openDocumentWarnings: postPlanProtection.warnings,
        });
      }
    } catch (reason) {
      if (session) discardStale(session, next);
      if (session && isCurrent(session, generation)) {
        setBlockedByMonacoEditor(false);
        setError(applicationError(reason).message);
      }
    } finally { endPlanningFileOp(); }
  }
  async function prepareEntryDialog() {
    setError(null);
    setBlockedByMonacoEditor(false);
    let session: SftpSessionInfo | null = null;
    let generation = approvalGeneration.current;
    let createdRenamePlan: FileOperationPlan | null = null;
    beginPlanningFileOp();
    try {
      session = owner(); generation = approvalGeneration.current; if (!dialog || !listing) return;
      if (dialog.type === 'rename') {
        const renameTargets: FileMutationTarget[] = [
          {
            sourcePath: dialog.entry.path,
            destinationPath: buildRenameDestinationPath(dialog.entry.path, dialog.value),
            kind: dialog.entry.kind,
          },
        ];
        const protection = evaluateFileMutationProtection({
          operation: 'rename',
          targets: renameTargets,
          snapshot: registryRef.current.getSessionProtectionSnapshot(session),
          transfers: transfersRef.current,
          session,
        });
        if (protection.blocked) {
          if (isCurrent(session, generation)) closeEntryDialog();
          setBlockedByMonacoEditor(protection.hasMonacoBlocker);
          setError(protection.blockingReasons.join(' '));
          return;
        }
        const plan = await filesApi.planRename(session, dialog.entry.path, dialog.value);
        createdRenamePlan = plan;
        if (!isCurrent(session, generation)) {
          discardStale(session, [plan]);
          return;
        }
        const postPlanProtection = evaluateFileMutationProtection({
          operation: 'rename',
          targets: renameTargets,
          snapshot: registryRef.current.getSessionProtectionSnapshot(session),
          transfers: transfersRef.current,
          session,
        });
        if (postPlanProtection.blocked) {
          discardStale(session, [plan]);
          if (isCurrent(session, generation)) closeEntryDialog();
          setBlockedByMonacoEditor(postPlanProtection.hasMonacoBlocker);
          setError(postPlanProtection.blockingReasons.join(' '));
          return;
        }
        if (isCurrent(session, generation)) closeEntryDialog();
        publishPlans(session, generation, [plan], {
          operation: 'rename',
          protectedTargets: renameTargets,
          planTargets: [{ plan, target: renameTargets[0]! }],
          openDocumentWarnings: postPlanProtection.warnings,
        });
        return;
      }
      if (dialog.type === 'createFile') {
        const targetName = dialog.value;
        const targetDir = listing.path;
        const plan = await filesApi.planCreateFile(session, targetDir, targetName);
        if (isCurrent(session, generation)) closeEntryDialog();
        if (!isCurrent(session, generation)) {
          discardStale(session, [plan]);
          return;
        }
        await filesApi.execute(session, plan.id);
        if (isCurrent(session, generation)) {
          const createdPath = targetDir === '/' ? `/${targetName}` : `${targetDir.replace(/\/+$/, '')}/${targetName}`;
          setCreatedFileNotice({ path: createdPath, name: targetName });
          await loadDirectory(session, targetDir, { type: 'refresh-preserve' });
          setSelected(new Set([createdPath]));
        }
        return;
      }
      const plan = await filesApi.planCreateDirectory(session, listing.path, dialog.value);
      if (isCurrent(session, generation)) closeEntryDialog();
      publishPlans(session, generation, [plan]);
    } catch (reason) {
      if (session && createdRenamePlan) discardStale(session, [createdRenamePlan]);
      if (session && isCurrent(session, generation)) {
        setBlockedByMonacoEditor(false);
        setError(applicationError(reason).message);
      }
    }
    finally { endPlanningFileOp(); }
  }
  async function executePlans() {
    if (!visibleNow.current) return;
    const pending = approvalRef.current; if (!pending) return;
    clearApproval(); setError(null); setBlockedByMonacoEditor(false);
    discardHeldGrant(pending.session, pending.heldGrant);
    const completedTargets: string[] = [];
    const formatCompletedPrefix = () =>
      completedTargets.length > 0
        ? `Completed ${completedTargets.join(', ')}; `
        : '';
    try {
      const initialSession = owner();
      if (!isCurrent(pending.session, pending.generation) || !sameSftpSession(initialSession, pending.session)) {
        discardStale(pending.session, pending.plans);
        return;
      }
      const operation: 'delete' | 'rename' | null =
        pending.operation ??
        (pending.plans.some((plan) => plan.kind === 'delete')
          ? 'delete'
          : pending.plans.some((plan) => plan.kind === 'rename')
            ? 'rename'
            : null);

      for (let index = 0; index < pending.plans.length; index += 1) {
        const plan = pending.plans[index]!;
        const remainingPlans = pending.plans.slice(index);
        const liveSession = activeSession.current;
        if (
          !liveSession ||
          !isCurrent(pending.session, pending.generation) ||
          !sameSftpSession(liveSession, pending.session) ||
          !ownsPlan(liveSession, plan)
        ) {
          discardStale(pending.session, remainingPlans);
          if (completedTargets.length > 0 && listing && liveSession && isCurrent(liveSession, pending.generation)) {
            await loadDirectory(liveSession, listing.path, { type: 'history', preserveError: true });
          }
          return;
        }

        const stepTarget = pending.planTargets?.[index]?.target ?? null;
        const stepTargets = stepTarget
          ? [stepTarget]
          : (pending.protectedTargets ?? []);

        if (operation && stepTargets.length > 0) {
          const revalidation = evaluateFileMutationProtection({
            operation,
            targets: stepTargets,
            snapshot: registryRef.current.getSessionProtectionSnapshot(liveSession),
            transfers: transfersRef.current,
            session: liveSession,
          });
          if (revalidation.blocked) {
            discardStale(pending.session, remainingPlans);
            setBlockedByMonacoEditor(revalidation.hasMonacoBlocker);
            setError(
              completedTargets.length > 0
                ? `${formatCompletedPrefix()}stopped before "${canonicalDisplayPath(stepTargets[0]!.sourcePath)}" and discarded remaining unexecuted plan${remainingPlans.length === 1 ? '' : 's'}: ${revalidation.blockingReasons.join(' ')}`
                : revalidation.blockingReasons.join(' '),
            );
            if (completedTargets.length > 0 && listing && isCurrent(liveSession, pending.generation)) {
              await loadDirectory(liveSession, listing.path, { type: 'history', preserveError: true });
            }
            return;
          }

          const targetForReservation = stepTarget ?? stepTargets[0]!;
          const reservation = registryRef.current.beginFileMutationExecution(liveSession, {
            operation,
            planId: plan.id,
            sourcePath: targetForReservation.sourcePath,
            destinationPath: targetForReservation.destinationPath,
            initialPhase: 'reserved',
          });
          if (!reservation.ok) {
            discardStale(pending.session, remainingPlans);
            setBlockedByMonacoEditor(false);
            setError(`${formatCompletedPrefix()}${reservation.reason}`);
            if (completedTargets.length > 0 && listing && isCurrent(liveSession, pending.generation)) {
              await loadDirectory(liveSession, listing.path, { type: 'history', preserveError: true });
            }
            return;
          }
          if (
            !isCurrent(pending.session, pending.generation) ||
            !registryRef.current.markFileMutationDispatched(reservation.reservationId)
          ) {
            registryRef.current.endFileMutationExecution(reservation.reservationId);
            discardStale(pending.session, remainingPlans);
            return;
          }
          activeDispatchedFileMutationRef.current = reservation.reservationId;
          try {
            await filesApi.execute(liveSession, plan.id);
            registryRef.current.settleFileMutationExecution(
              reservation.reservationId,
              liveSession,
              plan.id,
              {
                outcome: 'confirmed',
                sourcePath: targetForReservation.sourcePath,
                destinationPath: targetForReservation.destinationPath,
              },
            );
            completedTargets.push(canonicalDisplayPath(targetForReservation.sourcePath));
          } catch (reason) {
            const appErr = applicationError(reason);
            const outcome = KNOWN_FILE_MUTATION_NON_EXECUTION_CODES.has(appErr.code)
              ? 'knownNonExecution'
              : 'unestablished';
            registryRef.current.settleFileMutationExecution(
              reservation.reservationId,
              liveSession,
              plan.id,
              {
                outcome,
                sourcePath: targetForReservation.sourcePath,
                destinationPath: targetForReservation.destinationPath,
                reason: appErr.message,
              },
            );
            discardStale(pending.session, pending.plans.slice(index + 1));
            if (isCurrent(pending.session, pending.generation)) {
              setBlockedByMonacoEditor(false);
              const suffix =
                pending.plans.length - 1 > index
                  ? ` Remaining unexecuted plan${pending.plans.length - 1 - index === 1 ? '' : 's'} discarded without automatic replay.`
                  : '';
              setError(`${formatCompletedPrefix()}${appErr.message}${suffix}`);
            }
            if (completedTargets.length > 0 && listing && isCurrent(liveSession, pending.generation)) {
              await loadDirectory(liveSession, listing.path, { type: 'history', preserveError: true });
            }
            return;
          } finally {
            if (activeDispatchedFileMutationRef.current === reservation.reservationId) {
              activeDispatchedFileMutationRef.current = null;
            }
            registryRef.current.endFileMutationExecution(reservation.reservationId);
          }
        } else {
          try {
            await filesApi.execute(liveSession, plan.id);
            completedTargets.push(plan.id);
          } catch (reason) {
            discardStale(pending.session, pending.plans.slice(index + 1));
            if (isCurrent(pending.session, pending.generation)) {
              setBlockedByMonacoEditor(false);
              setError(`${formatCompletedPrefix()}${applicationError(reason).message}`);
            }
            if (completedTargets.length > 0 && listing && isCurrent(liveSession, pending.generation)) {
              await loadDirectory(liveSession, listing.path, { type: 'history', preserveError: true });
            }
            return;
          }
        }
      }
      if (listing && isCurrent(pending.session, pending.generation)) {
        await loadDirectory(pending.session, listing.path, { type: 'history' });
      }
    } catch (reason) {
      discardStale(pending.session, pending.plans);
      if (isCurrent(pending.session, pending.generation)) {
        setBlockedByMonacoEditor(false);
        setError(`${formatCompletedPrefix()}${applicationError(reason).message}`);
      }
    }
  }
  async function discardPlans() {
    const pending = approvalRef.current; if (!pending) return;
    clearApproval();
    discardHeldGrant(pending.session, pending.heldGrant);
    const results = await Promise.allSettled(pending.plans.map((plan) => filesApi.discardPlan(pending.session, plan.id)));
    const failure = results.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected' && isCurrent(pending.session, pending.generation)) setError(applicationError(failure.reason).message);
  }
  const syncPermissionsEditor = useCallback((entry: RemoteEntry | null) => {
    setPermApplyError(null);
    setPermValidationError(null);
    if (
      !entry ||
      (entry.kind !== 'file' && entry.kind !== 'directory')
    ) {
      setPermDraftMode(null);
      setPermOctalInput('');
      return;
    }
    const parsed = parseRemotePermissionsMode(entry.permissions);
    if (!parsed || parsed.hasSpecialBits) {
      setPermDraftMode(null);
      setPermOctalInput('');
      return;
    }
    setPermDraftMode(parsed.mode);
    setPermOctalInput(parsed.mode.toString(8).padStart(4, '0'));
  }, []);

  async function showProperties(entry: RemoteEntry) {
    try {
      const next = await filesApi.properties(owner(), entry.path);
      setProperties(next);
      syncPermissionsEditor(next);
    } catch (reason) {
      setError(applicationError(reason).message);
    }
  }

  function closePropertiesModal() {
    if (applyingPermissions) return;
    setProperties(null);
    syncPermissionsEditor(null);
  }

  const propertiesPermParsed = properties
    ? parseRemotePermissionsMode(properties.permissions)
    : null;
  const propertiesPermReadOnlyReason = !properties
    ? null
    : properties.kind === 'symlink'
      ? 'Permissions cannot be changed on symbolic links.'
      : properties.kind !== 'file' && properties.kind !== 'directory'
        ? 'Permissions can only be changed on regular files and directories.'
        : !propertiesPermParsed
          ? 'POSIX permission metadata is unavailable for this entry.'
          : propertiesPermParsed.hasSpecialBits
            ? 'Entries with setuid, setgid, or sticky bits are read-only here.'
            : null;
  const propertiesPermEditable = Boolean(
    properties && propertiesPermParsed && !propertiesPermReadOnlyReason,
  );
  const propertiesCurrentMode = propertiesPermEditable && propertiesPermParsed
    ? propertiesPermParsed.mode
    : null;

  function togglePermissionBit(bit: number) {
    if (!propertiesPermEditable || applyingPermissions) return;
    const base = permDraftMode ?? propertiesCurrentMode ?? 0;
    const next = (base ^ bit) & 0o0777;
    setPermDraftMode(next);
    setPermOctalInput(next.toString(8).padStart(4, '0'));
    setPermValidationError(null);
    setPermApplyError(null);
  }

  function handlePermissionOctalChange(raw: string) {
    setPermOctalInput(raw);
    setPermApplyError(null);
    const parsed = parseUserOctalModeInput(raw);
    if (parsed.ok) {
      setPermDraftMode(parsed.mode);
      setPermValidationError(null);
    } else {
      setPermValidationError(parsed.error);
    }
  }

  async function applyPermissions() {
    if (
      !properties ||
      !sftp ||
      !canMutate ||
      !propertiesPermEditable ||
      propertiesCurrentMode === null ||
      permDraftMode === null ||
      permValidationError ||
      permDraftMode === propertiesCurrentMode ||
      applyingPermissions
    ) {
      return;
    }
    const targetSession = sftp;
    const targetPath = properties.path;
    const targetMode = permDraftMode;
    const generation = approvalGeneration.current;
    const dirPath = listingPathRef.current ?? listing?.path ?? null;
    setApplyingPermissions(true);
    setPermApplyError(null);
    reportFilesGuardNow(true);
    try {
      const plan = await filesApi.planSetPermissions(targetSession, targetPath, targetMode);
      if (!isCurrent(targetSession, generation) || !ownsPlan(targetSession, plan)) {
        discardStale(targetSession, [plan]);
        return;
      }
      await filesApi.execute(targetSession, plan.id);
      if (!isCurrent(targetSession, generation)) return;
      const refreshed = await filesApi.properties(targetSession, targetPath);
      if (isCurrent(targetSession, generation)) {
        setProperties(refreshed);
        syncPermissionsEditor(refreshed);
      }
      if (dirPath && isCurrent(targetSession, generation)) {
        await loadDirectory(targetSession, dirPath, { type: 'refresh-preserve' });
      }
    } catch (reason) {
      if (isCurrent(targetSession, generation)) {
        setPermApplyError(applicationError(reason).message);
      }
    } finally {
      if (mounted.current) {
        setApplyingPermissions(false);
      }
      reportFilesGuardNow();
    }
  }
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
      session = owner(); generation = approvalGeneration.current;
      const document = await filesApi.openText(session, entry.path);
      if (mounted.current && visibleNow.current && !registry.isCloseAdmissionFrozen() && isCurrent(session, generation) &&
          document.hostId === session.hostId && document.hostSessionId === session.hostSessionId &&
          document.sftpSessionId === session.id &&
          registry.commitExternalEdit(reservationId, document.id)) {
        committed = true;
        setEditor(document);
        onTextEditorOpenChange?.(true);
        onExitEditorFocus?.();
      } else {
        handedOffToAbandon = true;
        registry.abandonExternalEdit(reservationId, document);
      }
    } catch (reason) { if (mounted.current && session && isCurrent(session, generation)) setError(applicationError(reason).message); }
    finally {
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
          reason: message || `"${entry.displayName}" cannot be opened in the inline text editor.`,
          allowTryText: false,
        });
      },
    });
  }
  async function retry(job: TransferJob) {
    let session: SftpSessionInfo | null = null;
    let generation = approvalGeneration.current;
    beginPlanningFileOp();
    try {
      session = owner(); generation = approvalGeneration.current;
      publishPlans(session, generation, [await filesApi.planRetry(session, job.id)]);
    } catch (reason) { if (session && isCurrent(session, generation)) setError(applicationError(reason).message); }
    finally { endPlanningFileOp(); }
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
      target.closest('input, textarea, select, [contenteditable="true"], .monaco-editor, .readonly-editor-panel')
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
  const density = useMemo(
    () =>
      computeFilesWorkspaceDensity({
        panelWidthPx: panelSize.width,
        panelHeightPx: panelSize.height,
        compact,
      }),
    [compact, panelSize.height, panelSize.width],
  );

  const actionsMenuOpen =
    actionsMenuHostId === host.id &&
    visible &&
    !showReadOnlyViewer &&
    density.consolidateActions;

  useLayoutEffect(() => {
    const element = workspaceRef.current;
    if (!element) return;
    const measure = () => {
      const rect = element.getBoundingClientRect();
      // Ignore 0x0 measurements while the panel is hidden so hidden panels retain
      // their last measured density without spurious transitions.
      if (rect.width <= 0 || rect.height <= 0) return;
      const nextDensity = computeFilesWorkspaceDensity({
        panelWidthPx: rect.width,
        panelHeightPx: rect.height,
        compact,
      });
      if (!nextDensity.consolidateActions) {
        setActionsMenuHostId(null);
      }
      setPanelSize((prev) =>
        prev.width === rect.width && prev.height === rect.height
          ? prev
          : { width: rect.width, height: rect.height },
      );
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, [compact, visible]);

  const closeActionsMenu = useCallback((restoreTriggerFocus = false) => {
    setActionsMenuHostId(null);
    if (restoreTriggerFocus) {
      actionsTriggerRef.current?.focus();
    }
  }, []);

  useEffect(() => {
    if (!actionsMenuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && actionsOverflowRef.current?.contains(target)) {
        return;
      }
      closeActionsMenu(false);
    };
    const handleDocumentKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector('dialog[open]')) return;
      event.preventDefault();
      closeActionsMenu(true);
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleDocumentKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleDocumentKeyDown);
    };
  }, [actionsMenuOpen, closeActionsMenu]);

  useEffect(() => {
    if (!actionsMenuOpen) return;
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      const items = Array.from(
        actionsMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
      );
      if (items.length === 0) return;
      const target =
        actionsMenuFocusTargetRef.current === 'last' ? items[items.length - 1] : items[0];
      target?.focus();
    });
    return () => {
      active = false;
    };
  }, [actionsMenuOpen]);

  useLayoutEffect(() => {
    const element = breadcrumbNavRef.current;
    if (!element) return;
    const measure = () => {
      const width = element.getBoundingClientRect().width;
      if (width <= 0) return;
      setBreadcrumbWidth((prev) => (prev === width ? prev : width));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, [hasBreadcrumbs]);

  useEffect(() => {
    if (!breadcrumbMenuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && breadcrumbOverflowRef.current?.contains(target)) {
        return;
      }
      setBreadcrumbMenuOpen(false);
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
    };
  }, [breadcrumbMenuOpen]);

  useEffect(() => {
    if (!breadcrumbMenuOpen) return;
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      const items = Array.from(
        breadcrumbMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
      );
      if (items.length === 0) return;
      const target =
        breadcrumbMenuFocusTargetRef.current === 'last' ? items[items.length - 1] : items[0];
      target?.focus();
    });
    return () => {
      active = false;
    };
  }, [breadcrumbMenuOpen]);

  const {
    shouldCollapse: shouldCollapseCrumbs,
    rootCrumb,
    collapsedCrumbs,
    visibleTailCrumbs,
  } = useMemo(
    () => computeVisibleBreadcrumbs(breadcrumbs, breadcrumbWidth, compact),
    [breadcrumbWidth, breadcrumbs, compact],
  );

  const copyTargetPath = selectedEntries.length === 1 ? selectedEntries[0]!.path : currentPath;
  const canCopyRemotePath = Boolean(
    copyTargetPath && listing && sftp && connected && ownsConnection && !stale,
  );

  async function handleCopyRemotePath(explicitPath?: string) {
    const targetPath = explicitPath ?? copyTargetPath;
    if (!targetPath || (!explicitPath && !canCopyRemotePath)) return;
    if (copyStatusTimerRef.current !== null) {
      window.clearTimeout(copyStatusTimerRef.current);
      copyStatusTimerRef.current = null;
    }
    if (hasUnsafeClipboardPathChars(targetPath)) {
      setCopyStatus({
        tone: 'warning',
        message: 'Cannot copy a remote path containing control or bidirectional override characters.',
      });
      return;
    }
    try {
      await writeText(targetPath);
      if (!mounted.current) return;
      setCopyStatus({
        tone: 'neutral',
        message: `Copied path: ${canonicalDisplayPath(targetPath)}`,
      });
      copyStatusTimerRef.current = window.setTimeout(() => {
        if (mounted.current) setCopyStatus(null);
      }, 2500);
    } catch (reason) {
      if (!mounted.current) return;
      setCopyStatus({
        tone: 'warning',
        message: `Could not copy remote path: ${applicationError(reason).message}`,
      });
    }
  }

  const activeRowContextMenu =
    visible && rowContextMenu && rowContextMenu.path === currentPath ? rowContextMenu : null;
  const activeEmptyContextMenu =
    visible && emptyContextMenu && emptyContextMenu.path === currentPath ? emptyContextMenu : null;

  const hasActiveTransfer = transfers.some((job) => isActiveTransferState(job.state));

  useEffect(() => {
    if (followDebounceTimerRef.current !== null) {
      window.clearTimeout(followDebounceTimerRef.current);
      followDebounceTimerRef.current = null;
    }
    if (
      !followTerminalFolder ||
      !terminalCwd ||
      !sftp ||
      !connected ||
      !ownsConnection ||
      stale ||
      !visible
    ) {
      return;
    }
    if (
      loading ||
      filesGuardActive ||
      properties ||
      editor ||
      binaryOpenPrompt ||
      activeRowContextMenu ||
      activeEmptyContextMenu ||
      breadcrumbMenuOpen ||
      actionsMenuOpen ||
      dragHoverCount !== null ||
      hasActiveTransfer
    ) {
      return;
    }
    const addressInputId = `files-address-${host.id}`;
    if (typeof document !== 'undefined' && document.activeElement?.id === addressInputId) {
      return;
    }
    const resolved = terminalCwd.tildeRelative
      ? resolveTildeRemotePath(terminalCwd.path, sftp.rootPath)
      : normalizeRemotePath(terminalCwd.path);
    if (!resolved) {
      return;
    }
    const currentListingPath = listingPathRef.current;
    if (
      currentListingPath &&
      normalizeRemotePathForMatch(resolved) === normalizeRemotePathForMatch(currentListingPath)
    ) {
      return;
    }
    const sessionKey = `${sftp.hostId}:${sftp.hostSessionId}:${sftp.id}`;
    let cache = followNegativeCacheRef.current;
    if (!cache || cache.sessionKey !== sessionKey) {
      cache = { sessionKey, entries: new Map() };
      followNegativeCacheRef.current = cache;
    }
    const nowMs = Date.now();
    for (const [cachedPath, expiresAt] of cache.entries) {
      if (expiresAt <= nowMs) {
        cache.entries.delete(cachedPath);
      }
    }
    const cachedExpiry = cache.entries.get(resolved);
    if (cachedExpiry !== undefined && cachedExpiry > nowMs) {
      return;
    }
    const targetSession = sftp;
    followDebounceTimerRef.current = window.setTimeout(() => {
      followDebounceTimerRef.current = null;
      if (
        !mounted.current ||
        !visibleNow.current ||
        !activeSession.current ||
        !sameSftpSession(activeSession.current, targetSession)
      ) {
        return;
      }
      if (typeof document !== 'undefined' && document.activeElement?.id === addressInputId) {
        return;
      }
      const livePath = listingPathRef.current;
      if (
        livePath &&
        normalizeRemotePathForMatch(resolved) === normalizeRemotePathForMatch(livePath)
      ) {
        return;
      }
      void loadDirectory(targetSession, resolved, { type: 'follow' }).then((ok) => {
        if (ok || !mounted.current) return;
        let currentCache = followNegativeCacheRef.current;
        if (!currentCache || currentCache.sessionKey !== sessionKey) {
          currentCache = { sessionKey, entries: new Map() };
          followNegativeCacheRef.current = currentCache;
        }
        const stamp = Date.now();
        for (const [cachedPath, expiresAt] of currentCache.entries) {
          if (expiresAt <= stamp) currentCache.entries.delete(cachedPath);
        }
        if (!currentCache.entries.has(resolved) && currentCache.entries.size >= FOLLOW_NEGATIVE_CACHE_CAP) {
          const oldest = currentCache.entries.keys().next().value;
          if (oldest !== undefined) currentCache.entries.delete(oldest);
        }
        currentCache.entries.set(resolved, stamp + FOLLOW_NEGATIVE_CACHE_TTL_MS);
      });
    }, FOLLOW_TERMINAL_DEBOUNCE_MS);
    return () => {
      if (followDebounceTimerRef.current !== null) {
        window.clearTimeout(followDebounceTimerRef.current);
        followDebounceTimerRef.current = null;
      }
    };
  }, [
    actionsMenuOpen,
    activeEmptyContextMenu,
    activeRowContextMenu,
    binaryOpenPrompt,
    breadcrumbMenuOpen,
    connected,
    dragHoverCount,
    editor,
    filesGuardActive,
    followTerminalFolder,
    hasActiveTransfer,
    host.id,
    loadDirectory,
    loading,
    ownsConnection,
    properties,
    sftp,
    stale,
    terminalCwd,
    visible,
  ]);

  useEffect(() => {
    if (!activeRowContextMenu && !activeEmptyContextMenu) return;
    const close = () => {
      setRowContextMenu(null);
      setEmptyContextMenu(null);
    };
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setRowContextMenu(null);
      setEmptyContextMenu(null);
    };
    window.addEventListener('pointerdown', close, { once: true });
    window.addEventListener('keydown', closeOnEscape, true);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', closeOnEscape, true);
    };
  }, [activeEmptyContextMenu, activeRowContextMenu]);

  const hasNotices = Boolean(
    !connected ||
      ((stale || (!!listing && !ownsConnection)) && connected) ||
      displayedError ||
      refreshError ||
      binaryOpenPrompt ||
      createdFileNotice ||
      copyStatus,
  );

  useEffect(() => {
    if (!visible || !isTauri()) return;
    let disposed = false;
    let unlistenHover: (() => void) | null = null;
    let unlistenDrop: (() => void) | null = null;
    const hitCountFromEvent = (x: number, y: number): boolean => {
      const rect = workspaceRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return false;
      const dpr = window.devicePixelRatio || 1;
      return isPointInsideRect(x / dpr, y / dpr, rect);
    };
    void listen<{ phase: 'enter' | 'over' | 'leave'; x: number; y: number; itemCount: number }>(
      'ubgops://sftp-drag-hover',
      (event) => {
        if (disposed) return;
        const { phase, x, y, itemCount } = event.payload;
        if (phase === 'leave') {
          setDragHoverCount(null);
          return;
        }
        if (hitCountFromEvent(x, y)) {
          setDragHoverCount((prev) => (itemCount > 0 ? itemCount : (prev ?? 1)));
        } else {
          setDragHoverCount(null);
        }
      },
    ).then((fn) => {
      if (disposed) fn();
      else unlistenHover = fn;
    }).catch(() => undefined);
    void listen<{ dropId: string; x: number; y: number; itemCount: number; displayNames: string[] }>(
      'ubgops://sftp-drag-drop',
      (event) => {
        if (disposed) return;
        setDragHoverCount(null);
        const { dropId, x, y } = event.payload;
        const liveSftp = activeSession.current;
        const targetDir = listingPathRef.current;
        if (!hitCountFromEvent(x, y) || !liveSftp || !targetDir || !connected || !ownsConnection || stale || editor) {
          void filesApi.discardDragDrop(dropId).catch(() => undefined);
          return;
        }
        const generation = approvalGeneration.current;
        setError(null);
        beginPlanningFileOp();
        void (async () => {
          try {
            const grant = await filesApi.claimDragDropUpload(liveSftp, dropId);
            if (!isCurrent(liveSftp, generation)) {
              void filesApi.discardGrant(liveSftp, grant.id).catch(() => undefined);
              return;
            }
            const plan = await filesApi.planUpload(liveSftp, grant.id, targetDir, conflictPolicy, true);
            await runOrPublishTransferPlan(liveSftp, generation, plan, {
              kind: 'upload',
              grantId: grant.id,
              remoteDirectory: targetDir,
            });
          } catch (reason) {
            if (isCurrent(liveSftp, generation)) {
              setError(applicationError(reason).message);
            }
          } finally {
            endPlanningFileOp();
          }
        })();
      },
    ).then((fn) => {
      if (disposed) fn();
      else unlistenDrop = fn;
    }).catch(() => undefined);
    return () => {
      disposed = true;
      setDragHoverCount(null);
      unlistenHover?.();
      unlistenDrop?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected, conflictPolicy, editor, ownsConnection, stale, visible]);

  useLayoutEffect(() => {
    if (!actionsMenuOpen) return;
    const updateMenuLayout = () => {
      const workspaceEl = workspaceRef.current;
      const triggerEl = actionsTriggerRef.current;
      if (!workspaceEl || !triggerEl) return;
      const workspaceRect = workspaceEl.getBoundingClientRect();
      const triggerRect = triggerEl.getBoundingClientRect();
      if (workspaceRect.height <= 0 || triggerRect.height <= 0) return;
      const next = computeOverflowMenuLayout({
        workspaceTop: workspaceRect.top,
        workspaceBottom: workspaceRect.bottom,
        triggerTop: triggerRect.top,
        triggerBottom: triggerRect.bottom,
        viewportHeight: window.innerHeight,
        contentHeightPx: actionsMenuRef.current?.scrollHeight || undefined,
      });
      setActionsMenuLayout((prev) =>
        prev.placement === next.placement && prev.maxHeightPx === next.maxHeightPx ? prev : next,
      );
    };
    updateMenuLayout();
    const observer = new ResizeObserver(updateMenuLayout);
    if (workspaceRef.current) observer.observe(workspaceRef.current);
    if (controlsRef.current) observer.observe(controlsRef.current);
    if (actionsMenuRef.current) observer.observe(actionsMenuRef.current);
    window.addEventListener('resize', updateMenuLayout);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', updateMenuLayout);
    };
  }, [
    actionsMenuOpen,
    panelSize.width,
    panelSize.height,
    hasNotices,
    displayedError,
    refreshError,
    copyStatus,
    hasBreadcrumbs,
    breadcrumbs.length,
    density.consolidateActions,
    density.narrow,
    density.veryNarrow,
    density.short,
    density.veryShort,
  ]);
  const singleSelectedEntry = selectedEntries.length === 1 ? selectedEntries[0]! : null;
  const singleSelectedFile =
    singleSelectedEntry && singleSelectedEntry.kind === 'file' ? singleSelectedEntry : null;
  const canInspectSelectedProperties = Boolean(
    sftp && connected && ownsConnection && !stale && singleSelectedEntry,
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

  return (
    <section
      ref={workspaceRef}
      className={workspaceClassName}
      aria-label={`Files on ${host.displayName}`}
      hidden={!visible}
      onKeyDown={handleWorkspaceKeyDown}
    >
      {!viewerFocusedNow && (
      <div ref={controlsRef} className={`files-controls ${showReadOnlyViewer ? 'files-controls--viewer' : ''}`}>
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
          <div className="files-session">{sftp ? `SFTP v${sftp.protocolVersion}` : connected ? (coordinator.opening ? 'Opening SFTP…' : 'SFTP unavailable') : 'Disconnected'}</div>
          {compact && onShowFull && (
            <Button
              aria-label={editorHoisted ? 'Maximize Files' : 'Open full Files view'}
              title={editorHoisted ? 'Maximize Files' : 'Open full Files view'}
              onClick={() => {
                setActionsMenuHostId(null);
                onShowFull();
              }}
            >
              {editorHoisted ? (density.veryNarrow ? 'Maximize' : 'Maximize Files') : 'Open full Files view'}
            </Button>
          )}
        </div>
      </header>
      {hasNotices && (
        <div
          className="files-notices"
          data-testid="files-notices"
          style={density.noticesMaxHeightPx ? { maxHeight: `${density.noticesMaxHeightPx}px` } : undefined}
        >
      {!connected && <Notice>Connect this host to browse files. {listing && 'The visible listing is stale and mutations are disabled.'}<div className="notice-action"><Button onClick={onShowOverview}>Open overview</Button></div></Notice>}
      {(stale || (!!listing && !ownsConnection)) && connected && (
        <Notice>
          {!sftp && !coordinator.opening && !displayedError
            ? 'SFTP channel is unavailable or retired on this connection. Retry SFTP to reacquire.'
            : 'This listing belongs to an old connection and is read-only until refresh completes.'}
          {!sftp && !coordinator.opening && !displayedError && (
            <div className="notice-action">
              <Button onClick={coordinator.retryOpen}>Retry SFTP</Button>
            </div>
          )}
        </Notice>
      )}
      {displayedError && (
        <Notice>
          {displayedError}
          <div className="notice-action">
            {blockedByMonacoEditor && !editor && (
              <Button
                onClick={() => {
                  if (editorHoisted) {
                    onRevealEditor?.();
                  } else {
                    updateViewerOpen(true);
                  }
                }}
              >
                Show Editor
              </Button>
            )}
            {connected && coordinator.sftpError && !sftp && (
              <Button disabled={coordinator.opening} onClick={coordinator.retryOpen}>
                Retry SFTP
              </Button>
            )}
            <Button
              onClick={() => {
                setError(null);
                setBlockedByMonacoEditor(false);
                coordinator.clearError();
              }}
            >
              Dismiss
            </Button>
          </div>
        </Notice>
      )}
      {refreshError && (
        <Notice tone="warning" data-testid="files-refresh-error-notice">
          Remote file saved, but refreshing directory <code>{canonicalDisplayPath(refreshError.path)}</code> failed: {refreshError.message}
          <div className="notice-action">
            {sftp && connected && ownsConnection && (
              <Button
                onClick={() => {
                  triggerCoalescedRefresh(sftp, refreshError.path, 0, { force: true });
                }}
              >
                Retry refresh
              </Button>
            )}
            <Button onClick={() => setRefreshError(null)}>Dismiss</Button>
          </div>
        </Notice>
      )}
      {binaryOpenPrompt && (
        <Notice tone="warning" data-testid="files-binary-prompt">
          <span>
            {binaryOpenPrompt.reason} Download it locally instead?
          </span>
          <div className="notice-action files-binary-prompt-actions">
            <Button
              variant="primary"
              disabled={!canMutate}
              onClick={() => {
                const target = binaryOpenPrompt.entry;
                setBinaryOpenPrompt(null);
                void download([target.path]);
              }}
            >
              Download…
            </Button>
            {binaryOpenPrompt.allowTryText && (
              <Button
                disabled={!canMutate || !!editor}
                onClick={() => {
                  const target = binaryOpenPrompt.entry;
                  setBinaryOpenPrompt(null);
                  void openInDetachedMonaco(target, {
                    onFilePolicyError: (message) => {
                      registry.clearHostError(host.id);
                      setBinaryOpenPrompt({
                        entry: target,
                        reason: message || `"${target.displayName}" cannot be opened in the inline text editor.`,
                        allowTryText: false,
                      });
                    },
                  });
                }}
              >
                Try opening as text
              </Button>
            )}
            <Button onClick={() => setBinaryOpenPrompt(null)}>Dismiss</Button>
          </div>
        </Notice>
      )}
      {copyStatus && (
        <Notice tone={copyStatus.tone} data-testid="files-copy-status-notice">
          {copyStatus.message}
          <div className="notice-action">
            <Button onClick={() => setCopyStatus(null)}>Dismiss</Button>
          </div>
        </Notice>
      )}
      {createdFileNotice && (
        <Notice tone="neutral" data-testid="files-created-notice">
          Created <code>{createdFileNotice.name}</code>.
          <div className="notice-action">
            <Button
              variant="primary"
              disabled={!canMutate || !!editor}
              onClick={() => {
                const target = createdFileNotice;
                setCreatedFileNotice(null);
                const matching =
                  listing?.entries.find((entry) => entry.path === target.path) ?? {
                    name: target.name,
                    displayName: target.name,
                    path: target.path,
                    kind: 'file' as const,
                    sizeBytes: '0',
                    modifiedAt: null,
                    permissions: '-rw-r--r--',
                    uid: null,
                    gid: null,
                  };
                void openInDetachedMonaco(matching);
              }}
            >
              Open in editor
            </Button>
            <Button onClick={() => setCreatedFileNotice(null)}>Dismiss</Button>
          </div>
        </Notice>
      )}
        </div>
      )}
      {!showReadOnlyViewer && (
        <>
      <div className={`files-toolbar ${compact && density.consolidateActions ? 'files-toolbar--compact-path' : ''}`} aria-label="File navigation">
        {!(compact && density.consolidateActions) && (
          <div className="files-nav-group" role="group" aria-label="Directory navigation">
            <button
              type="button"
              className="files-nav-btn"
              disabled={!canGoBack}
              aria-label="Back"
              title={canGoBack ? 'Back to previous directory (Alt+Left)' : 'No previous directory in history (Alt+Left)'}
              onClick={() => visitHistory(historyIndex - 1)}
            >
              <Icon name="arrowLeft" size={16} />
            </button>
            <button
              type="button"
              className="files-nav-btn"
              disabled={!canGoForward}
              aria-label="Forward"
              title={canGoForward ? 'Forward in directory history (Alt+Right)' : 'No forward directory in history (Alt+Right)'}
              onClick={() => visitHistory(historyIndex + 1)}
            >
              <Icon name="arrowRight" size={16} />
            </button>
            <button
              type="button"
              className="files-nav-btn"
              disabled={!canGoParent}
              aria-label="Parent directory"
              title={parentPath ? `Open parent directory ${parentPath} (Alt+Up)` : 'Already at root directory (/)'}
              onClick={up}
            >
              <Icon name="arrowUp" size={16} />
            </button>
            <button
              type="button"
              className="files-nav-btn"
              disabled={!canRefresh}
              aria-label="Refresh"
              title={canRefresh ? 'Refresh current directory' : 'Directory unavailable to refresh'}
              onClick={refreshCurrentDirectory}
            >
              <Icon name="refresh" size={15} />
            </button>
          </div>
        )}
        <form className="files-address" onSubmit={(event) => { event.preventDefault(); if (sftp) void loadDirectory(sftp, address); }}>
          <label className="sr-only" htmlFor={`files-address-${host.id}`}>Remote path</label>
          <input
            id={`files-address-${host.id}`}
            value={address}
            title={address || 'Enter remote path'}
            onChange={(event) => setAddress(event.target.value)}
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
          onClick={() => {
            void handleCopyRemotePath();
          }}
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
                onClick={() => { if (sftp) void loadDirectory(sftp, rootCrumb.path); }}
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
                          void loadDirectory(sftp, crumb.path);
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
                  onClick={() => { if (sftp && !isCurrent) void loadDirectory(sftp, crumb.path); }}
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
                  onClick={() => visitHistory(historyIndex - 1)}
                >
                  <Icon name="arrowLeft" size={14} />
                </button>
                <button
                  type="button"
                  className="files-icon-btn"
                  disabled={!canGoForward}
                  aria-label="Forward"
                  title={canGoForward ? 'Forward in directory history (Alt+Right)' : 'No forward directory in history (Alt+Right)'}
                  onClick={() => visitHistory(historyIndex + 1)}
                >
                  <Icon name="arrowRight" size={14} />
                </button>
                <button
                  type="button"
                  className="files-icon-btn"
                  disabled={!canGoParent}
                  aria-label="Parent directory"
                  title={parentPath ? `Open parent directory ${parentPath} (Alt+Up)` : 'Already at root directory (/)'}
                  onClick={up}
                >
                  <Icon name="arrowUp" size={14} />
                </button>
                <button
                  type="button"
                  className="files-icon-btn"
                  disabled={!canRefresh}
                  aria-label="Refresh"
                  title={canRefresh ? 'Refresh current directory' : 'Directory unavailable to refresh'}
                  onClick={refreshCurrentDirectory}
                >
                  <Icon name="refresh" size={13} />
                </button>
                <button
                  type="button"
                  className="files-icon-btn"
                  disabled={!canMutate}
                  aria-label="Upload files"
                  title="Upload files…"
                  onClick={() => void upload()}
                >
                  <Icon name="upload" size={13} />
                </button>
                <button
                  type="button"
                  className="files-icon-btn"
                  disabled={!canMutate}
                  aria-label="Upload folder"
                  title="Upload folder…"
                  onClick={() => void uploadFolder()}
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
                  onClick={() => void download()}
                >
                  <Icon name="download" size={13} />
                </button>
                <button
                  type="button"
                  className="files-icon-btn"
                  disabled={!canMutate}
                  aria-label="New file"
                  title="New file"
                  onClick={() => openEntryDialog({ type: 'createFile', value: '' })}
                >
                  <Icon name="filePlus" size={13} />
                </button>
                <button
                  type="button"
                  className="files-icon-btn"
                  disabled={!canMutate}
                  aria-label="New folder"
                  title="New folder"
                  onClick={() => openEntryDialog({ type: 'mkdir', value: '' })}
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
              disabled={!canMutate || !!editor || !singleSelectedFile}
              onClick={() => { if (singleSelectedFile) void openInMonaco(singleSelectedFile); }}
            >
              {compact ? <Icon name="edit" size={13} /> : density.veryNarrow ? 'Monaco' : 'Edit in Monaco'}
            </Button>
            <Button
              aria-label="View (Read-only)"
              title="View (Read-only)"
              className={compact ? 'files-icon-btn' : undefined}
              disabled={!canMutate || !!editor || !singleSelectedFile}
              onClick={() => { if (singleSelectedFile) void viewReadOnly(singleSelectedFile); }}
            >
              {compact ? <Icon name="eye" size={13} /> : density.narrow ? 'View' : 'View (Read-only)'}
            </Button>
            <Button
              variant="danger"
              aria-label="Delete"
              title="Delete selected"
              className={compact ? 'files-icon-btn files-icon-btn--danger' : undefined}
              disabled={!canMutate || selectedEntries.length === 0}
              onClick={() => void prepareDelete()}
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
                    disabled={!canMutate || !!editor || openingEditor || !singleSelectedFile}
                    onClick={() => {
                      setActionsMenuHostId(null);
                      if (singleSelectedFile) void openEditor(singleSelectedFile);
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
                        openEntryDialog({ type: 'rename', entry: singleSelectedFile, value: singleSelectedFile.name });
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
                      openEntryDialog({ type: 'mkdir', value: '' });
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
                      void upload();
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
                      void uploadFolder();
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
                      void download();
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
                      if (singleSelectedEntry) void showProperties(singleSelectedEntry);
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
            <Button disabled={!canMutate} onClick={() => void upload()}>Upload files…</Button>
            <Button disabled={!canMutate} onClick={() => void uploadFolder()}>Upload folder…</Button>
            <Button disabled={!canMutate || !selectedEntries.some((entry) => entry.kind === 'file' || entry.kind === 'directory')} onClick={() => void download()}>Download selected…</Button>
            <Button disabled={!canMutate || !!editor || !singleSelectedFile} onClick={() => { if (singleSelectedFile) void viewReadOnly(singleSelectedFile); }}>View (Read-only)</Button>
            <Button disabled={!canMutate || !!editor || !singleSelectedFile} onClick={() => { if (singleSelectedFile) void openInMonaco(singleSelectedFile); }}>Edit in Monaco</Button>
            <Button disabled={!canMutate || !!editor || openingEditor || !singleSelectedFile} onClick={() => { if (singleSelectedFile) void openEditor(singleSelectedFile); }}>Edit</Button>
            <Button disabled={!canMutate} onClick={() => openEntryDialog({ type: 'createFile', value: '' })}>New file</Button>
            <Button disabled={!canMutate} onClick={() => openEntryDialog({ type: 'mkdir', value: '' })}>New directory</Button>
            <Button disabled={!canMutate || !singleSelectedFile} onClick={() => { if (singleSelectedFile) openEntryDialog({ type: 'rename', entry: singleSelectedFile, value: singleSelectedFile.name }); }}>Rename</Button>
            <Button variant="danger" disabled={!canMutate || selectedEntries.length === 0} onClick={() => void prepareDelete()}>Delete</Button>
            <label>Conflict <select value={conflictPolicy} onChange={(event) => setConflictPolicy(event.target.value as ConflictPolicy)}><option value="skip">Skip</option><option value="keepBoth">Keep both</option><option value="replace">Replace</option></select></label>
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
          {!editorHoisted && !compact && !editor && !showReadOnlyViewer && (hostTabs.length > 0 || hostPending.length > 0) && (
            <Button onClick={() => updateViewerOpen(true)}>
              Open viewer ({hostTabs.length})
            </Button>
          )}
        </div>
      ) : (
        <div className="files-view-options">
          <label><input type="checkbox" checked={showHidden} onChange={(event) => setShowHidden(event.target.checked)} /> Show hidden</label>
          <label>Filter loaded entries <input value={filter} onChange={(event) => setFilter(event.target.value)} /></label>
          <span>{listing ? `${listing.entries.length}${listing.partial ? '+' : ''} loaded` : 'No listing'}</span>
          {!editorHoisted && !compact && !editor && !showReadOnlyViewer && (hostTabs.length > 0 || hostPending.length > 0) && (
            <Button onClick={() => updateViewerOpen(true)}>
              Open viewer ({hostTabs.length})
            </Button>
          )}
        </div>
      )}
        </>
      )}
      </div>
      )}
      {editor && !editorHoisted ? <RemoteTextEditor initial={editor} host={host} session={sftp} connected={connected} visible={visible} transfers={transfers} onDirtyChange={handleExternalDirtyChange} onTransferActiveChange={setLegacyTransferActive} onDocumentChange={(nextDocument) => setEditor(nextDocument)} onClose={() => { setEditor(null); onTextEditorOpenChange?.(false); }} onModalGuardChange={handleLegacyEditorGuardChange} /> : showReadOnlyViewer ? (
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
            if (registry.closeDocument(documentId, { confirmDiscard: true }) && remainingTabs.length === 0) {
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
          onCancelPending={(requestId) => { void registry.cancelOpen(host.id, requestId); }}
          onDismissError={() => {
            registry.clearHostError(host.id);
            if (hostTabs.length === 0 && hostPending.length === 0) {
              updateViewerOpen(false);
            }
          }}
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
        <div
          className="files-table-wrap"
          onScroll={() => {
            if (rowContextMenu) setRowContextMenu(null);
            if (emptyContextMenu) setEmptyContextMenu(null);
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            const bounds = workspaceRef.current?.getBoundingClientRect();
            const relX = bounds ? event.clientX - bounds.left : event.clientX;
            const relY = bounds ? event.clientY - bounds.top : event.clientY;
            const maxW = bounds ? Math.max(8, bounds.width - 196) : event.clientX;
            const maxH = bounds ? Math.max(8, bounds.height - 170) : event.clientY;
            setRowContextMenu(null);
            setEmptyContextMenu({
              x: Math.min(Math.max(8, relX), maxW),
              y: Math.min(Math.max(8, relY), maxH),
              path: currentPath,
            });
          }}
        >
        {loading && !listing ? <Spinner label="Loading remote directory…" /> : (
          <table className="files-table">
            <thead><tr><th><span className="sr-only">Select</span></th><th><button onClick={() => { if (sort === 'name') setDescending(!descending); else { setSort('name'); setDescending(false); } }}>Name</button></th><th>Type</th><th><button onClick={() => { if (sort === 'size') setDescending(!descending); else { setSort('size'); setDescending(false); } }}>Size</button></th><th><button onClick={() => { if (sort === 'modified') setDescending(!descending); else { setSort('modified'); setDescending(false); } }}>Modified</button></th><th>Mode</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {listing && parentPath && sftp && !stale && (
                <tr
                  className="files-parent-row"
                  onDoubleClick={() => { if (!loading) up(); }}
                >
                  <td aria-hidden="true" />
                  <td>
                    <button
                      type="button"
                      className="file-name file-name--parent"
                      disabled={loading}
                      aria-label="Parent directory (..)"
                      title={`Open parent directory (${parentPath})`}
                      onClick={up}
                    >
                      <Icon name="arrowUp" size={13} /> ..
                    </button>
                  </td>
                  <td>parent</td>
                  <td>—</td>
                  <td>—</td>
                  <td>—</td>
                  <td />
                </tr>
              )}
              {entries.map((entry) => (
                <tr
                  key={entry.path}
                  className={selected.has(entry.path) ? 'is-selected' : ''}
                  onDoubleClick={() => handleEntryDoubleClick(entry)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    const bounds = workspaceRef.current?.getBoundingClientRect();
                    const relX = bounds ? event.clientX - bounds.left : event.clientX;
                    const relY = bounds ? event.clientY - bounds.top : event.clientY;
                    const maxW = bounds ? Math.max(8, bounds.width - 196) : event.clientX;
                    const maxH = bounds ? Math.max(8, bounds.height - 230) : event.clientY;
                    if (!selected.has(entry.path)) {
                      setSelected(new Set([entry.path]));
                    }
                    setEmptyContextMenu(null);
                    setRowContextMenu({
                      x: Math.min(Math.max(8, relX), maxW),
                      y: Math.min(Math.max(8, relY), maxH),
                      path: currentPath,
                      entry,
                    });
                  }}
                >
                  <td><input aria-label={`Select ${entry.displayName}`} type="checkbox" checked={selected.has(entry.path)} onChange={(event) => toggle(entry.path, event.target.checked)} /></td>
                  <td>
                    <button
                      className="file-name"
                      title={entry.displayName}
                      onClick={() => toggle(entry.path, !selected.has(entry.path))}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') handleEntryDoubleClick(entry);
                      }}
                    >
                      <FileTypeIcon entry={entry} size={15} />
                      <span className="file-name-label">{entry.displayName}</span>
                    </button>
                  </td>
                  <td>{entry.kind}</td><td>{entry.sizeBytes ?? 'Unknown'}</td><td>{entry.modifiedAt ? new Date(entry.modifiedAt).toLocaleString() : 'Unknown'}</td><td>{entry.permissions ?? 'Unknown'}</td>
                  <td className="files-row-actions">
                    {(editorHoisted || !compact) && entry.kind === 'file' && (
                      <>
                        <button
                          type="button"
                          disabled={!canMutate || !!editor}
                          onClick={() => void viewReadOnly(entry)}
                        >
                          View
                        </button>
                        <button
                          type="button"
                          disabled={!canMutate || !!editor}
                          onClick={() => void openInMonaco(entry)}
                        >
                          Edit in Monaco
                        </button>
                      </>
                    )}
                    <button onClick={() => void showProperties(entry)}>Properties</button>
                  </td>
                </tr>
              ))}</tbody>
          </table>
        )}
        {listing?.partial && <Notice>Partial listing: the safety cap of {listing.entryCap} entries was reached. Sorting and filtering apply only to loaded entries.</Notice>}
      </div>)}
      {compact && (() => {
        const activeJobs = transfers.filter((job) => isActiveTransferState(job.state));
        const primaryJob = activeJobs[0] ?? recentTerminalStrip?.job ?? null;
        if (!primaryJob) return null;
        const queuedCount = Math.max(0, activeJobs.length - 1);
        const isTerminal = !isActiveTransferState(primaryJob.state);
        const isError = primaryJob.state === 'failed' || primaryJob.state === 'outcomeUnknown';
        const isDone = primaryJob.state === 'completed';
        const isIndeterminate =
          !isTerminal &&
          (primaryJob.totalBytes === null ||
            primaryJob.state === 'preparing' ||
            primaryJob.state === 'finalizing' ||
            primaryJob.state === 'queued');
        const confirmed = safeParseBigInt(primaryJob.confirmedBytes);
        const total = primaryJob.totalBytes !== null ? safeParseBigInt(primaryJob.totalBytes) : null;
        const percent =
          total !== null
            ? total === 0n
              ? 100
              : Math.min(100, Math.max(0, Number((confirmed * 100n) / total)))
            : isDone
              ? 100
              : null;
        const fileName = transferDisplayName(primaryJob);
        const stripLabel =
          primaryJob.totalFiles != null
            ? `${fileName} (${primaryJob.completedFiles ?? 0} / ${primaryJob.totalFiles} files${primaryJob.currentItemDisplay ? ` · ${primaryJob.currentItemDisplay}` : ''})`
            : fileName;
        const speed = transferSpeeds[primaryJob.id];
        const verb = transferStatusVerb(primaryJob);
        const canCancelJob =
          !isTerminal && ['queued', 'preparing', 'transferring'].includes(primaryJob.state) && !!sftp;
        const fillClass = isError
          ? 'files-transfer-strip-fill--error'
          : isDone
            ? 'files-transfer-strip-fill--done'
            : isIndeterminate
              ? 'files-transfer-strip-fill--indeterminate'
              : 'files-transfer-strip-fill--active';
        return (
          <section
            className={`files-transfer-strip ${isError ? 'files-transfer-strip--error' : isDone ? 'files-transfer-strip--done' : ''}`}
            data-testid="files-transfer-strip"
            aria-label="Active transfer progress"
          >
            <div className="files-transfer-strip-head">
              <span className="files-transfer-strip-icon" aria-hidden="true">
                <Icon name={primaryJob.direction === 'upload' ? 'upload' : 'download'} size={13} />
              </span>
              <span className="files-transfer-strip-verb">{verb}</span>
              <span
                className="files-transfer-strip-name"
                title={
                  primaryJob.totalFiles != null
                    ? `${primaryJob.sourceDisplay} → ${primaryJob.destinationDisplay} (${primaryJob.completedFiles ?? 0} / ${primaryJob.totalFiles} files${primaryJob.currentItemDisplay ? ` · ${primaryJob.currentItemDisplay}` : ''})`
                    : `${primaryJob.sourceDisplay} → ${primaryJob.destinationDisplay}`
                }
              >
                {stripLabel}
              </span>
              {queuedCount > 0 && (
                <span className="files-transfer-strip-queued">+{queuedCount} queued</span>
              )}
              {canCancelJob ? (
                <button
                  type="button"
                  className="files-transfer-strip-cancel"
                  aria-label={`Cancel ${fileName}`}
                  onClick={() => { if (sftp) void filesApi.cancel(sftp, primaryJob.id); }}
                >
                  Cancel
                </button>
              ) : isTerminal ? (
                <button
                  type="button"
                  className="files-transfer-strip-cancel"
                  aria-label="Dismiss transfer notice"
                  onClick={() => setRecentTerminalStrip(null)}
                >
                  ×
                </button>
              ) : null}
            </div>
            <div
              className="files-transfer-strip-bar"
              role="progressbar"
              aria-label="Transfer progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent ?? undefined}
            >
              <span
                className={`files-transfer-strip-fill ${fillClass}`}
                style={{ width: percent !== null ? `${percent}%` : '40%' }}
              />
            </div>
            <div className="files-transfer-strip-meta">
              <span>
                {percent !== null ? `${percent}% · ` : ''}
                {total !== null
                  ? `${formatTransferBytes(primaryJob.confirmedBytes)} / ${formatTransferBytes(primaryJob.totalBytes!)}`
                  : formatTransferBytes(primaryJob.confirmedBytes)}
                {!isTerminal && speed && speed > 0 ? ` · ${bytesPerSecond(speed)}` : ''}
              </span>
              {primaryJob.error && (
                <span className="files-transfer-strip-error">{primaryJob.error.message}</span>
              )}
            </div>
          </section>
        );
      })()}
      <section className="transfer-queue" aria-label="Transfer queue" hidden={compact || !showTransfersQueue}><h2>Transfers</h2>{transfers.length === 0 ? <p>No transfers in this session.</p> : transfers.map((job) => <div className="transfer-row" key={job.id}><div><strong>{job.direction === 'upload' ? '↑' : '↓'} {job.sourceDisplay}</strong><span> → {job.destinationDisplay}</span></div><div><span className={`transfer-state transfer-state--${job.state}`}>{job.state}</span> <span>{formatProgress(job)}</span>{['queued','preparing','transferring'].includes(job.state) && <button onClick={() => { if (sftp) void filesApi.cancel(sftp, job.id); }}>Cancel</button>}{job.retryable && <button onClick={() => void retry(job)}>Prepare retry</button>}</div>{job.error && <span className="transfer-error">{job.error.message}</span>}</div>)}</section>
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
        <Modal
          title={
            dialog.type === 'mkdir'
              ? 'Create remote directory'
              : dialog.type === 'createFile'
                ? 'Create remote file'
                : 'Rename remote entry'
          }
          onClose={closeEntryDialog}
        >
          <label className="field">
            <span>Name</span>
            <input
              autoFocus
              value={dialog.value}
              onChange={(event) => setDialog({ ...dialog, value: event.target.value })}
            />
          </label>
          <p className="dialog-description">
            {dialog.type === 'createFile'
              ? 'Creates an empty UTF-8 file (mode 0644). Fails safely if the file already exists.'
              : 'The operation will be prepared as an immutable plan. Rename never overwrites an existing destination.'}
          </p>
          {!connected && (
            <Notice tone="warning">Host disconnected. Reconnect before planning this operation.</Notice>
          )}
          <div className="modal-actions">
            <Button onClick={closeEntryDialog}>Cancel</Button>
            <Button
              variant="primary"
              disabled={!dialog.value || !canMutate}
              onClick={() => void prepareEntryDialog()}
            >
              {dialog.type === 'createFile' ? 'Create file' : 'Review plan'}
            </Button>
          </div>
        </Modal>
      )}
      {visible && liveApproval && (
        <Modal title="Approve file operation" onClose={() => { void discardPlans(); }}>
          <p className="dialog-description">
            Host: <strong>{host.displayName}</strong>. This one-time approval expires at{' '}
            {new Date(liveApproval.plans[0]!.expiresAt).toLocaleTimeString()}.
          </p>
          {liveApproval.heldGrant &&
            liveApproval.plans.some(
              (plan) =>
                plan.items.some((item) => item.hasConflict) ||
                (plan.treeSummary?.conflictCount ?? 0) > 0,
            ) && (
            <div className="files-conflict-policy" data-testid="files-conflict-policy">
              <label className="field">
                <span>If destination already exists</span>
                <select
                  aria-label="Conflict resolution"
                  value={liveApproval.plans[0]?.conflictPolicy ?? conflictPolicy}
                  disabled={replanningConflict}
                  onChange={(event) => {
                    void replanConflictPolicy(event.target.value as ConflictPolicy);
                  }}
                >
                  <option value="skip">Skip existing</option>
                  <option value="keepBoth">Keep both</option>
                  <option value="replace">Replace existing</option>
                </select>
              </label>
            </div>
          )}
          {liveApproval.plans.map((plan) => (
            <div className="file-plan" key={plan.id}>
              <strong>
                {plan.kind} · {plan.risk}
                {plan.conflictPolicy ? ` · Conflict: ${plan.conflictPolicy}` : ''}
              </strong>
              {plan.treeSummary && (
                <dl className="files-tree-summary" data-testid="files-tree-summary">
                  <dt>Folder</dt>
                  <dd>{plan.treeSummary.rootDisplay}</dd>
                  <dt>Directories</dt>
                  <dd>{plan.treeSummary.totalDirectories}</dd>
                  <dt>Files</dt>
                  <dd>{plan.treeSummary.totalFiles}</dd>
                  <dt>Total size</dt>
                  <dd>{formatTransferBytes(plan.treeSummary.totalBytes)}</dd>
                  <dt>Destination</dt>
                  <dd className="mono">{plan.treeSummary.destinationDisplay}</dd>
                  {plan.treeSummary.conflictCount > 0 && (
                    <>
                      <dt>Conflicts</dt>
                      <dd>{plan.treeSummary.conflictCount}</dd>
                    </>
                  )}
                </dl>
              )}
              {plan.items.map((item, index) => (
                <div key={index}>
                  <code>{item.sourceDisplay}</code> → <code>{item.destinationDisplay}</code>
                  {item.sizeBytes && ` · ${item.sizeBytes} bytes`}
                  {item.hasConflict && (
                    <span className="files-conflict-badge">
                      {item.action === 'replaceExisting'
                        ? 'Replace'
                        : item.action === 'keepBoth'
                          ? 'Keep both'
                          : item.action === 'skip'
                            ? 'Skip'
                            : 'Conflict'}
                    </span>
                  )}
                </div>
              ))}
            </div>
          ))}
          {liveApproval.openDocumentWarnings?.length ? (
            <Notice tone="warning" data-testid="files-open-doc-warning">
              {liveApproval.openDocumentWarnings.join(' ')}
            </Notice>
          ) : null}
          {liveApproval.plans.some((plan) => plan.kind === 'delete') && (
            <Notice>
              Delete is permanent. Directories must be empty; symbolic links are removed without
              following their target.
            </Notice>
          )}
          <div className="modal-actions">
            <Button onClick={() => { void discardPlans(); }}>Cancel</Button>
            <Button
              variant={
                liveApproval.plans.some(
                  (plan) =>
                    plan.kind === 'delete' ||
                    plan.items.some((item) => item.action === 'replaceExisting'),
                )
                  ? 'danger'
                  : 'primary'
              }
              disabled={replanningConflict}
              onClick={() => void executePlans()}
            >
              Approve and execute
            </Button>
          </div>
        </Modal>
      )}
      {activeRowContextMenu && (
        <div
          className="files-row-context-menu"
          role="menu"
          aria-label="Entry actions"
          style={{ left: activeRowContextMenu.x, top: activeRowContextMenu.y }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          {activeRowContextMenu.entry.kind === 'file' && (
            <>
              <button
                type="button"
                role="menuitem"
                disabled={!canMutate || !!editor}
                onClick={() => {
                  const target = activeRowContextMenu.entry;
                  setRowContextMenu(null);
                  void openInDetachedMonaco(target, {
                    onFilePolicyError: (message) => {
                      registry.clearHostError(host.id);
                      setBinaryOpenPrompt({
                        entry: target,
                        reason: message || `"${target.displayName}" cannot be opened in the inline text editor.`,
                        allowTryText: false,
                      });
                    },
                  });
                }}
              >
                <Icon name="edit" size={13} /> Edit in detached window
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={!canMutate || !!editor}
                onClick={() => {
                  const target = activeRowContextMenu.entry;
                  setRowContextMenu(null);
                  void openInMonaco(target, {
                    onFilePolicyError: (message) => {
                      registry.clearHostError(host.id);
                      setBinaryOpenPrompt({
                        entry: target,
                        reason: message || `"${target.displayName}" cannot be opened in the inline text editor.`,
                        allowTryText: false,
                      });
                    },
                  });
                }}
              >
                <Icon name="edit" size={13} /> Edit docked
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={!canMutate || !!editor}
                onClick={() => {
                  const target = activeRowContextMenu.entry;
                  setRowContextMenu(null);
                  void viewReadOnly(target);
                }}
              >
                <Icon name="eye" size={13} /> View (Read-only)
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={!canMutate}
                onClick={() => {
                  const target = activeRowContextMenu.entry;
                  const targetPaths = selected.has(target.path)
                    ? selectedEntries.filter((e) => e.kind === 'file').map((e) => e.path)
                    : [target.path];
                  setRowContextMenu(null);
                  void download(targetPaths.length > 0 ? targetPaths : [target.path]);
                }}
              >
                <Icon name="download" size={13} /> Download…
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={!canMutate}
                onClick={() => {
                  const target = activeRowContextMenu.entry;
                  setRowContextMenu(null);
                  openEntryDialog({ type: 'rename', entry: target, value: target.name });
                }}
              >
                <Icon name="edit" size={13} /> Rename
              </button>
            </>
          )}
          {activeRowContextMenu.entry.kind === 'directory' && (
            <>
              <button
                type="button"
                role="menuitem"
                disabled={!sftp}
                onClick={() => {
                  const target = activeRowContextMenu.entry;
                  setRowContextMenu(null);
                  if (sftp) void loadDirectory(sftp, target.path);
                }}
              >
                <Icon name="folderOpen" size={13} /> Open
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={!canMutate}
                onClick={() => {
                  const target = activeRowContextMenu.entry;
                  const targetPaths = selected.has(target.path)
                    ? selectedEntries
                        .filter((e) => e.kind === 'file' || e.kind === 'directory')
                        .map((e) => e.path)
                    : [target.path];
                  setRowContextMenu(null);
                  void download(targetPaths.length > 0 ? targetPaths : [target.path]);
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
              const target = activeRowContextMenu.entry;
              const targets = selected.has(target.path) && selectedEntries.length > 0
                ? selectedEntries
                : [target];
              setRowContextMenu(null);
              void prepareDelete(targets);
            }}
          >
            <Icon name="trash" size={13} /> Delete
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const target = activeRowContextMenu.entry;
              setRowContextMenu(null);
              void showProperties(target);
            }}
          >
            <Icon name="info" size={13} /> Properties
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const target = activeRowContextMenu.entry;
              setRowContextMenu(null);
              void handleCopyRemotePath(target.path);
            }}
          >
            <Icon name="copy" size={13} /> Copy path
          </button>
        </div>
      )}
      {activeEmptyContextMenu && (
        <div
          className="files-row-context-menu"
          role="menu"
          aria-label="Directory actions"
          style={{ left: activeEmptyContextMenu.x, top: activeEmptyContextMenu.y }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <button
            type="button"
            role="menuitem"
            disabled={!canRefresh}
            onClick={() => {
              setEmptyContextMenu(null);
              refreshCurrentDirectory();
            }}
          >
            <Icon name="refresh" size={13} /> Refresh
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={!canMutate}
            onClick={() => {
              setEmptyContextMenu(null);
              void upload();
            }}
          >
            <Icon name="upload" size={13} /> Upload files…
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={!canMutate}
            onClick={() => {
              setEmptyContextMenu(null);
              void uploadFolder();
            }}
          >
            <Icon name="folderUp" size={13} /> Upload folder…
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={!canMutate}
            onClick={() => {
              setEmptyContextMenu(null);
              openEntryDialog({ type: 'createFile', value: '' });
            }}
          >
            <Icon name="filePlus" size={13} /> New file…
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={!canMutate}
            onClick={() => {
              setEmptyContextMenu(null);
              openEntryDialog({ type: 'mkdir', value: '' });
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
              setEmptyContextMenu(null);
              if (target) void handleCopyRemotePath(target);
            }}
          >
            <Icon name="copy" size={13} /> Copy current path
          </button>
        </div>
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
        <Modal title="Remote properties" onClose={closePropertiesModal}>
          <dl className="properties">
            <dt>Name</dt><dd>{properties.displayName}</dd>
            <dt>Type</dt><dd>{properties.kind}</dd>
            <dt>Size</dt><dd>{properties.sizeBytes ?? 'Unknown'}</dd>
            <dt>Modified</dt><dd>{properties.modifiedAt ?? 'Unknown'}</dd>
            <dt>Permissions</dt><dd>{formatRemotePermissions(properties.permissions)}</dd>
            <dt>UID / GID</dt><dd>{properties.uid ?? 'Unknown'} / {properties.gid ?? 'Unknown'}</dd>
          </dl>
          {propertiesPermReadOnlyReason ? (
            <p className="properties-perm-readonly" role="note">{propertiesPermReadOnlyReason}</p>
          ) : propertiesPermEditable && propertiesCurrentMode !== null && permDraftMode !== null ? (
            <div className="properties-perm-editor">
              <div className="properties-perm-header">
                <strong>Edit permissions (POSIX)</strong>
                <code className="mono">{properties.path}</code>
              </div>
              {properties.kind === 'directory' && (
                <p className="properties-perm-note">Applies to this directory only (non-recursive).</p>
              )}
              <div className="properties-perm-grid" role="group" aria-label="POSIX permission bits">
                <span className="properties-perm-grid-head" aria-hidden="true" />
                <span className="properties-perm-grid-head">Read</span>
                <span className="properties-perm-grid-head">Write</span>
                <span className="properties-perm-grid-head">Execute</span>
                {([
                  { label: 'Owner', shift: 6 },
                  { label: 'Group', shift: 3 },
                  { label: 'Other', shift: 0 },
                ] as const).map(({ label, shift }) => (
                  <Fragment key={label}>
                    <span className="properties-perm-role">{label}</span>
                    {([
                      { perm: 'Read', weight: 4 },
                      { perm: 'Write', weight: 2 },
                      { perm: 'Execute', weight: 1 },
                    ] as const).map(({ perm, weight }) => {
                      const bit = weight << shift;
                      return (
                        <label key={perm} className="properties-perm-cell">
                          <input
                            type="checkbox"
                            aria-label={`${label} ${perm}`}
                            checked={(permDraftMode & bit) !== 0}
                            disabled={applyingPermissions || !canMutate}
                            onChange={() => togglePermissionBit(bit)}
                          />
                          <span>{weight}</span>
                        </label>
                      );
                    })}
                  </Fragment>
                ))}
              </div>
              <div className="properties-perm-controls">
                <label className="properties-perm-octal">
                  <span>Octal</span>
                  <input
                    type="text"
                    aria-label="Octal permissions"
                    inputMode="numeric"
                    maxLength={4}
                    value={permOctalInput}
                    disabled={applyingPermissions || !canMutate}
                    onChange={(event) => handlePermissionOctalChange(event.target.value)}
                  />
                </label>
                <span className="properties-perm-preview mono">
                  {formatOctalMode(propertiesCurrentMode)} → {formatOctalMode(permDraftMode)}
                </span>
              </div>
              {(permValidationError || permApplyError) && (
                <p className="properties-perm-error" role="alert">
                  {permValidationError ?? permApplyError}
                </p>
              )}
            </div>
          ) : null}
          <div className="modal-actions">
            <Button disabled={applyingPermissions} onClick={closePropertiesModal}>Close</Button>
            {propertiesPermEditable && propertiesCurrentMode !== null && (
              <Button
                variant="primary"
                disabled={
                  !canMutate ||
                  applyingPermissions ||
                  Boolean(permValidationError) ||
                  permDraftMode === null ||
                  permDraftMode === propertiesCurrentMode
                }
                onClick={() => void applyPermissions()}
              >
                {applyingPermissions ? 'Applying…' : 'Apply permissions'}
              </Button>
            )}
          </div>
        </Modal>
      )}
    </section>
  );
}

function compareOptionalBigInt(left: string | null, right: string | null) { if (left === right) return 0; if (left === null) return 1; if (right === null) return -1; const a = BigInt(left); const b = BigInt(right); return a < b ? -1 : a > b ? 1 : 0; }
function normalizeRemoteDirPath(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  if (!trimmed) return path.startsWith('/') ? '/' : '';
  return trimmed;
}
function formatProgress(job: TransferJob) {
  const filePrefix =
    job.totalFiles != null ? `${job.completedFiles ?? 0} / ${job.totalFiles} files · ` : '';
  if (!job.totalBytes) return `${filePrefix}${job.confirmedBytes} bytes`;
  const confirmed = BigInt(job.confirmedBytes);
  const total = BigInt(job.totalBytes);
  const percent = total === 0n ? 100n : (confirmed * 100n) / total;
  return `${filePrefix}${confirmed} / ${total} bytes (${percent}%)`;
}
function isActiveTransferState(state: TransferJob['state']): boolean {
  return (
    state === 'queued' ||
    state === 'preparing' ||
    state === 'awaitingDecision' ||
    state === 'transferring' ||
    state === 'cancelRequested' ||
    state === 'finalizing'
  );
}
function safeParseBigInt(raw: string): bigint {
  try {
    return BigInt(raw);
  } catch {
    return 0n;
  }
}
function formatTransferBytes(raw: string): string {
  const value = safeParseBigInt(raw);
  if (value <= 0n) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let idx = 0;
  let scaled = value;
  while (scaled >= 1024n && idx < units.length - 1) {
    scaled /= 1024n;
    idx += 1;
  }
  if (idx === 0) return `${value} B`;
  const denom = 1024n ** BigInt(idx);
  const whole = value / denom;
  const tenth = ((value % denom) * 10n) / denom;
  return `${whole}.${tenth} ${units[idx]}`;
}
function transferDisplayName(job: TransferJob): string {
  const full = job.direction === 'upload' ? job.destinationDisplay : job.sourceDisplay;
  const normalized = full.replaceAll('\\', '/');
  const slash = normalized.lastIndexOf('/');
  return slash >= 0 && slash < normalized.length - 1 ? normalized.slice(slash + 1) : full;
}
function transferStatusVerb(job: TransferJob): string {
  if (job.state === 'completed') return job.direction === 'upload' ? 'Uploaded' : 'Downloaded';
  if (job.state === 'failed' || job.state === 'outcomeUnknown') return 'Failed';
  if (job.state === 'cancelled') return 'Cancelled';
  if (job.state === 'queued') return 'Queued';
  if (job.state === 'preparing') return 'Preparing';
  if (job.state === 'finalizing') return 'Finalizing';
  if (job.state === 'cancelRequested') return 'Cancelling';
  return job.direction === 'upload' ? 'Uploading' : 'Downloading';
}
