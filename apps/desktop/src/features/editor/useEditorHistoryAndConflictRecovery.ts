import {
  useCallback,
} from 'react';
import type {
  RemoteTextDocument,
  SftpSessionInfo,
} from '@ubgops/protocol';
import {
  applicationError,
  filesApi,
} from '../../api/client';
import {
  computeThreeWayMerge,
} from './conflictMerge';
import {
  authorityFenceKey,
  MAX_UNRESOLVED_AUTHORITY_FENCES,
  sameSessionOwnerTuple,
} from './editorLifecycle';
import {
  classifyConflictAcquisitionError,
  effectiveTabAuthority,
  formatMutationProtectionReason,
  getRegisteredModelRestorer,
  ownerTuple,
  peekRegisteredModelGeneration,
  sameSessionTuple,
  tabSession,
} from './editorRegistryHelpers';
import {
  type ApplyConflictRecoveryInput,
  type ApplyConflictRecoveryResult,
  type ConflictAcquisitionFailureKind,
  type ConflictRecoveryDraftPatch,
  type ConflictRecoveryState,
  type ConflictResolutionDraft,
  type DocumentEditState,
  type EditorAuthorityHandle,
  type EditorRegistryCore,
  INITIAL_CONFLICT_RESOLUTION_DRAFT,
  type InternalPendingRecovery,
  type ModelRestorerResult,
  type ReadOnlyDocumentTab,
  type RestoreHistoryResult,
  type RestoreHistoryVersionOptions,
  type SessionOwnerTuple,
  type StartConflictRecoveryOptions,
} from './editorRegistryTypes';
import {
  calculateEncodedBytes,
  MAX_LOCAL_BUFFER_BYTES,
  validateEditableText,
} from './textCodec';
import type {
  useEditorMutationProtection,
} from './useEditorMutationProtection';
import type {
  useEditorSaveAndReload,
} from './useEditorSaveAndReload';

export type HistoryAndConflictMutationDeps = Pick<
  ReturnType<typeof useEditorMutationProtection>,
  | 'fenceOrDiscardAbandonedAuthority'
  | 'findConflictingMutationProtection'
  | 'hasUnresolvedMutationFence'
  | 'isFenceBudgetExhausted'
  | 'recordAuthorityFence'
  | 'removeFenceIfExactGeneration'
>;

export interface UseEditorHistoryAndConflictRecoveryParams {
  readonly core: EditorRegistryCore;
  readonly mutationProtection: HistoryAndConflictMutationDeps;
  readonly findBlockingUnreleasedAuthority: ReturnType<typeof useEditorSaveAndReload>['findBlockingUnreleasedAuthority'];
  readonly hasPendingRecoveryForDestination: ReturnType<typeof useEditorSaveAndReload>['hasPendingRecoveryForDestination'];
  readonly hasOtherLiveAuthorityForDestination: ReturnType<typeof useEditorSaveAndReload>['hasOtherLiveAuthorityForDestination'];
}

