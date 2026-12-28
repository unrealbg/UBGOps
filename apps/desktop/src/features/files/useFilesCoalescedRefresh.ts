import {
  useCallback,
  useLayoutEffect,
  useRef,
  type MutableRefObject,
} from 'react';
import type { SftpSessionInfo } from '@ubgops/protocol';
import { sameSftpSession } from '../workspace/useHostSftpSession';
import type { DirectoryListing } from './filesWorkspaceTypes';

export interface UseFilesCoalescedRefreshParams {
  readonly mounted: MutableRefObject<boolean>;
  readonly visibleNow: MutableRefObject<boolean>;
  readonly activeSession: MutableRefObject<SftpSessionInfo | null>;
  readonly listingPathRef: MutableRefObject<string | null>;
  readonly confirmedSaveRevisionRef: MutableRefObject<number>;
  readonly loadDirectory: (
    session: SftpSessionInfo,
    target: string,
    mode?:
      | { type: 'push' }
      | { type: 'replace' }
      | { type: 'history'; targetIndex?: number; preserveError?: boolean }
      | { type: 'refresh-preserve'; acknowledgeSeq?: number }
      | { type: 'follow' },
  ) => Promise<boolean>;
}

export function useFilesCoalescedRefresh({
  mounted,
  visibleNow,
  activeSession,
  listingPathRef,
  confirmedSaveRevisionRef,
  loadDirectory,
}: UseFilesCoalescedRefreshParams) {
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
  const triggerCoalescedRefreshRef = useRef<
    (
      initialSession: SftpSessionInfo,
      initialPath: string,
      initialAckSeq?: number,
      options?: { force?: boolean },
    ) => void
  >(() => undefined);

  const resetCoalescedRefresh = useCallback(() => {
    inFlightRefreshRef.current = null;
    queuedRefreshRef.current = null;
    lastConfirmedRefreshSeqByDirRef.current = null;
  }, []);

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
      if (!options?.force && listingPathRef.current !== initialPath) return;
      const initialKey = `${initialSession.hostId}:${initialSession.hostSessionId}:${initialSession.id}`;
      const requestedAckSeq =
        initialAckSeq > 0 ? initialAckSeq : confirmedSaveRevisionRef.current;
      const lastBucket = lastConfirmedRefreshSeqByDirRef.current;
      const lastDirSeq =
        lastBucket && lastBucket.sessionKey === initialKey
          ? (lastBucket.byDir.get(initialPath) ?? 0)
          : 0;
      if (!options?.force && requestedAckSeq > 0 && requestedAckSeq <= lastDirSeq) return;
      const activeRefresh = inFlightRefreshRef.current;
      if (
        activeRefresh &&
        activeRefresh.sessionKey === initialKey &&
        activeRefresh.path === initialPath
      ) {
        if (!options?.force && requestedAckSeq <= activeRefresh.coveredSeq) return;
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
          inFlightRefreshRef.current = { token, sessionKey, path: nextPath, coveredSeq };
          try {
            await loadDirectory(nextSession, nextPath, {
              type: 'refresh-preserve',
              acknowledgeSeq: coveredSeq,
            });
          } finally {
            if (inFlightRefreshRef.current?.token === token) inFlightRefreshRef.current = null;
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
    [activeSession, confirmedSaveRevisionRef, listingPathRef, loadDirectory, mounted, visibleNow],
  );

  useLayoutEffect(() => {
    triggerCoalescedRefreshRef.current = triggerCoalescedRefresh;
  }, [triggerCoalescedRefresh]);

  const checkInvalidationRefresh = useCallback(
    (sftp: SftpSessionInfo, listing: DirectoryListing, requiredSeq: number): boolean => {
      const sessionKey = `${sftp.hostId}:${sftp.hostSessionId}:${sftp.id}`;
      const lastBucket = lastConfirmedRefreshSeqByDirRef.current;
      const lastDirSeq =
        lastBucket && lastBucket.sessionKey === sessionKey
          ? (lastBucket.byDir.get(listing.path) ?? 0)
          : 0;
      if (requiredSeq <= 0 || requiredSeq <= lastDirSeq) return false;
      const activeRefresh = inFlightRefreshRef.current;
      if (
        activeRefresh &&
        activeRefresh.sessionKey === sessionKey &&
        activeRefresh.path === listing.path &&
        requiredSeq <= activeRefresh.coveredSeq
      ) {
        return false;
      }
      return true;
    },
    [],
  );

  const getLastDirSeq = useCallback((sftp: SftpSessionInfo, path: string): number => {
    const sessionKey = `${sftp.hostId}:${sftp.hostSessionId}:${sftp.id}`;
    const lastBucket = lastConfirmedRefreshSeqByDirRef.current;
    return lastBucket && lastBucket.sessionKey === sessionKey
      ? (lastBucket.byDir.get(path) ?? 0)
      : 0;
  }, []);

  return {
    inFlightRefreshRef,
    queuedRefreshRef,
    lastConfirmedRefreshSeqByDirRef,
    triggerCoalescedRefresh,
    triggerCoalescedRefreshRef,
    resetCoalescedRefresh,
    recordDirRefreshWatermark,
    checkInvalidationRefresh,
    getLastDirSeq,
  };
}
