import {
  useCallback,
} from 'react';
import type {
  AppError,
  FileOperationPlan,
  RemoteTextDocument,
  SftpSessionInfo,
  TransferJob,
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
  type AuthorityFenceRecord,
  canonicalDisplayPath,
  MAX_UNRESOLVED_AUTHORITY_FENCES,
  mutationDestinationKey,
  type ReloadOperationRecord,
  sameSessionOwnerTuple,
  type SaveAttemptRecord,
} from './editorLifecycle';
import {
  bestEffortDiscardPlan,
  classifyExecuteRejection,
  effectiveTabAuthority,
  formatMutationProtectionReason,
  nextRequestId,
  ownerTuple,
  peekRegisteredModelGeneration,
  sameSessionTuple,
  tabSession,
} from './editorRegistryHelpers';
import {
  type ConflictRecoveryState,
  type DocumentEditState,
  type EditorAuthorityHandle,
  type EditorRegistryCore,
  INITIAL_CONFLICT_RESOLUTION_DRAFT,
  type ReadOnlyDocumentTab,
  type SavePlanState,
  type SessionOwnerTuple,
} from './editorRegistryTypes';
import {
  validateEditableText,
} from './textCodec';
import type {
  useEditorMutationProtection,
} from './useEditorMutationProtection';
import type {
  useEditorTransferAndConnectionSync,
} from './useEditorTransferAndConnectionSync';

export type SaveAndReloadMutationDeps = Pick<
  ReturnType<typeof useEditorMutationProtection>,
  | 'acquireMutationCapacity'
  | 'fenceOrDiscardAbandonedAuthority'
  | 'findActiveFileMutationConflict'
  | 'findApplicableRetainedProtection'
  | 'findConflictingMutationProtection'
  | 'hasUnresolvedMutationFence'
  | 'isFenceBudgetExhausted'
  | 'recordAuthorityFence'
  | 'removeFenceIfExactGeneration'
>;

export interface UseEditorSaveAndReloadParams {
  readonly core: EditorRegistryCore;
  readonly mutationProtection: SaveAndReloadMutationDeps;
  readonly settleSaveAttempt: ReturnType<typeof useEditorTransferAndConnectionSync>['settleSaveAttempt'];
  readonly settleTransferJobRecord: ReturnType<typeof useEditorTransferAndConnectionSync>['settleTransferJobRecord'];
}

