import type {
  RemoteReadOnlyDocument,
  RemoteTextDocument,
  TextNewline,
} from '@ubgops/protocol';
import { computeThreeWayMerge } from './conflictMerge';
import {
  type AuthorityFenceRecord,
} from './editorLifecycle';
import {
  peekRegisteredModelGeneration,
} from './editorRegistryHelpers';
import {
  type ConflictRecoveryState,
  type DocumentEditState,
  type EditorAuthorityHandle,
  type EditorRegistryCore,
  INITIAL_CONFLICT_RESOLUTION_DRAFT,
  type ReadOnlyDocumentTab,
  type SessionOwnerTuple,
} from './editorRegistryTypes';
import type { useEditorMutationProtection } from './useEditorMutationProtection';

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

export interface DestinationAuthorityQueries {
  readonly findBlockingUnreleasedAuthority: (
    owner: SessionOwnerTuple,
    path: string,
  ) => AuthorityFenceRecord | null;
  readonly hasPendingRecoveryForDestination: (
    owner: SessionOwnerTuple,
    path: string,
    excludeRecoveryId?: string,
  ) => boolean;
  readonly hasOtherLiveAuthorityForDestination: (
    excludeDocumentId: string,
    owner: SessionOwnerTuple,
    path: string,
  ) => boolean;
}

export interface RemoteBaselineSnapshot {
  readonly text: string;
  readonly newline: TextNewline;
  readonly bom: boolean;
  readonly originalBytes: number;
  readonly contentSha256: string | null;
}

export function isRemoteBaselineUnchanged(
  fresh: RemoteTextDocument,
  baseline: RemoteBaselineSnapshot,
): boolean {
  const freshSha = fresh.contentSha256 ?? null;
  const shaPresent = Boolean(baseline.contentSha256 || freshSha);
  const shaMatches =
    !shaPresent ||
    (Boolean(baseline.contentSha256) &&
      Boolean(freshSha) &&
      freshSha === baseline.contentSha256);
  return (
    fresh.text === baseline.text &&
    fresh.newline === baseline.newline &&
    fresh.bom === baseline.bom &&
    fresh.originalBytes === baseline.originalBytes &&
    shaMatches
  );
}

export function buildPreservedStaleAuthority(
  doc: ReadOnlyDocumentTab,
  fallbackDocId: string | null,
  owner: SessionOwnerTuple,
  authGen: number | null,
): EditorAuthorityHandle | null {
  if (doc.retainedAuthority) {
    return {
      ...doc.retainedAuthority,
      usable: false,
      ownershipState: 'staleCleanupRequired',
    };
  }
  if (fallbackDocId) {
    return {
      documentId: fallbackDocId,
      session: owner,
      path: doc.path,
      authorityGeneration: authGen ?? -1,
      usable: false,
      ownershipState: 'staleCleanupRequired',
    };
  }
  return null;
}

export function buildExpiredReacquireConflictState({
  recoveryId,
  documentId,
  currentTab,
  fresh,
  freshAuthority,
  expiredDocId,
  baselineText,
  snapshotText,
  snapshotGeneration,
  snapshotNewline,
  snapshotBom,
  acquiredAt,
}: {
  readonly recoveryId: string;
  readonly documentId: string;
  readonly currentTab: ReadOnlyDocumentTab;
  readonly fresh: RemoteTextDocument;
  readonly freshAuthority: EditorAuthorityHandle;
  readonly expiredDocId: string | null;
  readonly baselineText: string;
  readonly snapshotText: string;
  readonly snapshotGeneration: number;
  readonly snapshotNewline: TextNewline;
  readonly snapshotBom: boolean;
  readonly acquiredAt: string;
}): ConflictRecoveryState {
  const freshSha = fresh.contentSha256 ?? null;
  const mergeResult = computeThreeWayMerge({
    baseText: baselineText,
    localText: snapshotText,
    remoteText: fresh.text,
    baseEncoding: { newline: snapshotNewline, bom: snapshotBom },
    localEncoding: { newline: snapshotNewline, bom: snapshotBom },
    remoteEncoding: { newline: fresh.newline, bom: fresh.bom },
  });
  return {
    recoveryId,
    documentId: currentTab.id,
    hostId: fresh.hostId,
    hostSessionId: fresh.hostSessionId,
    sftpSessionId: fresh.sftpSessionId,
    path: fresh.path,
    localBufferGeneration: snapshotGeneration,
    modelGeneration: peekRegisteredModelGeneration(documentId),
    originalBaselineText: baselineText,
    originalAuthorityDocumentId:
      currentTab.retainedAuthority?.documentId ?? expiredDocId ?? null,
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
}

export function hasActiveEditorOperation(
  target: ReadOnlyDocumentTab,
  documentId: string,
  refs: Pick<
    EditorRegistryCore['refs'],
    | 'activeSaveAttemptByTabRef'
    | 'activeRefreshByTabRef'
    | 'activeReloadByTabRef'
    | 'activeRecoveryByTabRef'
  >,
): boolean {
  return (
    target.refreshPending ||
    target.reloadPending ||
    target.activeSaveOpId !== null ||
    refs.activeSaveAttemptByTabRef.current.has(documentId) ||
    refs.activeRefreshByTabRef.current.has(documentId) ||
    refs.activeReloadByTabRef.current.has(documentId) ||
    refs.activeRecoveryByTabRef.current.has(documentId) ||
    target.conflictRecovery?.phase === 'acquiringRemote' ||
    target.conflictRecovery?.phase === 'cancelling' ||
    target.editState === 'saving' ||
    target.editState === 'cancellingSave' ||
    target.editState === 'openingForEdit' ||
    target.editState === 'reloading'
  );
}

export function fallbackReloadRestoreState(doc: ReadOnlyDocumentTab): DocumentEditState {
  if (doc.disconnected) return 'disconnected';
  if (doc.lastSaveOutcome === 'outcomeUnknown') return 'outcomeUnknown';
  if (!doc.editable) return 'readOnly';
  return doc.dirty ? 'editableModified' : 'editableClean';
}

export function computeDiscardedEditState(doc: ReadOnlyDocumentTab): DocumentEditState {
  if (doc.editState === 'outcomeUnknown' || doc.lastSaveOutcome === 'outcomeUnknown') {
    return 'outcomeUnknown';
  }
  if (doc.disconnected) return 'disconnected';
  if (!doc.editable) return 'readOnly';
  return doc.staleRevision ? 'conflictDetected' : 'editableClean';
}

export function buildReloadedEditableTab(
  doc: ReadOnlyDocumentTab,
  fresh: RemoteTextDocument,
  freshAuthority: EditorAuthorityHandle,
): ReadOnlyDocumentTab {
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
}

export function buildReloadedReadOnlyTab(
  doc: ReadOnlyDocumentTab,
  freshRo: RemoteReadOnlyDocument,
  stillFenced: boolean,
): ReadOnlyDocumentTab {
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
}
