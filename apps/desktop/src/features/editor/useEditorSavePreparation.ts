import { useCallback } from 'react';
import type { AppError, FileOperationPlan, SftpSessionInfo } from '@ubgops/protocol';
import { applicationError, filesApi } from '../../api/client';
import {
  bestEffortDiscardPlan,
  formatMutationProtectionReason,
  ownerTuple,
  sameSessionTuple,
  tabSession,
} from './editorRegistryHelpers';
import type { EditorRegistryCore, SavePlanState } from './editorRegistryTypes';
import {
  buildPreservedStaleAuthority,
  type DestinationAuthorityQueries,
  type SaveAndReloadMutationDeps,
} from './editorSaveAndReloadHelpers';
import { reacquireExpiredSavePlan } from './editorSaveReacquire';
import { validateEditableText } from './textCodec';

export interface UseEditorSavePreparationParams {
  readonly core: EditorRegistryCore;
  readonly mutationProtection: SaveAndReloadMutationDeps;
  readonly destinationQueries: DestinationAuthorityQueries;
}

export function useEditorSavePreparation({
  core,
  mutationProtection,
  destinationQueries,
}: UseEditorSavePreparationParams) {
  const {
    documentsRef,
    activeRecoveryByTabRef,
    activePrepareSaveByTabRef,
    activeSaveAttemptByTabRef,
    activeRefreshByTabRef,
    activeReloadByTabRef,
    opGenByTabRef,
    closeAdmissionFrozenRef,
    mountedRef,
  } = core.refs;
  const { bumpTabGen, isSessionLive, recordTabHistoryVersion, updateTab } = core;
  const { findConflictingMutationProtection } = mutationProtection;

  const prepareSave = useCallback(
    async (documentId: string, session: SftpSessionInfo): Promise<FileOperationPlan | null> => {
      if (closeAdmissionFrozenRef.current) return null;
      if (activePrepareSaveByTabRef.current.has(documentId)) return null;
      const target = documentsRef.current.find((doc) => doc.id === documentId);
      const hasRecoverableExpiredAuthority = Boolean(target?.authorityExpired);
      if (
        !target ||
        !target.editable ||
        target.disconnected ||
        target.refreshPending ||
        target.reloadPending ||
        target.activeSaveOpId !== null ||
        activeSaveAttemptByTabRef.current.has(documentId) ||
        activeRefreshByTabRef.current.has(documentId) ||
        activeReloadByTabRef.current.has(documentId) ||
        activeRecoveryByTabRef.current.has(documentId) ||
        (!target.editDocumentId && !hasRecoverableExpiredAuthority) ||
        (target.staleRevision && !hasRecoverableExpiredAuthority) ||
        target.editState === 'openingForEdit' ||
        target.editState === 'savePreparation' ||
        target.editState === 'cancellingSave' ||
        target.editState === 'saving' ||
        target.editState === 'reloading' ||
        target.editState === 'conflictDetected' ||
        target.editState === 'outcomeUnknown' ||
        target.conflictRecovery != null
      ) {
        return null;
      }
      if (
        !sameSessionTuple(target, {
          hostId: session.hostId,
          hostSessionId: session.hostSessionId,
          sftpSessionId: session.id,
        }) ||
        !isSessionLive(session)
      ) {
        updateTab(documentId, (doc) => ({
          ...doc,
          editError: 'Cannot prepare save because the SFTP session is no longer current.',
        }));
        return null;
      }

      const validation = validateEditableText(target.draftText, target.newline, target.bom);
      if (!validation.canSave) {
        updateTab(documentId, (doc) => ({
          ...doc,
          editState: 'saveFailed',
          editError: validation.reason,
        }));
        return null;
      }
      const conflictingMutationBeforeSavePrep = findConflictingMutationProtection(
        session,
        target.path,
      );
      if (conflictingMutationBeforeSavePrep) {
        updateTab(documentId, (doc) => ({
          ...doc,
          editError: formatMutationProtectionReason(
            conflictingMutationBeforeSavePrep,
            'prepare save for',
            target.path,
          ),
        }));
        return null;
      }

      if (target.savePlan) {
        bestEffortDiscardPlan(target.savePlan.session, target.savePlan.plan.id);
      }

      const owner = ownerTuple(session);
      const baselineText = target.baselineText;
      const baselineOriginalBytes = target.originalBytes;
      const baselineContentSha256 = target.baselineContentSha256 ?? null;
      const snapshotText = target.draftText;
      const snapshotGeneration = target.bufferGeneration;
      const snapshotModelRevision = target.modelRevision;
      const snapshotNewline = target.newline;
      const snapshotBom = target.bom;
      const editDocumentId = target.editDocumentId;
      const expectedAuthGen = target.retainedAuthority?.authorityGeneration ?? null;
      const prepGen = bumpTabGen(documentId);

      activePrepareSaveByTabRef.current.add(documentId);
      updateTab(documentId, (doc) => ({
        ...doc,
        editState: 'savePreparation',
        savePlan: null,
        editError: null,
      }));

      const applyPlanSuccess = (
        plan: FileOperationPlan,
        boundDocumentId: string,
        expectedAuthorityGen: number | null,
      ): FileOperationPlan | null => {
        const current = documentsRef.current.find((doc) => doc.id === documentId);
        if (
          !mountedRef.current ||
          closeAdmissionFrozenRef.current ||
          !current ||
          current.disconnected ||
          opGenByTabRef.current.get(documentId) !== prepGen ||
          current.editDocumentId !== boundDocumentId ||
          (current.retainedAuthority?.authorityGeneration ?? null) !== expectedAuthorityGen ||
          current.editState !== 'savePreparation' ||
          !isSessionLive(owner) ||
          findConflictingMutationProtection(owner, current.path) !== null ||
          current.bufferGeneration !== snapshotGeneration ||
          current.baselineText !== baselineText ||
          current.draftText !== snapshotText
        ) {
          bestEffortDiscardPlan(owner, plan.id);
          if (mountedRef.current && current && !current.disconnected) {
            updateTab(documentId, (doc) =>
              doc.editState === 'savePreparation' &&
              doc.savePlan === null &&
              opGenByTabRef.current.get(documentId) === prepGen
                ? {
                    ...doc,
                    savePlan: null,
                    editState: doc.dirty ? 'editableModified' : 'editableClean',
                    editError: 'Document text changed while preparing save. Review save again.',
                  }
                : doc,
            );
          }
          return null;
        }

        const immutablePlan: SavePlanState = {
          session: owner,
          plan,
          snapshotText,
          bufferGeneration: snapshotGeneration,
          baselineText,
          newline: snapshotNewline,
          bom: snapshotBom,
        };
        updateTab(documentId, (doc) => ({
          ...doc,
          editState: 'savePreparation',
          savePlan: immutablePlan,
          staleRevision: false,
          authorityExpired: false,
          editError: null,
        }));
        if (snapshotText !== baselineText) {
          recordTabHistoryVersion({
            documentId: current.id,
            hostId: current.hostId,
            hostSessionId: current.hostSessionId,
            sftpSessionId: current.sftpSessionId,
            path: current.path,
            provenance: 'localDraft',
            captureReason: 'preSaveDraft',
            text: snapshotText,
            newline: snapshotNewline,
            bom: snapshotBom,
            revisionDocumentId: boundDocumentId,
            saveOpId: null,
            bufferGeneration: snapshotGeneration,
            modelRevision: current.modelRevision,
          });
        }
        return plan;
      };

      const failNonExpiredPlan = (
        err: AppError,
        boundDocId: string | null,
        authGenForGuard: number | null,
        markAuthorityExpired = false,
      ): null => {
        const isConflict = err.code === 'conflict';
        if (boundDocId) {
          void filesApi.discardTextDocument(owner, boundDocId).catch(() => undefined);
        }
        updateTab(documentId, (doc) => {
          if (
            doc.editState !== 'savePreparation' ||
            opGenByTabRef.current.get(documentId) !== prepGen ||
            (doc.retainedAuthority?.authorityGeneration ?? null) !== authGenForGuard
          ) {
            return doc;
          }
          return {
            ...doc,
            savePlan: null,
            staleRevision: true,
            authorityExpired: markAuthorityExpired,
            editDocumentId: null,
            retainedAuthority: buildPreservedStaleAuthority(
              doc,
              boundDocId,
              owner,
              authGenForGuard,
            ),
            editState: isConflict ? 'conflictDetected' : 'saveFailed',
            lastSaveOutcome: isConflict ? 'conflict' : 'failed',
            editError: err.message,
          };
        });
        return null;
      };

      try {
        if (!editDocumentId) {
          return await reacquireExpiredSavePlan({
            core,
            mutationProtection,
            destinationQueries,
            documentId,
            owner,
            targetPath: target.path,
            prepGen,
            expiredDocId: null,
            expectedAuthGen,
            baselineText,
            baselineOriginalBytes,
            baselineContentSha256,
            snapshotText,
            snapshotGeneration,
            snapshotModelRevision,
            snapshotNewline,
            snapshotBom,
            applyPlanSuccess,
            failNonExpiredPlan,
          });
        }
        try {
          const plan = await filesApi.planTextSave(owner, editDocumentId, snapshotText);
          return applyPlanSuccess(plan, editDocumentId, expectedAuthGen);
        } catch (reason) {
          const err = applicationError(reason);
          if (err.code === 'editorDocumentExpired') {
            return await reacquireExpiredSavePlan({
              core,
              mutationProtection,
              destinationQueries,
              documentId,
              owner,
              targetPath: target.path,
              prepGen,
              expiredDocId: editDocumentId,
              expectedAuthGen,
              baselineText,
              baselineOriginalBytes,
              baselineContentSha256,
              snapshotText,
              snapshotGeneration,
              snapshotModelRevision,
              snapshotNewline,
              snapshotBom,
              applyPlanSuccess,
              failNonExpiredPlan,
            });
          }
          return failNonExpiredPlan(err, null, expectedAuthGen, false);
        }
      } finally {
        activePrepareSaveByTabRef.current.delete(documentId);
      }
    },
    [
      activePrepareSaveByTabRef,
      activeRecoveryByTabRef,
      activeRefreshByTabRef,
      activeReloadByTabRef,
      activeSaveAttemptByTabRef,
      bumpTabGen,
      closeAdmissionFrozenRef,
      core,
      destinationQueries,
      documentsRef,
      findConflictingMutationProtection,
      isSessionLive,
      mountedRef,
      mutationProtection,
      opGenByTabRef,
      recordTabHistoryVersion,
      updateTab,
    ],
  );

  const cancelSavePreparation = useCallback(
    async (documentId: string): Promise<boolean> => {
      const target = documentsRef.current.find((doc) => doc.id === documentId);
      if (!target || target.disconnected || target.editState !== 'savePreparation') {
        return false;
      }

      const pendingPlan = target.savePlan;
      const expectedAuthGen = target.retainedAuthority?.authorityGeneration ?? null;
      const expectedEditDocId = target.retainedAuthority?.documentId ?? target.editDocumentId;
      const cancelGen = bumpTabGen(documentId);
      updateTab(documentId, (doc) => ({
        ...doc,
        savePlan: null,
        editState: 'cancellingSave',
        editError: null,
      }));

      let released = true;
      if (pendingPlan) {
        const planMatchesOwner = sameSessionTuple(target, {
          hostId: pendingPlan.session.hostId,
          hostSessionId: pendingPlan.session.hostSessionId,
          sftpSessionId: pendingPlan.session.id,
        });
        if (!planMatchesOwner) {
          released = false;
        } else {
          try {
            released = await filesApi.discardEditorPlan(pendingPlan.session, pendingPlan.plan.id);
          } catch {
            released = false;
          }
        }
      }
      updateTab(documentId, (doc) => {
        if (
          doc.editState !== 'cancellingSave' ||
          opGenByTabRef.current.get(documentId) !== cancelGen ||
          doc.disconnected ||
          (doc.retainedAuthority?.authorityGeneration ?? null) !== expectedAuthGen ||
          (doc.retainedAuthority?.documentId ?? doc.editDocumentId) !== expectedEditDocId
        ) {
          return doc;
        }
        if (!released) {
          return {
            ...doc,
            savePlan: null,
            staleRevision: true,
            editDocumentId: null,
            retainedAuthority: buildPreservedStaleAuthority(
              doc,
              expectedEditDocId,
              tabSession(doc),
              expectedAuthGen,
            ),
            editState: 'conflictDetected',
            editError:
              'Pending save plan expired or was consumed; reload the remote file before saving.',
          };
        }
        return {
          ...doc,
          savePlan: null,
          editState: doc.dirty ? 'editableModified' : 'editableClean',
          editError: null,
        };
      });
      return released;
    },
    [bumpTabGen, documentsRef, opGenByTabRef, updateTab],
  );

  return {
    prepareSave,
    cancelSavePreparation,
  };
}
