import type {
  TransferJob,
} from '@ubgops/protocol';
import {
  applicationError,
  filesApi,
} from '../../api/client';
import {
  isPathSameOrDescendant,
  isSafeAbsoluteRemotePath,
} from '../files/filesWorkspaceSync';
import {
  canonicalDisplayPath,
  type ExternalEditRecord,
  type SaveAttemptOutcome,
} from './editorLifecycle';
import type {
  ConflictAcquisitionFailureKind,
  EditorAuthorityHandle,
  ModelDisposer,
  ModelGenerationPeeker,
  ModelRestorer,
  MutationProtectionConflict,
  ReadOnlyDocumentTab,
  SessionOwnerTuple,
} from './editorRegistryTypes';

let registeredModelDisposer: ModelDisposer | null = null;
let registeredModelRestorer: ModelRestorer | null = null;
let registeredModelGenerationPeeker: ModelGenerationPeeker | null = null;

export function registerReadOnlyModelDisposer(disposer: ModelDisposer | null): void {
  registeredModelDisposer = disposer;
}

export function registerReadOnlyModelRestorer(restorer: ModelRestorer | null): void {
  registeredModelRestorer = restorer;
}

export function registerReadOnlyModelGenerationPeeker(peeker: ModelGenerationPeeker | null): void {
  registeredModelGenerationPeeker = peeker;
}

export function peekRegisteredModelGeneration(documentId: string): number | null {
  return registeredModelGenerationPeeker?.(documentId) ?? null;
}

export function getRegisteredModelRestorer(): ModelRestorer | null {
  return registeredModelRestorer;
}

export function disposeRetainedModel(documentId: string): void {
  registeredModelDisposer?.(documentId);
}

