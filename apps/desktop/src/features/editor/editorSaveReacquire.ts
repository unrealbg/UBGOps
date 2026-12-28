import type {
  AppError,
  FileOperationPlan,
  RemoteTextDocument,
  TextNewline,
} from '@ubgops/protocol';
import { applicationError, filesApi } from '../../api/client';
import {
  formatMutationProtectionReason,
  sameSessionTuple,
} from './editorRegistryHelpers';
import type {
  EditorRegistryCore,
  SessionOwnerTuple,
} from './editorRegistryTypes';
import {
  buildExpiredReacquireConflictState,
  buildPreservedStaleAuthority,
  type DestinationAuthorityQueries,
  isRemoteBaselineUnchanged,
  type SaveAndReloadMutationDeps,
} from './editorSaveAndReloadHelpers';
import { validateEditableText } from './textCodec';

export interface ReacquireExpiredSavePlanParams {
  readonly core: EditorRegistryCore;
  readonly mutationProtection: SaveAndReloadMutationDeps;
  readonly destinationQueries: DestinationAuthorityQueries;
  readonly documentId: string;
  readonly owner: SessionOwnerTuple;
  readonly targetPath: string;
  readonly prepGen: number;
  readonly expiredDocId: string | null;
  readonly expectedAuthGen: number | null;
  readonly baselineText: string;
  readonly baselineOriginalBytes: number;
  readonly baselineContentSha256: string | null;
  readonly snapshotText: string;
  readonly snapshotGeneration: number;
  readonly snapshotModelRevision: number;
  readonly snapshotNewline: TextNewline;
  readonly snapshotBom: boolean;
  readonly applyPlanSuccess: (
    plan: FileOperationPlan,
    boundDocumentId: string,
    expectedAuthorityGen: number | null,
  ) => FileOperationPlan | null;
  readonly failNonExpiredPlan: (
    err: AppError,
    boundDocId: string | null,
    authGenForGuard: number | null,
    markAuthorityExpired?: boolean,
  ) => null;
}

export async function reacquireExpiredSavePlan({
  core,
  mutationProtection,
  destinationQueries,
  documentId,
  owner,
  targetPath,
  prepGen,
  expiredDocId,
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
}: ReacquireExpiredSavePlanParams): Promise<FileOperationPlan | null> {
  const {
    documentsRef,
    opGenByTabRef,
    nextRecoveryIdRef,
    closeAdmissionFrozenRef,
    mountedRef,
  } = core.refs;
  const { allocateAuthority, isSessionLive, recordTabHistoryVersion, updateTab } = core;
  const {
    fenceOrDiscardAbandonedAuthority,
    findConflictingMutationProtection,
    hasUnresolvedMutationFence,
  } = mutationProtection;
  const {
    findBlockingUnreleasedAuthority,
    hasPendingRecoveryForDestination,
    hasOtherLiveAuthorityForDestination,
  } = destinationQueries;

  const currentBefore = documentsRef.current.find((doc) => doc.id === documentId);
  const blockingBefore = findBlockingUnreleasedAuthority(owner, targetPath);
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
          : hasUnresolvedMutationFence(owner, targetPath) ||
              findConflictingMutationProtection(owner, targetPath) !== null
            ? 'Cannot re-verify expired editor authority while a file mutation or unresolved fence is active.'
            : blockingBefore !== null ||
                hasPendingRecoveryForDestination(owner, targetPath) ||
                hasOtherLiveAuthorityForDestination(documentId, owner, targetPath)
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
    acquiredRemote = await filesApi.openText(owner, targetPath);
    const fresh = acquiredRemote;
    const freshOwner: SessionOwnerTuple = {
      hostId: fresh.hostId,
      hostSessionId: fresh.hostSessionId,
      id: fresh.sftpSessionId,
    };
    const currentAfterOpen = documentsRef.current.find((doc) => doc.id === documentId);
    const remoteValidation = validateEditableText(fresh.text, fresh.newline, fresh.bom);
    const postOpenConflict = findConflictingMutationProtection(owner, targetPath);
    const postOpenBlocked =
      findBlockingUnreleasedAuthority(owner, targetPath) !== null ||
      hasPendingRecoveryForDestination(owner, targetPath) ||
      hasOtherLiveAuthorityForDestination(documentId, owner, targetPath);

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
      fresh.path === targetPath &&
      sameSessionTuple(currentAfterOpen, {
        hostId: fresh.hostId,
        hostSessionId: fresh.hostSessionId,
        sftpSessionId: fresh.sftpSessionId,
      }) &&
      !hasUnresolvedMutationFence(owner, targetPath) &&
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
              ? formatMutationProtectionReason(postOpenConflict, 'prepare save for', targetPath)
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
    const remoteUnchanged = isRemoteBaselineUnchanged(fresh, {
      text: baselineText,
      newline: snapshotNewline,
      bom: snapshotBom,
      originalBytes: baselineOriginalBytes,
      contentSha256: baselineContentSha256,
    });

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

    // Remote file changed remotely (content, newline, BOM, byte length, or SHA-256).
    // Route directly into ConflictRecoveryView with 100% of draft & Session History preserved.
    const resolvingState = buildExpiredReacquireConflictState({
      recoveryId: `cr-${++nextRecoveryIdRef.current}`,
      documentId,
      currentTab: currentAfterOpen,
      fresh,
      freshAuthority,
      expiredDocId,
      baselineText,
      snapshotText,
      snapshotGeneration,
      snapshotNewline,
      snapshotBom,
      acquiredAt: new Date().toISOString(),
    });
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
      return {
        ...doc,
        savePlan: null,
        staleRevision: true,
        authorityExpired: true,
        editDocumentId: null,
        retainedAuthority: buildPreservedStaleAuthority(
          doc,
          expiredDocId,
          owner,
          expectedAuthGen,
        ),
        editState: 'saveFailed',
        lastSaveOutcome: 'failed',
        editError: `Editor document authority expired and the remote file could not be re-verified (${reacquireErr.message}). Your unsaved draft and session history are preserved.`,
      };
    });
    return null;
  }
}
