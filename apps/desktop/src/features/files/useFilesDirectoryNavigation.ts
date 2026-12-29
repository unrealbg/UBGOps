import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MutableRefObject,
} from 'react';
import type { SftpSessionInfo } from '@ubgops/protocol';
import { applicationError, filesApi } from '../../api/client';
import { isSftpRefreshShortcut } from '../../browserNavigationGuard';
import { sameSftpSession } from '../workspace/useHostSftpSession';
import type { useReadOnlyEditor } from '../editor/ReadOnlyEditorRegistry';
import { buildRemoteBreadcrumbs, parentRemotePath } from './remotePath';
import {
  compareOptionalBigInt,
  type Approval,
  type DirectoryListing,
  type FilesSortKey,
  type FilesWorkspaceProps,
  type RefreshErrorState,
} from './filesWorkspaceTypes';
import { useFilesCoalescedRefresh } from './useFilesCoalescedRefresh';

type ReadOnlyEditorRegistryValue = ReturnType<typeof useReadOnlyEditor>;

export interface UseFilesDirectoryNavigationParams {
  readonly sftp: SftpSessionInfo | null;
  readonly connected: boolean;
  readonly ownsConnection: boolean;
  readonly visible: boolean;
  readonly hasEditor: boolean;
  readonly mounted: MutableRefObject<boolean>;
  readonly visibleNow: MutableRefObject<boolean>;
  readonly activeSession: MutableRefObject<SftpSessionInfo | null>;
  readonly registry: ReadOnlyEditorRegistryValue;
  readonly registryRef: MutableRefObject<ReadOnlyEditorRegistryValue>;
  readonly onResetApprovalState: () => void;
  readonly setApproval: (next: Approval | null) => void;
  readonly setError: (next: string | null) => void;
  readonly setBlockedByMonacoEditor: (next: boolean) => void;
  readonly clearAuditWarning: () => void;
  readonly setBreadcrumbMenuOpen: (next: boolean) => void;
  readonly reportFilesGuardNow: (forcedActive?: boolean) => void;
  readonly onDirectorySnapshotChange?: FilesWorkspaceProps['onDirectorySnapshotChange'];
  readonly hasOpenMenuRef?: MutableRefObject<boolean>;
}

