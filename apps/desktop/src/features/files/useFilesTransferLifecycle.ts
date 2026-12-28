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

  const transfersRef = useRef<TransferJob[]>([]);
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
  }, [hostId, mounted]);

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
    dismissRecentTerminalStrip,
    hasActiveTransfer,
    transfersRef,
    transferSpeedSampleRef,
    trackedTransferIdsBySessionRef,
    recentTerminalStripRef,
    recentTerminalTimerRef,
    uploadRefreshBaselineInitializedRef,
    autoRefreshedUploadJobIdsRef,
    pendingUploadRefreshDirsRef,
    uploadAutoRefreshTimerRef,
    resetTransfersForOwnerChange,
  };
}
