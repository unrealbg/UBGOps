import { useEffect, useLayoutEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type {
  ConflictPolicy,
  FileOperationPlan,
  RemoteEntry,
  RemoteTextDocument,
  SftpSessionInfo,
} from '@ubgops/protocol';
import { applicationError, filesApi } from '../../api/client';
import { normalizeRemotePath, resolveTildeRemotePath } from './remotePath';
import type { TerminalCwdSignal } from '../terminal/terminalCwd';
import { normalizeRemotePathForMatch } from './filesWorkspaceSync';
import { sameSftpSession } from '../workspace/useHostSftpSession';
import {
  FOLLOW_NEGATIVE_CACHE_CAP,
  FOLLOW_NEGATIVE_CACHE_TTL_MS,
  FOLLOW_TERMINAL_DEBOUNCE_MS,
  isPointInsideRect,
  type BinaryOpenPrompt,
  type EmptyContextMenuState,
  type HeldTransferGrant,
  type RowContextMenuState,
} from './filesWorkspaceTypes';

export interface UseFilesFollowAndDragDropParams {
  hostId: string;
  sftp: SftpSessionInfo | null;
  connected: boolean;
  ownsConnection: boolean;
  stale: boolean;
  visible: boolean;
  loading: boolean;
  filesGuardActive: boolean;
  properties: RemoteEntry | null;
  editor: RemoteTextDocument | null;
  binaryOpenPrompt: BinaryOpenPrompt | null;
  activeRowContextMenu: RowContextMenuState | null;
  activeEmptyContextMenu: EmptyContextMenuState | null;
  breadcrumbMenuOpen: boolean;
  actionsMenuOpen: boolean;
  dragHoverCount: number | null;
  hasActiveTransfer: boolean;
  followTerminalFolder: boolean;
  terminalCwd: TerminalCwdSignal | null;
  conflictPolicy: ConflictPolicy;
  mounted: MutableRefObject<boolean>;
  visibleNow: MutableRefObject<boolean>;
  activeSession: MutableRefObject<SftpSessionInfo | null>;
  approvalGeneration: MutableRefObject<number>;
  listingPathRef: MutableRefObject<string | null>;
  workspaceRef: MutableRefObject<HTMLElement | null>;
  followDebounceTimerRef: MutableRefObject<number | null>;
  followNegativeCacheRef: MutableRefObject<{ sessionKey: string; entries: Map<string, number> } | null>;
  loadDirectory: (
    session: SftpSessionInfo,
    path: string,
    mode?: { type: 'follow' | 'history' | 'refresh-preserve'; preserveError?: boolean },
  ) => Promise<boolean>;
  setRowContextMenu: Dispatch<SetStateAction<RowContextMenuState | null>>;
  setEmptyContextMenu: Dispatch<SetStateAction<EmptyContextMenuState | null>>;
  setDragHoverCount: Dispatch<SetStateAction<number | null>>;
  setError: Dispatch<SetStateAction<string | null>>;
  isCurrent: (session: SftpSessionInfo, generation: number) => boolean;
  beginPlanningFileOp: () => void;
  endPlanningFileOp: () => void;
  runOrPublishTransferPlan: (
    session: SftpSessionInfo,
    generation: number,
    plan: FileOperationPlan,
    heldGrant?: HeldTransferGrant,
  ) => Promise<void>;
}

export function useFilesFollowAndDragDrop({
  hostId,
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
}: UseFilesFollowAndDragDropParams) {
  const dragDropCallbacksRef = useRef({
    isCurrent,
    beginPlanningFileOp,
    endPlanningFileOp,
    runOrPublishTransferPlan,
  });

  useLayoutEffect(() => {
    dragDropCallbacksRef.current = {
      isCurrent,
      beginPlanningFileOp,
      endPlanningFileOp,
      runOrPublishTransferPlan,
    };
  });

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
    const addressInputId = `files-address-${hostId}`;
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
        if (
          !currentCache.entries.has(resolved) &&
          currentCache.entries.size >= FOLLOW_NEGATIVE_CACHE_CAP
        ) {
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
    activeSession,
    binaryOpenPrompt,
    breadcrumbMenuOpen,
    connected,
    dragHoverCount,
    editor,
    filesGuardActive,
    followDebounceTimerRef,
    followNegativeCacheRef,
    followTerminalFolder,
    hasActiveTransfer,
    hostId,
    listingPathRef,
    loadDirectory,
    loading,
    mounted,
    ownsConnection,
    properties,
    sftp,
    stale,
    terminalCwd,
    visible,
    visibleNow,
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
  }, [activeEmptyContextMenu, activeRowContextMenu, setEmptyContextMenu, setRowContextMenu]);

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
    )
      .then((fn) => {
        if (disposed) fn();
        else unlistenHover = fn;
      })
      .catch(() => undefined);
    void listen<{ dropId: string; x: number; y: number; itemCount: number; displayNames: string[] }>(
      'ubgops://sftp-drag-drop',
      (event) => {
        if (disposed) return;
        setDragHoverCount(null);
        const { dropId, x, y } = event.payload;
        const liveSftp = activeSession.current;
        const targetDir = listingPathRef.current;
        if (
          !hitCountFromEvent(x, y) ||
          !liveSftp ||
          !targetDir ||
          !connected ||
          !ownsConnection ||
          stale ||
          editor
        ) {
          void filesApi.discardDragDrop(dropId).catch(() => undefined);
          return;
        }
        const generation = approvalGeneration.current;
        setError(null);
        dragDropCallbacksRef.current.beginPlanningFileOp();
        void (async () => {
          try {
            const grant = await filesApi.claimDragDropUpload(liveSftp, dropId);
            if (!dragDropCallbacksRef.current.isCurrent(liveSftp, generation)) {
              void filesApi.discardGrant(liveSftp, grant.id).catch(() => undefined);
              return;
            }
            const plan = await filesApi.planUpload(liveSftp, grant.id, targetDir, conflictPolicy, true);
            await dragDropCallbacksRef.current.runOrPublishTransferPlan(liveSftp, generation, plan, {
              kind: 'upload',
              grantId: grant.id,
              remoteDirectory: targetDir,
            });
          } catch (reason) {
            if (dragDropCallbacksRef.current.isCurrent(liveSftp, generation)) {
              setError(applicationError(reason).message);
            }
          } finally {
            dragDropCallbacksRef.current.endPlanningFileOp();
          }
        })();
      },
    )
      .then((fn) => {
        if (disposed) fn();
        else unlistenDrop = fn;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      setDragHoverCount(null);
      unlistenHover?.();
      unlistenDrop?.();
    };
  }, [
    activeSession,
    approvalGeneration,
    connected,
    conflictPolicy,
    editor,
    listingPathRef,
    ownsConnection,
    setDragHoverCount,
    setError,
    stale,
    visible,
    workspaceRef,
  ]);
}