export function useFilesDirectoryNavigation({
  sftp,
  connected,
  ownsConnection,
  visible,
  hasEditor,
  mounted,
  visibleNow,
  activeSession,
  registry,
  registryRef,
  onResetApprovalState,
  setApproval,
  setError,
  setBlockedByMonacoEditor,
  clearAuditWarning,
  setBreadcrumbMenuOpen,
  reportFilesGuardNow,
  onDirectorySnapshotChange,
  hasOpenMenuRef,
}: UseFilesDirectoryNavigationParams) {
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [address, setAddress] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const historyRef = useRef<string[]>([]);
  const historyIndexRef = useRef(-1);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const selectionAnchorRef = useRef<string | null>(null);
  const [filter, setFilter] = useState('');
  const [filterOpen, setFilterOpen] = useState(true);
  const [showHidden, setShowHidden] = useState(false);
  const [sort, setSort] = useState<FilesSortKey>('name');
  const [descending, setDescending] = useState(false);
  const [loading, setLoading] = useState(false);
  const [refreshError, setRefreshError] = useState<RefreshErrorState | null>(null);

  const requestGeneration = useRef(0);
  const loadedSessionRef = useRef<SftpSessionInfo | null>(null);
  const listingPathRef = useRef<string | null>(null);
  const confirmedSaveRevisionRef = useRef(registry.confirmedSaveRevision);
  const refreshBridgeRef = useRef<{
    reset: () => void;
    recordWatermark: (sessionKey: string, dirPath: string, seq: number) => void;
  }>({ reset: () => undefined, recordWatermark: () => undefined });

  useLayoutEffect(() => {
    confirmedSaveRevisionRef.current = registry.confirmedSaveRevision;
  }, [registry.confirmedSaveRevision]);

  useLayoutEffect(() => {
    listingPathRef.current = listing?.path ?? null;
  }, [listing]);

  const listingMatchesCurrentSftp =
    !listing ||
    (!!sftp &&
      listing.hostId === sftp.hostId &&
      listing.hostSessionId === sftp.hostSessionId &&
      listing.sftpSessionId === sftp.id);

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
        refreshBridgeRef.current.reset();
        setRefreshError(null);
      }
      const preFetchRevision = confirmedSaveRevisionRef.current;
      const generation = ++requestGeneration.current;
      if (!isFollow) setLoading(true);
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
        const ackSeq = isPreserveRefresh ? (mode.acknowledgeSeq ?? preFetchRevision) : preFetchRevision;
        refreshBridgeRef.current.recordWatermark(sessionKey, result.path, ackSeq);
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
          if (selectionAnchorRef.current && !presentPaths.has(selectionAnchorRef.current)) {
            selectionAnchorRef.current = null;
          }
          setSelected((current) => {
            if (current.size === 0) return current;
            const next = new Set<string>();
            for (const item of current) {
              if (presentPaths.has(item)) next.add(item);
            }
            return next.size === current.size ? current : next;
          });
        } else {
          selectionAnchorRef.current = null;
          setAddress(result.path);
          setSelected(new Set());
          setBreadcrumbMenuOpen(false);
        }
        if (
          mode.type === 'push' ||
          (mode.type === 'follow' && historyRef.current[historyIndexRef.current] !== result.path)
        ) {
          const nextHistory = [...historyRef.current.slice(0, historyIndexRef.current + 1), result.path];
          const nextIndex = nextHistory.length - 1;
          historyRef.current = nextHistory;
          historyIndexRef.current = nextIndex;
          setHistory(nextHistory);
          setHistoryIndex(nextIndex);
        } else if (mode.type === 'replace') {
          historyRef.current = [result.path];
          historyIndexRef.current = 0;
          setHistory([result.path]);
          setHistoryIndex(0);
        } else if (mode.type === 'history' && typeof mode.targetIndex === 'number') {
          const boundedIndex = Math.max(0, Math.min(historyRef.current.length - 1, mode.targetIndex));
          historyIndexRef.current = boundedIndex;
          setHistoryIndex(boundedIndex);
        }
        return true;
      } catch (reason) {
        if (mounted.current && generation === requestGeneration.current) {
          if (isFollow) return false;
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
    [activeSession, mounted, registryRef, setBlockedByMonacoEditor, setBreadcrumbMenuOpen, setError],
  );

  const coalesced = useFilesCoalescedRefresh({
    mounted,
    visibleNow,
    activeSession,
    listingPathRef,
    confirmedSaveRevisionRef,
    loadDirectory,
  });

  useLayoutEffect(() => {
    refreshBridgeRef.current = {
      reset: coalesced.resetCoalescedRefresh,
      recordWatermark: coalesced.recordDirRefreshWatermark,
    };
  }, [coalesced.recordDirRefreshWatermark, coalesced.resetCoalescedRefresh]);

  const { resetCoalescedRefresh, checkInvalidationRefresh, getLastDirSeq, triggerCoalescedRefresh } = coalesced;

  const resetNavigationForOwnerChange = useCallback(() => {
    requestGeneration.current += 1;
    loadedSessionRef.current = null;
    resetCoalescedRefresh();
  }, [resetCoalescedRefresh]);

  useEffect(() => {
    if (!sftp) {
      loadedSessionRef.current = null;
      resetCoalescedRefresh();
      requestGeneration.current += 1;
      onResetApprovalState();
      reportFilesGuardNow();
      let active = true;
      void Promise.resolve().then(() => {
        if (!active || !mounted.current) return;
        setApproval(null);
        setRefreshError(null);
        clearAuditWarning();
      });
      return () => { active = false; };
    }
    if (!visible) return;
    if (loadedSessionRef.current !== null && sameSftpSession(loadedSessionRef.current, sftp)) return;
    loadedSessionRef.current = sftp;
    onResetApprovalState();
    reportFilesGuardNow();
    const targetPath = listingPathRef.current;
    let active = true;
    void Promise.resolve().then(() => {
      if (!active || !mounted.current) return;
      setApproval(null);
      void loadDirectory(sftp, targetPath ?? sftp.rootPath, targetPath ? { type: 'history' } : { type: 'replace' });
    });
    return () => { active = false; };
  }, [clearAuditWarning, loadDirectory, mounted, onResetApprovalState, reportFilesGuardNow, resetCoalescedRefresh, setApproval, sftp, visible]);

  useEffect(() => {
    if (!visible || !sftp || !connected || !ownsConnection || !listing || !listingMatchesCurrentSftp) return;
    const invalidation = registryRef.current.getSessionConfirmedInvalidations(sftp);
    const dirInvalidation = invalidation.directories.find((entry) => entry.parentPath === listing.path);
    const lastDirSeq = getLastDirSeq(sftp, listing.path);
    const overflowSeq = invalidation.overflowSeq !== null && lastDirSeq < invalidation.overflowSeq ? invalidation.overflowSeq : 0;
    const requiredSeq = Math.max(dirInvalidation?.seq ?? 0, overflowSeq);
    if (!checkInvalidationRefresh(sftp, listing, requiredSeq)) return;
    let active = true;
    void Promise.resolve().then(() => {
      if (active && mounted.current) triggerCoalescedRefresh(sftp, listing.path, requiredSeq);
    });
    return () => { active = false; };
  }, [checkInvalidationRefresh, connected, getLastDirSeq, listing, listingMatchesCurrentSftp, mounted, ownsConnection, registry.confirmedSaveRevision, registryRef, sftp, triggerCoalescedRefresh, visible]);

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
  const toggle = useCallback((path: string, checked: boolean) => {
    selectionAnchorRef.current = path;
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(path);
      else next.delete(path);
      return next;
    });
  }, []);

  const selectEntry = useCallback(
    (
      path: string,
      options?: {
        shiftKey?: boolean;
        ctrlKey?: boolean;
        metaKey?: boolean;
        fromCheckbox?: boolean;
      },
    ) => {
      const clickedIndex = entries.findIndex((entry) => entry.path === path);
      if (clickedIndex === -1) return;
      if (options?.shiftKey) {
        const additive = Boolean(options.ctrlKey || options.metaKey);
        setSelected((current) => {
          let anchorPath = selectionAnchorRef.current;
          let anchorIndex = anchorPath
            ? entries.findIndex((entry) => entry.path === anchorPath)
            : -1;
          if (anchorIndex === -1) {
            const firstSelected = entries.find((entry) => current.has(entry.path));
            if (firstSelected) {
              anchorPath = firstSelected.path;
              anchorIndex = entries.findIndex((entry) => entry.path === anchorPath);
            } else {
              anchorPath = path;
              anchorIndex = clickedIndex;
            }
          }
          selectionAnchorRef.current = anchorPath;
          const start = Math.min(anchorIndex, clickedIndex);
          const end = Math.max(anchorIndex, clickedIndex);
          const next = additive ? new Set(current) : new Set<string>();
          for (let index = start; index <= end; index += 1) {
            const item = entries[index];
            if (item) next.add(item.path);
          }
          return next;
        });
        return;
      }
      if (options?.ctrlKey || options?.metaKey || options?.fromCheckbox) {
        selectionAnchorRef.current = path;
        setSelected((current) => {
          const next = new Set(current);
          if (next.has(path)) next.delete(path);
          else next.add(path);
          return next;
        });
        return;
      }
      selectionAnchorRef.current = path;
      setSelected(new Set([path]));
    },
    [entries],
  );

  const selectAllVisible = useCallback(() => {
    const next = new Set(entries.map((entry) => entry.path));
    if (
      !selectionAnchorRef.current ||
      !entries.some((entry) => entry.path === selectionAnchorRef.current)
    ) {
      selectionAnchorRef.current = entries[0]?.path ?? null;
    }
    setSelected(next);
  }, [entries]);

  const clearSelection = useCallback(() => {
    selectionAnchorRef.current = null;
    setSelected((current) => (current.size === 0 ? current : new Set()));
  }, []);

  const setSelectedWithAnchor = useCallback(
    (next: Set<string>, anchor?: string | null) => {
      if (anchor !== undefined) {
        selectionAnchorRef.current = anchor;
      }
      setSelected(next);
    },
    [],
  );

  const currentPath = listing?.path ?? null;
  const parentPath = currentPath ? parentRemotePath(currentPath) : null;
  const breadcrumbs = useMemo(() => (currentPath ? buildRemoteBreadcrumbs(currentPath) : []), [currentPath]);
  const availableViewerFiles = useMemo(
    () => (listing?.entries ?? []).filter((entry) => entry.kind === 'file').map((entry) => ({
      name: entry.name,
      displayName: entry.displayName,
      path: entry.path,
      sizeBytes: entry.sizeBytes,
    })),
    [listing],
  );
  const canGoBack = !!sftp && historyIndex > 0;
  const canGoForward = !!sftp && historyIndex >= 0 && historyIndex < history.length - 1;
  const canGoParent = !!sftp && !!parentPath && !loading;
  const canRefresh = !!sftp && !!listing && !loading;

  const visitHistory = useCallback((index: number) => {
    const target = historyRef.current[index];
    if (!sftp || !connected || !ownsConnection || !target) return;
    void loadDirectory(sftp, target, { type: 'history', targetIndex: index });
  }, [connected, loadDirectory, ownsConnection, sftp]);

  const up = useCallback(() => {
    if (!listing || !sftp || loading) return;
    const target = parentRemotePath(listing.path);
    if (target) void loadDirectory(sftp, target);
  }, [listing, loadDirectory, loading, sftp]);

  const refreshCurrentDirectory = useCallback(() => {
    const activeSftp = activeSession.current ?? sftp;
    const targetPath = listingPathRef.current ?? listing?.path ?? null;
    if (!activeSftp || !targetPath || loading) return;
    void loadDirectory(activeSftp, targetPath, { type: 'refresh-preserve' });
  }, [activeSession, listing?.path, loadDirectory, loading, sftp]);

  useEffect(() => {
    if (!visible || !sftp || hasEditor) return;
    const handleWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!isSftpRefreshShortcut(event)) return;
      if (document.querySelector('dialog[open]')) return;
      event.preventDefault();
      if (event.repeat) return;
      refreshCurrentDirectory();
    };
    window.addEventListener('keydown', handleWindowKeyDown);
    return () => window.removeEventListener('keydown', handleWindowKeyDown);
  }, [hasEditor, refreshCurrentDirectory, sftp, visible]);

  const handleWorkspaceKeyDown = useCallback((event: KeyboardEvent<HTMLElement>) => {
    if (hasEditor || !sftp) return;
    if (document.querySelector('dialog[open]')) return;
    const target = event.target;
    if (target instanceof HTMLElement && target.closest('input, textarea, select, [contenteditable="true"], .monaco-editor, .readonly-editor-panel')) {
      return;
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'a') {
      event.preventDefault();
      selectAllVisible();
      return;
    }
    if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key === 'Escape') {
      if (!event.defaultPrevented && !hasOpenMenuRef?.current && selected.size > 0) {
        event.preventDefault();
        clearSelection();
      }
      return;
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      if (event.key === 'ArrowLeft' && canGoBack) { event.preventDefault(); visitHistory(historyIndex - 1); }
      else if (event.key === 'ArrowRight' && canGoForward) { event.preventDefault(); visitHistory(historyIndex + 1); }
      else if (event.key === 'ArrowUp' && canGoParent) { event.preventDefault(); up(); }
    }
  }, [canGoBack, canGoForward, canGoParent, clearSelection, hasEditor, hasOpenMenuRef, historyIndex, selectAllVisible, selected.size, sftp, up, visitHistory]);

  useEffect(() => {
    onDirectorySnapshotChange?.({ currentPath, files: availableViewerFiles });
  }, [availableViewerFiles, currentPath, onDirectorySnapshotChange]);

  return {
    listing,
    listingMatchesCurrentSftp,
    listingPathRef,
    address,
    setAddress,
    historyIndex,
    selected,
    setSelected,
    selectedEntries,
    filter,
    setFilter,
    filterOpen,
    setFilterOpen,
    showHidden,
    setShowHidden,
    sort,
    setSort,
    descending,
    setDescending,
    loading,
    refreshError,
    setRefreshError,
    entries,
    currentPath,
    parentPath,
    breadcrumbs,
    availableViewerFiles,
    canGoBack,
    canGoForward,
    canGoParent,
    canRefresh,
    toggle,
    selectEntry,
    selectAllVisible,
    clearSelection,
    setSelectedWithAnchor,
    loadDirectory,
    triggerCoalescedRefresh,
    triggerCoalescedRefreshRef: coalesced.triggerCoalescedRefreshRef,
    visitHistory,
    up,
    refreshCurrentDirectory,
    handleWorkspaceKeyDown,
    resetNavigationForOwnerChange,
  };
}
