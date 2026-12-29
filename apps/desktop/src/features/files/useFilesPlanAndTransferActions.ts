import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type {
  ConflictPolicy,
  FileOperationPlan,
  RemoteEntry,
  SftpSessionInfo,
  TransferJob,
} from '@ubgops/protocol';
import { applicationError, filesApi } from '../../api/client';
import {
  parentRemotePath,
  parseRemotePermissionsMode,
  parseUserOctalModeInput,
} from './remotePath';
import {
  buildRenameDestinationPath,
  evaluateFileMutationProtection,
  type FileMutationTarget,
} from './filesWorkspaceSync';
import { sameSftpSession } from '../workspace/useHostSftpSession';
import { canonicalDisplayPath } from '../editor/editorLifecycle';
import { useReadOnlyEditor } from '../editor/ReadOnlyEditorRegistry';
import {
  KNOWN_FILE_MUTATION_NON_EXECUTION_CODES,
  canAutoExecuteTransferPlan,
  isActiveTransferState,
  jobSessionKey,
  normalizeRemoteDirPath,
  ownsPlan,
  safeParseBigInt,
  selectHighestSeverityTerminalJob,
  terminalTransferSeverity,
  transferSessionKey,
  type Approval,
  type CreatedFileNoticeState,
  type DirectoryListing,
  type EntryDialog,
  type HeldTransferGrant,
  type RecentTerminalStripState,
} from './filesWorkspaceTypes';

export interface UseFilesPlanAndTransferActionsParams {
  hostId: string;
  sftp: SftpSessionInfo | null;
  listing: DirectoryListing | null;
  selectedEntries: readonly RemoteEntry[];
  conflictPolicy: ConflictPolicy;
  dialog: EntryDialog;
  properties: RemoteEntry | null;
  permDraftMode: number | null;
  permValidationError: string | null;
  applyingPermissions: boolean;
  canMutate: boolean;
  mounted: MutableRefObject<boolean>;
  visibleNow: MutableRefObject<boolean>;
  activeSession: MutableRefObject<SftpSessionInfo | null>;
  approvalGeneration: MutableRefObject<number>;
  approvalRef: MutableRefObject<Approval | null>;
  listingPathRef: MutableRefObject<string | null>;
  registryRef: MutableRefObject<ReturnType<typeof useReadOnlyEditor>>;
  transfersRef: MutableRefObject<TransferJob[]>;
  activeDispatchedFileMutationRef: MutableRefObject<string | null>;
  transferSpeedSampleRef: MutableRefObject<Map<string, { bytes: bigint; timeMs: number; bps: number }>>;
  trackedTransferIdsBySessionRef: MutableRefObject<Map<string, Set<string>>>;
  recentTerminalStripRef: MutableRefObject<RecentTerminalStripState | null>;
  recentTerminalTimerRef: MutableRefObject<number | null>;
  unacknowledgedUnknownJobsRef: MutableRefObject<TransferJob[]>;
  dismissedUnknownJobIdsBySessionRef: MutableRefObject<Map<string, Set<string>>>;
  uploadRefreshBaselineInitializedRef: MutableRefObject<boolean>;
  autoRefreshedUploadJobIdsRef: MutableRefObject<Set<string>>;
  pendingUploadRefreshDirsRef: MutableRefObject<Set<string>>;
  uploadAutoRefreshTimerRef: MutableRefObject<number | null>;
  triggerCoalescedRefreshRef: MutableRefObject<
    (
      initialSession: SftpSessionInfo,
      initialPath: string,
      initialAckSeq?: number,
      options?: { force?: boolean },
    ) => void
  >;
  setApproval: Dispatch<SetStateAction<Approval | null>>;
  setConflictPolicy: Dispatch<SetStateAction<ConflictPolicy>>;
  setReplanningConflict: Dispatch<SetStateAction<boolean>>;
  setError: Dispatch<SetStateAction<string | null>>;
  setAuditWarning: (message: string | null) => void;
  setBlockedByMonacoEditor: Dispatch<SetStateAction<boolean>>;
  setBlockedByRetainedMutation: Dispatch<SetStateAction<boolean>>;
  setSelected: Dispatch<SetStateAction<Set<string>>>;
  setCreatedFileNotice: Dispatch<SetStateAction<CreatedFileNoticeState | null>>;
  setTransfers: Dispatch<SetStateAction<TransferJob[]>>;
  setTransferSpeeds: Dispatch<SetStateAction<Record<string, number>>>;
  setRecentTerminalStrip: Dispatch<SetStateAction<RecentTerminalStripState | null>>;
  setUnacknowledgedUnknownJobs: Dispatch<SetStateAction<TransferJob[]>>;
  setProperties: Dispatch<SetStateAction<RemoteEntry | null>>;
  setPermDraftMode: Dispatch<SetStateAction<number | null>>;
  setPermOctalInput: Dispatch<SetStateAction<string>>;
  setPermValidationError: Dispatch<SetStateAction<string | null>>;
  setPermApplyError: Dispatch<SetStateAction<string | null>>;
  setApplyingPermissions: Dispatch<SetStateAction<boolean>>;
  reportFilesGuardNow: (forcedActive?: boolean) => void;
  beginPlanningFileOp: () => void;
  endPlanningFileOp: () => void;
  closeEntryDialog: () => void;
  loadDirectory: (
    session: SftpSessionInfo,
    path: string,
    mode?: { type: 'follow' | 'history' | 'refresh-preserve'; preserveError?: boolean },
  ) => Promise<boolean>;
}

