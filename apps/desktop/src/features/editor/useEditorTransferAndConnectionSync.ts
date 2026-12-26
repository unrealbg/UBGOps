import {
  useCallback,
  useEffect,
  useMemo,
} from 'react';
import type {
  TransferJob,
} from '@ubgops/protocol';
import {
  applicationError,
  filesApi,
} from '../../api/client';
import {
  canonicalDisplayPath,
  isExactTransferJobMatch,
  isSessionOwnerMatching,
  isValidObservationRevision,
  mutationDestinationKey,
  type PostSaveRefreshRecord,
  retiredHostSessionKey,
  retiredSftpSessionKey,
  type SaveAttemptOutcome,
  type SaveAttemptRecord,
} from './editorLifecycle';
import {
  bestEffortDiscardPlan,
  isUnknownOutcomeTransferJob,
} from './editorRegistryHelpers';
import {
  type DocumentEditState,
  type EditorAuthorityHandle,
  type EditorRegistryCore,
  type HostConnectionObservation,
  type LastSettledSaveRecord,
  MAX_CONSECUTIVE_POLL_ERRORS,
  MAX_MISSING_JOB_POLLS,
  type ReadOnlyDocumentTab,
  type SaveOutcomeStatus,
  type SessionOwnerTuple,
  type SftpChannelStateObservation,
  TRANSFER_POLL_INTERVAL_MS,
} from './editorRegistryTypes';
import type {
  useEditorMutationProtection,
} from './useEditorMutationProtection';
import type {
  useExternalEditCoordinator,
} from './useExternalEditCoordinator';

export type TransferSyncMutationDeps = Pick<
  ReturnType<typeof useEditorMutationProtection>,
  | 'convertReservedCapacityToRetained'
  | 'fenceOrDiscardAbandonedAuthority'
  | 'pruneEmptyHostBucketIfUnused'
  | 'recordAuthorityFence'
  | 'recordConfirmedSaveInvalidation'
  | 'recordUnresolvedMutationFence'
  | 'releaseMutationCapacity'
  | 'retainDispatchedFileMutation'
  | 'retireHostSessionKeys'
  | 'syncMutationFenceState'
>;

export interface UseEditorTransferAndConnectionSyncParams {
  readonly core: EditorRegistryCore;
  readonly documents: readonly ReadOnlyDocumentTab[];
  readonly activeExternalTransferCount: number;
  readonly mutationProtection: TransferSyncMutationDeps;
  readonly settleExternalSave: ReturnType<typeof useExternalEditCoordinator>['settleExternalSave'];
}

