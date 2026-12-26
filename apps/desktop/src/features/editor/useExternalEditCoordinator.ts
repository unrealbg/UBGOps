import {
  useCallback,
} from 'react';
import type {
  RemoteTextDocument,
  TransferJob,
} from '@ubgops/protocol';
import {
  canonicalDisplayPath,
  type ExternalOperationPhase,
  mutationDestinationKey,
  sameSessionOwnerTuple,
} from './editorLifecycle';
import {
  formatMutationProtectionReason,
  isUnknownOutcomeTransferJob,
  makeExternalRecord,
  nextRequestId,
  sameSessionTuple,
} from './editorRegistryHelpers';
import type {
  EditorRegistryCore,
  SessionOwnerTuple,
} from './editorRegistryTypes';
import type {
  useEditorMutationProtection,
} from './useEditorMutationProtection';

export type ExternalEditMutationDeps = Pick<
  ReturnType<typeof useEditorMutationProtection>,
  | 'acquireMutationCapacity'
  | 'convertReservedCapacityToRetained'
  | 'fenceOrDiscardAbandonedAuthority'
  | 'findConflictingMutationProtection'
  | 'hasActiveEditAuthority'
  | 'hasUnresolvedMutationFence'
  | 'isFenceBudgetExhausted'
  | 'recordConfirmedSaveInvalidation'
  | 'recordUnresolvedMutationFence'
  | 'releaseMutationCapacity'
>;

export interface UseExternalEditCoordinatorParams {
  readonly core: EditorRegistryCore;
  readonly mutationProtection: ExternalEditMutationDeps;
}