export function useFilesPlanAndTransferActions({
  hostId,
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
  unacknowledgedUnknownJobsRef,
  dismissedUnknownJobIdsBySessionRef,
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
  setBlockedByRetainedMutation,
  setSelected,
  setCreatedFileNotice,
  setTransfers,
  setTransferSpeeds,
  setRecentTerminalStrip,
  setUnacknowledgedUnknownJobs,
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
}: UseFilesPlanAndTransferActionsParams) {
  function owner(session = sftp) {
    if (!session) throw new Error('SFTP unavailable');
    return session;
  }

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
    return (
      mounted.current &&
      generation === approvalGeneration.current &&
      !!activeSession.current &&
      sameSftpSession(session, activeSession.current)
    );
  }

  function discardStale(session: SftpSessionInfo, plans: FileOperationPlan[]) {
    void Promise.allSettled(
      plans.filter((plan) => ownsPlan(session, plan)).map((plan) => filesApi.discardPlan(session, plan.id)),
    );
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

  const scheduleUploadDirectoryRefresh = useCallback(
    (remoteDir: string) => {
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
    },
    [
      activeSession,
      listingPathRef,
      mounted,
      pendingUploadRefreshDirsRef,
      triggerCoalescedRefreshRef,
      uploadAutoRefreshTimerRef,
      visibleNow,
    ],
  );

  const registerAcceptedTransferJobs = useCallback(
    (session: SftpSessionInfo, jobs: readonly TransferJob[] | undefined) => {
      if (!jobs || jobs.length === 0) return;
      const sessionKey = transferSessionKey(session);
      for (const job of jobs) {
        if (
          job.hostId !== session.hostId ||
          job.hostSessionId !== session.hostSessionId ||
          job.sftpSessionId !== session.id
        ) {
          continue;
        }
        let bucket = trackedTransferIdsBySessionRef.current.get(sessionKey);
        if (!bucket) {
          bucket = new Set();
          trackedTransferIdsBySessionRef.current.set(sessionKey, bucket);
        }
        bucket.add(job.id);
      }
    },
    [trackedTransferIdsBySessionRef],
  );

  const recordUnacknowledgedUnknownJobs = useCallback(
    (jobs: readonly TransferJob[]) => {
      if (jobs.length === 0) return;
      const map = new Map<string, TransferJob>();
      for (const existing of unacknowledgedUnknownJobsRef.current) {
        map.set(existing.id, existing);
      }
      let changed = false;
      for (const job of jobs) {
        if (job.state !== 'outcomeUnknown') continue;
        const key = jobSessionKey(job);
        if (dismissedUnknownJobIdsBySessionRef.current.get(key)?.has(job.id)) continue;
        const existing = map.get(job.id);
        if (
          !existing ||
          existing.error?.message !== job.error?.message ||
          existing.confirmedBytes !== job.confirmedBytes ||
          existing.totalBytes !== job.totalBytes ||
          existing.destinationDisplay !== job.destinationDisplay ||
          existing.sourceDisplay !== job.sourceDisplay
        ) {
          map.set(job.id, job);
          changed = true;
        }
      }
      if (!changed) return;
      const next = Array.from(map.values());
      unacknowledgedUnknownJobsRef.current = next;
      setUnacknowledgedUnknownJobs(next);
    },
    [dismissedUnknownJobIdsBySessionRef, setUnacknowledgedUnknownJobs, unacknowledgedUnknownJobsRef],
  );

  const publishRecentTerminal = useCallback(
    (winner: TransferJob, nowMs: number) => {
      if (winner.state === 'outcomeUnknown') return;
      const current = recentTerminalStripRef.current;
      if (
        current &&
        current.expiresAt > nowMs &&
        jobSessionKey(current.job) === jobSessionKey(winner) &&
        terminalTransferSeverity(current.job.state) > terminalTransferSeverity(winner.state)
      ) {
        return;
      }
      const ttlMs = winner.state === 'failed' ? 8_000 : 4_000;
      const nextState: RecentTerminalStripState = { job: winner, expiresAt: nowMs + ttlMs };
      recentTerminalStripRef.current = nextState;
      setRecentTerminalStrip(nextState);
      if (recentTerminalTimerRef.current !== null) {
        window.clearTimeout(recentTerminalTimerRef.current);
      }
      recentTerminalTimerRef.current = window.setTimeout(() => {
        recentTerminalTimerRef.current = null;
        const ts = Date.now();
        if (recentTerminalStripRef.current && recentTerminalStripRef.current.expiresAt <= ts) {
          recentTerminalStripRef.current = null;
        }
        setRecentTerminalStrip((prev) => (prev && prev.expiresAt <= ts ? null : prev));
      }, ttlMs);
    },
    [recentTerminalStripRef, recentTerminalTimerRef, setRecentTerminalStrip],
  );

  const ingestTransferSnapshot = useCallback(
    (value: TransferJob[]) => {
      const nowMs = Date.now();
      const nextSpeeds: Record<string, number> = {};
      const nextActiveIds = new Set<string>();
      const newlyTerminated: TransferJob[] = [];
      const observedUnknown: TransferJob[] = [];
      const liveSession = activeSession.current;
      const baselineReady = uploadRefreshBaselineInitializedRef.current;
      if (!baselineReady) {
        uploadRefreshBaselineInitializedRef.current = true;
      }
      for (const job of value) {
        const jobKey = jobSessionKey(job);
        const matchesLiveOwner =
          job.hostId === hostId &&
          (!liveSession ||
            (job.hostSessionId === liveSession.hostSessionId &&
              job.sftpSessionId === liveSession.id));
        if (isActiveTransferState(job.state)) {
          nextActiveIds.add(job.id);
          if (matchesLiveOwner) {
            let bucket = trackedTransferIdsBySessionRef.current.get(jobKey);
            if (!bucket) {
              bucket = new Set();
              trackedTransferIdsBySessionRef.current.set(jobKey, bucket);
            }
            bucket.add(job.id);
          }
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
          if (job.state === 'outcomeUnknown' && matchesLiveOwner) {
            observedUnknown.push(job);
          }
          const tracked = trackedTransferIdsBySessionRef.current.get(jobKey);
          if (tracked?.has(job.id)) {
            tracked.delete(job.id);
            if (tracked.size === 0) {
              trackedTransferIdsBySessionRef.current.delete(jobKey);
            }
            if (matchesLiveOwner) {
              newlyTerminated.push(job);
            }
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
      if (observedUnknown.length > 0) {
        recordUnacknowledgedUnknownJobs(observedUnknown);
      }
      const winner = selectHighestSeverityTerminalJob(newlyTerminated);
      if (winner && winner.state !== 'outcomeUnknown') {
        publishRecentTerminal(winner, nowMs);
      }
    },
    [
      activeSession,
      autoRefreshedUploadJobIdsRef,
      hostId,
      listingPathRef,
      publishRecentTerminal,
      recordUnacknowledgedUnknownJobs,
      scheduleUploadDirectoryRefresh,
      setTransferSpeeds,
      setTransfers,
      trackedTransferIdsBySessionRef,
      transferSpeedSampleRef,
      transfersRef,
      uploadRefreshBaselineInitializedRef,
    ],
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
      const execution = await filesApi.execute(session, plan.id);
      if (isCurrent(session, generation) && execution?.auditStatus === 'failed') {
        setAuditWarning(
          'Transfer was accepted, but the local audit record could not be persisted.',
        );
      }
      if (isCurrent(session, generation)) {
        const acceptedJobs = Array.isArray(execution?.jobs) ? execution.jobs : [];
        registerAcceptedTransferJobs(session, acceptedJobs);
        const refreshed = await filesApi.transfers(hostId).catch(() => null);
        if (refreshed && isCurrent(session, generation)) {
          ingestTransferSnapshot(refreshed);
        } else if (!refreshed && acceptedJobs.length > 0 && isCurrent(session, generation)) {
          recordUnacknowledgedUnknownJobs(
            acceptedJobs.filter((job) => job.state === 'outcomeUnknown'),
          );
          const terminalWinner = selectHighestSeverityTerminalJob(
            acceptedJobs.filter((job) => !isActiveTransferState(job.state)),
          );
          if (terminalWinner) {
            const key = jobSessionKey(terminalWinner);
            const bucket = trackedTransferIdsBySessionRef.current.get(key);
            bucket?.delete(terminalWinner.id);
            if (bucket && bucket.size === 0) {
              trackedTransferIdsBySessionRef.current.delete(key);
            }
            if (terminalWinner.state !== 'outcomeUnknown') {
              publishRecentTerminal(terminalWinner, Date.now());
            }
          }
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

  async function upload() {
    let session: SftpSessionInfo | null = null;
    let generation = approvalGeneration.current;
    setError(null);
    beginPlanningFileOp();
    try {
      session = owner();
      generation = approvalGeneration.current;
      const target = listing?.path;
      if (!target) return;
      const grant = await filesApi.chooseUploadFiles(session);
      if (!grant) return;
      if (!isCurrent(session, generation)) {
        void filesApi.discardGrant(session, grant.id).catch(() => undefined);
        return;
      }
      const plan = await filesApi.planUpload(session, grant.id, target, conflictPolicy, true);
      await runOrPublishTransferPlan(session, generation, plan, {
        kind: 'upload',
        grantId: grant.id,
        remoteDirectory: target,
      });
    } catch (reason) {
      if (session && isCurrent(session, generation)) setError(applicationError(reason).message);
    } finally {
      endPlanningFileOp();
    }
  }

  async function uploadFolder() {
    let session: SftpSessionInfo | null = null;
    let generation = approvalGeneration.current;
    setError(null);
    beginPlanningFileOp();
    try {
      session = owner();
      generation = approvalGeneration.current;
      const target = listing?.path;
      if (!target) return;
      const grant = await filesApi.chooseUploadFolder(session);
      if (!grant) return;
      if (!isCurrent(session, generation)) {
        void filesApi.discardGrant(session, grant.id).catch(() => undefined);
        return;
      }
      const plan = await filesApi.planUpload(session, grant.id, target, conflictPolicy, true);
      await runOrPublishTransferPlan(session, generation, plan, {
        kind: 'upload',
        grantId: grant.id,
        remoteDirectory: target,
      });
    } catch (reason) {
      if (session && isCurrent(session, generation)) setError(applicationError(reason).message);
    } finally {
      endPlanningFileOp();
    }
  }

  async function download(explicitPaths?: string[]) {
    let session: SftpSessionInfo | null = null;
    let generation = approvalGeneration.current;
    setError(null);
    beginPlanningFileOp();
    try {
      session = owner();
      generation = approvalGeneration.current;
      const paths =
        explicitPaths ??
        selectedEntries
          .filter((entry) => entry.kind === 'file' || entry.kind === 'directory')
          .map((entry) => entry.path);
      if (!paths.length) return;
      const grant = await filesApi.chooseDownloadDirectory(session);
      if (!grant) return;
      if (!isCurrent(session, generation)) {
        void filesApi.discardGrant(session, grant.id).catch(() => undefined);
        return;
      }
      const plan = await filesApi.planDownload(session, grant.id, paths, conflictPolicy, true);
      await runOrPublishTransferPlan(session, generation, plan, {
        kind: 'download',
        grantId: grant.id,
        remotePaths: paths,
      });
    } catch (reason) {
      if (session && isCurrent(session, generation)) setError(applicationError(reason).message);
    } finally {
      endPlanningFileOp();
    }
  }

  async function prepareDelete(explicitEntries?: RemoteEntry[]) {
    const targetsToDelete = explicitEntries ?? selectedEntries;
    let session: SftpSessionInfo | null = null;
    let generation = approvalGeneration.current;
    setError(null);
    setBlockedByMonacoEditor(false);
    setBlockedByRetainedMutation(false);
    const next: FileOperationPlan[] = [];
    const planTargets: Array<{ plan: FileOperationPlan; target: FileMutationTarget }> = [];
    beginPlanningFileOp();
    try {
      session = owner();
      generation = approvalGeneration.current;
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
        setBlockedByRetainedMutation(protection.hasRetainedUnresolvedBlocker);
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
          setBlockedByRetainedMutation(postPlanProtection.hasRetainedUnresolvedBlocker);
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
        setBlockedByRetainedMutation(false);
        setError(applicationError(reason).message);
      }
    } finally {
      endPlanningFileOp();
    }
  }

  async function prepareEntryDialog() {
    setError(null);
    setBlockedByMonacoEditor(false);
    setBlockedByRetainedMutation(false);
    let session: SftpSessionInfo | null = null;
    let generation = approvalGeneration.current;
    let createdRenamePlan: FileOperationPlan | null = null;
    beginPlanningFileOp();
    try {
      session = owner();
      generation = approvalGeneration.current;
      if (!dialog || !listing) return;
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
          setBlockedByRetainedMutation(protection.hasRetainedUnresolvedBlocker);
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
          setBlockedByRetainedMutation(postPlanProtection.hasRetainedUnresolvedBlocker);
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
        const execution = await filesApi.execute(session, plan.id);
        if (isCurrent(session, generation) && execution?.auditStatus === 'failed') {
          setAuditWarning(
            `Created file "${targetName}", but the local audit record could not be persisted.`,
          );
        }
        if (isCurrent(session, generation)) {
          const createdPath =
            targetDir === '/' ? `/${targetName}` : `${targetDir.replace(/\/+$/, '')}/${targetName}`;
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
    } finally {
      endPlanningFileOp();
    }
  }

  async function executePlans() {
    if (!visibleNow.current) return;
    const pending = approvalRef.current;
    if (!pending) return;
    clearApproval();
    setError(null);
    setBlockedByMonacoEditor(false);
    discardHeldGrant(pending.session, pending.heldGrant);
    const completedTargets: string[] = [];
    const acceptedTransferJobs: TransferJob[] = [];
    const formatCompletedPrefix = () =>
      completedTargets.length > 0 ? `Completed ${completedTargets.join(', ')}; ` : '';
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
        const stepTargets = stepTarget ? [stepTarget] : (pending.protectedTargets ?? []);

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
            setBlockedByRetainedMutation(revalidation.hasRetainedUnresolvedBlocker);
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
            const execution = await filesApi.execute(liveSession, plan.id);
            if (isCurrent(pending.session, pending.generation) && execution?.auditStatus === 'failed') {
              setAuditWarning(
                `Operation on "${canonicalDisplayPath(targetForReservation.sourcePath)}" completed, but the local audit record could not be persisted.`,
              );
            }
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
              setBlockedByRetainedMutation(outcome === 'unestablished');
              const displayPath = canonicalDisplayPath(targetForReservation.sourcePath);
              const detailMessage = appErr.message.includes(displayPath)
                ? appErr.message
                : `${operation === 'delete' ? 'Delete' : 'Rename'} "${displayPath}" failed: ${appErr.message}`;
              const suffix =
                pending.plans.length - 1 > index
                  ? ` Remaining unexecuted plan${pending.plans.length - 1 - index === 1 ? '' : 's'} discarded without automatic replay.`
                  : '';
              setError(`${formatCompletedPrefix()}${detailMessage}${suffix}`);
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
            const execution = await filesApi.execute(liveSession, plan.id);
            if (isCurrent(pending.session, pending.generation)) {
              if (execution?.auditStatus === 'failed') {
                setAuditWarning(
                  'Operation was accepted, but the local audit record could not be persisted.',
                );
              }
              const jobs = Array.isArray(execution?.jobs) ? execution.jobs : [];
              registerAcceptedTransferJobs(liveSession, jobs);
              acceptedTransferJobs.push(...jobs);
            }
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
      if (acceptedTransferJobs.length > 0 && isCurrent(pending.session, pending.generation)) {
        const refreshed = await filesApi.transfers(hostId).catch(() => null);
        if (refreshed && isCurrent(pending.session, pending.generation)) {
          ingestTransferSnapshot(refreshed);
        } else if (!refreshed && isCurrent(pending.session, pending.generation)) {
          recordUnacknowledgedUnknownJobs(
            acceptedTransferJobs.filter((job) => job.state === 'outcomeUnknown'),
          );
          const terminalWinner = selectHighestSeverityTerminalJob(
            acceptedTransferJobs.filter((job) => !isActiveTransferState(job.state)),
          );
          if (terminalWinner) {
            const key = jobSessionKey(terminalWinner);
            const bucket = trackedTransferIdsBySessionRef.current.get(key);
            bucket?.delete(terminalWinner.id);
            if (bucket && bucket.size === 0) {
              trackedTransferIdsBySessionRef.current.delete(key);
            }
            if (terminalWinner.state !== 'outcomeUnknown') {
              publishRecentTerminal(terminalWinner, Date.now());
            }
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
    const pending = approvalRef.current;
    if (!pending) return;
    clearApproval();
    discardHeldGrant(pending.session, pending.heldGrant);
    const results = await Promise.allSettled(
      pending.plans.map((plan) => filesApi.discardPlan(pending.session, plan.id)),
    );
    const failure = results.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected' && isCurrent(pending.session, pending.generation)) {
      setError(applicationError(failure.reason).message);
    }
  }

  async function retry(job: TransferJob) {
    let session: SftpSessionInfo | null = null;
    let generation = approvalGeneration.current;
    beginPlanningFileOp();
    try {
      session = owner();
      generation = approvalGeneration.current;
      publishPlans(session, generation, [await filesApi.planRetry(session, job.id)]);
    } catch (reason) {
      if (session && isCurrent(session, generation)) setError(applicationError(reason).message);
    } finally {
      endPlanningFileOp();
    }
  }

  const syncPermissionsEditor = useCallback(
    (entry: RemoteEntry | null) => {
      setPermApplyError(null);
      setPermValidationError(null);
      if (!entry || (entry.kind !== 'file' && entry.kind !== 'directory')) {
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
    },
    [setPermApplyError, setPermDraftMode, setPermOctalInput, setPermValidationError],
  );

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
  const propertiesCurrentMode =
    propertiesPermEditable && propertiesPermParsed ? propertiesPermParsed.mode : null;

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
      const execution = await filesApi.execute(targetSession, plan.id);
      if (!isCurrent(targetSession, generation)) return;
      if (execution?.auditStatus === 'failed') {
        setAuditWarning(
          `Updated permissions on "${canonicalDisplayPath(targetPath)}", but the local audit record could not be persisted.`,
        );
      }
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

  return {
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
  };
}