export function useEditorSaveAndReload({ core, mutationProtection, settleSaveAttempt, settleTransferJobRecord }: UseEditorSaveAndReloadParams) {
  const {
    documentsRef,
    activeRecoveryByTabRef,
    activePrepareSaveByTabRef,
    activeSaveAttemptByTabRef,
    activeRefreshByTabRef,
    activeReloadByTabRef,
    unreleasedAuthoritiesRef,
    unresolvedMutationFencesRef,
    opGenByTabRef,
    nextRecoveryIdRef,
    nextSaveOpIdRef,
    nextReloadOpIdRef,
    pollSeqRef,
    externalReservationsRef,
    externalEditsRef,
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
    commitDocuments,
    updateTab,
  } = core;

  const {
    acquireMutationCapacity,
    fenceOrDiscardAbandonedAuthority,
    findActiveFileMutationConflict,
    findApplicableRetainedProtection,
    findConflictingMutationProtection,
    hasUnresolvedMutationFence,
    isFenceBudgetExhausted,
    recordAuthorityFence,
    removeFenceIfExactGeneration,
  } = mutationProtection;

  const findBlockingUnreleasedAuthority = useCallback(
    (owner: SessionOwnerTuple, path: string): AuthorityFenceRecord | null => {
      const targetTuple = {
        hostId: owner.hostId,
        hostSessionId: owner.hostSessionId,
        sftpSessionId: owner.id,
      };
      for (const rec of unreleasedAuthoritiesRef.current.values()) {
        if (
          isSessionLive(rec.authority.session) &&
          sameSessionTuple(
            {
              hostId: rec.authority.session.hostId,
              hostSessionId: rec.authority.session.hostSessionId,
              sftpSessionId: rec.authority.session.id,
            },
            targetTuple,
          ) &&
          rec.authority.path === path
        ) {
          return rec;
        }
      }
      return null;
    },
    [isSessionLive, unreleasedAuthoritiesRef],
  );

  const hasPendingRecoveryForDestination = useCallback(
    (owner: SessionOwnerTuple, path: string, excludeRecoveryId?: string): boolean => {
      const targetTuple = {
        hostId: owner.hostId,
        hostSessionId: owner.hostSessionId,
        sftpSessionId: owner.id,
      };
      for (const recovery of activeRecoveryByTabRef.current.values()) {
        if (excludeRecoveryId && recovery.recoveryId === excludeRecoveryId) {
          continue;
        }
        if (
          isSessionLive(recovery.session) &&
          sameSessionTuple(
            {
              hostId: recovery.session.hostId,
              hostSessionId: recovery.session.hostSessionId,
              sftpSessionId: recovery.session.id,
            },
            targetTuple,
          ) &&
          recovery.path === path
        ) {
          return true;
        }
      }
      return false;
    },
    [activeRecoveryByTabRef, isSessionLive],
  );

  const hasOtherLiveAuthorityForDestination = useCallback(
    (excludeDocumentId: string, owner: SessionOwnerTuple, path: string): boolean => {
      const targetTuple = {
        hostId: owner.hostId,
        hostSessionId: owner.hostSessionId,
        sftpSessionId: owner.id,
      };
      for (const doc of documentsRef.current) {
        if (doc.id === excludeDocumentId || doc.disconnected) continue;
        if (
          doc.path === path &&
          sameSessionTuple(doc, targetTuple) &&
          isSessionLive(tabSession(doc)) &&
          (doc.editable ||
            doc.editDocumentId !== null ||
            doc.retainedAuthority !== null ||
            doc.conflictRecovery?.remoteRevision != null)
        ) {
          return true;
        }
      }
      for (const res of externalReservationsRef.current.values()) {
        if (
          res.path === path &&
          sameSessionTuple(res, targetTuple) &&
          isSessionLive({
            hostId: res.hostId,
            hostSessionId: res.hostSessionId,
            id: res.sftpSessionId,
          })
        ) {
          return true;
        }
      }
      for (const ext of externalEditsRef.current.values()) {
        if (
          !ext.disconnected &&
          ext.path === path &&
          sameSessionTuple(ext, targetTuple) &&
          isSessionLive({
            hostId: ext.hostId,
            hostSessionId: ext.hostSessionId,
            id: ext.sftpSessionId,
          })
        ) {
          return true;
        }
      }
      return false;
    },
    [documentsRef, externalEditsRef, externalReservationsRef, isSessionLive],
  );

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
      const conflictingMutationBeforeSavePrep = findConflictingMutationProtection(session, target.path);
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
          const preservedAuthority: EditorAuthorityHandle | null = doc.retainedAuthority
            ? {
                ...doc.retainedAuthority,
                usable: false,
                ownershipState: 'staleCleanupRequired',
              }
            : boundDocId
              ? {
                  documentId: boundDocId,
                  session: owner,
                  path: doc.path,
                  authorityGeneration: authGenForGuard ?? -1,
                  usable: false,
                  ownershipState: 'staleCleanupRequired',
                }
              : null;
          return {
            ...doc,
            savePlan: null,
            staleRevision: true,
            authorityExpired: markAuthorityExpired,
            editDocumentId: null,
            retainedAuthority: preservedAuthority,
            editState: isConflict ? 'conflictDetected' : 'saveFailed',
            lastSaveOutcome: isConflict ? 'conflict' : 'failed',
            editError: err.message,
          };
        });
        return null;
      };

      const reacquireAfterExpiredAuthority = async (
        expiredDocId: string | null,
      ): Promise<FileOperationPlan | null> => {
        const currentBefore = documentsRef.current.find((doc) => doc.id === documentId);
        const blockingBefore = findBlockingUnreleasedAuthority(owner, target.path);
        const preCheckFailReason =
          !mountedRef.current || closeAdmissionFrozenRef.current || !currentBefore || currentBefore.disconnected
            ? 'Cannot re-verify editor authority because the document or application is no longer active.'
            : opGenByTabRef.current.get(documentId) !== prepGen || currentBefore.editState !== 'savePreparation'
              ? 'Save preparation state changed before re-verifying expired authority.'
              : !isSessionLive(owner) ||
                  !sameSessionTuple(currentBefore, {
                    hostId: owner.hostId,
                    hostSessionId: owner.hostSessionId,
                    sftpSessionId: owner.id,
                  })
                ? 'Cannot re-verify expired editor authority because the SFTP session is no longer active.'
                : hasUnresolvedMutationFence(owner, target.path) ||
                    findConflictingMutationProtection(owner, target.path) !== null
                  ? 'Cannot re-verify expired editor authority while a file mutation or unresolved fence is active.'
                  : blockingBefore !== null ||
                      hasPendingRecoveryForDestination(owner, target.path) ||
                      hasOtherLiveAuthorityForDestination(documentId, owner, target.path)
                    ? 'Cannot re-verify expired editor authority while another edit authority or recovery is active for this file.'
                    : currentBefore.bufferGeneration !== snapshotGeneration ||
                        currentBefore.baselineText !== baselineText ||
                        currentBefore.draftText !== snapshotText
                      ? 'Document text changed while re-verifying expired authority. Press Save again.'
                      : null;

        if (preCheckFailReason) {
          if (mountedRef.current && currentBefore && !currentBefore.disconnected) {
            updateTab(documentId, (doc) =>
              doc.editState === 'savePreparation' && opGenByTabRef.current.get(documentId) === prepGen
                ? {
                    ...doc,
                    savePlan: null,
                    staleRevision: true,
                    authorityExpired: isSessionLive(owner),
                    editDocumentId: null,
                    editState: 'saveFailed',
                    lastSaveOutcome: 'failed',
                    editError: preCheckFailReason,
                  }
                : doc,
            );
          }
          return null;
        }

        if (expiredDocId) {
          void filesApi.discardTextDocument(owner, expiredDocId).catch(() => undefined);
        }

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
          const currentAfterOpen = documentsRef.current.find((doc) => doc.id === documentId);
          const remoteValidation = validateEditableText(fresh.text, fresh.newline, fresh.bom);
          const postOpenConflict = findConflictingMutationProtection(owner, target.path);
          const postOpenBlocked =
            findBlockingUnreleasedAuthority(owner, target.path) !== null ||
            hasPendingRecoveryForDestination(owner, target.path) ||
            hasOtherLiveAuthorityForDestination(documentId, owner, target.path);

          const canAdoptFresh =
            mountedRef.current &&
            !closeAdmissionFrozenRef.current &&
            currentAfterOpen != null &&
            !currentAfterOpen.disconnected &&
            opGenByTabRef.current.get(documentId) === prepGen &&
            currentAfterOpen.editState === 'savePreparation' &&
            isSessionLive(owner) &&
            Boolean(fresh.id) &&
            fresh.hostId === owner.hostId &&
            fresh.hostSessionId === owner.hostSessionId &&
            fresh.sftpSessionId === owner.id &&
            fresh.path === target.path &&
            sameSessionTuple(currentAfterOpen, {
              hostId: fresh.hostId,
              hostSessionId: fresh.hostSessionId,
              sftpSessionId: fresh.sftpSessionId,
            }) &&
            !hasUnresolvedMutationFence(owner, target.path) &&
            postOpenConflict === null &&
            !postOpenBlocked &&
            remoteValidation.canHoldLocally &&
            currentAfterOpen.bufferGeneration === snapshotGeneration &&
            currentAfterOpen.baselineText === baselineText &&
            currentAfterOpen.draftText === snapshotText;

          if (!canAdoptFresh) {
            if (fresh.id) {
              fenceOrDiscardAbandonedAuthority(
                freshOwner,
                fresh.id,
                fresh.path,
                'staleCleanupRequired',
              );
            }
            if (mountedRef.current && currentAfterOpen && !currentAfterOpen.disconnected) {
              const reasonMsg = !remoteValidation.canHoldLocally
                ? (remoteValidation.reason ??
                  'Fresh remote content exceeds local buffer limits. Your draft is preserved.')
                : currentAfterOpen.bufferGeneration !== snapshotGeneration ||
                    currentAfterOpen.draftText !== snapshotText
                  ? 'Document text changed while re-verifying expired authority. Press Save again; your draft was preserved.'
                  : postOpenConflict !== null
                    ? formatMutationProtectionReason(postOpenConflict, 'prepare save for', target.path)
                    : 'Re-verification of expired editor authority was aborted due to a concurrent state or session change. Your draft was preserved.';
              updateTab(documentId, (doc) =>
                opGenByTabRef.current.get(documentId) === prepGen && doc.editState === 'savePreparation'
                  ? {
                      ...doc,
                      savePlan: null,
                      staleRevision: true,
                      authorityExpired: isSessionLive(owner),
                      editDocumentId: null,
                      editState: 'saveFailed',
                      lastSaveOutcome: 'failed',
                      editError: reasonMsg,
                    }
                  : doc,
              );
            }
            return null;
          }

          const freshAuthority = allocateAuthority(fresh.id, freshOwner, fresh.path);
          const freshSha = fresh.contentSha256 ?? null;
          const shaPresent = Boolean(baselineContentSha256 || freshSha);
          const shaMatches =
            !shaPresent ||
            (Boolean(baselineContentSha256) &&
              Boolean(freshSha) &&
              freshSha === baselineContentSha256);
          const remoteUnchanged =
            fresh.text === baselineText &&
            fresh.newline === snapshotNewline &&
            fresh.bom === snapshotBom &&
            fresh.originalBytes === baselineOriginalBytes &&
            shaMatches;

          if (remoteUnchanged) {
            const boundOk = updateTab(documentId, (doc) => {
              if (
                opGenByTabRef.current.get(documentId) !== prepGen ||
                doc.disconnected ||
                doc.editState !== 'savePreparation'
              ) {
                return doc;
              }
              return {
                ...doc,
                editDocumentId: fresh.id,
                retainedAuthority: freshAuthority,
                authorityExpired: false,
                staleRevision: false,
                baselineContentSha256: freshSha ?? baselineContentSha256,
                originalBytes: fresh.originalBytes,
                maxBytes: fresh.maxBytes,
              };
            });
            if (!boundOk) {
              fenceOrDiscardAbandonedAuthority(
                freshOwner,
                fresh.id,
                fresh.path,
                'staleCleanupRequired',
                freshAuthority,
              );
              return null;
            }
            authorityCommitted = true;
            try {
              const plan = await filesApi.planTextSave(owner, fresh.id, snapshotText);
              return applyPlanSuccess(plan, fresh.id, freshAuthority.authorityGeneration);
            } catch (retryPlanReason) {
              const retryErr = applicationError(retryPlanReason);
              return failNonExpiredPlan(
                retryErr,
                fresh.id,
                freshAuthority.authorityGeneration,
                retryErr.code === 'editorDocumentExpired',
              );
            }
          }

          // Case (b): Remote file changed remotely (content, newline, BOM, byte length, or SHA-256).
          // Route directly into ConflictRecoveryView with 100% of draft & Session History preserved.
          const recoveryId = `cr-${++nextRecoveryIdRef.current}`;
          const acquiredAt = new Date().toISOString();
          const mergeResult = computeThreeWayMerge({
            baseText: baselineText,
            localText: snapshotText,
            remoteText: fresh.text,
            baseEncoding: { newline: snapshotNewline, bom: snapshotBom },
            localEncoding: { newline: snapshotNewline, bom: snapshotBom },
            remoteEncoding: { newline: fresh.newline, bom: fresh.bom },
          });
          const resolvingState: ConflictRecoveryState = {
            recoveryId,
            documentId: currentAfterOpen.id,
            hostId: fresh.hostId,
            hostSessionId: fresh.hostSessionId,
            sftpSessionId: fresh.sftpSessionId,
            path: fresh.path,
            localBufferGeneration: snapshotGeneration,
            modelGeneration: peekRegisteredModelGeneration(documentId),
            originalBaselineText: baselineText,
            originalAuthorityDocumentId:
              currentAfterOpen.retainedAuthority?.documentId ?? expiredDocId ?? null,
            originalNewline: snapshotNewline,
            originalBom: snapshotBom,
            localDraftText: snapshotText,
            phase: 'resolving',
            remoteRevision: {
              authority: freshAuthority,
              text: fresh.text,
              originalBytes: fresh.originalBytes,
              newline: fresh.newline,
              bom: fresh.bom,
              maxBytes: fresh.maxBytes,
              contentSha256: freshSha,
              acquiredAt,
            },
            mergeResult,
            resolutionDraft: INITIAL_CONFLICT_RESOLUTION_DRAFT,
            failureKind: null,
            failureMessage: null,
            startedAt: acquiredAt,
          };
          const routedConflict = updateTab(documentId, (doc) => {
            if (
              opGenByTabRef.current.get(documentId) !== prepGen ||
              doc.disconnected ||
              doc.editState !== 'savePreparation' ||
              closeAdmissionFrozenRef.current
            ) {
              return doc;
            }
            return {
              ...doc,
              savePlan: null,
              editDocumentId: null,
              retainedAuthority: null,
              staleRevision: true,
              authorityExpired: false,
              editState: 'conflictDetected',
              lastSaveOutcome: 'conflict',
              conflictRecovery: resolvingState,
              editError:
                'The editor authority expired after inactivity and the remote file changed. Resolve the conflict below; your draft and session history were preserved.',
            };
          });
          if (!routedConflict) {
            fenceOrDiscardAbandonedAuthority(
              freshOwner,
              fresh.id,
              fresh.path,
              'staleCleanupRequired',
              freshAuthority,
            );
            return null;
          }
          authorityCommitted = true;
          if (snapshotText !== baselineText) {
            recordTabHistoryVersion({
              documentId: currentAfterOpen.id,
              hostId: currentAfterOpen.hostId,
              hostSessionId: currentAfterOpen.hostSessionId,
              sftpSessionId: currentAfterOpen.sftpSessionId,
              path: currentAfterOpen.path,
              provenance: 'localDraft',
              captureReason: 'preSaveDraft',
              text: snapshotText,
              newline: snapshotNewline,
              bom: snapshotBom,
              revisionDocumentId: resolvingState.originalAuthorityDocumentId,
              saveOpId: null,
              bufferGeneration: snapshotGeneration,
              modelRevision: snapshotModelRevision,
            });
          }
          return null;
        } catch (reacquireReason) {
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
          const reacquireErr = applicationError(reacquireReason);
          updateTab(documentId, (doc) => {
            if (
              opGenByTabRef.current.get(documentId) !== prepGen ||
              doc.disconnected ||
              doc.editState !== 'savePreparation'
            ) {
              return doc;
            }
            const preservedAuthority: EditorAuthorityHandle | null = doc.retainedAuthority
              ? {
                  ...doc.retainedAuthority,
                  usable: false,
                  ownershipState: 'staleCleanupRequired',
                }
              : expiredDocId
                ? {
                    documentId: expiredDocId,
                    session: owner,
                    path: doc.path,
                    authorityGeneration: expectedAuthGen ?? -1,
                    usable: false,
                    ownershipState: 'staleCleanupRequired',
                  }
                : null;
            return {
              ...doc,
              savePlan: null,
              staleRevision: true,
              authorityExpired: true,
              editDocumentId: null,
              retainedAuthority: preservedAuthority,
              editState: 'saveFailed',
              lastSaveOutcome: 'failed',
              editError: `Editor document authority expired and the remote file could not be re-verified (${reacquireErr.message}). Your unsaved draft and session history are preserved.`,
            };
          });
          return null;
        }
      };

      try {
        if (!editDocumentId) {
          return await reacquireAfterExpiredAuthority(null);
        }
        try {
          const plan = await filesApi.planTextSave(owner, editDocumentId, snapshotText);
          return applyPlanSuccess(plan, editDocumentId, expectedAuthGen);
        } catch (reason) {
          const err = applicationError(reason);
          if (err.code === 'editorDocumentExpired') {
            return await reacquireAfterExpiredAuthority(editDocumentId);
          }
          return failNonExpiredPlan(err, null, expectedAuthGen, false);
        }
      } finally {
        activePrepareSaveByTabRef.current.delete(documentId);
      }
    },
    [activePrepareSaveByTabRef, activeRecoveryByTabRef, activeRefreshByTabRef, activeReloadByTabRef, activeSaveAttemptByTabRef, allocateAuthority, bumpTabGen, closeAdmissionFrozenRef, documentsRef, fenceOrDiscardAbandonedAuthority, findBlockingUnreleasedAuthority, findConflictingMutationProtection, hasOtherLiveAuthorityForDestination, hasPendingRecoveryForDestination, hasUnresolvedMutationFence, isSessionLive, mountedRef, nextRecoveryIdRef, opGenByTabRef, recordTabHistoryVersion, updateTab],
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
          const preservedAuthority: EditorAuthorityHandle | null = doc.retainedAuthority
            ? {
                ...doc.retainedAuthority,
                usable: false,
                ownershipState: 'staleCleanupRequired',
              }
            : expectedEditDocId
              ? {
                  documentId: expectedEditDocId,
                  session: tabSession(doc),
                  path: doc.path,
                  authorityGeneration: expectedAuthGen ?? -1,
                  usable: false,
                  ownershipState: 'staleCleanupRequired',
                }
              : null;
          return {
            ...doc,
            savePlan: null,
            staleRevision: true,
            editDocumentId: null,
            retainedAuthority: preservedAuthority,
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

  const executeSave = useCallback(
    async (documentId: string, session: SftpSessionInfo): Promise<TransferJob | null> => {
      if (closeAdmissionFrozenRef.current) return null;
      const target = documentsRef.current.find((doc) => doc.id === documentId);
      const pending = target?.savePlan ?? null;
      if (
        !target ||
        !pending ||
        target.disconnected ||
        target.refreshPending ||
        target.reloadPending ||
        target.activeSaveOpId !== null ||
        target.editState !== 'savePreparation' ||
        activeSaveAttemptByTabRef.current.has(documentId) ||
        activeRefreshByTabRef.current.has(documentId) ||
        activeReloadByTabRef.current.has(documentId)
      ) {
        return null;
      }

      if (
        !sameSessionTuple(target, {
          hostId: session.hostId,
          hostSessionId: session.hostSessionId,
          sftpSessionId: session.id,
        }) ||
        pending.session.id !== session.id ||
        pending.session.hostSessionId !== session.hostSessionId ||
        !isSessionLive(session) ||
        target.bufferGeneration !== pending.bufferGeneration ||
        target.draftText !== pending.snapshotText
      ) {
        bestEffortDiscardPlan(pending.session, pending.plan.id);
        updateTab(documentId, (doc) => ({
          ...doc,
          savePlan: null,
          editState: doc.disconnected
            ? 'disconnected'
            : doc.dirty
              ? 'editableModified'
              : 'editableClean',
          editError:
            'The approved save snapshot no longer matches the current buffer or session. Prepare save again.',
        }));
        return null;
      }

      const conflictingMutationBeforeExecute = findConflictingMutationProtection(session, target.path);
      if (conflictingMutationBeforeExecute) {
        bestEffortDiscardPlan(pending.session, pending.plan.id);
        updateTab(documentId, (doc) => ({
          ...doc,
          savePlan: null,
          editState: doc.disconnected
            ? 'disconnected'
            : doc.dirty
              ? 'editableModified'
              : 'editableClean',
          editError: formatMutationProtectionReason(
            conflictingMutationBeforeExecute,
            'save',
            target.path,
          ),
        }));
        return null;
      }

      const saveOpId = ++nextSaveOpIdRef.current;
      const capacityBeforeExecute = acquireMutationCapacity(
        session.hostId,
        1,
        'monacoSave',
        `monaco:${saveOpId}`,
      );
      if (!capacityBeforeExecute.ok) {
        bestEffortDiscardPlan(pending.session, pending.plan.id);
        updateTab(documentId, (doc) => ({
          ...doc,
          savePlan: null,
          editState: doc.disconnected
            ? 'disconnected'
            : doc.dirty
              ? 'editableModified'
              : 'editableClean',
          editError: capacityBeforeExecute.reason,
        }));
        return null;
      }

      const owner = ownerTuple(session);
      const prevEditDocumentId = target.editDocumentId;
      const prevAuthority: EditorAuthorityHandle | null =
        target.retainedAuthority ??
        (prevEditDocumentId
          ? {
              documentId: prevEditDocumentId,
              session: owner,
              path: target.path,
              authorityGeneration: -1,
              usable: true,
              ownershipState: 'active',
            }
          : null);

      const attempt: SaveAttemptRecord = {
        saveOpId,
        tabId: documentId,
        session: owner,
        path: target.path,
        authority: prevAuthority,
        planId: pending.plan.id,
        snapshotText: pending.snapshotText,
        snapshotGeneration: pending.bufferGeneration,
        jobId: null,
        expectedDestinationDisplay: canonicalDisplayPath(target.path),
        phase: 'executing',
        outcome: 'pending',
        consecutivePollErrors: 0,
        missingJobPolls: 0,
        lastPollSeq: pollSeqRef.current,
        capacityTokenId: capacityBeforeExecute.tokenId,
      };
      activeSaveAttemptByTabRef.current.set(documentId, attempt);
      bumpTabGen(documentId);

      // Establish fresh operation context without disturbing confirmed baselineText/lastSavedAt.
      updateTab(documentId, (doc) => ({
        ...doc,
        editState: 'saving',
        activeSaveOpId: saveOpId,
        activeTransferJobId: null,
        savePlan: null,
        lastSaveOutcome: 'none',
        editError: null,
      }));

      try {
        const execution = await filesApi.execute(owner, pending.plan.id);
        const jobs = Array.isArray(execution?.jobs) ? execution.jobs : [];
        const auditFailed = execution?.auditStatus === 'failed';
        const job = jobs[0];

        if (
          attempt.phase !== 'executing' ||
          activeSaveAttemptByTabRef.current.get(documentId)?.saveOpId !== saveOpId
        ) {
          return null;
        }

        if (jobs.length !== 1 || !job) {
          const ambiguousAuthority: EditorAuthorityHandle | null = prevAuthority
            ? {
                ...prevAuthority,
                usable: false,
                ownershipState: 'executionAmbiguous',
              }
            : null;
          await settleSaveAttempt(attempt, 'outcomeUnknown', {
            errorMessage:
              'Save execution returned an unexpected transfer status. Reload or verify remote content.',
            retainedAuthorityOverride: ambiguousAuthority,
          });
          return null;
        }

        // FilePlanStore::consume permanently consumed the document authority when queuing this job.
        attempt.jobId = job.id;
        attempt.expectedDestinationDisplay = job.destinationDisplay;
        attempt.phase = 'transferring';
        const auditWarningMessage = auditFailed
          ? 'The save was accepted, but the local audit record could not be persisted.'
          : null;
        updateTab(documentId, (doc) => {
          if (doc.activeSaveOpId !== saveOpId) return doc;
          return {
            ...doc,
            activeTransferJobId: job.id,
            editDocumentId: null,
            retainedAuthority: null,
            ...(auditWarningMessage ? { editError: auditWarningMessage } : {}),
          };
        });

        if (
          job.state === 'completed' ||
          job.state === 'failed' ||
          job.state === 'cancelled' ||
          job.state === 'outcomeUnknown'
        ) {
          await settleTransferJobRecord(attempt, job);
          if (auditWarningMessage) {
            updateTab(documentId, (doc) => ({
              ...doc,
              editError: doc.editError ? `${doc.editError} ${auditWarningMessage}` : auditWarningMessage,
            }));
          }
        }
        return job;
      } catch (reason) {
        if (
          attempt.phase !== 'executing' ||
          activeSaveAttemptByTabRef.current.get(documentId)?.saveOpId !== saveOpId
        ) {
          return null;
        }
        const classification = classifyExecuteRejection(reason);
        const preservedAuthority: EditorAuthorityHandle | null = prevAuthority
          ? {
              ...prevAuthority,
              usable: false,
              ownershipState: classification.ownershipState,
            }
          : null;
        await settleSaveAttempt(attempt, classification.outcome, {
          errorCode: applicationError(reason).code,
          errorMessage: classification.message,
          retainedAuthorityOverride: preservedAuthority,
        });
        return null;
      }
    },
    [acquireMutationCapacity, activeRefreshByTabRef, activeReloadByTabRef, activeSaveAttemptByTabRef, bumpTabGen, closeAdmissionFrozenRef, documentsRef, findConflictingMutationProtection, isSessionLive, nextSaveOpIdRef, pollSeqRef, settleSaveAttempt, settleTransferJobRecord, updateTab],
  );

  const reloadDocument = useCallback(
    async (
      documentId: string,
      session: SftpSessionInfo,
      options?: { allowDirtyDiscard?: boolean },
    ): Promise<ReadOnlyDocumentTab | null> => {
      if (closeAdmissionFrozenRef.current) return null;
      const target = documentsRef.current.find((doc) => doc.id === documentId);
      if (!target) return null;
      if (
        target.editState === 'savePreparation' ||
        target.savePlan !== null
      ) {
        updateTab(documentId, (doc) => ({
          ...doc,
          editError: 'Cancel save preparation or complete saving before reloading this document.',
        }));
        return null;
      }
      if (
        target.refreshPending ||
        target.reloadPending ||
        target.activeSaveOpId !== null ||
        activeSaveAttemptByTabRef.current.has(documentId) ||
        activeRefreshByTabRef.current.has(documentId) ||
        activeReloadByTabRef.current.has(documentId) ||
        activeRecoveryByTabRef.current.has(documentId) ||
        target.conflictRecovery?.phase === 'acquiringRemote' ||
        target.conflictRecovery?.phase === 'cancelling' ||
        target.editState === 'saving' ||
        target.editState === 'cancellingSave' ||
        target.editState === 'openingForEdit' ||
        target.editState === 'reloading'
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
      const destinationMutationFenced =
        unresolvedMutationFencesRef.current.has(reloadDestKey) ||
        hasUnresolvedMutationFence(owner, target.path) ||
        findApplicableRetainedProtection(owner.hostId, target.path) !== null;
      const isEditableReload =
        !destinationMutationFenced &&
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
      const fallbackRestoreState = (doc: ReadOnlyDocumentTab): DocumentEditState =>
        doc.disconnected
          ? 'disconnected'
          : doc.lastSaveOutcome === 'outcomeUnknown'
            ? 'outcomeUnknown'
            : !doc.editable
              ? 'readOnly'
              : doc.dirty
                ? 'editableModified'
                : 'editableClean';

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
            if (opGenByTabRef.current.get(documentId) !== reloadGen) return doc;
            if (
              doc.retainedAuthority &&
              doc.retainedAuthority.documentId !== authorityToDiscard.documentId
            ) {
              return doc;
            }
            return {
              ...doc,
              savePlan: null,
              editDocumentId: null,
              retainedAuthority: null,
              conflictRecovery: null,
            };
          });
        } catch (reason) {
          releaseReloadRecord();
          const message = applicationError(reason).message;
          const fencedAuth: EditorAuthorityHandle = {
            ...authorityToDiscard,
            usable: false,
            ownershipState:
              authorityToDiscard.ownershipState === 'executionAmbiguous'
                ? 'executionAmbiguous'
                : 'staleCleanupRequired',
          };
          if (fencedAuth.authorityGeneration > 0) {
            recordAuthorityFence(fencedAuth, false);
          }
          if (mountedRef.current) {
            setProtectedWorkVersion((version) => version + 1);
          }
          updateTab(documentId, (doc) =>
            opGenByTabRef.current.get(documentId) === reloadGen
              ? {
                  ...doc,
                  reloadPending: false,
                  staleRevision: true,
                  editDocumentId: null,
                  conflictRecovery: null,
                  editState: doc.disconnected
                    ? 'disconnected'
                    : authorityToDiscard.ownershipState === 'executionAmbiguous'
                      ? 'outcomeUnknown'
                      : 'conflictDetected',
                  retainedAuthority: fencedAuth,
                  editError: `Could not release active editor authority (${message}). Retry reload or disconnect the session.`,
                }
              : doc,
          );
          return null;
        }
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
        if (mountedRef.current && afterDiscardTab && opGenByTabRef.current.get(documentId) === reloadGen) {
          updateTab(documentId, (doc) => ({
            ...doc,
            reloadPending: false,
            editState: fallbackRestoreState(doc),
            ...(conflictingMutationAfterDiscard
              ? {
                  editError: `Cannot reload "${canonicalDisplayPath(target.path)}": a ${conflictingMutationAfterDiscard.operation} operation is in progress on "${canonicalDisplayPath(conflictingMutationAfterDiscard.sourcePath)}".`,
                }
              : {}),
          }));
        }
        return null;
      }

      const fencedAfterDiscard =
        unresolvedMutationFencesRef.current.has(reloadDestKey) ||
        hasUnresolvedMutationFence(owner, target.path) ||
        findApplicableRetainedProtection(owner.hostId, target.path) !== null;

      if (isEditableReload && !fencedAfterDiscard) {
        try {
          const fresh = await filesApi.openText(owner, target.path);
          releaseReloadRecord();
          const freshOwner: SessionOwnerTuple = {
            hostId: fresh.hostId,
            hostSessionId: fresh.hostSessionId,
            id: fresh.sftpSessionId,
          };
          const currentAfterAwait = documentsRef.current.find((doc) => doc.id === documentId);
          const conflictingMutationAfterOpen = findConflictingMutationProtection(owner, target.path);
          if (
            !mountedRef.current ||
            reloadOp.superseded ||
            !currentAfterAwait ||
            opGenByTabRef.current.get(documentId) !== reloadGen ||
            !isSessionLive(owner) ||
            fresh.hostId !== owner.hostId ||
            fresh.hostSessionId !== owner.hostSessionId ||
            fresh.sftpSessionId !== owner.id ||
            fresh.path !== target.path ||
            conflictingMutationAfterOpen !== null
          ) {
            fenceOrDiscardAbandonedAuthority(
              freshOwner,
              fresh.id,
              fresh.path,
              'staleCleanupRequired',
            );
            if (conflictingMutationAfterOpen && mountedRef.current && currentAfterAwait && opGenByTabRef.current.get(documentId) === reloadGen) {
              updateTab(documentId, (doc) => ({
                ...doc,
                reloadPending: false,
                editState: fallbackRestoreState(doc),
                editError: formatMutationProtectionReason(
                  conflictingMutationAfterOpen,
                  'reload',
                  target.path,
                ),
              }));
            }
            return null;
          }
          const freshAuthority = allocateAuthority(fresh.id, freshOwner, fresh.path);
          const nextDocs = documentsRef.current.map((doc): ReadOnlyDocumentTab => {
            if (doc.id !== documentId) return doc;
            return {
              ...doc,
              hostId: fresh.hostId,
              hostSessionId: fresh.hostSessionId,
              sftpSessionId: fresh.sftpSessionId,
              disconnected: false,
              text: fresh.text,
              baselineText: fresh.text,
              draftText: fresh.text,
              originalBytes: fresh.originalBytes,
              newline: fresh.newline,
              bom: fresh.bom,
              maxBytes: fresh.maxBytes,
              baselineContentSha256: fresh.contentSha256 ?? null,
              editable: true,
              editState: 'editableClean',
              lastSaveOutcome: 'none',
              activeSaveOpId: null,
              refreshPending: false,
              reloadPending: false,
              editDocumentId: fresh.id,
              retainedAuthority: freshAuthority,
              conflictRecovery: null,
              dirty: false,
              bufferGeneration: doc.bufferGeneration + 1,
              modelRevision: doc.modelRevision + 1,
              savePlan: null,
              activeTransferJobId: null,
              staleRevision: false,
              authorityExpired: false,
              editError: null,
              canUndo: false,
              canRedo: false,
            };
          });
          commitDocuments(nextDocs);
          const committedReloaded = nextDocs.find((doc) => doc.id === documentId) ?? null;
          if (committedReloaded) {
            recordTabHistoryVersion(
              {
                documentId: committedReloaded.id,
                hostId: committedReloaded.hostId,
                hostSessionId: committedReloaded.hostSessionId,
                sftpSessionId: committedReloaded.sftpSessionId,
                path: committedReloaded.path,
                provenance: 'confirmedRemote',
                captureReason: 'reloadConfirmed',
                text: fresh.text,
                newline: fresh.newline,
                bom: fresh.bom,
                revisionDocumentId: fresh.id,
                saveOpId: null,
                bufferGeneration: committedReloaded.bufferGeneration,
                modelRevision: committedReloaded.modelRevision,
              },
              nextDocs,
            );
          }
          return committedReloaded;
        } catch (reason) {
          releaseReloadRecord();
          updateTab(documentId, (doc) =>
            opGenByTabRef.current.get(documentId) === reloadGen
              ? {
                  ...doc,
                  reloadPending: false,
                  savePlan: null,
                  editDocumentId: null,
                  staleRevision: true,
                  authorityExpired: false,
                  editState: fallbackRestoreState({ ...doc, dirty: doc.draftText !== doc.baselineText }),
                  editError: applicationError(reason).message,
                }
              : doc,
          );
          return null;
        }
      }

      // Clean read-only reload path.
      const requestId = nextRequestId();
      try {
        const freshRo = await filesApi.openReadOnly(owner, requestId, target.path);
        releaseReloadRecord();
        const currentAfterRo = documentsRef.current.find((doc) => doc.id === documentId);
        if (
          !mountedRef.current ||
          reloadOp.superseded ||
          !currentAfterRo ||
          opGenByTabRef.current.get(documentId) !== reloadGen ||
          !isSessionLive(owner) ||
          freshRo.hostId !== owner.hostId ||
          freshRo.hostSessionId !== owner.hostSessionId ||
          freshRo.sftpSessionId !== owner.id ||
          freshRo.path !== target.path
        ) {
          return null;
        }
        const stillFenced =
          unresolvedMutationFencesRef.current.has(reloadDestKey) ||
          hasUnresolvedMutationFence(owner, target.path) ||
          findApplicableRetainedProtection(owner.hostId, target.path) !== null;
        const nextDocs = documentsRef.current.map((doc): ReadOnlyDocumentTab => {
          if (doc.id !== documentId) return doc;
          return {
            ...doc,
            hostId: freshRo.hostId,
            hostSessionId: freshRo.hostSessionId,
            sftpSessionId: freshRo.sftpSessionId,
            disconnected: false,
            text: freshRo.text,
            baselineText: freshRo.text,
            draftText: freshRo.text,
            originalBytes: freshRo.originalBytes,
            newline: freshRo.newline,
            bom: freshRo.bom,
            maxBytes: freshRo.maxBytes,
            baselineContentSha256: null,
            modifiedAt: freshRo.modifiedAt,
            permissions: freshRo.permissions,
            editable: false,
            editDocumentId: null,
            retainedAuthority: null,
            savePlan: null,
            activeSaveOpId: null,
            activeTransferJobId: null,
            editState: stillFenced ? 'outcomeUnknown' : 'readOnly',
            reloadPending: false,
            lastSaveOutcome: stillFenced ? 'outcomeUnknown' : 'none',
            staleRevision: stillFenced,
            dirty: false,
            bufferGeneration: doc.bufferGeneration + 1,
            modelRevision: doc.modelRevision + 1,
            editError: stillFenced
              ? 'Reloaded remote file for read-only inspection. Write access remains locked while the previous save outcome is unresolved.'
              : null,
          };
        });
        commitDocuments(nextDocs);
        const committedRo = nextDocs.find((doc) => doc.id === documentId) ?? null;
        if (committedRo) {
          recordTabHistoryVersion(
            {
              documentId: committedRo.id,
              hostId: committedRo.hostId,
              hostSessionId: committedRo.hostSessionId,
              sftpSessionId: committedRo.sftpSessionId,
              path: committedRo.path,
              provenance: 'confirmedRemote',
              captureReason: 'reloadConfirmed',
              text: freshRo.text,
              newline: freshRo.newline,
              bom: freshRo.bom,
              revisionDocumentId: freshRo.id,
              saveOpId: null,
              bufferGeneration: committedRo.bufferGeneration,
              modelRevision: committedRo.modelRevision,
            },
            nextDocs,
          );
        }
        return committedRo;
      } catch (reason) {
        releaseReloadRecord();
        const stillFenced =
          unresolvedMutationFencesRef.current.has(reloadDestKey) ||
          hasUnresolvedMutationFence(owner, target.path) ||
          findApplicableRetainedProtection(owner.hostId, target.path) !== null;
        updateTab(documentId, (doc) =>
          opGenByTabRef.current.get(documentId) === reloadGen
            ? {
                ...doc,
                reloadPending: false,
                editState: stillFenced
                  ? 'outcomeUnknown'
                  : doc.disconnected
                    ? 'disconnected'
                    : 'readOnly',
                editError: applicationError(reason).message,
              }
            : doc,
        );
        return null;
      }
    },
    [activeRecoveryByTabRef, activeRefreshByTabRef, activeReloadByTabRef, activeSaveAttemptByTabRef, allocateAuthority, bumpTabGen, closeAdmissionFrozenRef, commitDocuments, documentsRef, fenceOrDiscardAbandonedAuthority, findActiveFileMutationConflict, findApplicableRetainedProtection, findConflictingMutationProtection, hasUnresolvedMutationFence, isFenceBudgetExhausted, isSessionLive, mountedRef, nextReloadOpIdRef, opGenByTabRef, recordAuthorityFence, recordTabHistoryVersion, removeFenceIfExactGeneration, setProtectedWorkVersion, unresolvedMutationFencesRef, updateTab],
  );

  const discardChanges = useCallback(
    async (documentId: string): Promise<boolean> => {
      if (closeAdmissionFrozenRef.current) return false;
      const target = documentsRef.current.find((doc) => doc.id === documentId);
      if (!target) {
        return false;
      }
      if (
        target.editState === 'savePreparation' ||
        target.savePlan !== null
      ) {
        updateTab(documentId, (doc) => ({
          ...doc,
          editError: 'Cancel save preparation or complete saving before discarding changes.',
        }));
        return false;
      }
      if (
        target.refreshPending ||
        target.reloadPending ||
        target.activeSaveOpId !== null ||
        activeSaveAttemptByTabRef.current.has(documentId) ||
        activeRefreshByTabRef.current.has(documentId) ||
        activeReloadByTabRef.current.has(documentId) ||
        activeRecoveryByTabRef.current.has(documentId) ||
        target.conflictRecovery?.phase === 'acquiringRemote' ||
        target.conflictRecovery?.phase === 'cancelling' ||
        target.editState === 'saving' ||
        target.editState === 'cancellingSave' ||
        target.editState === 'openingForEdit' ||
        target.editState === 'reloading'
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
      return updateTab(documentId, (doc) => {
        const restoredState: DocumentEditState =
          doc.editState === 'outcomeUnknown' || doc.lastSaveOutcome === 'outcomeUnknown'
            ? 'outcomeUnknown'
            : doc.disconnected
              ? 'disconnected'
              : !doc.editable
                ? 'readOnly'
                : doc.staleRevision
                  ? 'conflictDetected'
                  : 'editableClean';
        return {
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
          editState: restoredState,
          editError: null,
          canUndo: false,
          canRedo: false,
        };
      });
    },
    [activeRecoveryByTabRef, activeRefreshByTabRef, activeReloadByTabRef, activeSaveAttemptByTabRef, closeAdmissionFrozenRef, documentsRef, fenceOrDiscardAbandonedAuthority, isSessionLive, recordTabHistoryVersion, updateTab],
  );

  return {
    findBlockingUnreleasedAuthority,
    hasPendingRecoveryForDestination,
    hasOtherLiveAuthorityForDestination,
    prepareSave,
    cancelSavePreparation,
    executeSave,
    reloadDocument,
    discardChanges,
  };
}
