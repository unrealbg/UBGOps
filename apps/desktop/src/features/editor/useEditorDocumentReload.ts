import { useCallback } from 'react';
import type { SftpSessionInfo } from '@ubgops/protocol';
import {
  discardAuthorityBeforeReload,
  performEditableDocumentReload,
  performReadOnlyDocumentReload,
} from './editorDocumentReloadPaths';
import {
  canonicalDisplayPath,
  MAX_UNRESOLVED_AUTHORITY_FENCES,
  mutationDestinationKey,
  type ReloadOperationRecord,
  sameSessionOwnerTuple,
} from './editorLifecycle';
import { effectiveTabAuthority, ownerTuple, tabSession } from './editorRegistryHelpers';
import type { EditorRegistryCore, ReadOnlyDocumentTab } from './editorRegistryTypes';
import {
  computeDiscardedEditState,
  fallbackReloadRestoreState,
  hasActiveEditorOperation,
  type SaveAndReloadMutationDeps,
} from './editorSaveAndReloadHelpers';

export interface UseEditorDocumentReloadParams {
  readonly core: EditorRegistryCore;
  readonly mutationProtection: SaveAndReloadMutationDeps;
}

export function useEditorDocumentReload({
  core,
  mutationProtection,
}: UseEditorDocumentReloadParams) {
  const {
    documentsRef,
    activeRecoveryByTabRef,
    activeSaveAttemptByTabRef,
    activeRefreshByTabRef,
    activeReloadByTabRef,
    unresolvedMutationFencesRef,
    opGenByTabRef,
    nextReloadOpIdRef,
    closeAdmissionFrozenRef,
    mountedRef,
  } = core.refs;
  const { bumpTabGen, isSessionLive, recordTabHistoryVersion, updateTab } = core;
  const {
    fenceOrDiscardAbandonedAuthority,
    findActiveFileMutationConflict,
    findApplicableRetainedProtection,
    hasUnresolvedMutationFence,
    isFenceBudgetExhausted,
  } = mutationProtection;

  const reloadDocument = useCallback(
    async (
      documentId: string,
      session: SftpSessionInfo,
      options?: { allowDirtyDiscard?: boolean },
    ): Promise<ReadOnlyDocumentTab | null> => {
      if (closeAdmissionFrozenRef.current) return null;
      const target = documentsRef.current.find((doc) => doc.id === documentId);
      if (!target) return null;
      if (target.editState === 'savePreparation' || target.savePlan !== null) {
        updateTab(documentId, (doc) => ({
          ...doc,
          editError: 'Cancel save preparation or complete saving before reloading this document.',
        }));
        return null;
      }
      if (
        hasActiveEditorOperation(target, documentId, {
          activeSaveAttemptByTabRef,
          activeRefreshByTabRef,
          activeReloadByTabRef,
          activeRecoveryByTabRef,
        })
      ) {
        return null;
      }
      if (target.dirty && !options?.allowDirtyDiscard) {
        updateTab(documentId, (doc) => ({
          ...doc,
          editError:
            'This document has unsaved edits. Save or explicitly confirm discarding changes before reloading.',
        }));
        return null;
      }
      if (!isSessionLive(session)) {
        updateTab(documentId, (doc) => ({
          ...doc,
          editError: 'Cannot reload because the SFTP session is no longer connected.',
        }));
        return null;
      }
      const conflictingMutationBeforeReload = findActiveFileMutationConflict(session, target.path);
      if (conflictingMutationBeforeReload) {
        updateTab(documentId, (doc) => ({
          ...doc,
          editError: `Cannot reload "${canonicalDisplayPath(target.path)}": a ${conflictingMutationBeforeReload.operation} operation is in progress on "${canonicalDisplayPath(conflictingMutationBeforeReload.sourcePath)}".`,
        }));
        return null;
      }

      const owner = ownerTuple(session);
      const currentTabOwner = tabSession(target);
      if (
        target.dirty &&
        options?.allowDirtyDiscard &&
        !target.disconnected &&
        sameSessionOwnerTuple(currentTabOwner, owner) &&
        isSessionLive(currentTabOwner)
      ) {
        recordTabHistoryVersion({
          documentId: target.id,
          hostId: target.hostId,
          hostSessionId: target.hostSessionId,
          sftpSessionId: target.sftpSessionId,
          path: target.path,
          provenance: 'localDraft',
          captureReason: 'preReloadCheckpoint',
          text: target.draftText,
          newline: target.newline,
          bom: target.bom,
          revisionDocumentId: target.editDocumentId,
          saveOpId: null,
          bufferGeneration: target.bufferGeneration,
          modelRevision: target.modelRevision,
        });
      }

      const reloadDestKey = mutationDestinationKey(
        owner.hostId,
        owner.hostSessionId,
        owner.id,
        target.path,
      );
      const isDestinationFenced = () =>
        unresolvedMutationFencesRef.current.has(reloadDestKey) ||
        hasUnresolvedMutationFence(owner, target.path) ||
        findApplicableRetainedProtection(owner.hostId, target.path) !== null;
      const isEditableReload =
        !isDestinationFenced() &&
        (target.editable ||
          target.editDocumentId !== null ||
          target.retainedAuthority !== null ||
          target.editState === 'conflictDetected' ||
          target.editState === 'outcomeUnknown' ||
          target.editState === 'saveFailed' ||
          target.editState === 'saveConfirmed' ||
          target.lastSaveOutcome !== 'none');
      const existingSlotAlreadyReserved =
        !target.disconnected &&
        (target.editable ||
          target.editDocumentId !== null ||
          target.retainedAuthority !== null ||
          target.editState === 'outcomeUnknown');
      if (isEditableReload && !existingSlotAlreadyReserved && isFenceBudgetExhausted()) {
        updateTab(documentId, (doc) => ({
          ...doc,
          editError: `Cannot reopen editable authority while ${MAX_UNRESOLVED_AUTHORITY_FENCES} authority slots are already in use.`,
        }));
        return null;
      }

      const reloadGen = bumpTabGen(documentId);
      const reloadOp: ReloadOperationRecord = {
        reloadOpId: ++nextReloadOpIdRef.current,
        tabId: documentId,
        session: owner,
        path: target.path,
        superseded: false,
      };
      activeReloadByTabRef.current.set(documentId, reloadOp);
      updateTab(documentId, (doc) => ({
        ...doc,
        reloadPending: true,
        editState: 'reloading',
        editError: null,
      }));

      const releaseReloadRecord = () => {
        const currentRec = activeReloadByTabRef.current.get(documentId);
        if (currentRec?.reloadOpId === reloadOp.reloadOpId) {
          activeReloadByTabRef.current.delete(documentId);
        }
      };

      const authorityToDiscard = effectiveTabAuthority(target);
      if (authorityToDiscard && isSessionLive(authorityToDiscard.session)) {
        const discarded = await discardAuthorityBeforeReload({
          core,
          mutationProtection,
          documentId,
          reloadGen,
          authorityToDiscard,
          releaseReloadRecord,
        });
        if (!discarded) return null;
      }

      const afterDiscardTab = documentsRef.current.find((doc) => doc.id === documentId);
      const conflictingMutationAfterDiscard = findActiveFileMutationConflict(owner, target.path);
      if (
        !mountedRef.current ||
        reloadOp.superseded ||
        !afterDiscardTab ||
        opGenByTabRef.current.get(documentId) !== reloadGen ||
        !isSessionLive(session) ||
        conflictingMutationAfterDiscard !== null
      ) {
        releaseReloadRecord();
        if (
          mountedRef.current &&
          afterDiscardTab &&
          opGenByTabRef.current.get(documentId) === reloadGen
        ) {
          updateTab(documentId, (doc) => ({
            ...doc,
            reloadPending: false,
            editState: fallbackReloadRestoreState(doc),
            ...(conflictingMutationAfterDiscard
              ? {
                  editError: `Cannot reload "${canonicalDisplayPath(target.path)}": a ${conflictingMutationAfterDiscard.operation} operation is in progress on "${canonicalDisplayPath(conflictingMutationAfterDiscard.sourcePath)}".`,
                }
              : {}),
          }));
        }
        return null;
      }

      if (isEditableReload && !isDestinationFenced()) {
        return performEditableDocumentReload({
          core,
          mutationProtection,
          documentId,
          owner,
          targetPath: target.path,
          reloadGen,
          reloadOp,
          releaseReloadRecord,
        });
      }

      return performReadOnlyDocumentReload({
        core,
        documentId,
        owner,
        targetPath: target.path,
        reloadGen,
        reloadOp,
        isDestinationFenced,
        releaseReloadRecord,
      });
    },
    [
      activeRecoveryByTabRef,
      activeRefreshByTabRef,
      activeReloadByTabRef,
      activeSaveAttemptByTabRef,
      bumpTabGen,
      closeAdmissionFrozenRef,
      core,
      documentsRef,
      findActiveFileMutationConflict,
      findApplicableRetainedProtection,
      hasUnresolvedMutationFence,
      isFenceBudgetExhausted,
      isSessionLive,
      mountedRef,
      mutationProtection,
      nextReloadOpIdRef,
      opGenByTabRef,
      recordTabHistoryVersion,
      unresolvedMutationFencesRef,
      updateTab,
    ],
  );

  const discardChanges = useCallback(
    async (documentId: string): Promise<boolean> => {
      if (closeAdmissionFrozenRef.current) return false;
      const target = documentsRef.current.find((doc) => doc.id === documentId);
      if (!target) {
        return false;
      }
      if (target.editState === 'savePreparation' || target.savePlan !== null) {
        updateTab(documentId, (doc) => ({
          ...doc,
          editError: 'Cancel save preparation or complete saving before discarding changes.',
        }));
        return false;
      }
      if (
        hasActiveEditorOperation(target, documentId, {
          activeSaveAttemptByTabRef,
          activeRefreshByTabRef,
          activeReloadByTabRef,
          activeRecoveryByTabRef,
        })
      ) {
        return false;
      }
      const recoveryAuthToDiscard = target.conflictRecovery?.remoteRevision?.authority ?? null;
      if (
        recoveryAuthToDiscard &&
        recoveryAuthToDiscard.documentId !== target.retainedAuthority?.documentId
      ) {
        fenceOrDiscardAbandonedAuthority(
          recoveryAuthToDiscard.session,
          recoveryAuthToDiscard.documentId,
          recoveryAuthToDiscard.path,
          recoveryAuthToDiscard.ownershipState === 'executionAmbiguous'
            ? 'executionAmbiguous'
            : 'staleCleanupRequired',
          recoveryAuthToDiscard,
        );
      }
      const currentTabOwner = tabSession(target);
      if (
        target.dirty &&
        target.draftText !== target.baselineText &&
        !target.disconnected &&
        isSessionLive(currentTabOwner)
      ) {
        recordTabHistoryVersion({
          documentId: target.id,
          hostId: target.hostId,
          hostSessionId: target.hostSessionId,
          sftpSessionId: target.sftpSessionId,
          path: target.path,
          provenance: 'localDraft',
          captureReason: 'preDiscardCheckpoint',
          text: target.draftText,
          newline: target.newline,
          bom: target.bom,
          revisionDocumentId: target.editDocumentId,
          saveOpId: null,
          bufferGeneration: target.bufferGeneration,
          modelRevision: target.modelRevision,
        });
      }
      return updateTab(documentId, (doc) => ({
        ...doc,
        draftText: doc.baselineText,
        dirty: false,
        bufferGeneration: doc.bufferGeneration + 1,
        modelRevision: doc.modelRevision + 1,
        savePlan: null,
        editDocumentId: doc.editDocumentId,
        retainedAuthority: doc.retainedAuthority,
        conflictRecovery: null,
        staleRevision: doc.staleRevision,
        editState: computeDiscardedEditState(doc),
        editError: null,
        canUndo: false,
        canRedo: false,
      }));
    },
    [
      activeRecoveryByTabRef,
      activeRefreshByTabRef,
      activeReloadByTabRef,
      activeSaveAttemptByTabRef,
      closeAdmissionFrozenRef,
      documentsRef,
      fenceOrDiscardAbandonedAuthority,
      isSessionLive,
      recordTabHistoryVersion,
      updateTab,
    ],
  );

  return {
    reloadDocument,
    discardChanges,
  };
}
