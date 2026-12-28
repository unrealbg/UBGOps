import { applicationError, filesApi } from '../../api/client';
import {
  authorityFenceKey,
  type ReloadOperationRecord,
} from './editorLifecycle';
import {
  formatMutationProtectionReason,
  nextRequestId,
} from './editorRegistryHelpers';
import type {
  EditorAuthorityHandle,
  EditorRegistryCore,
  ReadOnlyDocumentTab,
  SessionOwnerTuple,
} from './editorRegistryTypes';
import {
  buildReloadedEditableTab,
  buildReloadedReadOnlyTab,
  fallbackReloadRestoreState,
  type SaveAndReloadMutationDeps,
} from './editorSaveAndReloadHelpers';

export async function discardAuthorityBeforeReload({
  core,
  mutationProtection,
  documentId,
  reloadGen,
  authorityToDiscard,
  releaseReloadRecord,
}: {
  readonly core: EditorRegistryCore;
  readonly mutationProtection: SaveAndReloadMutationDeps;
  readonly documentId: string;
  readonly reloadGen: number;
  readonly authorityToDiscard: EditorAuthorityHandle;
  readonly releaseReloadRecord: () => void;
}): Promise<boolean> {
  const { opGenByTabRef, mountedRef } = core.refs;
  const { setProtectedWorkVersion } = core.setters;
  const { updateTab } = core;
  const { recordAuthorityFence, removeFenceIfExactGeneration } = mutationProtection;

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
    return true;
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
    return false;
  }
}

export async function performEditableDocumentReload({
  core,
  mutationProtection,
  documentId,
  owner,
  targetPath,
  reloadGen,
  reloadOp,
  releaseReloadRecord,
}: {
  readonly core: EditorRegistryCore;
  readonly mutationProtection: SaveAndReloadMutationDeps;
  readonly documentId: string;
  readonly owner: SessionOwnerTuple;
  readonly targetPath: string;
  readonly reloadGen: number;
  readonly reloadOp: ReloadOperationRecord;
  readonly releaseReloadRecord: () => void;
}): Promise<ReadOnlyDocumentTab | null> {
  const { documentsRef, opGenByTabRef, mountedRef } = core.refs;
  const {
    allocateAuthority,
    isSessionLive,
    commitDocuments,
    recordTabHistoryVersion,
    updateTab,
  } = core;
  const { fenceOrDiscardAbandonedAuthority, findConflictingMutationProtection } =
    mutationProtection;

  try {
    const fresh = await filesApi.openText(owner, targetPath);
    releaseReloadRecord();
    const freshOwner: SessionOwnerTuple = {
      hostId: fresh.hostId,
      hostSessionId: fresh.hostSessionId,
      id: fresh.sftpSessionId,
    };
    const currentAfterAwait = documentsRef.current.find((doc) => doc.id === documentId);
    const conflictingMutationAfterOpen = findConflictingMutationProtection(owner, targetPath);
    if (
      !mountedRef.current ||
      reloadOp.superseded ||
      !currentAfterAwait ||
      opGenByTabRef.current.get(documentId) !== reloadGen ||
      !isSessionLive(owner) ||
      fresh.hostId !== owner.hostId ||
      fresh.hostSessionId !== owner.hostSessionId ||
      fresh.sftpSessionId !== owner.id ||
      fresh.path !== targetPath ||
      conflictingMutationAfterOpen !== null
    ) {
      fenceOrDiscardAbandonedAuthority(
        freshOwner,
        fresh.id,
        fresh.path,
        'staleCleanupRequired',
      );
      if (
        conflictingMutationAfterOpen &&
        mountedRef.current &&
        currentAfterAwait &&
        opGenByTabRef.current.get(documentId) === reloadGen
      ) {
        updateTab(documentId, (doc) => ({
          ...doc,
          reloadPending: false,
          editState: fallbackReloadRestoreState(doc),
          editError: formatMutationProtectionReason(
            conflictingMutationAfterOpen,
            'reload',
            targetPath,
          ),
        }));
      }
      return null;
    }
    const freshAuthority = allocateAuthority(fresh.id, freshOwner, fresh.path);
    const nextDocs = documentsRef.current.map((doc): ReadOnlyDocumentTab =>
      doc.id === documentId ? buildReloadedEditableTab(doc, fresh, freshAuthority) : doc,
    );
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
            editState: fallbackReloadRestoreState({
              ...doc,
              dirty: doc.draftText !== doc.baselineText,
            }),
            editError: applicationError(reason).message,
          }
        : doc,
    );
    return null;
  }
}

export async function performReadOnlyDocumentReload({
  core,
  documentId,
  owner,
  targetPath,
  reloadGen,
  reloadOp,
  isDestinationFenced,
  releaseReloadRecord,
}: {
  readonly core: EditorRegistryCore;
  readonly documentId: string;
  readonly owner: SessionOwnerTuple;
  readonly targetPath: string;
  readonly reloadGen: number;
  readonly reloadOp: ReloadOperationRecord;
  readonly isDestinationFenced: () => boolean;
  readonly releaseReloadRecord: () => void;
}): Promise<ReadOnlyDocumentTab | null> {
  const { documentsRef, opGenByTabRef, mountedRef } = core.refs;
  const { isSessionLive, commitDocuments, recordTabHistoryVersion, updateTab } = core;

  const requestId = nextRequestId();
  try {
    const freshRo = await filesApi.openReadOnly(owner, requestId, targetPath);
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
      freshRo.path !== targetPath
    ) {
      return null;
    }
    const stillFenced = isDestinationFenced();
    const nextDocs = documentsRef.current.map((doc): ReadOnlyDocumentTab =>
      doc.id === documentId ? buildReloadedReadOnlyTab(doc, freshRo, stillFenced) : doc,
    );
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
    const stillFenced = isDestinationFenced();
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
}
