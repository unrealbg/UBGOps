import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import type { SftpSessionInfo, TransferJob } from '@ubgops/protocol';
import { filesApi } from '../../api/client';
import type { useReadOnlyEditor } from '../editor/ReadOnlyEditorRegistry';

type ReadOnlyEditorRegistryValue = ReturnType<typeof useReadOnlyEditor>;
import {
  isActiveTransferState,
  jobSessionKey,
  transferSessionKey,
  type FilesWorkspaceProps,
  type RecentTerminalStripState,
} from './filesWorkspaceTypes';

export interface UseFilesTransferLifecycleParams {
  readonly hostId: string;
  readonly sftp: SftpSessionInfo | null;
  readonly connected: boolean;
  readonly visible: boolean;
  readonly legacyTransferActive: boolean;
  readonly mounted: MutableRefObject<boolean>;
  readonly registry: ReadOnlyEditorRegistryValue;
  readonly ingestTransferSnapshotRef: MutableRefObject<(value: TransferJob[]) => void>;
  readonly onTransfersCountChange?: FilesWorkspaceProps['onTransfersCountChange'];
}

export function useFilesTransferLifecycle({
  hostId,
  sftp,
  connected,
  visible,
  legacyTransferActive,
  mounted,
  registry,
  ingestTransferSnapshotRef,
  onTransfersCountChange,
}: UseFilesTransferLifecycleParams) {
  const [transfers, setTransfers] = useState<TransferJob[]>([]);
  const [transferSpeeds, setTransferSpeeds] = useState<Record<string, number>>({});
  const [recentTerminalStrip, setRecentTerminalStrip] = useState<RecentTerminalStripState | null>(
    null,
  );
  const [unacknowledgedUnknownJobs, setUnacknowledgedUnknownJobs] = useState<TransferJob[]>([]);

  const transfersRef = useRef<TransferJob[]>([]);
  const transferSpeedSampleRef = useRef<Map<string, { bytes: bigint; timeMs: number; bps: number }>>(
    new Map(),
  );
  const trackedTransferIdsBySessionRef = useRef<Map<string, Set<string>>>(new Map());
  const recentTerminalStripRef = useRef<RecentTerminalStripState | null>(null);
  const unacknowledgedUnknownJobsRef = useRef<TransferJob[]>([]);
  const dismissedUnknownJobIdsBySessionRef = useRef<Map<string, Set<string>>>(new Map());
  const lastSftpSessionKeyRef = useRef<string | null>(null);
  const recentTerminalTimerRef = useRef<number | null>(null);
  const uploadRefreshBaselineInitializedRef = useRef(false);
  const autoRefreshedUploadJobIdsRef = useRef<Set<string>>(new Set());
  const pendingUploadRefreshDirsRef = useRef<Set<string>>(new Set());
  const uploadAutoRefreshTimerRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    transfersRef.current = transfers;
  }, [transfers]);

  useEffect(() => {
    return () => {
      if (recentTerminalTimerRef.current !== null) {
        window.clearTimeout(recentTerminalTimerRef.current);
        recentTerminalTimerRef.current = null;
      }
      if (uploadAutoRefreshTimerRef.current !== null) {
        window.clearTimeout(uploadAutoRefreshTimerRef.current);
        uploadAutoRefreshTimerRef.current = null;
      }
    };
  }, []);

  const resetTransfersForOwnerChange = useCallback(() => {
    trackedTransferIdsBySessionRef.current.clear();
    transferSpeedSampleRef.current.clear();
    recentTerminalStripRef.current = null;
    unacknowledgedUnknownJobsRef.current = [];
    dismissedUnknownJobIdsBySessionRef.current.clear();
    lastSftpSessionKeyRef.current = null;
    if (recentTerminalTimerRef.current !== null) {
      window.clearTimeout(recentTerminalTimerRef.current);
      recentTerminalTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    uploadRefreshBaselineInitializedRef.current = false;
    autoRefreshedUploadJobIdsRef.current.clear();
    pendingUploadRefreshDirsRef.current.clear();
    trackedTransferIdsBySessionRef.current.clear();
    transferSpeedSampleRef.current.clear();
    recentTerminalStripRef.current = null;
    unacknowledgedUnknownJobsRef.current = [];
    dismissedUnknownJobIdsBySessionRef.current.clear();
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
        setUnacknowledgedUnknownJobs([]);
      }
    });
    return () => {
      active = false;
    };
  }, [hostId, mounted]);

  useEffect(() => {
    let shouldClearStrip = false;
    let nextUnknownJobs: TransferJob[] | null = null;
    if (!connected) {
      trackedTransferIdsBySessionRef.current.clear();
      transferSpeedSampleRef.current.clear();
      dismissedUnknownJobIdsBySessionRef.current.clear();
      lastSftpSessionKeyRef.current = null;
      if (recentTerminalStripRef.current !== null) {
        shouldClearStrip = true;
      }
      if (unacknowledgedUnknownJobsRef.current.length > 0) {
        unacknowledgedUnknownJobsRef.current = [];
        nextUnknownJobs = [];
      }
    } else if (sftp) {
      const liveKey = transferSessionKey(sftp);
      lastSftpSessionKeyRef.current = liveKey;
      for (const key of Array.from(trackedTransferIdsBySessionRef.current.keys())) {
        if (key !== liveKey) {
          trackedTransferIdsBySessionRef.current.delete(key);
        }
      }
      for (const key of Array.from(dismissedUnknownJobIdsBySessionRef.current.keys())) {
        if (key !== liveKey) {
          dismissedUnknownJobIdsBySessionRef.current.delete(key);
        }
      }
      if (
        recentTerminalStripRef.current &&
        jobSessionKey(recentTerminalStripRef.current.job) !== liveKey
      ) {
        shouldClearStrip = true;
      }
      const filtered = unacknowledgedUnknownJobsRef.current.filter(
        (job) => jobSessionKey(job) === liveKey,
      );
      if (filtered.length !== unacknowledgedUnknownJobsRef.current.length) {
        unacknowledgedUnknownJobsRef.current = filtered;
        nextUnknownJobs = filtered;
      }
    } else if (lastSftpSessionKeyRef.current !== null) {
      const retiredKey = lastSftpSessionKeyRef.current;
      trackedTransferIdsBySessionRef.current.delete(retiredKey);
      dismissedUnknownJobIdsBySessionRef.current.delete(retiredKey);
      lastSftpSessionKeyRef.current = null;
      if (
        recentTerminalStripRef.current &&
        jobSessionKey(recentTerminalStripRef.current.job) === retiredKey
      ) {
        shouldClearStrip = true;
      }
      const filtered = unacknowledgedUnknownJobsRef.current.filter(
        (job) => jobSessionKey(job) !== retiredKey,
      );
      if (filtered.length !== unacknowledgedUnknownJobsRef.current.length) {
        unacknowledgedUnknownJobsRef.current = filtered;
        nextUnknownJobs = filtered;
      }
    }
    if (!shouldClearStrip && nextUnknownJobs === null) return;
    if (shouldClearStrip) {
      recentTerminalStripRef.current = null;
      if (recentTerminalTimerRef.current !== null) {
        window.clearTimeout(recentTerminalTimerRef.current);
        recentTerminalTimerRef.current = null;
      }
    }
    let active = true;
    void Promise.resolve().then(() => {
      if (active && mounted.current) {
        if (shouldClearStrip) {
          setRecentTerminalStrip(null);
        }
        if (nextUnknownJobs !== null) {
          setUnacknowledgedUnknownJobs(nextUnknownJobs);
        }
      }
    });
    return () => {
      active = false;
    };
  }, [hostId, connected, mounted, sftp]);

  const visibleRecentTerminalStrip =
    recentTerminalStrip &&
    connected &&
    recentTerminalStrip.job.hostId === hostId &&
    (!sftp ||
      (recentTerminalStrip.job.hostSessionId === sftp.hostSessionId &&
        recentTerminalStrip.job.sftpSessionId === sftp.id))
      ? recentTerminalStrip
      : null;

  const visibleUnknownTransferJobs = connected
    ? unacknowledgedUnknownJobs.filter(
        (job) =>
          job.hostId === hostId &&
          (!sftp ||
            (job.hostSessionId === sftp.hostSessionId &&
              job.sftpSessionId === sftp.id)),
      )
    : [];

  const dismissRecentTerminalStrip = useCallback(() => {
    if (recentTerminalTimerRef.current !== null) {
      window.clearTimeout(recentTerminalTimerRef.current);
      recentTerminalTimerRef.current = null;
    }
    recentTerminalStripRef.current = null;
    setRecentTerminalStrip(null);
  }, []);

  const dismissUnknownOutcomeJobs = useCallback((jobIds?: readonly string[]) => {
    const idFilter = jobIds ? new Set(jobIds) : null;
    const remaining: TransferJob[] = [];
    let changed = false;
    for (const job of unacknowledgedUnknownJobsRef.current) {
      if (!idFilter || idFilter.has(job.id)) {
        const key = jobSessionKey(job);
        let dismissed = dismissedUnknownJobIdsBySessionRef.current.get(key);
        if (!dismissed) {
          dismissed = new Set();
          dismissedUnknownJobIdsBySessionRef.current.set(key, dismissed);
        }
        dismissed.add(job.id);
        changed = true;
      } else {
        remaining.push(job);
      }
    }
    if (!changed) return;
    unacknowledgedUnknownJobsRef.current = remaining;
    setUnacknowledgedUnknownJobs(remaining);
  }, []);

  useEffect(() => {
    if ((!visible && !legacyTransferActive) || !connected) return;
    let active = true;
    const poll = () => {
      void filesApi
        .transfers(hostId)
        .then((value) => {
          if (!active) return;
          ingestTransferSnapshotRef.current(value);
        })
        .catch(() => undefined);
    };
    poll();
    const timer = window.setInterval(poll, 500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [hostId, visible, legacyTransferActive, connected, ingestTransferSnapshotRef]);

  useEffect(() => {
    registry.syncTransfers(transfers);
  }, [registry, transfers]);

  useEffect(() => {
    onTransfersCountChange?.(transfers.length);
  }, [onTransfersCountChange, transfers.length]);

  const hasActiveTransfer = transfers.some((job) => isActiveTransferState(job.state));

  return {
    transfers,
    setTransfers,
    transferSpeeds,
    setTransferSpeeds,
    recentTerminalStrip,
    setRecentTerminalStrip,
    visibleRecentTerminalStrip,
    visibleUnknownTransferJobs,
    dismissRecentTerminalStrip,
    dismissUnknownOutcomeJobs,
    setUnacknowledgedUnknownJobs,
    hasActiveTransfer,
    transfersRef,
    transferSpeedSampleRef,
    trackedTransferIdsBySessionRef,
    recentTerminalStripRef,
    recentTerminalTimerRef,
    unacknowledgedUnknownJobsRef,
    dismissedUnknownJobIdsBySessionRef,
    uploadRefreshBaselineInitializedRef,
    autoRefreshedUploadJobIdsRef,
    pendingUploadRefreshDirsRef,
    uploadAutoRefreshTimerRef,
    resetTransfersForOwnerChange,
  };
}