export function useEditorTransferAndConnectionSync({ core, documents, activeExternalTransferCount, mutationProtection, settleExternalSave }: UseEditorTransferAndConnectionSyncParams) {
  const {
    confirmedSaveSeqRef,
    confirmedDirInvalidationsBySessionRef,
    retainedHostUnresolvedByHostRef,
    activeFileMutationReservationsRef,
    documentsRef,
    historyStoreRef,
    pendingRef,
    pendingEditOpenRef,
    activeRecoveryByTabRef,
    activeSaveAttemptByTabRef,
    activeRefreshByTabRef,
    activeReloadByTabRef,
    settledJobHistoryRef,
    unreleasedAuthoritiesRef,
    unresolvedMutationFencesRef,
    opGenByTabRef,
    nextRefreshOpIdRef,
    pollSeqRef,
    lastAppliedPollSeqRef,
    externalReservationsRef,
    externalEditsRef,
    sessionByHostRef,
    purgedHostWatermarksRef,
    evictedPurgeRevisionFloorRef,
    globalHighestObservedRevisionRef,
    registeredHostIdsRef,
    explicitlyAdmittedHostsRef,
    retiredSessionKeysRef,
    mountedRef,
  } = core.refs;

  const {
    setProtectedWorkVersion,
  } = core.setters;

  const {
    syncExternalTransferCount,
    allocateAuthority,
    bumpTabGen,
    bumpHistoryRevision,
    isSessionLive,
    recordTabHistoryVersion,
    commitDocuments,
    updateTab,
    syncPendingState,
  } = core;

  const {
    convertReservedCapacityToRetained,
    fenceOrDiscardAbandonedAuthority,
    pruneEmptyHostBucketIfUnused,
    recordAuthorityFence,
    recordConfirmedSaveInvalidation,
    recordUnresolvedMutationFence,
    releaseMutationCapacity,
    retainDispatchedFileMutation,
    retireHostSessionKeys,
    syncMutationFenceState,
  } = mutationProtection;

  const runPostSaveRefresh = useCallback(
    async (refresh: PostSaveRefreshRecord, refreshGen: number) => {
      try {
        const refreshed = await filesApi.openText(refresh.session, refresh.path);
        const currentAfterRefresh = documentsRef.current.find((doc) => doc.id === refresh.tabId);
        const refreshedOwner: SessionOwnerTuple = {
          hostId: refreshed.hostId,
          hostSessionId: refreshed.hostSessionId,
          id: refreshed.sftpSessionId,
        };
        const activeRefresh = activeRefreshByTabRef.current.get(refresh.tabId);
        const identityOk =
          mountedRef.current &&
          !refresh.superseded &&
          activeRefresh?.refreshOpId === refresh.refreshOpId &&
          Boolean(currentAfterRefresh) &&
          opGenByTabRef.current.get(refresh.tabId) === refreshGen &&
          !currentAfterRefresh!.disconnected &&
          isSessionLive(refresh.session) &&
          refreshed.hostId === refresh.session.hostId &&
          refreshed.hostSessionId === refresh.session.hostSessionId &&
          refreshed.sftpSessionId === refresh.session.id &&
          refreshed.path === currentAfterRefresh!.path;

        if (!identityOk) {
          if (activeRefresh?.refreshOpId === refresh.refreshOpId) {
            activeRefreshByTabRef.current.delete(refresh.tabId);
          }
          // Retain/discard returned backend authority even if superseded, closed, or mismatched.
          fenceOrDiscardAbandonedAuthority(
            refreshedOwner,
            refreshed.id,
            refreshed.path,
            'staleCleanupRequired',
          );
          if (mountedRef.current && currentAfterRefresh) {
            const liveNow = isSessionLive(refresh.session) && !currentAfterRefresh.disconnected;
            updateTab(refresh.tabId, (doc) => {
              if (opGenByTabRef.current.get(refresh.tabId) !== refreshGen) {
                return doc;
              }
              const stillDirty = doc.draftText !== doc.baselineText;
              return {
                ...doc,
                refreshPending: false,
                activeSaveOpId: null,
                activeTransferJobId: null,
                editDocumentId: null,
                retainedAuthority: null,
                savePlan: null,
                editState: !liveNow
                  ? 'disconnected'
                  : stillDirty
                    ? 'editableModified'
                    : 'saveConfirmed',
                lastSaveOutcome: 'confirmed',
                disconnected: !liveNow,
                staleRevision: true,
                lastSavedAt: refresh.savedAt,
                editError:
                  'Saved remotely, but the refreshed document identity did not match the current session. Reload before saving again.',
              };
            });
          }
          return;
        }

        activeRefreshByTabRef.current.delete(refresh.tabId);

        const fidelityOk =
          refreshed.newline === refresh.expectedNewline &&
          refreshed.bom === refresh.expectedBom &&
          refreshed.text === refresh.snapshotText;

        if (!fidelityOk) {
          const fenceHandle: EditorAuthorityHandle = {
            ...allocateAuthority(refreshed.id, refreshedOwner, refreshed.path),
            usable: false,
            ownershipState: 'staleCleanupRequired',
          };
          const discardOk = await filesApi
            .discardTextDocument(refreshedOwner, refreshed.id)
            .then(() => true)
            .catch(() => false);
          if (!discardOk && isSessionLive(refreshedOwner)) {
            recordAuthorityFence(fenceHandle, false);
          }
          updateTab(refresh.tabId, (doc) => {
            if (opGenByTabRef.current.get(refresh.tabId) !== refreshGen) {
              return doc;
            }
            return {
              ...doc,
              refreshPending: false,
              activeSaveOpId: null,
              activeTransferJobId: null,
              editDocumentId: null,
              retainedAuthority: !discardOk ? fenceHandle : null,
              savePlan: null,
              baselineText: refresh.snapshotText,
              dirty: doc.draftText !== refresh.snapshotText,
              editState: 'conflictDetected',
              lastSaveOutcome: 'confirmed',
              staleRevision: true,
              lastSavedAt: refresh.savedAt,
              editError:
                'Saved remotely, but the remote file contents or encoding changed before authority refreshed. Your editor buffer was preserved; reload or resolve before saving again.',
            };
          });
          return;
        }

        const refreshedAuthority = allocateAuthority(refreshed.id, refreshedOwner, refreshed.path);
        updateTab(refresh.tabId, (doc) => {
          if (opGenByTabRef.current.get(refresh.tabId) !== refreshGen) {
            return doc;
          }
          const stillDirty = doc.draftText !== refreshed.text;
          return {
            ...doc,
            refreshPending: false,
            activeSaveOpId: null,
            activeTransferJobId: null,
            savePlan: null,
            editDocumentId: refreshed.id,
            retainedAuthority: refreshedAuthority,
            baselineText: refreshed.text,
            text: refreshed.text,
            originalBytes: refreshed.originalBytes,
            newline: refreshed.newline,
            bom: refreshed.bom,
            maxBytes: refreshed.maxBytes,
            baselineContentSha256: refreshed.contentSha256 ?? null,
            dirty: stillDirty,
            editState: stillDirty ? 'editableModified' : 'saveConfirmed',
            lastSaveOutcome: 'confirmed',
            staleRevision: false,
            authorityExpired: false,
            editError: null,
            lastSavedAt: refresh.savedAt,
          };
        });
      } catch (refreshError) {
        const activeRefresh = activeRefreshByTabRef.current.get(refresh.tabId);
        if (activeRefresh?.refreshOpId === refresh.refreshOpId) {
          activeRefreshByTabRef.current.delete(refresh.tabId);
        }
        const err = applicationError(refreshError);
        updateTab(refresh.tabId, (doc) => {
          if (opGenByTabRef.current.get(refresh.tabId) !== refreshGen) {
            return doc;
          }
          const liveNow = isSessionLive(refresh.session) && !doc.disconnected;
          const stillDirty = doc.draftText !== refresh.snapshotText;
          return {
            ...doc,
            refreshPending: false,
            activeSaveOpId: null,
            activeTransferJobId: null,
            savePlan: null,
            editDocumentId: null,
            retainedAuthority: null,
            baselineText: refresh.snapshotText,
            dirty: stillDirty,
            editState: !liveNow
              ? 'disconnected'
              : stillDirty
                ? 'editableModified'
                : 'saveConfirmed',
            lastSaveOutcome: 'confirmed',
            disconnected: !liveNow,
            staleRevision: true,
            lastSavedAt: refresh.savedAt,
            editError: `Saved remotely, but refreshing editor authority failed (${err.message}). Reload before saving again.`,
          };
        });
      }
    },
    [activeRefreshByTabRef, allocateAuthority, documentsRef, fenceOrDiscardAbandonedAuthority, isSessionLive, mountedRef, opGenByTabRef, recordAuthorityFence, updateTab],
  );

  const settleSaveAttempt = useCallback(
    async (
      attempt: SaveAttemptRecord,
      outcome: Exclude<SaveAttemptOutcome, 'pending'>,
      details?: {
        errorCode?: string | null;
        errorMessage?: string | null;
        disconnectMessage?: string | null;
        retainedAuthorityOverride?: EditorAuthorityHandle | null;
        terminalOutcomeUnknown?: boolean;
      },
    ): Promise<void> => {
      // Strictly monotonic per exact active saveOpId.
      const currentActive = activeSaveAttemptByTabRef.current.get(attempt.tabId);
      if (
        attempt.phase === 'settled' ||
        !currentActive ||
        currentActive.saveOpId !== attempt.saveOpId
      ) {
        return;
      }

      const tabBefore = documentsRef.current.find((doc) => doc.id === attempt.tabId);
      const tokenId = attempt.capacityTokenId ?? null;
      attempt.capacityTokenId = null;
      attempt.phase = 'settled';
      attempt.outcome = outcome;
      activeSaveAttemptByTabRef.current.delete(attempt.tabId);
      if (attempt.jobId) {
        settledJobHistoryRef.current.record(attempt.jobId, outcome);
      }

      if (!tabBefore || tabBefore.activeSaveOpId !== attempt.saveOpId) {
        releaseMutationCapacity(attempt.session.hostId, tokenId);
        return;
      }

      if (outcome === 'confirmed') {
        releaseMutationCapacity(attempt.session.hostId, tokenId);
        const savedAt = new Date().toISOString();
        const refreshGen = bumpTabGen(attempt.tabId);
        const settledRecord: LastSettledSaveRecord = {
          saveOpId: attempt.saveOpId,
          outcome: 'confirmed',
          approvedSnapshotText: attempt.snapshotText,
          approvedBufferGeneration: attempt.snapshotGeneration,
          authorityDocumentId: attempt.authority?.documentId ?? null,
        };
        const liveOnConfirm = isSessionLive(attempt.session) && !tabBefore.disconnected;
        if (liveOnConfirm) {
          recordTabHistoryVersion({
            documentId: tabBefore.id,
            hostId: attempt.session.hostId,
            hostSessionId: attempt.session.hostSessionId,
            sftpSessionId: attempt.session.id,
            path: attempt.path,
            provenance: 'confirmedRemote',
            captureReason: 'saveConfirmed',
            capturedAt: savedAt,
            text: attempt.snapshotText,
            newline: tabBefore.newline,
            bom: tabBefore.bom,
            revisionDocumentId: attempt.authority?.documentId ?? null,
            saveOpId: attempt.saveOpId,
            bufferGeneration: attempt.snapshotGeneration,
            modelRevision: tabBefore.modelRevision,
          });
        }

        if (!liveOnConfirm) {
          updateTab(attempt.tabId, (doc) => {
            if (doc.activeSaveOpId !== attempt.saveOpId) return doc;
            return {
              ...doc,
              activeSaveOpId: null,
              refreshPending: false,
              activeTransferJobId: null,
              editDocumentId: null,
              retainedAuthority: null,
              savePlan: null,
              baselineText: attempt.snapshotText,
              text: attempt.snapshotText,
              dirty: doc.draftText !== attempt.snapshotText,
              editState: 'disconnected',
              lastSaveOutcome: 'confirmed',
              lastSettledSave: settledRecord,
              disconnected: true,
              staleRevision: true,
              lastSavedAt: savedAt,
              editError:
                'Saved remotely, but the session disconnected before refreshing edit authority.',
            };
          });
          recordConfirmedSaveInvalidation(attempt.session, attempt.saveOpId, attempt.path);
          return;
        }

        const refreshRecord: PostSaveRefreshRecord = {
          refreshOpId: ++nextRefreshOpIdRef.current,
          saveOpId: attempt.saveOpId,
          tabId: attempt.tabId,
          session: attempt.session,
          path: attempt.path,
          snapshotText: attempt.snapshotText,
          expectedNewline: tabBefore.newline,
          expectedBom: tabBefore.bom,
          savedAt,
          superseded: false,
        };
        activeRefreshByTabRef.current.set(attempt.tabId, refreshRecord);

        // Commit confirmed settlement SYNCHRONOUSLY with refreshPending: true BEFORE openText awaits.
        updateTab(attempt.tabId, (doc) => {
          if (doc.activeSaveOpId !== attempt.saveOpId) return doc;
          const stillDirty = doc.draftText !== attempt.snapshotText;
          return {
            ...doc,
            activeSaveOpId: null,
            refreshPending: true,
            activeTransferJobId: null,
            editDocumentId: null,
            retainedAuthority: null,
            savePlan: null,
            baselineText: attempt.snapshotText,
            text: attempt.snapshotText,
            dirty: stillDirty,
            editState: stillDirty ? 'editableModified' : 'saveConfirmed',
            lastSaveOutcome: 'confirmed',
            lastSettledSave: settledRecord,
            staleRevision: true,
            lastSavedAt: savedAt,
            editError: null,
          };
        });
        recordConfirmedSaveInvalidation(attempt.session, attempt.saveOpId, attempt.path);

        await runPostSaveRefresh(refreshRecord, refreshGen);
        return;
      }

      const rawMessage = details?.errorMessage ?? null;
      const isConflict =
        outcome === 'conflict' ||
        details?.errorCode === 'conflict' ||
        (rawMessage !== null && /changed since|revision|conflict|stale/i.test(rawMessage));

      const nextEditState: DocumentEditState =
        outcome === 'outcomeUnknown'
          ? 'outcomeUnknown'
          : isConflict
            ? 'conflictDetected'
            : 'saveFailed';

      const nextLastSaveOutcome: SaveOutcomeStatus =
        outcome === 'outcomeUnknown' ? 'outcomeUnknown' : isConflict ? 'conflict' : 'failed';

      const message =
        details?.disconnectMessage ??
        rawMessage ??
        (outcome === 'outcomeUnknown'
          ? 'The remote save outcome is unknown. Verify or reload the remote file before trying again.'
          : outcome === 'cancelled'
            ? 'Save transfer was cancelled; reload the remote file before saving again.'
            : 'Save transfer failed.');

      const settledRecord: LastSettledSaveRecord = {
        saveOpId: attempt.saveOpId,
        outcome:
          outcome === 'outcomeUnknown'
            ? 'outcomeUnknown'
            : isConflict
              ? 'conflict'
              : outcome === 'cancelled'
                ? 'cancelled'
                : 'failed',
        approvedSnapshotText: attempt.snapshotText,
        approvedBufferGeneration: attempt.snapshotGeneration,
        authorityDocumentId: attempt.authority?.documentId ?? null,
      };

      const liveNow = isSessionLive(attempt.session) && !tabBefore.disconnected;
      if (outcome === 'outcomeUnknown' && liveNow) {
        recordTabHistoryVersion({
          documentId: tabBefore.id,
          hostId: attempt.session.hostId,
          hostSessionId: attempt.session.hostSessionId,
          sftpSessionId: attempt.session.id,
          path: attempt.path,
          provenance: 'uncertainOutcome',
          captureReason: 'outcomeUnknown',
          text: attempt.snapshotText,
          newline: tabBefore.newline,
          bom: tabBefore.bom,
          revisionDocumentId: attempt.authority?.documentId ?? null,
          saveOpId: attempt.saveOpId,
          bufferGeneration: attempt.snapshotGeneration,
          modelRevision: tabBefore.modelRevision,
        });
      }
      if (outcome === 'outcomeUnknown') {
        const terminalUnknown =
          details?.terminalOutcomeUnknown ??
          (attempt.jobId === null || details?.errorCode === 'outcomeUnknown');
        if (isSessionLive(attempt.session)) {
          // Independent destination mutation fence survives even if the tab is later closed (DEF-04).
          recordUnresolvedMutationFence(
            attempt.session,
            attempt.path,
            attempt.saveOpId,
            attempt.jobId,
            message,
            {
              expectedDestinationDisplay: attempt.expectedDestinationDisplay,
              terminalOutcomeUnknown: terminalUnknown,
              capacityTokenId: tokenId,
            },
          );
        } else {
          const fenceKey = mutationDestinationKey(
            attempt.session.hostId,
            attempt.session.hostSessionId,
            attempt.session.id,
            attempt.path,
          );
          convertReservedCapacityToRetained(attempt.session.hostId, tokenId, [
            {
              key: `${fenceKey}:${attempt.saveOpId}`,
              hostId: attempt.session.hostId,
              hostSessionId: attempt.session.hostSessionId,
              sftpSessionId: attempt.session.id,
              path: attempt.path,
              saveOpId: attempt.saveOpId,
              jobId: attempt.jobId,
              expectedDestinationDisplay:
                attempt.expectedDestinationDisplay ??
                (attempt.jobId ? canonicalDisplayPath(attempt.path) : null),
              source: 'editorSave',
              terminalOutcomeUnknown: terminalUnknown,
              reason: message,
            },
          ]);
        }
      } else {
        releaseMutationCapacity(attempt.session.hostId, tokenId);
      }
      const retainedAuth =
        liveNow && details?.retainedAuthorityOverride ? details.retainedAuthorityOverride : null;

      updateTab(attempt.tabId, (doc) => {
        if (doc.activeSaveOpId !== attempt.saveOpId) return doc;
        return {
          ...doc,
          activeSaveOpId: null,
          refreshPending: false,
          activeTransferJobId: null,
          savePlan: null,
          editDocumentId: null,
          retainedAuthority: retainedAuth,
          staleRevision: true,
          editState: !liveNow && outcome !== 'outcomeUnknown' ? 'disconnected' : nextEditState,
          disconnected: !liveNow,
          lastSaveOutcome: nextLastSaveOutcome,
          lastSettledSave: settledRecord,
          editError: message,
        };
      });
    },
    [activeRefreshByTabRef, activeSaveAttemptByTabRef, bumpTabGen, convertReservedCapacityToRetained, documentsRef, isSessionLive, nextRefreshOpIdRef, recordConfirmedSaveInvalidation, recordTabHistoryVersion, recordUnresolvedMutationFence, releaseMutationCapacity, runPostSaveRefresh, settledJobHistoryRef, updateTab],
  );

  const settleTransferJobRecord = useCallback(
    async (attempt: SaveAttemptRecord, job: TransferJob) => {
      if (job.state === 'completed') {
        await settleSaveAttempt(attempt, 'confirmed');
        return;
      }
      if (isUnknownOutcomeTransferJob(job)) {
        await settleSaveAttempt(attempt, 'outcomeUnknown', {
          errorCode: job.error?.code ?? null,
          errorMessage:
            job.error?.message ??
            'The remote save outcome is unknown. Verify or reload the remote file before trying again.',
          terminalOutcomeUnknown: true,
        });
        return;
      }
      if (job.state === 'failed' || job.state === 'cancelled') {
        const errorCode = job.error?.code ?? null;
        const message =
          job.error?.message ??
          (job.state === 'cancelled'
            ? 'Save transfer was cancelled; reload the remote file before saving again.'
            : 'Save transfer failed.');
        const isConflict =
          errorCode === 'conflict' || /changed since|revision|conflict|stale/i.test(message);
        await settleSaveAttempt(
          attempt,
          isConflict ? 'conflict' : job.state === 'cancelled' ? 'cancelled' : 'failed',
          { errorCode, errorMessage: message },
        );
      }
    },
    [settleSaveAttempt],
  );

  const syncTransfers = useCallback(
    (jobs: readonly TransferJob[]) => {
      if (jobs.length === 0) return;
      let removedOrUpdatedMutationFence = false;
      for (const [key, fence] of unresolvedMutationFencesRef.current.entries()) {
        if (fence.terminalOutcomeUnknown || !fence.jobId || !fence.expectedDestinationDisplay) {
          continue;
        }
        const matched = jobs.find((job) => isExactTransferJobMatch(job, fence));
        if (!matched) continue;
        if (isUnknownOutcomeTransferJob(matched)) {
          fence.terminalOutcomeUnknown = true;
          removedOrUpdatedMutationFence = true;
        } else if (
          matched.state === 'completed' ||
          matched.state === 'failed' ||
          matched.state === 'cancelled'
        ) {
          unresolvedMutationFencesRef.current.delete(key);
          removedOrUpdatedMutationFence = true;
        }
      }
      let removedOrUpdatedRetainedUnresolved = false;
      for (const [bucketHostId, bucket] of retainedHostUnresolvedByHostRef.current.entries()) {
        for (const [key, rec] of bucket.entries.entries()) {
          if (rec.terminalOutcomeUnknown || !rec.jobId || !rec.expectedDestinationDisplay) {
            continue;
          }
          const matched = jobs.find((job) =>
            isExactTransferJobMatch(job, {
              hostId: rec.hostId,
              hostSessionId: rec.hostSessionId,
              sftpSessionId: rec.sftpSessionId,
              path: rec.path,
              jobId: rec.jobId,
              expectedDestinationDisplay: rec.expectedDestinationDisplay,
            }),
          );
          if (!matched) continue;
          if (isUnknownOutcomeTransferJob(matched)) {
            rec.terminalOutcomeUnknown = true;
            removedOrUpdatedRetainedUnresolved = true;
          } else if (
            matched.state === 'completed' ||
            matched.state === 'failed' ||
            matched.state === 'cancelled'
          ) {
            bucket.entries.delete(key);
            removedOrUpdatedRetainedUnresolved = true;
          }
        }
        pruneEmptyHostBucketIfUnused(bucketHostId);
      }
      if (removedOrUpdatedMutationFence || removedOrUpdatedRetainedUnresolved) {
        if (removedOrUpdatedMutationFence) {
          syncMutationFenceState();
        } else if (mountedRef.current) {
          setProtectedWorkVersion((version) => version + 1);
        }
      }
      for (const attempt of Array.from(activeSaveAttemptByTabRef.current.values())) {
        if (attempt.phase !== 'transferring' || !attempt.jobId) continue;
        if (settledJobHistoryRef.current.has(attempt.jobId)) continue;
        const matched = jobs.find((job) =>
          isExactTransferJobMatch(job, {
            hostId: attempt.session.hostId,
            hostSessionId: attempt.session.hostSessionId,
            sftpSessionId: attempt.session.id,
            path: attempt.path,
            jobId: attempt.jobId,
            expectedDestinationDisplay: attempt.expectedDestinationDisplay,
          }),
        );
        if (
          matched &&
          (matched.state === 'completed' ||
            matched.state === 'failed' ||
            matched.state === 'cancelled' ||
            matched.state === 'outcomeUnknown')
        ) {
          void settleTransferJobRecord(attempt, matched);
        }
      }
      for (const [extId, ext] of Array.from(externalEditsRef.current.entries())) {
        if (ext.phase !== 'transferring' || !ext.activeJobId || ext.activeSaveOpId === null) {
          continue;
        }
        if (settledJobHistoryRef.current.has(ext.activeJobId)) continue;
        const matched = jobs.find((job) =>
          isExactTransferJobMatch(job, {
            hostId: ext.hostId,
            hostSessionId: ext.hostSessionId,
            sftpSessionId: ext.sftpSessionId,
            path: ext.path,
            jobId: ext.activeJobId,
            expectedDestinationDisplay: ext.expectedDestinationDisplay,
          }),
        );
        if (!matched) continue;
        if (matched.state === 'completed') {
          settleExternalSave(extId, ext.activeSaveOpId, 'confirmed', {
            jobId: matched.id,
            expectedDestinationDisplay: matched.destinationDisplay,
          });
        } else if (isUnknownOutcomeTransferJob(matched)) {
          settleExternalSave(extId, ext.activeSaveOpId, 'outcomeUnknown', {
            jobId: matched.id,
            expectedDestinationDisplay: matched.destinationDisplay,
            terminalOutcomeUnknown: true,
            reason: matched.error?.message ?? undefined,
          });
        } else if (matched.state === 'failed' || matched.state === 'cancelled') {
          settleExternalSave(
            extId,
            ext.activeSaveOpId,
            matched.state === 'cancelled' ? 'cancelled' : 'failed',
            {
              jobId: matched.id,
              expectedDestinationDisplay: matched.destinationDisplay,
              reason: matched.error?.message ?? undefined,
            },
          );
        }
      }
    },
    [activeSaveAttemptByTabRef, externalEditsRef, mountedRef, pruneEmptyHostBucketIfUnused, retainedHostUnresolvedByHostRef, setProtectedWorkVersion, settleExternalSave, settleTransferJobRecord, settledJobHistoryRef, syncMutationFenceState, unresolvedMutationFencesRef],
  );

  // Root-owned bounded transfer polling loop bound to active save attempts (Monaco & Goal 02C).
  const hasSavingDocuments = useMemo(
    () =>
      activeExternalTransferCount > 0 ||
      documents.some(
        (doc) =>
          (doc.activeSaveOpId !== null || doc.editState === 'saving') &&
          doc.activeTransferJobId !== null,
      ),
    [activeExternalTransferCount, documents],
  );
  useEffect(() => {
    if (!hasSavingDocuments) return;
    let active = true;
    const poll = async () => {
      if (!active || !mountedRef.current) return;
      const pollSeq = ++pollSeqRef.current;
      try {
        const jobs = await filesApi.transfers();
        if (!active || !mountedRef.current) return;
        if (pollSeq < lastAppliedPollSeqRef.current) {
          return;
        }
        lastAppliedPollSeqRef.current = pollSeq;
        syncTransfers(jobs);
        for (const attempt of Array.from(activeSaveAttemptByTabRef.current.values())) {
          if (attempt.phase !== 'transferring' || !attempt.jobId) continue;
          if (pollSeq < attempt.lastPollSeq) continue;
          attempt.lastPollSeq = pollSeq;
          const jobEntry = jobs.find((job) =>
            isExactTransferJobMatch(job, {
              hostId: attempt.session.hostId,
              hostSessionId: attempt.session.hostSessionId,
              sftpSessionId: attempt.session.id,
              path: attempt.path,
              jobId: attempt.jobId,
              expectedDestinationDisplay: attempt.expectedDestinationDisplay,
            }),
          );
          attempt.consecutivePollErrors = 0;
          if (jobEntry) {
            attempt.missingJobPolls = 0;
          } else {
            attempt.missingJobPolls += 1;
            if (attempt.missingJobPolls >= MAX_MISSING_JOB_POLLS) {
              void settleSaveAttempt(attempt, 'outcomeUnknown', {
                terminalOutcomeUnknown: false,
                errorMessage:
                  'The save transfer is no longer reported by the transfer manager before settlement was confirmed. Verify or reload the remote file.',
              });
            }
          }
        }
        for (const [extId, ext] of Array.from(externalEditsRef.current.entries())) {
          if (ext.phase !== 'transferring' || !ext.activeJobId || ext.activeSaveOpId === null) {
            continue;
          }
          if (pollSeq < ext.lastPollSeq) continue;
          ext.lastPollSeq = pollSeq;
          const jobEntry = jobs.find((job) =>
            isExactTransferJobMatch(job, {
              hostId: ext.hostId,
              hostSessionId: ext.hostSessionId,
              sftpSessionId: ext.sftpSessionId,
              path: ext.path,
              jobId: ext.activeJobId,
              expectedDestinationDisplay: ext.expectedDestinationDisplay,
            }),
          );
          ext.consecutivePollErrors = 0;
          if (jobEntry) {
            ext.missingJobPolls = 0;
          } else {
            ext.missingJobPolls += 1;
            if (ext.missingJobPolls >= MAX_MISSING_JOB_POLLS) {
              settleExternalSave(extId, ext.activeSaveOpId, 'outcomeUnknown', {
                jobId: ext.activeJobId,
                expectedDestinationDisplay: ext.expectedDestinationDisplay,
                terminalOutcomeUnknown: false,
                reason:
                  'The save transfer is no longer reported by the transfer manager before settlement was confirmed. Verify or reload the remote file.',
              });
            }
          }
        }
      } catch {
        if (!active || !mountedRef.current) return;
        if (pollSeq < lastAppliedPollSeqRef.current) {
          return;
        }
        lastAppliedPollSeqRef.current = pollSeq;
        for (const attempt of Array.from(activeSaveAttemptByTabRef.current.values())) {
          if (attempt.phase !== 'transferring' || !attempt.jobId) continue;
          if (pollSeq < attempt.lastPollSeq) continue;
          attempt.lastPollSeq = pollSeq;
          attempt.consecutivePollErrors += 1;
          if (attempt.consecutivePollErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
            void settleSaveAttempt(attempt, 'outcomeUnknown', {
              terminalOutcomeUnknown: false,
              errorMessage:
                'Lost status updates while polling the save transfer. Verify or reload the remote file before trying again.',
            });
          }
        }
        for (const [extId, ext] of Array.from(externalEditsRef.current.entries())) {
          if (ext.phase !== 'transferring' || !ext.activeJobId || ext.activeSaveOpId === null) {
            continue;
          }
          if (pollSeq < ext.lastPollSeq) continue;
          ext.lastPollSeq = pollSeq;
          ext.consecutivePollErrors += 1;
          if (ext.consecutivePollErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
            settleExternalSave(extId, ext.activeSaveOpId, 'outcomeUnknown', {
              jobId: ext.activeJobId,
              expectedDestinationDisplay: ext.expectedDestinationDisplay,
              terminalOutcomeUnknown: false,
              reason:
                'Lost status updates while polling the save transfer. Verify or reload the remote file before trying again.',
            });
          }
        }
      }
    };
    void poll();
    const timer = window.setInterval(() => {
      void poll();
    }, TRANSFER_POLL_INTERVAL_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [activeSaveAttemptByTabRef, externalEditsRef, hasSavingDocuments, lastAppliedPollSeqRef, mountedRef, pollSeqRef, settleExternalSave, settleSaveAttempt, syncTransfers]);

  const syncHostConnection = useCallback(
    (
      hostIdOrObservation: string | HostConnectionObservation,
      connectedArg?: boolean,
      hostSessionIdArg?: string | null,
      sftpSessionIdArg?: string | null,
      sessionEpochArg?: number,
    ) => {
      const obs: HostConnectionObservation =
        typeof hostIdOrObservation === 'string'
          ? {
              hostId: hostIdOrObservation,
              connected: Boolean(connectedArg),
              hostSessionId: hostSessionIdArg ?? null,
              sftpSessionId: sftpSessionIdArg ?? null,
              sftpChannelState:
                connectedArg && sftpSessionIdArg ? 'active' : 'absent',
              observationRevision:
                sessionEpochArg ??
                ((sessionByHostRef.current.get(hostIdOrObservation)?.lastRevision ?? 0) + 1),
              authoritative: true,
            }
          : hostIdOrObservation;

      if (obs.authoritative === false || !isValidObservationRevision(obs.observationRevision)) {
        return;
      }

      const hostId = obs.hostId;
      if (purgedHostWatermarksRef.current.has(hostId)) {
        return;
      }
      if (registeredHostIdsRef.current !== null && !registeredHostIdsRef.current.has(hostId)) {
        return;
      }
      const previous = sessionByHostRef.current.get(hostId);
      if (
        !previous &&
        !explicitlyAdmittedHostsRef.current.has(hostId) &&
        obs.observationRevision <= evictedPurgeRevisionFloorRef.current
      ) {
        return;
      }
      if (previous && obs.observationRevision < previous.lastRevision) {
        return;
      }
      globalHighestObservedRevisionRef.current = Math.max(
        globalHighestObservedRevisionRef.current,
        obs.observationRevision,
      );

      const connected = obs.connected;
      const hostSessionId = connected ? obs.hostSessionId : null;
      const channelState: SftpChannelStateObservation =
        !connected || hostSessionId === null
          ? 'absent'
          : (obs.sftpChannelState ?? (obs.sftpSessionId ? 'active' : 'absent'));
      const effectiveSftpSessionId =
        connected && channelState === 'active' ? obs.sftpSessionId : null;
      const retiredReportedSftpId =
        channelState === 'retired' ? obs.sftpSessionId : null;

      if (
        obs.hostSessionId !== null &&
        retiredSessionKeysRef.current.has(retiredHostSessionKey(hostId, obs.hostSessionId))
      ) {
        return;
      }
      if (
        connected &&
        hostSessionId !== null &&
        effectiveSftpSessionId !== null &&
        retiredSessionKeysRef.current.has(
          retiredSftpSessionKey(hostId, hostSessionId, effectiveSftpSessionId),
        )
      ) {
        return;
      }

      if (previous && obs.observationRevision === previous.lastRevision) {
        if (
          previous.connected &&
          previous.hostSessionId !== null &&
          previous.sftpSessionId !== null &&
          connected &&
          hostSessionId === previous.hostSessionId &&
          effectiveSftpSessionId === null &&
          channelState !== 'retired'
        ) {
          return;
        }
        if (
          previous.connected &&
          !connected &&
          previous.hostSessionId !== null &&
          obs.hostSessionId !== null &&
          obs.hostSessionId !== previous.hostSessionId
        ) {
          return;
        }
      }

      if (previous) {
        const hostChanged =
          !connected || (hostSessionId !== null && previous.hostSessionId !== hostSessionId);
        const sftpReplaced =
          effectiveSftpSessionId !== null &&
          previous.sftpSessionId !== null &&
          previous.sftpSessionId !== effectiveSftpSessionId;
        const sftpExplicitlyRetired =
          previous.hostSessionId !== null &&
          connected &&
          hostSessionId === previous.hostSessionId &&
          ((channelState === 'retired' &&
            (retiredReportedSftpId ?? previous.sftpSessionId) !== null) ||
            (effectiveSftpSessionId === null &&
              previous.sftpSessionId !== null &&
              obs.observationRevision > previous.lastRevision));
        if (hostChanged) {
          retireHostSessionKeys(hostId, previous.hostSessionId, previous.sftpSessionId);
        } else if ((sftpReplaced || sftpExplicitlyRetired) && previous.hostSessionId) {
          const targetRetiredSftp = retiredReportedSftpId ?? previous.sftpSessionId;
          if (targetRetiredSftp) {
            retiredSessionKeysRef.current.add(
              retiredSftpSessionKey(hostId, previous.hostSessionId, targetRetiredSftp),
            );
          }
        }
      }

      const sameActiveSftp =
        previous !== undefined &&
        previous.connected === connected &&
        previous.hostSessionId === hostSessionId &&
        previous.sftpSessionId === effectiveSftpSessionId;
      sessionByHostRef.current.set(hostId, {
        connected,
        hostSessionId,
        sftpSessionId: effectiveSftpSessionId,
        sftpChannelState: channelState,
        lastRevision: previous
          ? Math.max(obs.observationRevision, previous.lastRevision)
          : obs.observationRevision,
        sftpActivatedAtSaveSeq: sameActiveSftp
          ? previous.sftpActivatedAtSaveSeq
          : confirmedSaveSeqRef.current,
      });

      // Idempotent fence pruning: ONLY delete fences whose exact bound session generation retired.
      for (const [key, rec] of unreleasedAuthoritiesRef.current.entries()) {
        if (
          !isSessionOwnerMatching(
            rec.authority.session,
            hostId,
            connected,
            hostSessionId,
            effectiveSftpSessionId,
          )
        ) {
          unreleasedAuthoritiesRef.current.delete(key);
        }
      }
      let prunedMutationFences = false;
      for (const [key, fence] of unresolvedMutationFencesRef.current.entries()) {
        if (
          !isSessionOwnerMatching(
            {
              hostId: fence.hostId,
              hostSessionId: fence.hostSessionId,
              id: fence.sftpSessionId,
            },
            hostId,
            connected,
            hostSessionId,
            effectiveSftpSessionId,
          )
        ) {
          unresolvedMutationFencesRef.current.delete(key);
          prunedMutationFences = true;
        }
      }
      if (prunedMutationFences) {
        syncMutationFenceState();
      }

      let changedPending = false;
      for (const [id, pending] of pendingRef.current.entries()) {
        if (pending.hostId !== hostId) continue;
        const stillLive =
          connected &&
          pending.hostSessionId === hostSessionId &&
          pending.sftpSessionId === effectiveSftpSessionId;
        if (!stillLive) {
          pending.cancelled = true;
          pendingRef.current.delete(id);
          changedPending = true;
          void filesApi.cancelReadOnlyOpen(pending.session, id).catch(() => undefined);
        }
      }
      if (changedPending) syncPendingState();

      for (const item of pendingEditOpenRef.current.values()) {
        if (item.session.hostId !== hostId) continue;
        if (
          !isSessionOwnerMatching(
            item.session,
            hostId,
            connected,
            hostSessionId,
            effectiveSftpSessionId,
          )
        ) {
          item.cancelled = true;
        }
      }

      for (const [tabId, refresh] of activeRefreshByTabRef.current.entries()) {
        if (
          !isSessionOwnerMatching(
            refresh.session,
            hostId,
            connected,
            hostSessionId,
            effectiveSftpSessionId,
          )
        ) {
          refresh.superseded = true;
          activeRefreshByTabRef.current.delete(tabId);
        }
      }

      for (const [tabId, reload] of activeReloadByTabRef.current.entries()) {
        if (
          !isSessionOwnerMatching(
            reload.session,
            hostId,
            connected,
            hostSessionId,
            effectiveSftpSessionId,
          )
        ) {
          reload.superseded = true;
          activeReloadByTabRef.current.delete(tabId);
        }
      }

      for (const [tabId, recovery] of activeRecoveryByTabRef.current.entries()) {
        if (
          !isSessionOwnerMatching(
            recovery.session,
            hostId,
            connected,
            hostSessionId,
            effectiveSftpSessionId,
          )
        ) {
          recovery.cancelled = true;
          activeRecoveryByTabRef.current.delete(tabId);
        }
      }

      for (const [tabId, attempt] of activeSaveAttemptByTabRef.current.entries()) {
        if (
          !isSessionOwnerMatching(
            attempt.session,
            hostId,
            connected,
            hostSessionId,
            effectiveSftpSessionId,
          )
        ) {
          attempt.phase = 'settled';
          attempt.outcome = 'outcomeUnknown';
          const tokenId = attempt.capacityTokenId ?? null;
          attempt.capacityTokenId = null;
          activeSaveAttemptByTabRef.current.delete(tabId);
          convertReservedCapacityToRetained(attempt.session.hostId, tokenId, [
            {
              key: `${mutationDestinationKey(attempt.session.hostId, attempt.session.hostSessionId, attempt.session.id, attempt.path)}:${attempt.saveOpId}`,
              hostId: attempt.session.hostId,
              hostSessionId: attempt.session.hostSessionId,
              sftpSessionId: attempt.session.id,
              path: attempt.path,
              saveOpId: attempt.saveOpId,
              jobId: attempt.jobId,
              expectedDestinationDisplay: attempt.expectedDestinationDisplay,
              source: 'editorSave',
              terminalOutcomeUnknown: attempt.jobId === null,
              reason:
                'Connection or SFTP session changed while remote save was in flight. Verify remote content before mutating this path.',
            },
          ]);
          if (attempt.jobId) {
            settledJobHistoryRef.current.record(attempt.jobId, 'outcomeUnknown');
          }
        }
      }

      for (const [resId, mutRes] of activeFileMutationReservationsRef.current.entries()) {
        if (
          !isSessionOwnerMatching(
            {
              hostId: mutRes.hostId,
              hostSessionId: mutRes.hostSessionId,
              id: mutRes.sftpSessionId,
            },
            hostId,
            connected,
            hostSessionId,
            effectiveSftpSessionId,
          )
        ) {
          if (mutRes.phase === 'dispatched') {
            retainDispatchedFileMutation(
              mutRes,
              `Connection or SFTP session changed while ${mutRes.operation} was in flight. Verify remote state before mutating this path.`,
              false,
            );
          } else if (mutRes.capacityTokenId) {
            const tokenId = mutRes.capacityTokenId;
            mutRes.capacityTokenId = null;
            releaseMutationCapacity(mutRes.hostId, tokenId);
          }
          activeFileMutationReservationsRef.current.delete(resId);
        }
      }

      for (const [sessionKey, bucket] of confirmedDirInvalidationsBySessionRef.current.entries()) {
        if (
          bucket.owner.hostId === hostId &&
          !isSessionOwnerMatching(
            bucket.owner,
            hostId,
            connected,
            hostSessionId,
            effectiveSftpSessionId,
          )
        ) {
          confirmedDirInvalidationsBySessionRef.current.delete(sessionKey);
        }
      }

      for (const [resId, res] of externalReservationsRef.current.entries()) {
        if (res.hostId !== hostId) continue;
        const stillLive =
          connected &&
          res.hostSessionId === hostSessionId &&
          res.sftpSessionId === effectiveSftpSessionId;
        if (!stillLive) {
          externalReservationsRef.current.delete(resId);
        }
      }

      let changedExternal = false;
      for (const ext of externalEditsRef.current.values()) {
        if (ext.hostId !== hostId) continue;
        const stillLive =
          connected &&
          ext.hostSessionId === hostSessionId &&
          ext.sftpSessionId === effectiveSftpSessionId;
        if (!stillLive) {
          const wasExecutingOrTransferring =
            ext.phase === 'executing' || ext.phase === 'transferring';
          const tokenId = ext.capacityTokenId ?? null;
          ext.capacityTokenId = null;
          if (wasExecutingOrTransferring) {
            const wasAlreadyUnknown = ext.outcomeUnknown;
            ext.outcomeUnknown = true;
            convertReservedCapacityToRetained(ext.hostId, tokenId, [
              {
                key: `${mutationDestinationKey(ext.hostId, ext.hostSessionId, ext.sftpSessionId, ext.path)}:${ext.activeSaveOpId ?? ext.id}`,
                hostId: ext.hostId,
                hostSessionId: ext.hostSessionId,
                sftpSessionId: ext.sftpSessionId,
                path: ext.path,
                saveOpId: ext.activeSaveOpId ?? 0,
                jobId: ext.activeJobId,
                expectedDestinationDisplay: ext.expectedDestinationDisplay,
                source: 'editorSave',
                terminalOutcomeUnknown: wasAlreadyUnknown || ext.activeJobId === null,
                reason:
                  'Connection or SFTP session changed while quick-editor save was in flight.',
              },
            ]);
          } else if (tokenId) {
            releaseMutationCapacity(ext.hostId, tokenId);
          }
          if (ext.activeJobId && wasExecutingOrTransferring) {
            settledJobHistoryRef.current.record(ext.activeJobId, 'outcomeUnknown');
          }
          if (!ext.disconnected || ext.phase !== 'idle') {
            changedExternal = true;
          }
          ext.disconnected = true;
          ext.phase = 'idle';
          ext.activeSaveOpId = null;
          ext.activePlanId = null;
          ext.activeJobId = null;
          ext.expectedDestinationDisplay = null;
          ext.consecutivePollErrors = 0;
          ext.missingJobPolls = 0;
        }
      }
      if (changedExternal) {
        syncExternalTransferCount();
        if (mountedRef.current) {
          setProtectedWorkVersion((version) => version + 1);
        }
      }

      let changedDocs = false;
      const nextDocs = documentsRef.current.map((doc) => {
        if (doc.hostId !== hostId) return doc;
        const matchesLive =
          connected &&
          hostSessionId !== null &&
          effectiveSftpSessionId !== null &&
          doc.hostSessionId === hostSessionId &&
          doc.sftpSessionId === effectiveSftpSessionId;
        if (!matchesLive) {
          if (doc.savePlan) {
            bestEffortDiscardPlan(doc.savePlan.session, doc.savePlan.plan.id);
          }
          bumpTabGen(doc.id);
          const wasInFlightSave = doc.activeSaveOpId !== null || doc.editState === 'saving';
          const nextState: DocumentEditState =
            doc.editState === 'outcomeUnknown' || wasInFlightSave
              ? 'outcomeUnknown'
              : 'disconnected';
          const nextOutcome: SaveOutcomeStatus =
            wasInFlightSave && doc.lastSaveOutcome !== 'confirmed'
              ? 'outcomeUnknown'
              : doc.lastSaveOutcome;
          if (
            !doc.disconnected ||
            doc.editDocumentId !== null ||
            doc.retainedAuthority !== null ||
            doc.conflictRecovery != null ||
            doc.savePlan !== null ||
            doc.activeSaveOpId !== null ||
            doc.activeTransferJobId !== null ||
            doc.refreshPending ||
            doc.reloadPending ||
            doc.editState !== nextState ||
            doc.lastSaveOutcome !== nextOutcome
          ) {
            changedDocs = true;
            return {
              ...doc,
              disconnected: true,
              activeSaveOpId: null,
              refreshPending: false,
              reloadPending: false,
              activeTransferJobId: null,
              editDocumentId: null,
              retainedAuthority: null,
              conflictRecovery: null,
              savePlan: null,
              staleRevision: doc.editable ? true : doc.staleRevision,
              authorityExpired: false,
              editState: nextState,
              lastSaveOutcome: nextOutcome,
              editError: wasInFlightSave
                ? 'Connection lost while remote save was in flight. Reconnect and verify remote content before saving again.'
                : doc.editError,
            };
          }
        }
        return doc;
      });
      if (changedDocs) {
        commitDocuments(nextDocs);
      }
      if (
        historyStoreRef.current.clearForRetiredSession(
          hostId,
          connected,
          hostSessionId,
          effectiveSftpSessionId,
        )
      ) {
        bumpHistoryRevision();
      }
    },
    [activeFileMutationReservationsRef, activeRecoveryByTabRef, activeRefreshByTabRef, activeReloadByTabRef, activeSaveAttemptByTabRef, bumpHistoryRevision, bumpTabGen, commitDocuments, confirmedDirInvalidationsBySessionRef, confirmedSaveSeqRef, convertReservedCapacityToRetained, documentsRef, evictedPurgeRevisionFloorRef, explicitlyAdmittedHostsRef, externalEditsRef, externalReservationsRef, globalHighestObservedRevisionRef, historyStoreRef, mountedRef, pendingEditOpenRef, pendingRef, purgedHostWatermarksRef, registeredHostIdsRef, releaseMutationCapacity, retainDispatchedFileMutation, retireHostSessionKeys, retiredSessionKeysRef, sessionByHostRef, setProtectedWorkVersion, settledJobHistoryRef, syncExternalTransferCount, syncMutationFenceState, syncPendingState, unreleasedAuthoritiesRef, unresolvedMutationFencesRef],
  );

  return {
    runPostSaveRefresh,
    settleSaveAttempt,
    settleTransferJobRecord,
    syncTransfers,
    syncHostConnection,
  };
}