export function useExternalEditCoordinator({ core, mutationProtection }: UseExternalEditCoordinatorParams) {
  const {
    settledJobHistoryRef,
    nextSaveOpIdRef,
    pollSeqRef,
    externalReservationsRef,
    externalEditsRef,
    externalDirtyIdsRef,
    closeAdmissionFrozenRef,
    mountedRef,
  } = core.refs;

  const {
    setProtectedWorkVersion,
  } = core.setters;

  const {
    syncExternalTransferCount,
    isSessionLive,
  } = core;

  const {
    acquireMutationCapacity,
    convertReservedCapacityToRetained,
    fenceOrDiscardAbandonedAuthority,
    findConflictingMutationProtection,
    hasActiveEditAuthority,
    hasUnresolvedMutationFence,
    isFenceBudgetExhausted,
    recordConfirmedSaveInvalidation,
    recordUnresolvedMutationFence,
    releaseMutationCapacity,
  } = mutationProtection;

  const commitExternalEdit = useCallback(
    (reservationId: string, externalDocumentId: string): boolean => {
      const reserved = externalReservationsRef.current.get(reservationId);
      if (!reserved) return false;
      externalReservationsRef.current.delete(reservationId);

      const owner: SessionOwnerTuple = {
        hostId: reserved.hostId,
        hostSessionId: reserved.hostSessionId,
        id: reserved.sftpSessionId,
      };
      if (
        closeAdmissionFrozenRef.current ||
        !isSessionLive(owner) ||
        findConflictingMutationProtection(owner, reserved.path) !== null ||
        hasActiveEditAuthority(owner, reserved.path) ||
        isFenceBudgetExhausted()
      ) {
        if (mountedRef.current) {
          setProtectedWorkVersion((version) => version + 1);
        }
        return false;
      }
      externalEditsRef.current.set(
        externalDocumentId,
        makeExternalRecord(owner, reserved.path, externalDocumentId, pollSeqRef.current),
      );
      if (mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
      return true;
    },
    [closeAdmissionFrozenRef, externalEditsRef, externalReservationsRef, findConflictingMutationProtection, hasActiveEditAuthority, isFenceBudgetExhausted, isSessionLive, mountedRef, pollSeqRef, setProtectedWorkVersion],
  );

  const reserveExternalEdit = useCallback(
    (owner: SessionOwnerTuple, path: string): string | null => {
      if (
        closeAdmissionFrozenRef.current ||
        !isSessionLive(owner) ||
        findConflictingMutationProtection(owner, path) !== null ||
        hasActiveEditAuthority(owner, path) ||
        isFenceBudgetExhausted()
      ) {
        return null;
      }
      const reservationId = nextRequestId();
      externalReservationsRef.current.set(reservationId, {
        hostId: owner.hostId,
        hostSessionId: owner.hostSessionId,
        sftpSessionId: owner.id,
        path,
      });
      if (mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
      return reservationId;
    },
    [closeAdmissionFrozenRef, externalReservationsRef, findConflictingMutationProtection, hasActiveEditAuthority, isFenceBudgetExhausted, isSessionLive, mountedRef, setProtectedWorkVersion],
  );

  const releaseExternalEdit = useCallback((id: string) => {
    const removedReservation = externalReservationsRef.current.delete(id);
    const prevExt = externalEditsRef.current.get(id);
    if (prevExt?.capacityTokenId) {
      const tokenId = prevExt.capacityTokenId;
      prevExt.capacityTokenId = null;
      releaseMutationCapacity(prevExt.hostId, tokenId);
    }
    externalEditsRef.current.delete(id);
    const removedDirty = externalDirtyIdsRef.current.delete(id);
    if (prevExt?.phase === 'transferring') {
      syncExternalTransferCount();
    }
    if ((removedReservation || prevExt || removedDirty) && mountedRef.current) {
      setProtectedWorkVersion((version) => version + 1);
    }
  }, [externalDirtyIdsRef, externalEditsRef, externalReservationsRef, mountedRef, releaseMutationCapacity, setProtectedWorkVersion, syncExternalTransferCount]);

  const abandonExternalEdit = useCallback(
    (
      reservationId: string,
      document: Pick<RemoteTextDocument, 'id' | 'hostId' | 'hostSessionId' | 'sftpSessionId' | 'path'>,
    ) => {
      // Fence BEFORE releasing reservationId so capacity budget never dips momentarily to 0 (DEF-07).
      fenceOrDiscardAbandonedAuthority(
        {
          hostId: document.hostId,
          hostSessionId: document.hostSessionId,
          id: document.sftpSessionId,
        },
        document.id,
        document.path,
        'staleCleanupRequired',
      );
      externalReservationsRef.current.delete(reservationId);
      if (mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
    },
    [externalReservationsRef, fenceOrDiscardAbandonedAuthority, mountedRef, setProtectedWorkVersion],
  );

  const abandonExternalAuthority = useCallback(
    (
      document: Pick<RemoteTextDocument, 'id' | 'hostId' | 'hostSessionId' | 'sftpSessionId' | 'path'>,
    ) => {
      fenceOrDiscardAbandonedAuthority(
        {
          hostId: document.hostId,
          hostSessionId: document.hostSessionId,
          id: document.sftpSessionId,
        },
        document.id,
        document.path,
        'staleCleanupRequired',
      );
    },
    [fenceOrDiscardAbandonedAuthority],
  );

  const registerExternalEdit = useCallback(
    (owner: SessionOwnerTuple, path: string, externalDocumentId: string): boolean => {
      const existing = externalEditsRef.current.get(externalDocumentId);
      if (
        existing &&
        sameSessionTuple(existing, {
          hostId: owner.hostId,
          hostSessionId: owner.hostSessionId,
          sftpSessionId: owner.id,
        }) &&
        existing.path === path
      ) {
        return true;
      }
      if (
        closeAdmissionFrozenRef.current ||
        !isSessionLive(owner) ||
        findConflictingMutationProtection(owner, path) !== null ||
        hasActiveEditAuthority(owner, path) ||
        isFenceBudgetExhausted()
      ) {
        return false;
      }
      externalEditsRef.current.set(
        externalDocumentId,
        makeExternalRecord(owner, path, externalDocumentId, pollSeqRef.current),
      );
      if (mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
      return true;
    },
    [closeAdmissionFrozenRef, externalEditsRef, findConflictingMutationProtection, hasActiveEditAuthority, isFenceBudgetExhausted, isSessionLive, mountedRef, pollSeqRef, setProtectedWorkVersion],
  );

  const settleExternalSave = useCallback(
    (
      externalDocumentId: string,
      saveOpId: number,
      outcome: 'confirmed' | 'failed' | 'cancelled' | 'outcomeUnknown',
      options?: {
        jobId?: string | null;
        expectedDestinationDisplay?: string | null;
        terminalOutcomeUnknown?: boolean;
        reason?: string;
      },
    ) => {
      const ext = externalEditsRef.current.get(externalDocumentId);
      if (!ext) return;
      if (ext.activeSaveOpId !== null && ext.activeSaveOpId !== saveOpId) return;
      const wasTransferring = ext.phase === 'transferring';
      const jobId = options?.jobId ?? ext.activeJobId;
      const expectedDestinationDisplay =
        options?.expectedDestinationDisplay ?? ext.expectedDestinationDisplay;
      const tokenId = ext.capacityTokenId ?? null;
      ext.capacityTokenId = null;
      if (jobId) {
        settledJobHistoryRef.current.record(jobId, outcome);
      }
      const owner: SessionOwnerTuple = {
        hostId: ext.hostId,
        hostSessionId: ext.hostSessionId,
        id: ext.sftpSessionId,
      };
      ext.phase = 'idle';
      ext.activeSaveOpId = null;
      ext.activePlanId = null;
      ext.activeJobId = null;
      ext.expectedDestinationDisplay = null;
      ext.consecutivePollErrors = 0;
      ext.missingJobPolls = 0;

      if (outcome === 'confirmed') {
        recordConfirmedSaveInvalidation(owner, saveOpId, ext.path);
      }
      if (outcome === 'outcomeUnknown') {
        ext.outcomeUnknown = true;
        const unknownReason =
          options?.reason ??
          'The remote save outcome is unknown. Verify or reload the remote file before trying again.';
        const terminalUnknown = options?.terminalOutcomeUnknown ?? false;
        if (isSessionLive(owner)) {
          recordUnresolvedMutationFence(
            owner,
            ext.path,
            saveOpId,
            jobId ?? null,
            unknownReason,
            {
              expectedDestinationDisplay: expectedDestinationDisplay ?? null,
              terminalOutcomeUnknown: terminalUnknown,
              capacityTokenId: tokenId,
            },
          );
        } else {
          const fenceKey = mutationDestinationKey(
            owner.hostId,
            owner.hostSessionId,
            owner.id,
            ext.path,
          );
          convertReservedCapacityToRetained(owner.hostId, tokenId, [
            {
              key: `${fenceKey}:${saveOpId}`,
              hostId: owner.hostId,
              hostSessionId: owner.hostSessionId,
              sftpSessionId: owner.id,
              path: ext.path,
              saveOpId,
              jobId: jobId ?? null,
              expectedDestinationDisplay:
                expectedDestinationDisplay ?? (jobId ? canonicalDisplayPath(ext.path) : null),
              source: 'editorSave',
              terminalOutcomeUnknown: terminalUnknown,
              reason: unknownReason,
            },
          ]);
        }
      } else {
        releaseMutationCapacity(owner.hostId, tokenId);
      }
      if (wasTransferring) {
        syncExternalTransferCount();
      }
      if (mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
    },
    [convertReservedCapacityToRetained, externalEditsRef, isSessionLive, mountedRef, recordConfirmedSaveInvalidation, recordUnresolvedMutationFence, releaseMutationCapacity, setProtectedWorkVersion, settledJobHistoryRef, syncExternalTransferCount],
  );

  const beginExternalOperation = useCallback(
    (
      externalDocumentId: string,
      kind: 'planning' | 'cancellingPlan' | 'executing' | 'reloading',
      meta?: { planId?: string | null },
    ): { readonly ok: true; readonly saveOpId: number } | { readonly ok: false; readonly reason: string } => {
      if (closeAdmissionFrozenRef.current) {
        return { ok: false, reason: 'Application close is in progress.' };
      }
      const ext = externalEditsRef.current.get(externalDocumentId);
      if (!ext) {
        return { ok: false, reason: 'The editor document no longer holds shared authority.' };
      }
      const owner: SessionOwnerTuple = {
        hostId: ext.hostId,
        hostSessionId: ext.hostSessionId,
        id: ext.sftpSessionId,
      };
      if (ext.disconnected || !isSessionLive(owner)) {
        return { ok: false, reason: 'The SFTP session is no longer active.' };
      }
      if (kind !== 'cancellingPlan') {
        const conflictingProtection = findConflictingMutationProtection(owner, ext.path);
        if (conflictingProtection) {
          return {
            ok: false,
            reason: formatMutationProtectionReason(conflictingProtection, kind, ext.path),
          };
        }
      }
      if (
        (kind === 'planning' || kind === 'executing') &&
        hasUnresolvedMutationFence(owner, ext.path)
      ) {
        return {
          ok: false,
          reason: 'This file has an unresolved remote save outcome; reload or reconnect before saving.',
        };
      }
      if (ext.phase === 'executing' || ext.phase === 'transferring' || ext.phase === 'reloading') {
        return {
          ok: false,
          reason: 'Another remote editor operation is already in progress for this file.',
        };
      }
      if (kind === 'executing' && ext.phase !== 'awaitingApproval' && ext.phase !== 'idle') {
        return { ok: false, reason: 'Save approval state is no longer current.' };
      }
      const saveOpId =
        kind === 'executing'
          ? ++nextSaveOpIdRef.current
          : ext.activeSaveOpId ?? ++nextSaveOpIdRef.current;
      if (kind === 'executing') {
        const capacityCheck = acquireMutationCapacity(
          owner.hostId,
          1,
          'externalSave',
          `ext:${externalDocumentId}:${saveOpId}`,
        );
        if (!capacityCheck.ok) {
          return { ok: false, reason: capacityCheck.reason };
        }
        if (ext.capacityTokenId) {
          releaseMutationCapacity(owner.hostId, ext.capacityTokenId);
        }
        ext.capacityTokenId = capacityCheck.tokenId;
      }
      ext.phase = kind;
      ext.activeSaveOpId = saveOpId;
      if (meta?.planId !== undefined) {
        ext.activePlanId = meta.planId;
      }
      if (kind === 'executing') {
        ext.activeJobId = null;
        ext.expectedDestinationDisplay = canonicalDisplayPath(ext.path);
        ext.consecutivePollErrors = 0;
        ext.missingJobPolls = 0;
        ext.lastPollSeq = pollSeqRef.current;
      }
      if (mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
      return { ok: true, saveOpId };
    },
    [acquireMutationCapacity, closeAdmissionFrozenRef, externalEditsRef, findConflictingMutationProtection, hasUnresolvedMutationFence, isSessionLive, mountedRef, nextSaveOpIdRef, pollSeqRef, releaseMutationCapacity, setProtectedWorkVersion],
  );

  const setExternalApprovalPending = useCallback(
    (externalDocumentId: string, planId: string | null) => {
      const ext = externalEditsRef.current.get(externalDocumentId);
      if (!ext) return;
      let changed = false;
      if (planId) {
        if (ext.phase !== 'awaitingApproval' || ext.activePlanId !== planId) {
          ext.phase = 'awaitingApproval';
          ext.activePlanId = planId;
          changed = true;
        }
      } else if (ext.phase === 'awaitingApproval' || ext.phase === 'planning') {
        ext.phase = 'idle';
        ext.activePlanId = null;
        ext.activeSaveOpId = null;
        changed = true;
      }
      if (changed && mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
    },
    [externalEditsRef, mountedRef, setProtectedWorkVersion],
  );

  const endExternalOperation = useCallback(
    (externalDocumentId: string, expectedPhase?: ExternalOperationPhase) => {
      const ext = externalEditsRef.current.get(externalDocumentId);
      if (!ext) return;
      if (expectedPhase && ext.phase !== expectedPhase) return;
      const wasTransferring = ext.phase === 'transferring';
      const tokenId = ext.capacityTokenId ?? null;
      ext.capacityTokenId = null;
      if (tokenId) {
        releaseMutationCapacity(ext.hostId, tokenId);
      }
      ext.phase = 'idle';
      ext.activeSaveOpId = null;
      ext.activePlanId = null;
      ext.activeJobId = null;
      ext.expectedDestinationDisplay = null;
      if (wasTransferring) {
        syncExternalTransferCount();
      }
      if (mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
    },
    [externalEditsRef, mountedRef, releaseMutationCapacity, setProtectedWorkVersion, syncExternalTransferCount],
  );

  const bindExternalTransferJob = useCallback(
    (externalDocumentId: string, saveOpId: number, job: TransferJob) => {
      const ext = externalEditsRef.current.get(externalDocumentId);
      if (!ext || ext.activeSaveOpId !== saveOpId) return;
      ext.phase = 'transferring';
      ext.activePlanId = null;
      ext.activeJobId = job.id;
      ext.expectedDestinationDisplay = job.destinationDisplay;
      ext.consecutivePollErrors = 0;
      ext.missingJobPolls = 0;
      ext.lastPollSeq = pollSeqRef.current;

      if (job.state === 'completed') {
        settleExternalSave(externalDocumentId, saveOpId, 'confirmed', {
          jobId: job.id,
          expectedDestinationDisplay: job.destinationDisplay,
        });
        return;
      }
      if (isUnknownOutcomeTransferJob(job)) {
        settleExternalSave(externalDocumentId, saveOpId, 'outcomeUnknown', {
          jobId: job.id,
          expectedDestinationDisplay: job.destinationDisplay,
          terminalOutcomeUnknown: true,
          reason:
            job.error?.message ??
            'The remote save outcome is unknown. Verify or reload the remote file before trying again.',
        });
        return;
      }
      if (job.state === 'failed' || job.state === 'cancelled') {
        settleExternalSave(
          externalDocumentId,
          saveOpId,
          job.state === 'cancelled' ? 'cancelled' : 'failed',
          {
            jobId: job.id,
            expectedDestinationDisplay: job.destinationDisplay,
            reason: job.error?.message ?? undefined,
          },
        );
        return;
      }
      syncExternalTransferCount();
      if (mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
    },
    [externalEditsRef, mountedRef, pollSeqRef, setProtectedWorkVersion, settleExternalSave, syncExternalTransferCount],
  );

  const replaceExternalAuthority = useCallback(
    (
      oldDocument: Pick<RemoteTextDocument, 'id' | 'hostId' | 'hostSessionId' | 'sftpSessionId' | 'path'>,
      newDocument: Pick<RemoteTextDocument, 'id' | 'hostId' | 'hostSessionId' | 'sftpSessionId' | 'path'>,
      options?: { oldAlreadyDiscarded?: boolean },
    ): boolean => {
      const oldOwner: SessionOwnerTuple = {
        hostId: oldDocument.hostId,
        hostSessionId: oldDocument.hostSessionId,
        id: oldDocument.sftpSessionId,
      };
      const newOwner: SessionOwnerTuple = {
        hostId: newDocument.hostId,
        hostSessionId: newDocument.hostSessionId,
        id: newDocument.sftpSessionId,
      };
      const prevExt = externalEditsRef.current.get(oldDocument.id);
      const keepDirty = prevExt?.dirty ?? externalDirtyIdsRef.current.has(oldDocument.id);
      const validTarget =
        !closeAdmissionFrozenRef.current &&
        isSessionLive(newOwner) &&
        sameSessionOwnerTuple(oldOwner, newOwner) &&
        newDocument.path === oldDocument.path &&
        findConflictingMutationProtection(newOwner, newDocument.path) === null &&
        !hasUnresolvedMutationFence(newOwner, newDocument.path);

      if (!validTarget) {
        fenceOrDiscardAbandonedAuthority(
          newOwner,
          newDocument.id,
          newDocument.path,
          'staleCleanupRequired',
        );
        return false;
      }

      externalEditsRef.current.delete(oldDocument.id);
      externalDirtyIdsRef.current.delete(oldDocument.id);
      externalEditsRef.current.set(
        newDocument.id,
        makeExternalRecord(newOwner, newDocument.path, newDocument.id, pollSeqRef.current),
      );
      if (oldDocument.id !== newDocument.id && !options?.oldAlreadyDiscarded) {
        fenceOrDiscardAbandonedAuthority(
          oldOwner,
          oldDocument.id,
          oldDocument.path,
          'staleCleanupRequired',
        );
      }
      if (prevExt?.phase === 'transferring') {
        syncExternalTransferCount();
      }
      if ((keepDirty || prevExt) && mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
      return true;
    },
    [closeAdmissionFrozenRef, externalDirtyIdsRef, externalEditsRef, fenceOrDiscardAbandonedAuthority, findConflictingMutationProtection, hasUnresolvedMutationFence, isSessionLive, mountedRef, pollSeqRef, setProtectedWorkVersion, syncExternalTransferCount],
  );

  const retireExternalEdit = useCallback(
    (
      document: Pick<RemoteTextDocument, 'id' | 'hostId' | 'hostSessionId' | 'sftpSessionId' | 'path'>,
      options?: { alreadyDiscarded?: boolean },
    ) => {
      const ext = externalEditsRef.current.get(document.id);
      const owner: SessionOwnerTuple = {
        hostId: document.hostId,
        hostSessionId: document.hostSessionId,
        id: document.sftpSessionId,
      };
      const wasInFlight = Boolean(ext && (ext.phase === 'executing' || ext.phase === 'transferring'));
      if (ext && wasInFlight) {
        const saveOpId = ext.activeSaveOpId ?? ++nextSaveOpIdRef.current;
        settleExternalSave(document.id, saveOpId, 'outcomeUnknown', {
          jobId: ext.activeJobId,
          expectedDestinationDisplay: ext.expectedDestinationDisplay,
          terminalOutcomeUnknown: false,
          reason:
            'The remote text editor closed before an in-flight save could settle.',
        });
      } else if (ext?.capacityTokenId) {
        const tokenId = ext.capacityTokenId;
        ext.capacityTokenId = null;
        releaseMutationCapacity(ext.hostId, tokenId);
      }
      const ambiguousAuthority = Boolean(
        wasInFlight ||
          ext?.outcomeUnknown ||
          hasUnresolvedMutationFence(owner, document.path),
      );
      if (!options?.alreadyDiscarded || ambiguousAuthority) {
        fenceOrDiscardAbandonedAuthority(
          owner,
          document.id,
          document.path,
          ambiguousAuthority ? 'executionAmbiguous' : 'staleCleanupRequired',
        );
      }
      externalReservationsRef.current.delete(document.id);
      externalEditsRef.current.delete(document.id);
      externalDirtyIdsRef.current.delete(document.id);
      syncExternalTransferCount();
      if (mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
    },
    [externalDirtyIdsRef, externalEditsRef, externalReservationsRef, fenceOrDiscardAbandonedAuthority, hasUnresolvedMutationFence, mountedRef, nextSaveOpIdRef, releaseMutationCapacity, setProtectedWorkVersion, settleExternalSave, syncExternalTransferCount],
  );

  const unregisterExternalEdit = useCallback(
    (externalDocumentId: string) => {
      externalReservationsRef.current.delete(externalDocumentId);
      const ext = externalEditsRef.current.get(externalDocumentId);
      if (ext && (ext.phase === 'executing' || ext.phase === 'transferring')) {
        const saveOpId = ext.activeSaveOpId ?? ++nextSaveOpIdRef.current;
        settleExternalSave(externalDocumentId, saveOpId, 'outcomeUnknown', {
          jobId: ext.activeJobId,
          expectedDestinationDisplay: ext.expectedDestinationDisplay,
          terminalOutcomeUnknown: false,
          reason:
            'The remote text editor closed before an in-flight save could settle.',
        });
      } else if (ext?.capacityTokenId) {
        const tokenId = ext.capacityTokenId;
        ext.capacityTokenId = null;
        releaseMutationCapacity(ext.hostId, tokenId);
      }
      externalEditsRef.current.delete(externalDocumentId);
      const removedDirty = externalDirtyIdsRef.current.delete(externalDocumentId);
      if (ext?.phase === 'transferring') {
        syncExternalTransferCount();
      }
      if ((ext || removedDirty) && mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
    },
    [externalDirtyIdsRef, externalEditsRef, externalReservationsRef, mountedRef, nextSaveOpIdRef, releaseMutationCapacity, setProtectedWorkVersion, settleExternalSave, syncExternalTransferCount],
  );

  const setExternalEditDirty = useCallback((externalDocumentId: string, dirty: boolean) => {
    let changed = false;
    const ext = externalEditsRef.current.get(externalDocumentId);
    if (ext && ext.dirty !== dirty) {
      ext.dirty = dirty;
      changed = true;
    }
    if (dirty && ext) {
      if (!externalDirtyIdsRef.current.has(externalDocumentId)) {
        externalDirtyIdsRef.current.add(externalDocumentId);
        changed = true;
      }
    } else if (externalDirtyIdsRef.current.delete(externalDocumentId)) {
      changed = true;
    }
    if (changed && mountedRef.current) {
      setProtectedWorkVersion((version) => version + 1);
    }
  }, [externalDirtyIdsRef, externalEditsRef, mountedRef, setProtectedWorkVersion]);

  return {
    commitExternalEdit,
    reserveExternalEdit,
    releaseExternalEdit,
    abandonExternalEdit,
    abandonExternalAuthority,
    registerExternalEdit,
    settleExternalSave,
    beginExternalOperation,
    setExternalApprovalPending,
    endExternalOperation,
    bindExternalTransferJob,
    replaceExternalAuthority,
    retireExternalEdit,
    unregisterExternalEdit,
    setExternalEditDirty,
  };
}