export function nextRequestId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `ro-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function sanitizeDisplayText(value: string): string {
  return [...value]
    .map((character) => {
      const code = character.codePointAt(0)!;
      return code < 32 ||
        code === 127 ||
        code === 0x061c ||
        code === 0x200e ||
        code === 0x200f ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
        ? `\\u{${code.toString(16).toUpperCase().padStart(4, '0')}}`
        : character;
    })
    .join('');
}

export function displayNameFromPath(path: string): string {
  const trimmed = path.trimEnd();
  const slash = trimmed.lastIndexOf('/');
  const base = slash >= 0 && slash < trimmed.length - 1 ? trimmed.slice(slash + 1) : path;
  return sanitizeDisplayText(base);
}

export function sameSessionTuple(
  left: { hostId: string; hostSessionId: string; sftpSessionId: string },
  right: { hostId: string; hostSessionId: string; sftpSessionId: string },
): boolean {
  return (
    left.hostId === right.hostId &&
    left.hostSessionId === right.hostSessionId &&
    left.sftpSessionId === right.sftpSessionId
  );
}

export function ownerTuple(session: SessionOwnerTuple): SessionOwnerTuple {
  return {
    hostId: session.hostId,
    hostSessionId: session.hostSessionId,
    id: session.id,
  };
}

export function tabSession(
  tab: Pick<ReadOnlyDocumentTab, 'hostId' | 'hostSessionId' | 'sftpSessionId'>,
): SessionOwnerTuple {
  return {
    hostId: tab.hostId,
    hostSessionId: tab.hostSessionId,
    id: tab.sftpSessionId,
  };
}

export function unbypassableCloseReason(doc: ReadOnlyDocumentTab): string | null {
  if (doc.editState === 'openingForEdit') {
    return 'Wait for the file to finish opening for edit before closing this tab.';
  }
  if (doc.editState === 'savePreparation') {
    return 'Cancel save preparation or complete saving before closing this tab.';
  }
  if (doc.editState === 'cancellingSave') {
    return 'Wait for save cancellation to settle before closing this tab.';
  }
  if (doc.editState === 'saving' || doc.activeSaveOpId !== null) {
    return 'A remote save transfer is currently in progress. Wait for it to settle before closing.';
  }
  if (doc.refreshPending) {
    return 'Wait for post-save authority refresh to complete before closing this tab.';
  }
  if (doc.reloadPending || doc.editState === 'reloading') {
    return 'Wait for remote file reload to complete before closing this tab.';
  }
  if (
    doc.conflictRecovery?.phase === 'acquiringRemote' ||
    doc.conflictRecovery?.phase === 'cancelling'
  ) {
    return 'Wait for fresh remote acquisition or cancellation during conflict recovery to settle before closing this tab.';
  }
  return null;
}

export function closureGuardReason(doc: ReadOnlyDocumentTab): string | null {
  const activeAsync = unbypassableCloseReason(doc);
  if (activeAsync) return activeAsync;
  if (doc.editState === 'outcomeUnknown' || doc.lastSaveOutcome === 'outcomeUnknown') {
    return 'The outcome of the last remote save could not be confirmed. Reload or explicitly confirm discarding before closing this tab.';
  }
  if (doc.conflictRecovery) {
    return 'Conflict recovery is open for this document. Apply, cancel recovery, or explicitly confirm discarding before closing this tab.';
  }
  if (doc.dirty) {
    return 'This document has unsaved changes. Save, discard changes, or explicitly confirm discarding before closing this tab.';
  }
  return null;
}

export function isWriteAuthorityActiveOnTab(doc: ReadOnlyDocumentTab): boolean {
  if (
    (doc.retainedAuthority !== null || doc.conflictRecovery?.remoteRevision != null) &&
    !doc.disconnected
  ) {
    return true;
  }
  return (
    !doc.disconnected &&
    (doc.editDocumentId !== null ||
      doc.editable ||
      doc.refreshPending ||
      doc.reloadPending ||
      doc.activeSaveOpId !== null ||
      doc.editState === 'openingForEdit' ||
      doc.editState === 'savePreparation' ||
      doc.editState === 'cancellingSave' ||
      doc.editState === 'saving' ||
      doc.editState === 'reloading' ||
      doc.editState === 'outcomeUnknown')
  );
}

export function effectiveTabAuthority(doc: ReadOnlyDocumentTab): EditorAuthorityHandle | null {
  if (doc.retainedAuthority) {
    return doc.retainedAuthority;
  }
  if (doc.conflictRecovery?.remoteRevision?.authority) {
    return doc.conflictRecovery.remoteRevision.authority;
  }
  if (doc.editDocumentId) {
    return {
      documentId: doc.editDocumentId,
      session: tabSession(doc),
      path: doc.path,
      authorityGeneration: -1,
      usable: true,
      ownershipState: 'active',
    };
  }
  return null;
}

export function classifyConflictAcquisitionError(error: unknown): {
  kind: ConflictAcquisitionFailureKind;
  message: string;
} {
  const err = applicationError(error);
  const msg = err.message;
  if (err.code === 'notFound' || /no such file|not found|deleted|enoent/i.test(msg)) {
    return { kind: 'remoteDeleted', message: msg };
  }
  if (err.code === 'conflict' || /replaced|type changed|symlink|directory|not a regular file|inode/i.test(msg)) {
    return { kind: 'remoteReplaced', message: msg };
  }
  if (/utf-?8|encoding|nul byte|surrogate|binary|invalid text/i.test(msg)) {
    return { kind: 'unsupportedEncoding', message: msg };
  }
  if (/too large|exceeds|max.*bytes|oversized|payload.*limit/i.test(msg)) {
    return { kind: 'payloadTooLarge', message: msg };
  }
  if (err.code === 'sftpDenied' || /permission denied|access denied|eacces|eperm/i.test(msg)) {
    return { kind: 'permissionDenied', message: msg };
  }
  if (
    err.code === 'sftpUnavailable' ||
    err.code === 'connection' ||
    err.code === 'timeout' ||
    err.code === 'cancelled'
  ) {
    return { kind: 'sftpInterrupted', message: msg };
  }
  if (err.code === 'outcomeUnknown') {
    return { kind: 'mutationFenceBlocked', message: msg };
  }
  return { kind: 'other', message: msg };
}

export function classifyExecuteRejection(error: unknown): {
  outcome: Exclude<SaveAttemptOutcome, 'pending' | 'confirmed'>;
  nextState: 'conflictDetected' | 'saveFailed' | 'outcomeUnknown';
  lastSaveOutcome: 'conflict' | 'failed' | 'outcomeUnknown';
  ownershipState: 'staleCleanupRequired' | 'executionAmbiguous';
  message: string;
} {
  const err = applicationError(error);
  if (err.code === 'conflict') {
    return {
      outcome: 'conflict',
      nextState: 'conflictDetected',
      lastSaveOutcome: 'conflict',
      ownershipState: 'staleCleanupRequired',
      message: err.message,
    };
  }
  if (
    err.code === 'policy' ||
    err.code === 'filePolicy' ||
    err.code === 'sftpUnavailable' ||
    err.code === 'cancelled'
  ) {
    return {
      outcome: 'failed',
      nextState: 'saveFailed',
      lastSaveOutcome: 'failed',
      ownershipState: 'staleCleanupRequired',
      message: err.message,
    };
  }
  return {
    outcome: 'outcomeUnknown',
    nextState: 'outcomeUnknown',
    lastSaveOutcome: 'outcomeUnknown',
    ownershipState: 'executionAmbiguous',
    message:
      err.code === 'outcomeUnknown'
        ? err.message
        : `Save execution could not confirm remote settlement (${err.message}). Verify the remote file before saving again.`,
  };
}

export function bestEffortDiscardPlan(session: SessionOwnerTuple, planId: string): void {
  void filesApi.discardEditorPlan(session, planId).catch(() => undefined);
}

export function isUnknownOutcomeTransferJob(job: TransferJob): boolean {
  return job.state === 'outcomeUnknown' || job.error?.code === 'outcomeUnknown';
}

export function pathsConflictConservatively(pathA: string, pathB: string): boolean {
  if (!isSafeAbsoluteRemotePath(pathA) || !isSafeAbsoluteRemotePath(pathB)) {
    return true;
  }
  return isPathSameOrDescendant(pathA, pathB) || isPathSameOrDescendant(pathB, pathA);
}

export function formatMutationProtectionReason(
  conflict: MutationProtectionConflict,
  verb: string,
  targetPath: string,
): string {
  const displayTarget = canonicalDisplayPath(targetPath);
  switch (conflict.kind) {
    case 'activeFileMutation':
      return `Another ${conflict.reservation.operation} operation is in progress on "${canonicalDisplayPath(conflict.reservation.sourcePath)}".`;
    case 'liveUnresolvedFence':
      return `Cannot ${verb} "${displayTarget}": "${canonicalDisplayPath(conflict.fence.path)}" has an unresolved save outcome fence on this host.`;
    case 'retainedProtection':
      return conflict.record.source === 'editorSave'
        ? `Cannot ${verb} "${displayTarget}": "${canonicalDisplayPath(conflict.record.path)}" has a retained unresolved editor save from an earlier operation on this host.`
        : `Cannot ${verb} "${displayTarget}": "${canonicalDisplayPath(conflict.record.path)}" has a retained unresolved file mutation from an earlier operation on this host.`;
    case 'hostOverflow':
    case 'globalInvariantViolation':
      return conflict.reason;
  }
}

export const makeExternalRecord = (
  owner: SessionOwnerTuple,
  path: string,
  externalDocumentId: string,
  lastPollSeq: number,
): ExternalEditRecord => ({
  id: externalDocumentId,
  hostId: owner.hostId,
  hostSessionId: owner.hostSessionId,
  sftpSessionId: owner.id,
  path,
  dirty: false,
  disconnected: false,
  phase: 'idle',
  activeSaveOpId: null,
  activePlanId: null,
  activeJobId: null,
  expectedDestinationDisplay: null,
  consecutivePollErrors: 0,
  missingJobPolls: 0,
  lastPollSeq,
  outcomeUnknown: false,
  capacityTokenId: null,
});