export function useEditorHistoryAndConflictRecovery({ core, mutationProtection, findBlockingUnreleasedAuthority, hasPendingRecoveryForDestination, hasOtherLiveAuthorityForDestination }: UseEditorHistoryAndConflictRecoveryParams) {
  const {
    documentsRef,
    historyStoreRef,
    restoringDocumentsRef,
    applyingRecoveryRef,
    activeRecoveryByTabRef,
    activeSaveAttemptByTabRef,
    activeRefreshByTabRef,
    activeReloadByTabRef,
    unreleasedAuthoritiesRef,
    opGenByTabRef,
    nextRecoveryIdRef,
    closeAdmissionFrozenRef,
    mountedRef,
  } = core.refs;

  const {
    setProtectedWorkVersion,
  } = core.setters;

  const {
    allocateAuthority,
    bumpTabGen,
    isSessionLive,
    recordTabHistoryVersion,
    updateTab,
  } = core;

  const {
    fenceOrDiscardAbandonedAuthority,
    findConflictingMutationProtection,
    hasUnresolvedMutationFence,
    isFenceBudgetExhausted,
    recordAuthorityFence,
    removeFenceIfExactGeneration,
  } = mutationProtection;

  const restoreHistoryVersion = useCallback(
    (
      documentId: string,
      versionId: string,
      options?: RestoreHistoryVersionOptions,
    ): RestoreHistoryResult => {
      const fail = (
        reason: string,
        partialMutation = false,
      ): RestoreHistoryResult => ({
        ok: false,
        reason,
        saveLimitWarning: null,
        dirtyDraftCheckpointCreated: false,
        compactedUndoHistory: false,
        partialMutation,
      });

      if (restoringDocumentsRef.current.has(documentId)) {
        return fail('Historical restoration is already in progress for this document.');
      }
      restoringDocumentsRef.current.add(documentId);
      try {
        if (closeAdmissionFrozenRef.current) {
          return fail('Application closing is in progress; history restoration is blocked.');
        }

        const target = documentsRef.current.find((doc) => doc.id === documentId);
        if (!target) {
          return fail('Cannot restore history because the target document is no longer open.');
        }
        if (!target.editable || target.disconnected || target.editState === 'disconnected') {
          return fail('Cannot restore history while the document is disconnected or read-only.');
        }
        if (
          target.savePlan !== null ||
          target.activeSaveOpId !== null ||
          target.refreshPending ||
          target.reloadPending ||
          activeSaveAttemptByTabRef.current.has(documentId) ||
          activeRefreshByTabRef.current.has(documentId) ||
          activeReloadByTabRef.current.has(documentId) ||
          activeRecoveryByTabRef.current.has(documentId) ||
          target.conflictRecovery?.phase === 'acquiringRemote' ||
          target.conflictRecovery?.phase === 'cancelling' ||
          target.editState === 'openingForEdit' ||
          target.editState === 'savePreparation' ||
          target.editState === 'cancellingSave' ||
          target.editState === 'saving' ||
          target.editState === 'reloading'
        ) {
          return fail('Wait for the active save or reload operation to settle before restoring history.');
        }
        const owner = tabSession(target);
        if (
          target.editState === 'outcomeUnknown' ||
          target.lastSaveOutcome === 'outcomeUnknown' ||
          hasUnresolvedMutationFence(owner, target.path)
        ) {
          return fail(
            'Cannot restore history while a previous remote save outcome is unresolved. Reload the remote file first.',
          );
        }
        if (
          !isSessionLive(owner) ||
          (options?.expectedHostSessionId !== undefined &&
            options.expectedHostSessionId !== null &&
            target.hostSessionId !== options.expectedHostSessionId) ||
          (options?.expectedSftpSessionId !== undefined &&
            options.expectedSftpSessionId !== null &&
            target.sftpSessionId !== options.expectedSftpSessionId)
        ) {
          return fail('Cannot restore history because the SFTP session is no longer active or matching.');
        }
        if (
          options?.expectedBufferGeneration !== undefined &&
          options.expectedBufferGeneration !== null &&
          target.bufferGeneration !== options.expectedBufferGeneration
        ) {
          return fail('Document buffer changed before history restoration could be applied.');
        }
        if (
          options?.expectedModelGeneration !== undefined &&
          options.expectedModelGeneration !== null
        ) {
          const liveModelGeneration = peekRegisteredModelGeneration(documentId);
          if (liveModelGeneration !== options.expectedModelGeneration) {
            return fail('Editor model generation is stale; reopen history before restoring.');
          }
        }

        const version = historyStoreRef.current.getVersion(documentId, versionId, {
          hostId: target.hostId,
          hostSessionId: target.hostSessionId,
          sftpSessionId: target.sftpSessionId,
          path: target.path,
        });
        if (!version) {
          return fail('Selected historical version is no longer available in this session.');
        }
        if (
          version.documentId !== target.id ||
          version.hostId !== target.hostId ||
          version.hostSessionId !== target.hostSessionId ||
          version.sftpSessionId !== target.sftpSessionId ||
          version.path !== target.path
        ) {
          return fail('Historical version does not belong to the active document session.');
        }

        const validation = validateEditableText(version.text, target.newline, target.bom);
        if (!validation.canHoldLocally) {
          return fail(
            validation.reason ?? 'Historical version exceeds the local editor buffer safety ceiling.',
          );
        }

        const saveLimitWarning = !validation.canSave
          ? validation.reason ??
            'Restored locally within the 1.5 MiB buffer ceiling, but exceeds the 1 MiB safe-save remote payload limit and cannot be saved remotely.'
          : null;

        // Capture immutable pre-restore snapshot values BEFORE model mutation; publish checkpoint
        // ONLY after model restoration and coordinator state commit both succeed atomically.
        const preDraftText = target.draftText;
        const preDirty = target.dirty;
        const preNewline = target.newline;
        const preBom = target.bom;
        const preBufferGeneration = target.bufferGeneration;
        const preModelRevision = target.modelRevision;
        const preEditDocId = target.editDocumentId;
        const preDraftValid = validateEditableText(preDraftText, preNewline, preBom).canHoldLocally;

        let modelResult: ModelRestorerResult | null = null;
        const registeredModelRestorer = getRegisteredModelRestorer();
        if (registeredModelRestorer) {
          try {
            modelResult = registeredModelRestorer(
              documentId,
              version.text,
              options?.expectedModelGeneration ?? undefined,
              target.newline,
              target.bom,
            );
          } catch {
            return fail('Editor model threw an error while applying historical restoration.', false);
          }
          if (!modelResult.ok || modelResult.staleGeneration) {
            const partialMutation = modelResult.partialMutation === true;
            if (partialMutation) {
              const postFail = documentsRef.current.find((doc) => doc.id === documentId);
              if (
                postFail &&
                !postFail.disconnected &&
                postFail.bufferGeneration === preBufferGeneration &&
                postFail.modelRevision === preModelRevision &&
                sameSessionOwnerTuple(tabSession(postFail), owner)
              ) {
                const reconciledText =
                  typeof modelResult.recoveredTextLf === 'string'
                    ? modelResult.recoveredTextLf
                    : postFail.draftText;
                updateTab(documentId, (doc) => ({
                  ...doc,
                  draftText: reconciledText,
                  dirty: reconciledText !== doc.baselineText,
                  bufferGeneration: doc.bufferGeneration + 1,
                  savePlan: null,
                  canUndo: modelResult!.canUndo,
                  canRedo: modelResult!.canRedo,
                  editError:
                    'Partial editor mutation occurred during failed historical restore; buffer was reconciled without committing history.',
                }));
              }
            }
            return fail(
              modelResult.staleGeneration
                ? 'Editor model generation is stale; restoration rejected.'
                : partialMutation
                  ? 'Historical restoration failed partway; local buffer was reconciled.'
                  : 'Could not apply historical snapshot cleanly to the active editor model.',
              partialMutation,
            );
          }
        }

        // Re-validate after restorer callback: never commit over drifted edits or retired authority.
        const currentAfterModel = documentsRef.current.find((doc) => doc.id === documentId);
        if (
          closeAdmissionFrozenRef.current ||
          !currentAfterModel ||
          currentAfterModel.disconnected ||
          currentAfterModel.bufferGeneration !== preBufferGeneration ||
          currentAfterModel.modelRevision !== preModelRevision ||
          !sameSessionOwnerTuple(tabSession(currentAfterModel), owner) ||
          !isSessionLive(tabSession(currentAfterModel))
        ) {
          return fail(
            'Document or session state changed during restoration; historical restore aborted.',
            modelResult?.appliedToModel ?? false,
          );
        }

        const appliedModel = modelResult;
        const committed = updateTab(documentId, (doc) => {
          const nextDirty = version.text !== doc.baselineText;
          let nextEditState: DocumentEditState = doc.editState;
          if (
            doc.editState === 'editableClean' ||
            doc.editState === 'editableModified' ||
            doc.editState === 'saveConfirmed' ||
            doc.editState === 'saveFailed' ||
            doc.editState === 'savePreparation'
          ) {
            nextEditState = nextDirty ? 'editableModified' : 'editableClean';
          }
          return {
            ...doc,
            draftText: version.text,
            dirty: nextDirty,
            bufferGeneration: doc.bufferGeneration + 1,
            savePlan: null,
            editState: nextEditState,
            canUndo: appliedModel?.appliedToModel ? appliedModel.canUndo : doc.canUndo,
            canRedo: appliedModel?.appliedToModel ? appliedModel.canRedo : doc.canRedo,
            editError: saveLimitWarning ?? (doc.editState === 'saveFailed' ? null : doc.editError),
          };
        });

        if (!committed) {
          return fail(
            'Could not commit restored historical buffer to document coordinator.',
            modelResult?.appliedToModel ?? false,
          );
        }

        let dirtyDraftCheckpointCreated = false;
        if (preDirty && preDraftText !== version.text && preDraftValid) {
          const checkpoint = recordTabHistoryVersion({
            documentId: target.id,
            hostId: owner.hostId,
            hostSessionId: owner.hostSessionId,
            sftpSessionId: owner.id,
            path: target.path,
            provenance: 'localDraft',
            captureReason: 'preRestoreCheckpoint',
            text: preDraftText,
            newline: preNewline,
            bom: preBom,
            revisionDocumentId: preEditDocId,
            saveOpId: null,
            bufferGeneration: preBufferGeneration,
            modelRevision: preModelRevision,
          });
          dirtyDraftCheckpointCreated = checkpoint !== null;
        }

        return {
          ok: true,
          reason: null,
          saveLimitWarning,
          dirtyDraftCheckpointCreated,
          compactedUndoHistory: modelResult?.compacted ?? false,
          partialMutation: false,
        };
      } finally {
        restoringDocumentsRef.current.delete(documentId);
      }
    },
    [activeRecoveryByTabRef, activeRefreshByTabRef, activeReloadByTabRef, activeSaveAttemptByTabRef, closeAdmissionFrozenRef, documentsRef, hasUnresolvedMutationFence, historyStoreRef, isSessionLive, recordTabHistoryVersion, restoringDocumentsRef, updateTab],
  );

  const updateConflictRecoveryDraft = useCallback(
    (
      documentId: string,
      recoveryId: string,
      patchOrUpdater:
        | ConflictRecoveryDraftPatch
        | ((current: ConflictResolutionDraft) => ConflictRecoveryDraftPatch),
    ): boolean => {
      if (!mountedRef.current || closeAdmissionFrozenRef.current) {
        return false;
      }
      const target = documentsRef.current.find((doc) => doc.id === documentId);
      if (
        !target ||
        target.disconnected ||
        !target.conflictRecovery ||
        target.conflictRecovery.recoveryId !== recoveryId ||
        target.conflictRecovery.phase !== 'resolving'
      ) {
        return false;
      }
      let rejectedOversize = false;
      const changed = updateTab(documentId, (doc) => {
        if (
          doc.disconnected ||
          !doc.conflictRecovery ||
          doc.conflictRecovery.recoveryId !== recoveryId ||
          doc.conflictRecovery.phase !== 'resolving'
        ) {
          return doc;
        }
        const prev = doc.conflictRecovery.resolutionDraft;
        const patch =
          typeof patchOrUpdater === 'function' ? patchOrUpdater(prev) : patchOrUpdater;
        let nextManualText =
          patch.manualText !== undefined ? patch.manualText : prev.manualText;
        if (nextManualText !== null) {
          const metrics = calculateEncodedBytes(nextManualText, 'lf', false);
          if (metrics.exceedsLocalBufferCap || metrics.lfUtf8Bytes > MAX_LOCAL_BUFFER_BYTES) {
            rejectedOversize = true;
            nextManualText = prev.manualText;
          }
        }
        const nextDraft: ConflictResolutionDraft = {
          choices: patch.choices !== undefined ? patch.choices : prev.choices,
          selectedIndex:
            patch.selectedIndex !== undefined ? patch.selectedIndex : prev.selectedIndex,
          manualMode: patch.manualMode !== undefined ? patch.manualMode : prev.manualMode,
          manualModeExplicit:
            patch.manualModeExplicit !== undefined
              ? patch.manualModeExplicit
              : prev.manualModeExplicit,
          manualText: nextManualText,
          inspectionPair:
            patch.inspectionPair !== undefined ? patch.inspectionPair : prev.inspectionPair,
        };
        if (
          nextDraft.choices === prev.choices &&
          nextDraft.selectedIndex === prev.selectedIndex &&
          nextDraft.manualMode === prev.manualMode &&
          nextDraft.manualModeExplicit === prev.manualModeExplicit &&
          nextDraft.manualText === prev.manualText &&
          nextDraft.inspectionPair === prev.inspectionPair &&
          !rejectedOversize
        ) {
          return doc;
        }
        return {
          ...doc,
          conflictRecovery: {
            ...doc.conflictRecovery,
            resolutionDraft: nextDraft,
          },
          editError: rejectedOversize
            ? `Manual recovery draft cannot exceed ${MAX_LOCAL_BUFFER_BYTES} bytes.`
            : doc.editError,
        };
      });
      return changed && !rejectedOversize;
    },
    [closeAdmissionFrozenRef, documentsRef, mountedRef, updateTab],
  );

  const cancelConflictRecovery = useCallback(
    async (documentId: string): Promise<boolean> => {
      const target = documentsRef.current.find((doc) => doc.id === documentId);
      const pending = activeRecoveryByTabRef.current.get(documentId);
      if (pending) {
        const alreadyCancelled = pending.cancelled;
        pending.cancelled = true;
        bumpTabGen(documentId);
        if (target && target.conflictRecovery && target.conflictRecovery.phase !== 'cancelling') {
          updateTab(documentId, (doc) =>
            doc.conflictRecovery && doc.conflictRecovery.phase !== 'cancelling'
              ? {
                  ...doc,
                  conflictRecovery: {
                    ...doc.conflictRecovery,
                    phase: 'cancelling',
                  },
                }
              : doc,
          );
        }
        return !alreadyCancelled;
      }
      if (!target || !target.conflictRecovery) {
        return false;
      }
      bumpTabGen(documentId);
      const recoveryAuth = target.conflictRecovery.remoteRevision?.authority ?? null;
      if (
        recoveryAuth &&
        recoveryAuth.documentId !== target.retainedAuthority?.documentId
      ) {
        fenceOrDiscardAbandonedAuthority(
          recoveryAuth.session,
          recoveryAuth.documentId,
          recoveryAuth.path,
          recoveryAuth.ownershipState === 'executionAmbiguous'
            ? 'executionAmbiguous'
            : 'staleCleanupRequired',
          recoveryAuth,
        );
      }
      return updateTab(documentId, (doc) => ({
        ...doc,
        conflictRecovery: null,
        editState: doc.disconnected
          ? 'disconnected'
          : doc.editState === 'outcomeUnknown'
            ? 'outcomeUnknown'
            : 'conflictDetected',
      }));
    },
    [activeRecoveryByTabRef, bumpTabGen, documentsRef, fenceOrDiscardAbandonedAuthority, updateTab],
  );

  const startConflictRecovery = useCallback(
    async (
      documentId: string,
      session: SftpSessionInfo,
      options?: StartConflictRecoveryOptions,
    ): Promise<ConflictRecoveryState | null> => {
      if (closeAdmissionFrozenRef.current) return null;
      const target = documentsRef.current.find((doc) => doc.id === documentId);
      if (!target) return null;
      if (!target.editable || target.disconnected || target.editState === 'disconnected') {
        return null;
      }
      if (
        target.savePlan !== null ||
        target.activeSaveOpId !== null ||
        target.refreshPending ||
        target.reloadPending ||
        activeSaveAttemptByTabRef.current.has(documentId) ||
        activeRefreshByTabRef.current.has(documentId) ||
        activeReloadByTabRef.current.has(documentId) ||
        activeRecoveryByTabRef.current.has(documentId) ||
        target.conflictRecovery?.phase === 'acquiringRemote' ||
        target.conflictRecovery?.phase === 'cancelling' ||
        target.editState === 'openingForEdit' ||
        target.editState === 'savePreparation' ||
        target.editState === 'cancellingSave' ||
        target.editState === 'saving' ||
        target.editState === 'reloading'
      ) {
        return null;
      }

      const owner = ownerTuple(session);
      const liveSessionMatch =
        sameSessionTuple(target, {
          hostId: owner.hostId,
          hostSessionId: owner.hostSessionId,
          sftpSessionId: owner.id,
        }) && isSessionLive(owner);
      const startedAt = new Date().toISOString();
      const recoveryId = `cr-${++nextRecoveryIdRef.current}`;
      const baselineTextSnapshot = target.baselineText;
      const localDraftSnapshot = target.draftText;
      const localBufferGenSnapshot = target.bufferGeneration;
      const modelGenSnapshot =
        options?.expectedModelGeneration !== undefined
          ? options.expectedModelGeneration
          : peekRegisteredModelGeneration(documentId);
      const originalAuthorityDocId =
        target.retainedAuthority?.documentId ?? target.editDocumentId ?? null;

      if (!liveSessionMatch) {
        const failedState: ConflictRecoveryState = {
          recoveryId,
          documentId: target.id,
          hostId: target.hostId,
          hostSessionId: target.hostSessionId,
          sftpSessionId: target.sftpSessionId,
          path: target.path,
          localBufferGeneration: localBufferGenSnapshot,
          modelGeneration: modelGenSnapshot,
          originalBaselineText: baselineTextSnapshot,
          originalAuthorityDocumentId: originalAuthorityDocId,
          originalNewline: target.newline,
          originalBom: target.bom,
          localDraftText: localDraftSnapshot,
          phase: 'acquisitionFailed',
          remoteRevision: null,
          mergeResult: null,
          resolutionDraft: INITIAL_CONFLICT_RESOLUTION_DRAFT,
          failureKind: 'sftpInterrupted',
          failureMessage: 'Cannot start conflict recovery because the SFTP session is no longer active.',
          startedAt,
        };
        updateTab(documentId, (doc) => ({
          ...doc,
          conflictRecovery: failedState,
          editError: failedState.failureMessage,
        }));
        return null;
      }

      const conflictingMutationBeforeRecovery = findConflictingMutationProtection(owner, target.path);
      if (conflictingMutationBeforeRecovery) {
        const conflictState: ConflictRecoveryState = {
          recoveryId,
          documentId: target.id,
          hostId: target.hostId,
          hostSessionId: target.hostSessionId,
          sftpSessionId: target.sftpSessionId,
          path: target.path,
          localBufferGeneration: localBufferGenSnapshot,
          modelGeneration: modelGenSnapshot,
          originalBaselineText: baselineTextSnapshot,
          originalAuthorityDocumentId: originalAuthorityDocId,
          originalNewline: target.newline,
          originalBom: target.bom,
          localDraftText: localDraftSnapshot,
          phase: 'acquisitionFailed',
          remoteRevision: null,
          mergeResult: null,
          resolutionDraft: INITIAL_CONFLICT_RESOLUTION_DRAFT,
          failureKind: 'mutationFenceBlocked',
          failureMessage: formatMutationProtectionReason(
            conflictingMutationBeforeRecovery,
            'start conflict recovery for',
            target.path,
          ),
          startedAt,
        };
        updateTab(documentId, (doc) => ({
          ...doc,
          conflictRecovery: conflictState,
          editError: conflictState.failureMessage,
        }));
        return null;
      }

      if (
        target.editState === 'outcomeUnknown' ||
        target.lastSaveOutcome === 'outcomeUnknown' ||
        hasUnresolvedMutationFence(owner, target.path)
      ) {
        const fencedState: ConflictRecoveryState = {
          recoveryId,
          documentId: target.id,
          hostId: target.hostId,
          hostSessionId: target.hostSessionId,
          sftpSessionId: target.sftpSessionId,
          path: target.path,
          localBufferGeneration: localBufferGenSnapshot,
          modelGeneration: modelGenSnapshot,
          originalBaselineText: baselineTextSnapshot,
          originalAuthorityDocumentId: originalAuthorityDocId,
          originalNewline: target.newline,
          originalBom: target.bom,
          localDraftText: localDraftSnapshot,
          phase: 'acquisitionFailed',
          remoteRevision: null,
          mergeResult: null,
          resolutionDraft: INITIAL_CONFLICT_RESOLUTION_DRAFT,
          failureKind: 'mutationFenceBlocked',
          failureMessage:
            'Conflict recovery is blocked while an unresolved save outcomeUnknown mutation fence exists for this remote file.',
          startedAt,
        };
        updateTab(documentId, (doc) => ({
          ...doc,
          conflictRecovery: fencedState,
          editError: fencedState.failureMessage,
        }));
        return null;
      }

      const blockingFence = findBlockingUnreleasedAuthority(owner, target.path);
      if (
        blockingFence !== null ||
        hasPendingRecoveryForDestination(owner, target.path) ||
        hasOtherLiveAuthorityForDestination(documentId, owner, target.path)
      ) {
        const blockedMsg = blockingFence
          ? blockingFence.cleanupInFlight
            ? 'Previous editor write authority cleanup for this remote file is still in flight; wait for cleanup to settle before retrying conflict recovery.'
            : 'Previous editor write authority for this remote file failed to retire cleanly; cannot acquire a duplicate remote authority.'
          : 'Another authority or recovery operation is still settling for this remote file.';
        const cleanupBlockedState: ConflictRecoveryState = {
          recoveryId,
          documentId: target.id,
          hostId: target.hostId,
          hostSessionId: target.hostSessionId,
          sftpSessionId: target.sftpSessionId,
          path: target.path,
          localBufferGeneration: localBufferGenSnapshot,
          modelGeneration: modelGenSnapshot,
          originalBaselineText: baselineTextSnapshot,
          originalAuthorityDocumentId: originalAuthorityDocId,
          originalNewline: target.newline,
          originalBom: target.bom,
          localDraftText: localDraftSnapshot,
          phase: 'acquisitionFailed',
          remoteRevision: null,
          mergeResult: null,
          resolutionDraft: INITIAL_CONFLICT_RESOLUTION_DRAFT,
          failureKind: 'authorityCleanupFailed',
          failureMessage: blockedMsg,
          startedAt,
        };
        updateTab(documentId, (doc) => ({
          ...doc,
          conflictRecovery: cleanupBlockedState,
          editError: blockedMsg,
        }));
        return null;
      }

      const existingSlotReserved =
        !target.disconnected &&
        (target.editable ||
          target.editDocumentId !== null ||
          target.retainedAuthority !== null ||
          target.conflictRecovery?.remoteRevision != null);
      if (!existingSlotReserved && isFenceBudgetExhausted()) {
        const capState: ConflictRecoveryState = {
          recoveryId,
          documentId: target.id,
          hostId: target.hostId,
          hostSessionId: target.hostSessionId,
          sftpSessionId: target.sftpSessionId,
          path: target.path,
          localBufferGeneration: localBufferGenSnapshot,
          modelGeneration: modelGenSnapshot,
          originalBaselineText: baselineTextSnapshot,
          originalAuthorityDocumentId: originalAuthorityDocId,
          originalNewline: target.newline,
          originalBom: target.bom,
          localDraftText: localDraftSnapshot,
          phase: 'acquisitionFailed',
          remoteRevision: null,
          mergeResult: null,
          resolutionDraft: INITIAL_CONFLICT_RESOLUTION_DRAFT,
          failureKind: 'capacityExhausted',
          failureMessage: `Cannot acquire replacement remote authority while ${MAX_UNRESOLVED_AUTHORITY_FENCES} authority slots are already fenced.`,
          startedAt,
        };
        updateTab(documentId, (doc) => ({
          ...doc,
          conflictRecovery: capState,
          editError: capState.failureMessage,
        }));
        return null;
      }

      const recoveryGen = bumpTabGen(documentId);
      const pendingRec: InternalPendingRecovery = {
        recoveryId,
        tabId: documentId,
        session: owner,
        path: target.path,
        cancelled: false,
      };
      activeRecoveryByTabRef.current.set(documentId, pendingRec);

      const acquiringState: ConflictRecoveryState = {
        recoveryId,
        documentId: target.id,
        hostId: target.hostId,
        hostSessionId: target.hostSessionId,
        sftpSessionId: target.sftpSessionId,
        path: target.path,
        localBufferGeneration: localBufferGenSnapshot,
        modelGeneration: modelGenSnapshot,
        originalBaselineText: baselineTextSnapshot,
        originalAuthorityDocumentId: originalAuthorityDocId,
        originalNewline: target.newline,
        originalBom: target.bom,
        localDraftText: localDraftSnapshot,
        phase: 'acquiringRemote',
        remoteRevision: null,
        mergeResult: null,
        resolutionDraft: INITIAL_CONFLICT_RESOLUTION_DRAFT,
        failureKind: null,
        failureMessage: null,
        startedAt,
      };

      updateTab(documentId, (doc) => ({
        ...doc,
        conflictRecovery: acquiringState,
        editError: null,
      }));

      const releasePending = () => {
        const cur = activeRecoveryByTabRef.current.get(documentId);
        if (cur?.recoveryId === recoveryId) {
          activeRecoveryByTabRef.current.delete(documentId);
        }
      };

      const clearCancelledRecovery = () => {
        updateTab(documentId, (doc) => {
          if (doc.conflictRecovery?.recoveryId !== recoveryId) {
            return doc;
          }
          return {
            ...doc,
            conflictRecovery: null,
            editState: doc.disconnected
              ? 'disconnected'
              : doc.editState === 'outcomeUnknown'
                ? 'outcomeUnknown'
                : 'conflictDetected',
          };
        });
      };

      try {
        // Step 1: Retire/discard previous editable authority BEFORE acquiring replacement authority.
        const authorityToDiscard =
          target.conflictRecovery?.remoteRevision?.authority ?? effectiveTabAuthority(target);
        if (authorityToDiscard) {
          if (
            authorityToDiscard.ownershipState === 'executionAmbiguous' ||
            !isSessionLive(authorityToDiscard.session)
          ) {
            fenceOrDiscardAbandonedAuthority(
              authorityToDiscard.session,
              authorityToDiscard.documentId,
              authorityToDiscard.path,
              'executionAmbiguous',
              authorityToDiscard,
            );
            if (pendingRec.cancelled) {
              updateTab(documentId, (doc) => ({
                ...doc,
                editDocumentId:
                  doc.editDocumentId === authorityToDiscard.documentId ? null : doc.editDocumentId,
                retainedAuthority:
                  doc.retainedAuthority?.documentId === authorityToDiscard.documentId
                    ? null
                    : doc.retainedAuthority,
                conflictRecovery:
                  doc.conflictRecovery?.recoveryId === recoveryId ? null : doc.conflictRecovery,
                editState: doc.disconnected
                  ? 'disconnected'
                  : doc.editState === 'outcomeUnknown'
                    ? 'outcomeUnknown'
                    : 'conflictDetected',
              }));
            } else {
              updateTab(documentId, (doc) =>
                opGenByTabRef.current.get(documentId) === recoveryGen
                  ? {
                      ...doc,
                      editDocumentId: null,
                      retainedAuthority: null,
                      conflictRecovery: {
                        ...acquiringState,
                        phase: 'acquisitionFailed',
                        failureKind: 'authorityCleanupFailed',
                        failureMessage:
                          'Previous edit authority could not be safely retired; replacement authority acquisition was aborted to protect the local draft.',
                      },
                    }
                  : doc,
              );
            }
            return null;
          }
          try {
            await filesApi.discardTextDocument(
              authorityToDiscard.session,
              authorityToDiscard.documentId,
            );
            removeFenceIfExactGeneration(
              authorityFenceKey(authorityToDiscard),
              authorityToDiscard.authorityGeneration,
            );
            updateTab(documentId, (doc) => {
              const matchesDiscarded =
                doc.editDocumentId === authorityToDiscard.documentId ||
                doc.retainedAuthority?.documentId === authorityToDiscard.documentId ||
                doc.conflictRecovery?.remoteRevision?.authority.documentId ===
                  authorityToDiscard.documentId;
              if (!matchesDiscarded && opGenByTabRef.current.get(documentId) !== recoveryGen) {
                return doc;
              }
              return {
                ...doc,
                savePlan: null,
                editDocumentId:
                  doc.editDocumentId === authorityToDiscard.documentId ? null : doc.editDocumentId,
                retainedAuthority:
                  doc.retainedAuthority?.documentId === authorityToDiscard.documentId
                    ? null
                    : doc.retainedAuthority,
                staleRevision: true,
                conflictRecovery:
                  doc.conflictRecovery?.remoteRevision?.authority.documentId ===
                  authorityToDiscard.documentId
                    ? { ...doc.conflictRecovery, remoteRevision: null }
                    : doc.conflictRecovery,
              };
            });
          } catch (reason) {
            const msg = applicationError(reason).message;
            const fencedAuth: EditorAuthorityHandle = {
              ...authorityToDiscard,
              usable: false,
              ownershipState: 'staleCleanupRequired',
            };
            if (fencedAuth.authorityGeneration > 0) {
              recordAuthorityFence(fencedAuth, false);
            }
            if (mountedRef.current) {
              setProtectedWorkVersion((version) => version + 1);
            }
            if (pendingRec.cancelled) {
              updateTab(documentId, (doc) => ({
                ...doc,
                editDocumentId:
                  doc.editDocumentId === authorityToDiscard.documentId ? null : doc.editDocumentId,
                retainedAuthority:
                  doc.retainedAuthority?.documentId === authorityToDiscard.documentId
                    ? null
                    : doc.retainedAuthority,
                staleRevision: true,
                conflictRecovery:
                  doc.conflictRecovery?.recoveryId === recoveryId ? null : doc.conflictRecovery,
                editState: doc.disconnected
                  ? 'disconnected'
                  : doc.editState === 'outcomeUnknown'
                    ? 'outcomeUnknown'
                    : 'conflictDetected',
              }));
            } else {
              updateTab(documentId, (doc) =>
                opGenByTabRef.current.get(documentId) === recoveryGen
                  ? {
                      ...doc,
                      editDocumentId: null,
                      staleRevision: true,
                      retainedAuthority: fencedAuth,
                      conflictRecovery: {
                        ...acquiringState,
                        phase: 'acquisitionFailed',
                        failureKind: 'authorityCleanupFailed',
                        failureMessage: `Could not retire previous edit authority (${msg}); local draft preserved without acquiring duplicate authority.`,
                      },
                      editError: `Could not retire previous edit authority (${msg}).`,
                    }
                  : doc,
              );
            }
            return null;
          }
        }

        const afterDiscardTab = documentsRef.current.find((doc) => doc.id === documentId);
        const postDiscardFence = findBlockingUnreleasedAuthority(owner, target.path);
        const postDiscardOtherPending = hasPendingRecoveryForDestination(
          owner,
          target.path,
          recoveryId,
        );
        const postDiscardOtherLive = hasOtherLiveAuthorityForDestination(
          documentId,
          owner,
          target.path,
        );
        const postDiscardMutationConflict = findConflictingMutationProtection(owner, target.path);
        if (
          !mountedRef.current ||
          closeAdmissionFrozenRef.current ||
          pendingRec.cancelled ||
          !afterDiscardTab ||
          afterDiscardTab.disconnected ||
          opGenByTabRef.current.get(documentId) !== recoveryGen ||
          !isSessionLive(owner) ||
          !sameSessionTuple(afterDiscardTab, {
            hostId: owner.hostId,
            hostSessionId: owner.hostSessionId,
            sftpSessionId: owner.id,
          }) ||
          hasUnresolvedMutationFence(owner, target.path) ||
          postDiscardMutationConflict !== null ||
          postDiscardFence !== null ||
          postDiscardOtherPending ||
          postDiscardOtherLive
        ) {
          if (mountedRef.current && afterDiscardTab) {
            if (pendingRec.cancelled) {
              clearCancelledRecovery();
            } else if (opGenByTabRef.current.get(documentId) === recoveryGen) {
              if (postDiscardMutationConflict !== null) {
                const blockedMsg = formatMutationProtectionReason(
                  postDiscardMutationConflict,
                  'continue conflict recovery for',
                  target.path,
                );
                updateTab(documentId, (doc) => ({
                  ...doc,
                  conflictRecovery: {
                    ...acquiringState,
                    phase: 'acquisitionFailed',
                    failureKind: 'mutationFenceBlocked',
                    failureMessage: blockedMsg,
                  },
                  editError: blockedMsg,
                }));
              } else if (postDiscardFence !== null || postDiscardOtherPending || postDiscardOtherLive) {
                const blockedMsg =
                  'Cannot acquire replacement remote authority while another authority cleanup or operation is still pending.';
                updateTab(documentId, (doc) => ({
                  ...doc,
                  conflictRecovery: {
                    ...acquiringState,
                    phase: 'acquisitionFailed',
                    failureKind: 'authorityCleanupFailed',
                    failureMessage: blockedMsg,
                  },
                  editError: blockedMsg,
                }));
              } else {
                clearCancelledRecovery();
              }
            }
          }
          return null;
        }

        // Step 2: Acquire fresh remote revision and replacement authority cleanly.
        let acquiredRemote: RemoteTextDocument | null = null;
        let authorityCommitted = false;
        try {
          acquiredRemote = await filesApi.openText(owner, target.path);
          const fresh = acquiredRemote;
          const freshOwner: SessionOwnerTuple = {
            hostId: fresh.hostId,
            hostSessionId: fresh.hostSessionId,
            id: fresh.sftpSessionId,
          };
          const currentAfterAwait = documentsRef.current.find((doc) => doc.id === documentId);
          const remoteValidation = validateEditableText(fresh.text, fresh.newline, fresh.bom);
          const liveModelGenAfterAwait = peekRegisteredModelGeneration(documentId);
          const modelGenConsistent =
            modelGenSnapshot === null || liveModelGenAfterAwait === modelGenSnapshot;
          const postOpenFence = findBlockingUnreleasedAuthority(owner, target.path);
          const postOpenOtherPending = hasPendingRecoveryForDestination(
            owner,
            target.path,
            recoveryId,
          );
          const postOpenOtherLive = hasOtherLiveAuthorityForDestination(
            documentId,
            owner,
            target.path,
          );
          const postOpenMutationConflict = findConflictingMutationProtection(owner, target.path);
          const identityValid =
            mountedRef.current &&
            !closeAdmissionFrozenRef.current &&
            !pendingRec.cancelled &&
            currentAfterAwait != null &&
            !currentAfterAwait.disconnected &&
            opGenByTabRef.current.get(documentId) === recoveryGen &&
            isSessionLive(owner) &&
            modelGenConsistent &&
            Boolean(fresh.id) &&
            fresh.hostId === owner.hostId &&
            fresh.hostSessionId === owner.hostSessionId &&
            fresh.sftpSessionId === owner.id &&
            fresh.path === target.path &&
            sameSessionTuple(currentAfterAwait, {
              hostId: owner.hostId,
              hostSessionId: owner.hostSessionId,
              sftpSessionId: owner.id,
            }) &&
            !hasUnresolvedMutationFence(owner, target.path) &&
            postOpenMutationConflict === null &&
            postOpenFence === null &&
            !postOpenOtherPending &&
            !postOpenOtherLive &&
            remoteValidation.canHoldLocally;

          if (!identityValid) {
            if (fresh.id) {
              fenceOrDiscardAbandonedAuthority(
                freshOwner,
                fresh.id,
                fresh.path,
                'staleCleanupRequired',
              );
            }
            if (mountedRef.current && currentAfterAwait) {
              if (pendingRec.cancelled) {
                clearCancelledRecovery();
              } else if (opGenByTabRef.current.get(documentId) === recoveryGen) {
                const failureKind: ConflictAcquisitionFailureKind = !remoteValidation.canHoldLocally
                  ? 'payloadTooLarge'
                  : hasUnresolvedMutationFence(owner, target.path) || postOpenMutationConflict !== null
                    ? 'mutationFenceBlocked'
                    : postOpenFence !== null || postOpenOtherPending || postOpenOtherLive
                      ? 'authorityCleanupFailed'
                      : 'authorityChanged';
                const failureMessage = !remoteValidation.canHoldLocally
                  ? (remoteValidation.reason ??
                    'Fresh remote content cannot be loaded safely within local buffer bounds.')
                  : failureKind === 'mutationFenceBlocked'
                    ? postOpenMutationConflict !== null
                      ? formatMutationProtectionReason(
                          postOpenMutationConflict,
                          'complete conflict recovery for',
                          target.path,
                        )
                      : 'Conflict recovery was blocked because an unresolved mutation fence became active.'
                    : failureKind === 'authorityCleanupFailed'
                      ? 'Conflict recovery was blocked because another authority cleanup is still unresolved for this remote file.'
                      : 'Remote authority or session identity changed during acquisition; rejected stale result.';
                updateTab(documentId, (doc) => ({
                  ...doc,
                  conflictRecovery: {
                    ...acquiringState,
                    phase: 'acquisitionFailed',
                    failureKind,
                    failureMessage,
                  },
                  editError: failureMessage,
                }));
              }
            }
            return null;
          }

          const freshAuthority = allocateAuthority(fresh.id, freshOwner, fresh.path);
          const acquiredAt = new Date().toISOString();
          const latestLocalDraft = currentAfterAwait.draftText;
          const latestBufferGen = currentAfterAwait.bufferGeneration;
          const mergeResult = computeThreeWayMerge({
            baseText: baselineTextSnapshot,
            localText: latestLocalDraft,
            remoteText: fresh.text,
            baseEncoding: { newline: target.newline, bom: target.bom },
            localEncoding: { newline: currentAfterAwait.newline, bom: currentAfterAwait.bom },
            remoteEncoding: { newline: fresh.newline, bom: fresh.bom },
          });

          const resolvingState: ConflictRecoveryState = {
            recoveryId,
            documentId: currentAfterAwait.id,
            hostId: fresh.hostId,
            hostSessionId: fresh.hostSessionId,
            sftpSessionId: fresh.sftpSessionId,
            path: fresh.path,
            localBufferGeneration: latestBufferGen,
            modelGeneration: modelGenSnapshot ?? liveModelGenAfterAwait,
            originalBaselineText: baselineTextSnapshot,
            originalAuthorityDocumentId: originalAuthorityDocId,
            originalNewline: target.newline,
            originalBom: target.bom,
            localDraftText: latestLocalDraft,
            phase: 'resolving',
            remoteRevision: {
              authority: freshAuthority,
              text: fresh.text,
              originalBytes: fresh.originalBytes,
              newline: fresh.newline,
              bom: fresh.bom,
              maxBytes: fresh.maxBytes,
              contentSha256: fresh.contentSha256 ?? null,
              acquiredAt,
            },
            mergeResult,
            resolutionDraft: INITIAL_CONFLICT_RESOLUTION_DRAFT,
            failureKind: null,
            failureMessage: null,
            startedAt,
          };

          const committed = updateTab(documentId, (doc) => {
            if (
              opGenByTabRef.current.get(documentId) !== recoveryGen ||
              doc.disconnected ||
              pendingRec.cancelled ||
              closeAdmissionFrozenRef.current
            ) {
              return doc;
            }
            return {
              ...doc,
              editDocumentId: null,
              retainedAuthority: null,
              staleRevision: true,
              authorityExpired: false,
              conflictRecovery: resolvingState,
              editError: null,
            };
          });
          authorityCommitted = committed;
          if (!committed) {
            fenceOrDiscardAbandonedAuthority(
              freshOwner,
              fresh.id,
              fresh.path,
              'staleCleanupRequired',
              freshAuthority,
            );
            if (pendingRec.cancelled) {
              clearCancelledRecovery();
            }
            return null;
          }
          return resolvingState;
        } catch (reason) {
          if (acquiredRemote && acquiredRemote.id && !authorityCommitted) {
            const acquiredOwner: SessionOwnerTuple = {
              hostId: acquiredRemote.hostId,
              hostSessionId: acquiredRemote.hostSessionId,
              id: acquiredRemote.sftpSessionId,
            };
            fenceOrDiscardAbandonedAuthority(
              acquiredOwner,
              acquiredRemote.id,
              acquiredRemote.path,
              'staleCleanupRequired',
            );
          }
          if (pendingRec.cancelled) {
            clearCancelledRecovery();
            return null;
          }
          const classified = classifyConflictAcquisitionError(reason);
          updateTab(documentId, (doc) =>
            opGenByTabRef.current.get(documentId) === recoveryGen && !pendingRec.cancelled
              ? {
                  ...doc,
                  conflictRecovery: {
                    ...acquiringState,
                    phase: 'acquisitionFailed',
                    failureKind: classified.kind,
                    failureMessage: classified.message,
                  },
                  editError: classified.message,
                }
              : doc,
          );
          return null;
        }
      } finally {
        releasePending();
      }
    },
    [activeRecoveryByTabRef, activeRefreshByTabRef, activeReloadByTabRef, activeSaveAttemptByTabRef, allocateAuthority, bumpTabGen, closeAdmissionFrozenRef, documentsRef, fenceOrDiscardAbandonedAuthority, findBlockingUnreleasedAuthority, findConflictingMutationProtection, hasOtherLiveAuthorityForDestination, hasPendingRecoveryForDestination, hasUnresolvedMutationFence, isFenceBudgetExhausted, isSessionLive, mountedRef, nextRecoveryIdRef, opGenByTabRef, recordAuthorityFence, removeFenceIfExactGeneration, setProtectedWorkVersion, updateTab],
  );

  const applyConflictRecovery = useCallback(
    (documentId: string, input: ApplyConflictRecoveryInput): ApplyConflictRecoveryResult => {
      const fail = (
        reason: string,
        partialMutation = false,
      ): ApplyConflictRecoveryResult => ({
        ok: false,
        reason,
        saveLimitWarning: null,
        dirtyDraftCheckpointCreated: false,
        compactedUndoHistory: false,
        partialMutation,
      });

      if (applyingRecoveryRef.current.has(documentId)) {
        return fail('Conflict recovery application is already in progress for this document.');
      }
      applyingRecoveryRef.current.add(documentId);
      try {
        if (closeAdmissionFrozenRef.current) {
          return fail('Application closing is in progress; conflict recovery cannot be applied.');
        }

        const target = documentsRef.current.find((doc) => doc.id === documentId);
        if (!target) {
          return fail('Cannot apply conflict recovery because the document is no longer open.');
        }
        if (!target.editable || target.disconnected || target.editState === 'disconnected') {
          return fail('Cannot apply conflict recovery while the document is disconnected or read-only.');
        }
        if (
          target.savePlan !== null ||
          target.activeSaveOpId !== null ||
          target.refreshPending ||
          target.reloadPending ||
          activeSaveAttemptByTabRef.current.has(documentId) ||
          activeRefreshByTabRef.current.has(documentId) ||
          activeReloadByTabRef.current.has(documentId) ||
          activeRecoveryByTabRef.current.has(documentId) ||
          target.editState === 'openingForEdit' ||
          target.editState === 'savePreparation' ||
          target.editState === 'cancellingSave' ||
          target.editState === 'saving' ||
          target.editState === 'reloading'
        ) {
          return fail('Wait for active save, reload, or remote acquisition to finish before applying recovery.');
        }

        const owner = tabSession(target);
        const applyConflictProtection = findConflictingMutationProtection(owner, target.path);
        if (
          target.editState === 'outcomeUnknown' ||
          target.lastSaveOutcome === 'outcomeUnknown' ||
          hasUnresolvedMutationFence(owner, target.path) ||
          applyConflictProtection !== null
        ) {
          return fail(
            applyConflictProtection
              ? formatMutationProtectionReason(
                  applyConflictProtection,
                  'apply conflict recovery for',
                  target.path,
                )
              : 'Cannot apply conflict recovery while an unresolved save outcomeUnknown fence is active.',
          );
        }
        if (
          !isSessionLive(owner) ||
          (input.expectedHostSessionId !== undefined &&
            input.expectedHostSessionId !== null &&
            target.hostSessionId !== input.expectedHostSessionId) ||
          (input.expectedSftpSessionId !== undefined &&
            input.expectedSftpSessionId !== null &&
            target.sftpSessionId !== input.expectedSftpSessionId)
        ) {
          return fail('Cannot apply conflict recovery because the SFTP session is no longer active or matching.');
        }

        const recovery = target.conflictRecovery ?? null;
        if (!recovery || recovery.recoveryId !== input.recoveryId || recovery.phase !== 'resolving') {
          return fail('Conflict recovery session is missing or no longer ready to apply.');
        }
        if (
          recovery.documentId !== target.id ||
          recovery.hostId !== target.hostId ||
          recovery.hostSessionId !== target.hostSessionId ||
          recovery.sftpSessionId !== target.sftpSessionId ||
          recovery.path !== target.path
        ) {
          return fail('Conflict recovery identity does not match the active document session.');
        }

        const remoteRev = recovery.remoteRevision;
        if (
          !remoteRev ||
          !remoteRev.authority.usable ||
          remoteRev.authority.ownershipState !== 'active' ||
          unreleasedAuthoritiesRef.current.has(authorityFenceKey(remoteRev.authority)) ||
          remoteRev.authority.path !== target.path ||
          !sameSessionTuple(
            {
              hostId: remoteRev.authority.session.hostId,
              hostSessionId: remoteRev.authority.session.hostSessionId,
              sftpSessionId: remoteRev.authority.session.id,
            },
            target,
          )
        ) {
          return fail('Fresh remote edit authority is missing or no longer usable.');
        }
        if (
          input.expectedRemoteDocumentId !== undefined &&
          input.expectedRemoteDocumentId !== null &&
          remoteRev.authority.documentId !== input.expectedRemoteDocumentId
        ) {
          return fail('Fresh remote revision identity changed before recovery could be applied.');
        }

        if (
          target.bufferGeneration !== recovery.localBufferGeneration ||
          (input.expectedBufferGeneration !== undefined &&
            input.expectedBufferGeneration !== null &&
            target.bufferGeneration !== input.expectedBufferGeneration)
        ) {
          return fail(
            'Local buffer changed after conflict recovery was prepared; newer local edits were preserved.',
          );
        }

        const liveModelGen = peekRegisteredModelGeneration(documentId);
        if (recovery.modelGeneration !== null && liveModelGen !== recovery.modelGeneration) {
          return fail('Editor model generation is stale; re-open conflict recovery before applying.');
        }
        if (
          input.expectedModelGeneration !== undefined &&
          input.expectedModelGeneration !== null &&
          liveModelGen !== input.expectedModelGeneration
        ) {
          return fail('Editor model generation is stale; re-open conflict recovery before applying.');
        }
        const effectiveExpectedModelGen =
          recovery.modelGeneration ?? input.expectedModelGeneration ?? undefined;

        if (input.unresolvedCount > 0) {
          return fail('Resolve all remaining conflicts before applying recovery locally.');
        }

        const validation = validateEditableText(
          input.resolvedText,
          remoteRev.newline,
          remoteRev.bom,
        );
        if (!validation.canHoldLocally) {
          return fail(
            validation.reason ??
              'Merged content cannot be held within the local editor buffer safety ceiling.',
          );
        }
        const saveLimitWarning = !validation.canSave
          ? validation.reason ??
            'Applied locally within the 1.5 MiB buffer ceiling, but exceeds the 1 MiB remote save limit and cannot be saved remotely.'
          : null;

        const preDraftText = target.draftText;
        const preNewline = target.newline;
        const preBom = target.bom;
        const preBufferGeneration = target.bufferGeneration;
        const preModelRevision = target.modelRevision;
        const preEditDocId = target.editDocumentId ?? recovery.originalAuthorityDocumentId;
        const preDraftValid = validateEditableText(preDraftText, preNewline, preBom).canHoldLocally;

        let modelResult: ModelRestorerResult | null = null;
        const registeredModelRestorer = getRegisteredModelRestorer();
        if (registeredModelRestorer) {
          try {
            modelResult = registeredModelRestorer(
              documentId,
              input.resolvedText,
              effectiveExpectedModelGen ?? undefined,
              remoteRev.newline,
              remoteRev.bom,
            );
          } catch {
            return fail('Editor model threw an error while applying conflict recovery.', false);
          }
          if (!modelResult.ok || modelResult.staleGeneration) {
            const partialMutation = modelResult.partialMutation === true;
            if (partialMutation) {
              const postFail = documentsRef.current.find((doc) => doc.id === documentId);
              if (
                postFail &&
                !postFail.disconnected &&
                postFail.bufferGeneration === preBufferGeneration &&
                postFail.modelRevision === preModelRevision &&
                sameSessionOwnerTuple(tabSession(postFail), owner)
              ) {
                const reconciledText =
                  typeof modelResult.recoveredTextLf === 'string'
                    ? modelResult.recoveredTextLf
                    : postFail.draftText;
                updateTab(documentId, (doc) => ({
                  ...doc,
                  draftText: reconciledText,
                  dirty: reconciledText !== doc.baselineText,
                  bufferGeneration: doc.bufferGeneration + 1,
                  savePlan: null,
                  canUndo: modelResult!.canUndo,
                  canRedo: modelResult!.canRedo,
                  editError:
                    'Partial editor mutation occurred while applying conflict recovery; local buffer was reconciled.',
                }));
              }
            }
            return fail(
              modelResult.staleGeneration
                ? 'Editor model generation is stale; conflict recovery rejected.'
                : partialMutation
                  ? 'Conflict recovery failed partway; local buffer was reconciled.'
                  : 'Could not apply merged content cleanly to the authoritative editor model.',
              partialMutation,
            );
          }
        }

        const currentAfterModel = documentsRef.current.find((doc) => doc.id === documentId);
        if (
          closeAdmissionFrozenRef.current ||
          !currentAfterModel ||
          currentAfterModel.disconnected ||
          currentAfterModel.bufferGeneration !== preBufferGeneration ||
          currentAfterModel.modelRevision !== preModelRevision ||
          currentAfterModel.conflictRecovery?.recoveryId !== input.recoveryId ||
          !sameSessionOwnerTuple(tabSession(currentAfterModel), owner) ||
          !isSessionLive(tabSession(currentAfterModel))
        ) {
          return fail(
            'Document or session state changed during recovery application; aborted.',
            modelResult?.appliedToModel ?? false,
          );
        }

        const appliedModel = modelResult;
        let updatedTabSnapshot: ReadOnlyDocumentTab | null = null;
        const committed = updateTab(documentId, (doc) => {
          const nextDirty = input.resolvedText !== remoteRev.text;
          const nextTab: ReadOnlyDocumentTab = {
            ...doc,
            text: remoteRev.text,
            baselineText: remoteRev.text,
            draftText: input.resolvedText,
            originalBytes: remoteRev.originalBytes,
            newline: remoteRev.newline,
            bom: remoteRev.bom,
            maxBytes: remoteRev.maxBytes,
            baselineContentSha256: remoteRev.contentSha256 ?? null,
            dirty: nextDirty,
            bufferGeneration: doc.bufferGeneration + 1,
            savePlan: null,
            editDocumentId: remoteRev.authority.documentId,
            retainedAuthority: remoteRev.authority,
            staleRevision: false,
            authorityExpired: false,
            lastSaveOutcome: 'none',
            editState: nextDirty ? 'editableModified' : 'editableClean',
            conflictRecovery: null,
            canUndo: appliedModel?.appliedToModel ? appliedModel.canUndo : doc.canUndo,
            canRedo: appliedModel?.appliedToModel ? appliedModel.canRedo : doc.canRedo,
            editError: saveLimitWarning ?? null,
          };
          updatedTabSnapshot = nextTab;
          return nextTab;
        });

        if (!committed || !updatedTabSnapshot) {
          return fail(
            'Could not commit recovered content to document coordinator.',
            modelResult?.appliedToModel ?? false,
          );
        }

        const committedTab = updatedTabSnapshot as ReadOnlyDocumentTab;
        recordTabHistoryVersion({
          documentId: committedTab.id,
          hostId: owner.hostId,
          hostSessionId: owner.hostSessionId,
          sftpSessionId: owner.id,
          path: committedTab.path,
          provenance: 'confirmedRemote',
          captureReason: 'conflictRemoteAcquired',
          text: remoteRev.text,
          newline: remoteRev.newline,
          bom: remoteRev.bom,
          revisionDocumentId: remoteRev.authority.documentId,
          saveOpId: null,
          bufferGeneration: committedTab.bufferGeneration,
          modelRevision: committedTab.modelRevision,
        });

        let dirtyDraftCheckpointCreated = false;
        if (preDraftText !== input.resolvedText && preDraftValid) {
          const checkpoint = recordTabHistoryVersion({
            documentId: committedTab.id,
            hostId: owner.hostId,
            hostSessionId: owner.hostSessionId,
            sftpSessionId: owner.id,
            path: committedTab.path,
            provenance: 'localDraft',
            captureReason: 'preConflictApplyCheckpoint',
            text: preDraftText,
            newline: preNewline,
            bom: preBom,
            revisionDocumentId: preEditDocId,
            saveOpId: null,
            bufferGeneration: preBufferGeneration,
            modelRevision: preModelRevision,
          });
          dirtyDraftCheckpointCreated = checkpoint !== null;
        }

        return {
          ok: true,
          reason: null,
          saveLimitWarning,
          dirtyDraftCheckpointCreated,
          compactedUndoHistory: modelResult?.compacted ?? false,
          partialMutation: false,
        };
      } finally {
        applyingRecoveryRef.current.delete(documentId);
      }
    },
    [activeRecoveryByTabRef, activeRefreshByTabRef, activeReloadByTabRef, activeSaveAttemptByTabRef, applyingRecoveryRef, closeAdmissionFrozenRef, documentsRef, findConflictingMutationProtection, hasUnresolvedMutationFence, isSessionLive, recordTabHistoryVersion, unreleasedAuthoritiesRef, updateTab],
  );

  return {
    restoreHistoryVersion,
    updateConflictRecoveryDraft,
    cancelConflictRecovery,
    startConflictRecovery,
    applyConflictRecovery,
  };
}
